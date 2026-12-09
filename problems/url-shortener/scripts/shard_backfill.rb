# Copies the links and click counts from the one database (db) to the shards, each
# to the shard its code routes to: the move from one database to DB_SHARDS shards.
# Run it with the apps on one database (no new links while it copies), then switch
# them to DB_SHARDS. Safe to run again: a row a shard already has stays as it is.
# Runs in the app's image, with the same shard settings as the apps:
#
#   docker compose run --rm --no-deps -T -e DB_SHARDS=3 -v ./apps/ruby:/app:ro \
#     -v ./scripts/shard_backfill.rb:/shard_backfill.rb:ro ruby ruby /shard_backfill.rb
require "pg"
require "/app/lib/shard_router"

BATCH = 10_000
config = ShardConfig.from_env(ENV) or abort "DB_SHARDS isn't set: there are no shards to copy to"
source = PG.connect(ENV.fetch("DATABASE_URL"))
shards = config.urls.slice(*config.router.shards).transform_values { |url| PG.connect(url) }
encoder = PG::TextEncoder::Array.new
count = ->(n) { n.to_s.reverse.scan(/\d{1,3}/).join(",").reverse }
now = -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }

# Each table is read in key order, BATCH rows at a time (WHERE key > the last one
# read, not OFFSET, so every batch costs the same), and each batch becomes one
# INSERT per shard.
TABLES = {
  "urls" => {
    read: "SELECT id, code, long_url, created_at, expires_at FROM urls WHERE id > $1 ORDER BY id LIMIT #{BATCH}",
    start: 0, key: "id", columns: %w[code long_url created_at expires_at],
    write: <<~SQL
      INSERT INTO urls (code, long_url, created_at, expires_at)
      SELECT * FROM unnest($1::varchar[], $2::text[], $3::timestamptz[], $4::timestamptz[])
      ON CONFLICT (code) DO NOTHING
    SQL
  },
  "click_counts" => {
    read: "SELECT code, clicks, last_click_at FROM click_counts WHERE code > $1 ORDER BY code LIMIT #{BATCH}",
    start: "", key: "code", columns: %w[code clicks last_click_at],
    write: <<~SQL
      INSERT INTO click_counts (code, clicks, last_click_at)
      SELECT * FROM unnest($1::varchar[], $2::bigint[], $3::timestamptz[])
      ON CONFLICT (code) DO NOTHING
    SQL
  }
}.freeze

puts "Copying from db to #{shards.keys.join(', ')} (#{config.router.class}" \
     "#{config.router.respond_to?(:vnodes) ? ", #{config.router.vnodes} points per shard" : ''})"
TABLES.each do |table, t|
  started = now.call
  read = 0
  copied = Hash.new(0)
  last = t[:start]
  loop do
    rows = source.exec_params(t[:read], [last]).to_a
    break if rows.empty?

    read += rows.size
    last = rows.last[t[:key]]
    rows.group_by { |row| config.router.shard_for(row["code"]) }.each do |shard, part|
      arrays = t[:columns].map { |column| encoder.encode(part.map { _1[column] }) }
      copied[shard] += shards.fetch(shard).exec_params(t[:write], arrays).cmd_tuples
    end
  end
  seconds = now.call - started
  per_shard = shards.keys.map { |s| "#{s} #{count.(copied[s])}" }.join(", ")
  puts format("  %-13s %9s read, %9s copied (%s) in %.1f s, %s rows/s", table, count.(read),
              count.(copied.values.sum), per_shard, seconds, count.((read / seconds).round))
end
