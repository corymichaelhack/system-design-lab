# The control panel's scanner ("Scan for links" on the Postgres primary): given
# the newest codes, try the next 5 numbers after each and count the guesses that
# find a link. Consecutive codes (sequence, ranges) give most of them away;
# random ones give nothing to go on. Runs in an app container (Ruby, pg, lib/):
#
#   docker compose exec -T ruby ruby - STRATEGY CODE... < scripts/code_scan.rb
require "pg"
require "set"
require "/app/lib/base62"
require "/app/lib/snowflake"

strategy, *codes = ARGV
abort "No recent links to start from. Start the load first: it makes 1 link per 100 reads." if codes.empty?

conn = PG.connect(ENV.fetch("DATABASE_URL"))
# Count guesses, not links found: two codes' guesses can overlap.
hits = lambda do |guesses|
  found = conn.exec_params("SELECT code FROM urls WHERE code = ANY($1)",
                           [PG::TextEncoder::Array.new.encode(guesses.uniq)]).map { |r| r["code"] }.to_set
  guesses.count { |code| found.include?(code) }
end

guesses = codes.flat_map { |code| n = Base62.decode(code); (1..5).map { |d| Base62.encode(n + d) } }
puts "The next 5 numbers after the #{codes.size} newest codes: #{hits.call(guesses)} of #{guesses.size} guesses found a link."

if strategy == "snowflake"
  # A Snowflake id says when and on which worker it was made: try the next 5 ms
  # on every worker seen, counter 0.
  parts = codes.map { |code| Snowflake.parse(Base62.decode(code)) }
  workers = parts.map { |p| p[:worker_id] }.uniq.sort
  smart = parts.flat_map do |p|
    (1..5).flat_map { |d| workers.map { |w| Base62.encode(((p[:ms] + d - Snowflake::EPOCH_MS) << 22) | (w << 12)) } }
  end
  puts "Knowing the layout (the next 5 ms on workers #{workers.join(', ')}): #{hits.call(smart)} of #{smart.size}."
end
