#!/usr/bin/env bash
# How many single-row inserts one Postgres takes by itself: no app, no load
# balancer. pgbench (Postgres's benchmark tool) sends INSERTs like the app's: a
# random 7-character code, ON CONFLICT DO NOTHING. They go to a scratch table on
# shard-3, the spare shard. The script drops the table at the end.
#
# Each insert is its own transaction, so each commit waits for the disk to flush.
# The script measures that flush too, with pg_test_fsync (a Postgres tool that
# times disk flushes), because it decides the result.
#
#   ./scripts/insert-ceiling.sh              # 1, 4, 16 and 32 connections, 15 s each
#   SECONDS_EACH=5 ./scripts/insert-ceiling.sh 8 64
#
# Run from the url-shortener folder with the stack up. It refuses to run while
# the shard layout file names a shard move or a fourth shard: then shard-3 holds
# real links and takes real traffic.
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1

node=shard-3
table=insert_ceiling
seconds=${SECONDS_EACH:-15}
clients=("$@")
[[ ${#clients[@]} -gt 0 ]] || clients=(1 4 16 32)

if [[ -s runtime/shard-layout ]]; then
  echo "runtime/shard-layout has lines, so $node can be in use:" >&2
  cat runtime/shard-layout >&2
  exit 1
fi

sql() { docker compose exec -T -e PGOPTIONS="-c client_min_messages=warning" "$node" \
        psql -U app -d shortener -qAtc "$1" < /dev/null; }
cleanup() {
  sql "DROP TABLE IF EXISTS $table" || echo "couldn't drop $table on $node; drop it by hand" >&2
  docker compose exec -T "$node" rm -f /tmp/insert-ceiling.sql < /dev/null || true
}
trap cleanup EXIT

sql "DROP TABLE IF EXISTS $table; CREATE TABLE $table (LIKE urls INCLUDING ALL)"
docker compose exec -T "$node" sh -c 'cat > /tmp/insert-ceiling.sql' <<EOF
\set n random(1, 1000000000)
INSERT INTO $table (code, long_url) VALUES (substr(md5(random()::text), 1, 7), 'https://example.com/some/long/path/' || :n) ON CONFLICT (code) DO NOTHING;
EOF

echo "Single-row inserts on $node, $seconds s per run (synchronous_commit=$(sql 'SHOW synchronous_commit')):"
printf '%12s %14s %14s\n' connections inserts/s "ms each"
for c in "${clients[@]}"; do
  out=$(docker compose exec -T "$node" pgbench -n -U app -c "$c" -j "$((c < 4 ? c : 4))" -T "$seconds" \
        -f /tmp/insert-ceiling.sql shortener < /dev/null 2>&1)
  tps=$(sed -nE 's/^tps = ([0-9.]+).*/\1/p' <<< "$out")
  latency=$(sed -nE 's/^latency average = ([0-9.]+) ms/\1/p' <<< "$out")
  printf '%12s %14.0f %14s\n' "$c" "$tps" "$latency"
done

# One 8 kB write and a flush, as a commit does. pg_test_fsync deletes its file at
# the end. A file of its own per run: docker exec doesn't stop a process whose
# client went away, and a pg_test_fsync left running deletes a shared file.
echo "The disk's flush (pg_test_fsync, one 8 kB write, the fdatasync line):"
out=$(docker compose exec -T "$node" sh -c 'cd /var/lib/postgresql/data && pg_test_fsync -s 2 -f "insert-ceiling.$$"' \
      < /dev/null 2>&1)
grep -m1 -E '^ +fdatasync ' <<< "$out" | sed 's/^ */  /'
