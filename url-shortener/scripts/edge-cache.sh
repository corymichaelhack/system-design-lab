#!/bin/bash
# What the edge cache saves the apps, and what it costs in click counts. Sends the
# load through the edge (:8081), with an empty edge cache, and reports:
#   - redirects the edge answered from its cache (HIT) vs. asked the origin for
#   - redirects the apps served, and the apps' CPU
#   - clicks queued: only redirects that reached an app are counted
#
#   ./scripts/edge-cache.sh                                  # edge keeps redirects 60 s
#   EDGE_CACHE_SECONDS=0 ./scripts/edge-cache.sh             # pass-through, for comparison
#   HOT_SHARE=90 ./scripts/edge-cache.sh                     # 90% of reads to 1% of codes
#
# Settings (environment): RATE, DURATION (default 3000 reads/s, 30s), HOT_SHARE,
# HOT_KEYS (as in load/load.js), EDGE_CACHE_SECONDS (default 60).
# Turns the rate limiter off for the run (k6 sends everything from one IP) and puts
# normal settings back at the end. Run from the url-shortener folder with the stack
# up and load/codes.json seeded.
set -euo pipefail
cd "$(dirname "$0")/.."

RATE="${RATE:-3000}" DURATION="${DURATION:-30s}" EDGE_CACHE_SECONDS="${EDGE_CACHE_SECONDS:-60}"
k6pid=""

restore() {
  [[ -n "$k6pid" ]] && kill "$k6pid" 2>/dev/null
  echo "Putting things back: normal settings..."
  (unset CACHE_ENABLED READ_REPLICA_ENABLED RATE_LIMIT_ENABLED RUBY_REPLICAS CLICKS_ENABLED CLICKS_REDIS_URL QUEUE_MAXMEMORY CLICK_BATCH CLICK_LINGER EDGE_CACHE_SECONDS REDIS_TIMEOUT DB_STATEMENT_TIMEOUT
   docker compose up -d --wait >/dev/null 2>&1) || echo "  docker compose up -d --wait failed; check docker compose ps" >&2
}
trap restore EXIT
trap 'exit 130' INT TERM

echo "Settings: $RATE reads/s for $DURATION through the edge, EDGE_CACHE_SECONDS=$EDGE_CACHE_SECONDS," \
     "hot share ${HOT_SHARE:-0}%${HOT_KEYS:+ to $HOT_KEYS codes}; rate limiter off."
export RATE_LIMIT_ENABLED=false EDGE_CACHE_SECONDS
docker compose up -d --wait ruby edge >/dev/null 2>&1 # edge: RATE_LIMIT_ENABLED turns its limit off too
# Empty the edge cache: delete its files, then restart, which also clears the keys
# nginx keeps in memory (it reloads them from the files on start).
docker compose exec -T edge sh -c 'rm -rf /var/cache/nginx/edge/*'
docker compose restart edge >/dev/null 2>&1
sleep 8 # nginx asks Docker's DNS for the app instances every 5 s; Prometheus scrapes every 5 s

# Raw counters from Prometheus, summed over the app instances.
counters() {
  python3 - <<'PY'
import json, urllib.parse, urllib.request
queries = {
    "redirects": 'sum(http_requests_total{route="GET /:code"})',
    "queued": 'sum(clicks_total{result="queued"})',
    "app_cpu": 'sum(process_cpu_seconds_total{job="app"})',
}
out = {}
for name, query in queries.items():
    url = "http://localhost:9090/api/v1/query?" + urllib.parse.urlencode({"query": query})
    result = json.load(urllib.request.urlopen(url))["data"]["result"]
    out[name] = float(result[0]["value"][1]) if result else 0.0
print(json.dumps(out))
PY
}
edge_cpu() { docker compose exec -T edge cat /sys/fs/cgroup/cpu.stat | awk '/^usage_usec/ {print $2}'; }

before=$(counters) edge_before=$(edge_cpu) started=$(date +%s)
args=(-e BASE=http://localhost:8081 -e RATE="$RATE" -e DURATION="$DURATION")
[[ -n "${HOT_SHARE:-}" ]] && args+=(-e HOT_SHARE="$HOT_SHARE")
[[ -n "${HOT_KEYS:-}" ]] && args+=(-e HOT_KEYS="$HOT_KEYS")
k6 run -q "${args[@]}" load/load.js 2>&1 | grep -E '^(reads|errors|verdict)' &
k6pid=$!
wait "$k6pid" || true
k6pid=""
ended=$(date +%s)
sleep 11 # the click worker's last batch, then two scrapes
after=$(counters) edge_after=$(edge_cpu)

# The edge's own log: each redirect and whether its cache answered it.
edge_counts=$(docker compose logs --no-log-prefix --since "$started" --until "$((ended + 1))" edge 2>/dev/null |
  python3 -c '
import collections, re, sys
seen = collections.Counter(m.group(1) for line in sys.stdin
                           if (m := re.search(r"\"GET /\w+ HTTP/[\d.]+\" 302 cache=(\S+)", line)))
print(" ".join(f"{k}={v}" for k, v in seen.items()))')

python3 - "$before" "$after" "$edge_before" "$edge_after" "$edge_counts" <<'PY'
import json, sys
before, after = json.loads(sys.argv[1]), json.loads(sys.argv[2])
d = {k: after[k] - before[k] for k in before}
edge_cpu = (int(sys.argv[4]) - int(sys.argv[3])) / 1e6
counts = dict(kv.split("=") for kv in sys.argv[5].split()) if sys.argv[5].strip() else {}
counts = {k: int(v) for k, v in counts.items()}
total = sum(counts.values())
hits = counts.get("HIT", 0)
to_origin = total - hits
print()
print(f"redirects through the edge   {total:,}")
print(f"  answered from its cache    {hits:,} ({100 * hits / max(total, 1):.1f}%)")
print(f"  passed to the origin       {to_origin:,}  ({', '.join(f'{k} {v:,}' for k, v in sorted(counts.items()) if k != 'HIT') or 'none'})")
print(f"redirects the apps served    {d['redirects']:,.0f}")
print(f"apps' CPU                    {d['app_cpu']:.1f} s ({1e6 * d['app_cpu'] / max(total, 1):.0f} us per redirect through the edge)")
print(f"edge's CPU                   {edge_cpu:.1f} s ({1e6 * edge_cpu / max(total, 1):.0f} us per redirect)")
print(f"clicks queued                {d['queued']:,.0f}")
print(f"clicks never counted         {total - d['queued']:,.0f} ({100 * (total - d['queued']) / max(total, 1):.1f}% of redirects)")
PY
