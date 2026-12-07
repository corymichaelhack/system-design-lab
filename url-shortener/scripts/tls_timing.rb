# One request at a time to the edge: what does a new connection cost, with and without
# TLS, and what do a resumed TLS session and keep-alive save? The client's clock times
# each step: TCP connect, TLS handshake, then the request (sent, answered, read).
#
# Runs in a container on the edge's network (scripts/edge-tls.sh starts it with the app
# image), so the client is native arm64 with OpenSSL 3.5, and nothing sits between it
# and the edge. From the Mac, Docker Desktop's port proxy would add its own connection
# setup, and the only modern Python here runs translated under Rosetta.
#
#   ruby tls_timing.rb CODE [N] [CASE...] [--no-header]
#
# CODE is a short code that exists. N is the samples per case (default 300). CASES
# (default all): http-new https-full https-resumed http-keepalive https-keepalive.
# --no-header prints the rows only (edge-tls.sh runs one case at a time).
#
# A container network has no real latency, so these are compute costs. Over a real
# network each round trip adds the RTT: a new HTTPS connection needs 2 (TCP, then TLS
# 1.3) before the request can go; a resumed one still 2 (0 with TLS 1.3 early data,
# which nginx leaves off); keep-alive none.
require "openssl"
require "socket"

HOST = ENV.fetch("EDGE_HOST", "edge")
# Looked up once: Socket.tcp("edge", …) would ask Docker's DNS on every connection, and
# that wait would count as connect time.
ADDRESS = Addrinfo.tcp(HOST, 0).ip_address
HTTP_PORT = 80
HTTPS_PORT = 443

# The edge's certificate is self-signed (edge-cert in docker-compose.yml): don't verify it.
CONTEXT = OpenSSL::SSL::SSLContext.new.tap do |ctx|
  ctx.verify_mode = OpenSSL::SSL::VERIFY_NONE
  ctx.session_cache_mode = OpenSSL::SSL::SSLContext::SESSION_CACHE_CLIENT
end

def now = Process.clock_gettime(Process::CLOCK_MONOTONIC)

# Sends GET /CODE and reads the whole response: headers, then Content-Length bytes.
# Returns true when the edge said it will close the connection after this response.
def fetch(io, code, close:)
  io.write("GET /#{code} HTTP/1.1\r\nHost: localhost\r\n#{"Connection: close\r\n" if close}\r\n")
  status = io.gets
  raise "expected a 302, got #{status.inspect}" unless status&.start_with?("HTTP/1.1 302")

  length = 0
  closing = false
  while (line = io.gets) != "\r\n"
    length = Integer(line.split(":", 2)[1]) if line.downcase.start_with?("content-length:")
    closing = true if line.downcase.start_with?("connection: close")
  end
  io.read(length) if length.positive?
  closing
end

def tcp(port) = Socket.tcp(ADDRESS, port).tap { _1.setsockopt(:TCP, :NODELAY, 1) }

def tls(socket, session: nil)
  OpenSSL::SSL::SSLSocket.new(socket, CONTEXT).tap do |ssl|
    ssl.sync_close = true
    ssl.hostname = "localhost"
    ssl.session = session if session
    ssl.connect
  end
end

# One request on a new connection: [[connect, handshake, request] in s, the TLS session
# (to offer next time), whether this connection resumed the one offered].
def new_connection(code, tls:, session: nil)
  t0 = now
  io = tcp(tls ? HTTPS_PORT : HTTP_PORT)
  t1 = now
  io = tls(io, session:) if tls
  t2 = now
  fetch(io, code, close: true)
  t3 = now
  # In TLS 1.3 the session (a ticket) arrives after the handshake; it's here once the
  # response has been read. Read it before closing.
  result = [[t1 - t0, t2 - t1, t3 - t2], tls ? io.session : nil, tls && io.session_reused?]
  io.close
  result
end

def resumed(code, n)
  # Each connection offers the session from the one before. The first is a full
  # handshake, to get one; it isn't counted.
  _, session, = new_connection(code, tls: true)
  count = 0
  samples = Array.new(n) do
    times, session, reused = new_connection(code, tls: true, session:)
    count += 1 if reused
    times
  end
  [samples, "#{count} of #{n} resumed"]
end

def keepalive(code, n, tls:)
  open = -> { tcp(tls ? HTTPS_PORT : HTTP_PORT).then { tls ? tls(_1) : _1 } }
  io = open.call
  connections = 1
  reopen = fetch(io, code, close: false) # set up, not counted
  samples = Array.new(n) do
    t0 = now
    # nginx ends a keep-alive connection after 1,000 requests (keepalive_requests);
    # then, like any client, open another. That request pays for it.
    if reopen
      io.close
      io = open.call
      connections += 1
    end
    reopen = fetch(io, code, close: false)
    [0.0, 0.0, now - t0]
  end
  io.close
  [samples, connections == 1 ? "one connection" : "#{connections} connections: nginx ends each after 1,000 requests"]
end

CASES = {
  "http-new" => ["HTTP, new connection", ->(code, n) { [Array.new(n) { new_connection(code, tls: false)[0] }, nil] }],
  "https-full" => ["HTTPS, new connection, full handshake", ->(code, n) { [Array.new(n) { new_connection(code, tls: true)[0] }, nil] }],
  "https-resumed" => ["HTTPS, new connection, resumed session", ->(code, n) { resumed(code, n) }],
  "http-keepalive" => ["HTTP, keep-alive", ->(code, n) { keepalive(code, n, tls: false) }],
  "https-keepalive" => ["HTTPS, keep-alive", ->(code, n) { keepalive(code, n, tls: true) }],
}.freeze

def median(values) = values.sort[values.size / 2]

header = !ARGV.delete("--no-header")
code = ARGV.fetch(0)
n = Integer(ARGV.fetch(1, "300"))
names = ARGV.drop(2).then { _1.empty? ? CASES.keys : _1 }

if header
  puts "#{n} requests per case, one at a time (client: Ruby #{RUBY_VERSION}, " \
       "#{OpenSSL::OPENSSL_LIBRARY_VERSION}, #{RUBY_PLATFORM}). Medians, ms:"
  puts format("  %-40s %8s %8s %8s %8s  %9s", "", "connect", "tls", "request", "total", "total p90")
end
names.each do |name|
  label, run = CASES.fetch(name)
  samples, note = run.call(code, n)
  connect, handshake, request = (0..2).map { |i| median(samples.map { _1[i] }) * 1000 }
  totals = samples.map { _1.sum * 1000 }.sort
  line = format("  %-40s %8.2f %8.2f %8.2f %8.2f  %9.2f", label, connect, handshake, request,
                median(totals), totals[(totals.size * 0.9).floor])
  puts note ? "#{line}  (#{note})" : line
end
