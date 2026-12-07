# Add a fourth shard to three: how many of the real codes in Postgres change
# shard? Routes every code with modulo hashing and with a consistent-hash ring
# (several virtual-node counts), first across 3 shards, then across 4, and
# prints how evenly each spreads the codes and how many would have to move.
# Nothing is moved: it reads the codes and computes. Runs in the app's image:
#
#   docker compose run --rm --no-deps -T -v ./apps/ruby:/app:ro \
#     -v ./scripts/shard_moves.rb:/shard_moves.rb:ro ruby ruby /shard_moves.rb
require "pg"
require "/app/lib/shard_router"

THREE = %w[shard-0 shard-1 shard-2].freeze
FOUR = (THREE + %w[shard-3]).freeze
VNODES = [1, 10, 100, 1000].freeze

codes = PG.connect(ENV.fetch("DATABASE_URL")).exec("SELECT code FROM urls").column_values(0)
abort "no links in the database: ./scripts/seed.sh" if codes.empty?
pct = ->(n) { format("%.1f%%", n * 100.0 / codes.size) }
count = ->(n) { n.to_s.reverse.scan(/\d{1,3}/).join(",").reverse }
shares = ->(owners, names) { names.map { |s| format("%.1f", owners.count(s) * 100.0 / codes.size) }.join(" / ") }

routers = [["modulo", ModuloRouter.new(THREE), ModuloRouter.new(FOUR)]] +
          VNODES.map { |v| ["ring, #{v} vnodes", HashRing.new(THREE, vnodes: v), HashRing.new(FOUR, vnodes: v)] }

puts "#{count.(codes.size)} codes in Postgres. From 3 shards to 4:"
puts
puts format("%-18s %-24s %-28s %16s %22s %12s", "Router", "% on each of 3 shards", "% on each of 4 shards",
            "Codes that move", "...between old shards", "Lookup")
matrices = {}
routers.each do |name, three, four|
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  before = codes.map { three.shard_for(_1) }
  lookup_us = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1e6 / codes.size
  after = codes.map { four.shard_for(_1) }
  moves = before.zip(after).reject { |from, to| from == to }
  between_old = moves.count { |_, to| to != "shard-3" }
  matrices[name] = moves.tally
  puts format("%-18s %-24s %-28s %16s %22s %9.1f µs", name, shares.(before, THREE), shares.(after, FOUR),
              "#{count.(moves.size)} (#{pct.(moves.size)})", "#{count.(between_old)} (#{pct.(between_old)})", lookup_us)
end

# Where the moving codes go: modulo shuffles codes between the old shards too;
# the ring only hands codes to the new one.
["modulo", "ring, 1000 vnodes"].each do |name|
  puts
  puts "#{name}: codes that move, from (rows) to (columns)"
  puts format("%-10s", "") + FOUR.map { format("%10s", _1) }.join
  THREE.each do |from|
    puts format("%-10s", from) + FOUR.map { |to| format("%10s", from == to ? "-" : count.(matrices[name][[from, to]] || 0)) }.join
  end
end
