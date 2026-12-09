#!/bin/bash
# How well the click worker batches: what the redirects queued, what the worker
# counted, how many rows and batches (one Postgres commit each) that took, and the
# worker's CPU. Exact counter differences from before to after the run.
#
#   ./scripts/click-batching.sh                               # 3,000 reads/s for 30 s
#   CLICK_LINGER=0 ./scripts/click-batching.sh                # no wait after a partial batch
#   HOT_SHARE=90 HOT_KEYS=10 ./scripts/click-batching.sh      # 90% of clicks on 10 links
#
# Settings (environment):
#   RATE, DURATION             the load (default 3000 reads/s, 30s)
#   HOT_SHARE, HOT_KEYS        as in load/load.js
#   CLICK_LINGER, CLICK_BATCH  the worker's settings for this run (default 0.5 s, 1000)
#
# Turns the rate limiter off for the run (k6 sends everything from one IP) and runs
# on one database (DB_SHARDS=0), whose commits it counts: sharded, each batch is one
# commit per shard. Puts the default settings back at the end. Run from the
# url-shortener folder with the stack up and load/codes.json seeded.
set -euo pipefail
cd "$(dirname "$0")/.."

RATE="${RATE:-3000}" DURATION="${DURATION:-30s}"
k6pid=""

restore() {
  [[ -n "$k6pid" ]] && kill "$k6pid" 2>/dev/null
  echo "Putting things back: normal settings..."
  (unset CACHE_ENABLED READ_REPLICA_ENABLED RATE_LIMIT_ENABLED RUBY_REPLICAS CLICKS_ENABLED CLICKS_REDIS_URL QUEUE_MAXMEMORY CLICK_BATCH CLICK_LINGER EDGE_CACHE_SECONDS REDIS_TIMEOUT DB_STATEMENT_TIMEOUT DB_SHARDS
   docker compose up -d --wait >/dev/null 2>&1) || echo "  docker compose up -d --wait failed; check docker compose ps" >&2
}
trap restore EXIT
trap 'exit 130' INT TERM

echo "Settings: $RATE reads/s for $DURATION, CLICK_LINGER=${CLICK_LINGER:-0.5} CLICK_BATCH=${CLICK_BATCH:-1000}," \
     "hot share ${HOT_SHARE:-0}%${HOT_KEYS:+ to $HOT_KEYS codes}; rate limiter off; one database."
export RATE_LIMIT_ENABLED=false DB_SHARDS=0
docker compose up -d --wait ruby click-worker >/dev/null 2>&1
sleep 8 # nginx asks Docker's DNS for the app instances every 5 s; Prometheus scrapes every 5 s

# Raw counters from Prometheus, summed over the app instances.
counters() {
  python3 - <<'PY'
import json, urllib.parse, urllib.request
queries = {
    "queued": 'sum(clicks_total{result="queued"})',
    "dropped": 'sum(clicks_total{result!="queued"})',
    "events": "click_events_counted_total",
    "rows": "click_rows_written_total",
    "batches": "click_batch_seconds_count",
    "batch_seconds": "click_batch_seconds_sum",
}
out = {}
for name, query in queries.items():
    url = "http://localhost:9090/api/v1/query?" + urllib.parse.urlencode({"query": query})
    result = json.load(urllib.request.urlopen(url))["data"]["result"]
    out[name] = float(result[0]["value"][1]) if result else 0.0
print(json.dumps(out))
PY
}
worker_cpu() { docker compose exec -T click-worker cat /sys/fs/cgroup/cpu.stat | awk '/^usage_usec/ {print $2}'; }
commits() {
  docker compose exec -T db psql -U "${POSTGRES_USER:-app}" -d "${POSTGRES_DB:-shortener}" -Atc \
    "SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()"
}

before=$(counters) cpu_before=$(worker_cpu) commits_before=$(commits) started=$(date +%s)
args=(-e RATE="$RATE" -e DURATION="$DURATION")
[[ -n "${HOT_SHARE:-}" ]] && args+=(-e HOT_SHARE="$HOT_SHARE")
[[ -n "${HOT_KEYS:-}" ]] && args+=(-e HOT_KEYS="$HOT_KEYS")
k6 run -q "${args[@]}" load/load.js 2>&1 | grep -E '^(reads|errors|verdict)' &
k6pid=$!
wait "$k6pid" || true
k6pid=""
echo "events on the stream when k6 stopped: $(docker compose exec -T queue redis-cli XLEN clicks)"
sleep 11 # the worker's last batch, then two scrapes
after=$(counters) cpu_after=$(worker_cpu) commits_after=$(commits) ended=$(date +%s)

python3 - "$before" "$after" "$cpu_before" "$cpu_after" "$commits_before" "$commits_after" "$started" "$ended" <<'PY'
import json, sys
before, after = json.loads(sys.argv[1]), json.loads(sys.argv[2])
d = {k: after[k] - before[k] for k in before}
cpu = (int(sys.argv[4]) - int(sys.argv[3])) / 1e6
commits = int(sys.argv[6]) - int(sys.argv[5])
wall = int(sys.argv[8]) - int(sys.argv[7])
events, rows, batches = d["events"], max(d["rows"], 1), max(d["batches"], 1)
print()
print(f"clicks queued by redirects   {d['queued']:,.0f}   (dropped: {d['dropped']:,.0f})")
print(f"events counted by the worker {events:,.0f}")
print(f"rows upserted                {d['rows']:,.0f}   ({events / rows:.2f} events per row)")
print(f"batches                      {d['batches']:,.0f}   ({events / batches:,.1f} events per batch, "
      f"{1000 * d['batch_seconds'] / batches:.2f} ms each)")
print(f"worker CPU                   {cpu:.1f} s in {wall} s ({100 * cpu / wall:.0f}% of one core), "
      f"{1e6 * cpu / max(events, 1):.0f} us per event")
print(f"Postgres commits             {commits:,} in {wall} s, from every source "
      f"(the worker's batches, k6's link writes, background work)")
PY
