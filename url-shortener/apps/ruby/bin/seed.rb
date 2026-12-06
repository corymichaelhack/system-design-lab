# Bulk-loads N links straight into Postgres and prints their codes to stdout as
# a JSON array, for the k6 load test to pick from. Progress goes to stderr.
#
#   ruby bin/seed.rb [count]    # default 100000
#
# It skips the API on purpose: one COPY of 100k rows takes about a second,
# where 100k POST /shorten calls would take minutes. Real backfills and imports
# go straight to the database for the same reason.
require "json"
require "pg"
require_relative "../lib/base62"

count = Integer(ARGV.fetch(0, "100000"))
random = Random.new(42) # fixed seed: the same URLs every run, for repeatable tests

# Real long URLs vary in length; give each one a path of 1 to 5 segments.
def long_url(index, random)
  segments = Array.new(random.rand(1..5)) { random.bytes(random.rand(3..12)).unpack1("H*") }
  "https://example.com/#{segments.join('/')}?id=#{index}"
end

conn = PG.connect(ENV.fetch("DATABASE_URL"))
started = Process.clock_gettime(Process::CLOCK_MONOTONIC)

# Reserve every id in one round trip. Same sequence as the app, so seeded codes
# and codes the app creates later never collide.
ids = conn.exec_params(
  "SELECT nextval('urls_id_seq') FROM generate_series(1, $1)", [count]
).column_values(0).map(&:to_i)

codes = []
conn.transaction do
  # COPY streams rows in one command, instead of one INSERT (and one round trip) per row.
  conn.copy_data("COPY urls (id, code, long_url) FROM STDIN", PG::TextEncoder::CopyRow.new) do
    ids.each_with_index do |id, index|
      code = Base62.encode(id)
      conn.put_copy_data([id, code, long_url(index, random)])
      codes << code
    end
  end
end

elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started
warn format("Inserted %d links (%s to %s) in %.2fs, %d rows/s",
            count, codes.first, codes.last, elapsed, count / elapsed)
puts JSON.generate(codes)
