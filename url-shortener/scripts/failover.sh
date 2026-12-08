#!/usr/bin/env bash
# Failover experiments on db and db-replica, the primary and its standby that hold
# the links when DB_SHARDS=0. What clients see while the primary changes.
#
#   ./scripts/failover.sh switchover
#     A planned switchover under load, there and back: scripts/switchover.sh makes
#     db-replica the primary 10 s in, and db again 20 s later. For each: how long
#     writes were down, how many failed, and whether reads or clicks suffered.
#
# Load: RATE requests/s from load/load.js (reads, and 1 write per 100) with the
# cache off, so every read reaches Postgres and every redirect is a click; and
# WRITE_RATE writes/s from load/writes.js; for DURATION seconds. The apps run on
# DB_SHARDS=0 and go back to the default settings at the end, with db the primary.
#
#   RATE=1000 WRITE_RATE=300 ./scripts/failover.sh switchover
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

RATE=${RATE:-500} WRITE_RATE=${WRITE_RATE:-200} DURATION=${DURATION:-45}
mode=${1:-}
case $mode in
  switchover) ;;
  *) echo "usage: $0 switchover" >&2; exit 2 ;;
esac

dir=load/results/failover/$(date +%Y%m%d-%H%M%S)
mkdir -p "$dir"
log() { echo "  $(date +%H:%M:%S)  $*" | tee -a "$dir/$mode.timeline.txt"; }
utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }
sql() { docker compose exec -T "$1" psql -U app -d shortener -Atqc "$2" < /dev/null; }
primary() { local p; p=$(cat runtime/primary 2>/dev/null); echo "${p:-db}"; }
redis() { docker compose exec -T queue redis-cli "$@" < /dev/null; }
queued_clicks() { # clicks_total{result="queued"}, summed over the app instances
  local id total=0 n
  for id in $(docker compose ps -q ruby); do
    n=$(docker exec "$id" ruby -rnet/http -e 'puts Net::HTTP.get(URI("http://localhost:8000/metrics"))' |
      awk '$1 == "clicks_total{result=\"queued\"}" {printf "%d", $NF}')
    total=$((total + ${n:-0}))
  done
  echo "$total"
}
counted_clicks() { sql "$(primary)" "SELECT coalesce(sum(clicks), 0) FROM click_counts"; }

# What clients saw between two times (UTC), from the load balancer's log, which
# Docker timestamps to the microsecond. Writes are down from the last write that
# succeeded before the switch to the first one after it: the longest gap between
# two 201s (normally a few ms at these rates). A request can also hang longer than
# that: a connection attempt to a node that just went away waits for the apps'
# connect_timeout (2 s), so "over 1 s" counts those.
seen() {
  docker compose logs lb --no-log-prefix --timestamps --since "$1" --until "$2" 2>/dev/null | awk '
    function secs(ts, p) { split(substr(ts, 12, 18), p, ":"); return p[1] * 3600 + p[2] * 60 + p[3] }
    $4 == "/healthz" { next }
    { split($0, a, "total="); ms = a[2] * 1000; if (ms > max) max = ms; if (ms >= 1000) slow++ }
    $3 == "\"POST" && $4 == "/shorten" {
      t = secs($1)
      if ($6 == 201) { if (last && t - last > gap) gap = t - last; last = t; ok++ }
      else { failed++; why[$6]++ }
    }
    $3 == "\"GET" { reads++; if ($6 >= 500) bad++ }
    END {
      for (s in why) codes = codes sprintf(" %dx%s", why[s], s)
      printf "writes down %d ms: %d ok, %d failed%s; reads %d, %d failed; slowest %d ms, %d over 1 s\n",
        gap * 1000, ok, failed, (codes ? " (" substr(codes, 2) ")" : ""), reads, bad, max, slow
    }'
}

restore() {
  echo "Putting things back: db the primary, the default settings..."
  ./scripts/switchover.sh db >/dev/null || echo "  couldn't make db the primary; see ./scripts/switchover.sh db" >&2
  (unset DB_SHARDS CACHE_ENABLED RATE_LIMIT_ENABLED
   docker compose up -d --wait ruby click-worker >/dev/null 2>&1) || echo "  docker compose up failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}

if [[ $(primary) != db ]]; then
  echo "runtime/primary names $(primary); run ./scripts/switchover.sh db first" >&2
  exit 1
fi
trap restore EXIT
trap 'exit 130' INT TERM

DB_SHARDS=0 CACHE_ENABLED=false RATE_LIMIT_ENABLED=false \
  docker compose up -d --wait ruby click-worker >/dev/null 2>&1 || { echo "  the apps didn't come up" >&2; exit 1; }
sleep 6
echo "$RATE reads/s (cache off) and $((RATE / 100 + WRITE_RATE)) writes/s for ${DURATION}s. Results in $dir/"

queued_before=$(queued_clicks) counted_before=$(counted_clicks)
k6 run -q -e RATE="$RATE" -e DURATION="${DURATION}s" load/load.js > "$dir/$mode.load.txt" 2>/dev/null &
k6 run -q -e WRITE_RATE="$WRITE_RATE" -e DURATION="${DURATION}s" load/writes.js 2>/dev/null |
  grep '^{' > "$dir/$mode.writes.json" &
log "load started"

switch() { # $1: the node to make the primary
  local from
  sleep "$2"
  from=$(utc)
  ./scripts/switchover.sh "$1" | tee -a "$dir/$mode.switchover.txt" | sed 's/^  /      /'
  sleep 3 # requests still waiting on a connection finish
  log "$(seen "$from" "$(utc)" | tee "$dir/$mode.to-$1.txt")"
}
switch db-replica 10
switch db 10
wait
log "load done: $(grep '^errors' "$dir/$mode.load.txt" | tr -s ' '); writes.js: $(cat "$dir/$mode.writes.json")"

for _ in $(seq 60); do # the worker catches up on the clicks that waited
  [[ $(redis XLEN clicks) == 0 ]] && break
  sleep 1
done
queued=$(($(queued_clicks) - queued_before)) counted=$(($(counted_clicks) - counted_before))
log "clicks: $queued queued, $counted counted"
