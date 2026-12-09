# What one run of scripts/code-generation.sh made: read from Postgres, printed as
# one JSON line. Runs in the app's image (Ruby, pg, lib/), on the stack's network:
#
#   docker compose run --rm --no-deps -T -v ./scripts/code_report.rb:/code_report.rb:ro \
#     ruby ruby /code_report.rb STRATEGY
#
# It looks only at links whose long URL starts with https://example.com/codes/
# (load/writes.js), and the script deletes those after each run.
require "json"
require "pg"
require "set"
require "/app/lib/base62"
require "/app/lib/snowflake"

strategy = ARGV.fetch(0)
conn = PG.connect(ENV.fetch("DATABASE_URL"))
rows = conn.exec("SELECT id, code FROM urls WHERE long_url LIKE 'https://example.com/codes/%'")
           .map { |r| [Integer(r["id"]), r["code"]] }
abort "no links from load/writes.js in the database" if rows.empty?

lengths = rows.map { |_, code| code.length }
# How many guesses hit a real link. Count guesses, not links found: neighbouring
# samples guess the same codes, and each guess is a request the scanner makes.
existing = ->(guesses) do
  found = conn.exec_params("SELECT code FROM urls WHERE code = ANY($1)",
                           [PG::TextEncoder::Array.new.encode(guesses.uniq)]).map { |r| r["code"] }.to_set
  guesses.count { |code| found.include?(code) }
end

# A scanner that knows 200 real codes tries the next 5 numbers after each, the
# simplest way to walk a shortener's links. A hit is a guess that found one.
sample = rows.sample(200, random: Random.new(1)).map(&:last)
guesses = sample.flat_map { |code| n = Base62.decode(code); (1..5).map { |d| Base62.encode(n + d) } }
report = {
  strategy: strategy,
  links: rows.size,
  length_min: lengths.min, length_max: lengths.max,
  scan_guesses: guesses.size, scan_hits: existing.call(guesses)
}

case strategy
when "snowflake"
  # A scanner that knows the layout: the next 5 milliseconds, every worker id it
  # has seen, counter 0. Each id says when and where it was made.
  workers = rows.map { |id, _| Snowflake.parse(id)[:worker_id] }.uniq
  smart = sample.flat_map do |code|
    ms = Snowflake.parse(Base62.decode(code))[:ms]
    (1..5).flat_map do |d|
      workers.map { |w| Base62.encode(((ms + d - Snowflake::EPOCH_MS) << 22) | (w << 12)) }
    end
  end
  report.merge!(workers: workers.sort, smart_guesses: smart.size, smart_hits: existing.call(smart))
when "ranges"
  # Each block touched was reserved whole; what's left in them is lost when the
  # instances holding them stop.
  blocks = rows.map { |id, _| (id - 10_000_000_000) / 1000 }.uniq.size
  report.merge!(blocks: blocks, reserved: blocks * 1000)
end

puts JSON.generate(report)
