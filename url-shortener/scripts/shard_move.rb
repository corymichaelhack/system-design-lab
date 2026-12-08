# Moves links from one shard layout to another, from the first DB_SHARDS_FROM
# shards to the first DB_SHARDS (./scripts/add-shard.sh runs it, step by step):
#
#   copy   copies every link whose shard changes, with its click counts, to its new
#          shard. Deletes nothing. Counts go first, so a link that shows up on its
#          new shard has its counts there already. Run it while every app reads both
#          layouts (DB_SHARDS_FROM in the layout file) and the click worker is
#          stopped, so no count changes while it's copied.
#   clean  deletes from each old shard the links and counts that moved. Run it once
#          every app reads only the new layout.
#   check  every link and count is on the shard the layout (DB_SHARDS) names, and on
#          no other.
#
# Each reads a shard in code order, 10,000 rows a batch. copy and clean are safe to
# run again: copy skips links a shard has (ON CONFLICT DO NOTHING), and overwrites
# counts with the old shard's, which can't have changed with the worker stopped.
#
#   docker compose run --rm --no-deps -T -e DB_SHARDS=4 -e DB_SHARDS_FROM=3 \
#     -v ./apps/ruby:/app:ro -v ./scripts/shard_move.rb:/shard_move.rb:ro ruby ruby /shard_move.rb copy
require "pg"
require "/app/lib/shard_router"

BATCH = 10_000
TABLES = { # in the order copy writes them
  "click_counts" => {
    columns: %w[code clicks last_click_at],
    copy: <<~SQL
      INSERT INTO click_counts (code, clicks, last_click_at)
      SELECT * FROM unnest($1::varchar[], $2::bigint[], $3::timestamptz[])
      ON CONFLICT (code) DO UPDATE SET clicks = EXCLUDED.clicks, last_click_at = EXCLUDED.last_click_at
    SQL
  },
  "urls" => {
    columns: %w[code long_url created_at expires_at],
    copy: <<~SQL
      INSERT INTO urls (code, long_url, created_at, expires_at)
      SELECT * FROM unnest($1::varchar[], $2::text[], $3::timestamptz[], $4::timestamptz[])
      ON CONFLICT (code) DO NOTHING
    SQL
  }
}.freeze

step = ARGV.fetch(0, "")
abort "usage: shard_move.rb copy|clean|check" unless %w[copy clean check].include?(step)
config = ShardConfig.from_env(ENV) or abort "DB_SHARDS isn't set"
layout = config.layout
abort "DB_SHARDS_FROM isn't set: there's no move to #{step}" if step != "check" && !layout.moving?

conns = config.urls.transform_values { |url| PG.connect(url) }
encoder = PG::TextEncoder::Array.new
count = ->(n) { n.to_s.reverse.scan(/\d{1,3}/).join(",").reverse }
now = -> { Process.clock_gettime(Process::CLOCK_MONOTONIC) }

# Yields each batch of a table on one shard: the rows read, grouped by the shard
# the layout puts them on.
each_batch = lambda do |shard, table, columns, &block|
  last = ""
  loop do
    rows = conns.fetch(shard).exec_params(
      "SELECT #{columns.join(', ')} FROM #{table} WHERE code > $1 ORDER BY code LIMIT #{BATCH}", [last]
    ).to_a
    break if rows.empty?

    last = rows.last["code"]
    block.call(rows, rows.group_by { |row| layout.router.shard_for(row["code"]) })
  end
end

case step
when "copy", "clean"
  old_shards = layout.old_router.shards
  puts "#{step}: #{old_shards.size} shards to #{layout.router.shards.size} (#{config.router.class})"
  TABLES.each do |table, t|
    started = now.call
    read = 0
    written = 0 # rows the databases inserted, updated or deleted: 0 for links copied already
    moved = Hash.new(0) # [from, to] => rows whose shard changes
    old_shards.each do |from|
      each_batch.call(from, table, step == "copy" ? t[:columns] : %w[code]) do |rows, by_owner|
        read += rows.size
        by_owner.each do |to, part|
          next if to == from

          moved[[from, to]] += part.size
          written += if step == "copy"
                       arrays = t[:columns].map { |column| encoder.encode(part.map { _1[column] }) }
                       conns.fetch(to).exec_params(t[:copy], arrays).cmd_tuples
                     else
                       conns.fetch(from).exec_params("DELETE FROM #{table} WHERE code = ANY($1)",
                                                     [encoder.encode(part.map { _1["code"] })]).cmd_tuples
                     end
        end
      end
    end
    seconds = now.call - started
    routes = moved.sort.map { |(from, to), n| "#{from}->#{to} #{count.(n)}" }.join(", ")
    puts format("  %-13s %9s read, %9s to move, %9s %s in %.1f s%s", table, count.(read), count.(moved.values.sum),
                count.(written), step == "copy" ? "written" : "deleted", seconds, routes.empty? ? "" : " (#{routes})")
  end
when "check"
  misplaced = 0
  seen = Hash.new(0)
  conns.each_key do |shard|
    TABLES.each_key do |table|
      each_batch.call(shard, table, %w[code]) do |rows, by_owner|
        misplaced += by_owner.reject { |owner, _| owner == shard }.values.sum(&:size)
        rows.each { |row| seen[[table, row["code"]]] += 1 } if table == "urls"
      end
    end
  end
  duplicates = seen.count { |_, n| n > 1 }
  sizes = conns.map { |shard, conn| "#{shard} #{count.(conn.exec('SELECT count(*) FROM urls').getvalue(0, 0))}" }
  puts "check: #{count.(seen.size)} links (#{sizes.join(', ')}); #{count.(misplaced)} rows on the wrong shard; " \
       "#{count.(duplicates)} links on more than one shard"
  exit(misplaced.zero? && duplicates.zero? ? 0 : 1)
end
