#!/usr/bin/env bash
# Failover experiments on db and db-replica, the primary and its standby that hold
# the links when DB_SHARDS=0. What clients see while the primary changes.
#
#   ./scripts/failover.sh switchover
#     A planned switchover under load, there and back: scripts/switchover.sh makes
#     db-replica the primary 10 s in, and db again 20 s later. For each: how long
#     writes were down, how many failed, and whether reads or clicks suffered.
#
#   ./scripts/failover.sh kill
#     The primary dies 10 s in (docker kill). scripts/watcher.sh notices, fences it
#     and promotes the standby. What the watcher did and when, what clients saw;
#     then the old primary starts again and rejoins as the standby (pg_rewind).
#
#   ./scripts/failover.sh pause
#     The primary hangs 10 s in, for PAUSE seconds (docker pause: the processes
#     freeze, but their connections stay open). Longer than the watcher's MISSES
#     checks, and the watcher fails over and kills it; shorter, and it waits.
#
# Load: RATE requests/s from load/load.js (reads, and 1 write per 100) with the
# cache off, so every read reaches Postgres and every redirect is a click; and
# WRITE_RATE writes/s from load/writes.js; for DURATION seconds. The apps run on
# DB_SHARDS=0 and go back to the default settings at the end, with db the primary.
# The watcher's settings (MISSES, INTERVAL, TIMEOUT) pass through.
#
#   RATE=1000 WRITE_RATE=300 ./scripts/failover.sh switchover
#   PAUSE=2 ./scripts/failover.sh pause
#   MISSES=1 PAUSE=2 ./scripts/failover.sh pause
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

RATE=${RATE:-500} WRITE_RATE=${WRITE_RATE:-200} DURATION=${DURATION:-45} PAUSE=${PAUSE:-10}
mode=${1:-}
case $mode in
  switchover | kill | pause) ;;
  *) echo "usage: $0 switchover|kill|pause" >&2; exit 2 ;;
esac

dir=load/results/failover/$(date +%Y%m%d-%H%M%S)
mkdir -p "$dir"
log() { echo "  $(date +%H:%M:%S)  $*" | tee -a "$dir/$mode.timeline.txt"; }
utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
sql() { docker compose exec -T "$1" psql -U app -d shortener -Atqc "$2" < /dev/null; }
primary() { local p; p=$(cat runtime/primary 2>/dev/null); echo "${p:-db}"; }
other() { case $1 in db) echo db-replica ;; db-replica) echo db ;; esac; }
redis() { docker compose exec -T queue redis-cli "$@" < /dev/null; }
clicks_made() { # clicks_total by result (queued, unavailable, refused), summed over the app instances
  local id
  for id in $(docker compose ps -q ruby); do
    docker exec "$id" ruby -rnet/http -e 'puts Net::HTTP.get(URI("http://localhost:8000/metrics"))'
  done | awk -F'[{}"]' '$1 == "clicks_total" { n[$3] += $NF }
    END { printf "%d %d %d", n["queued"], n["unavailable"], n["refused"] }'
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

# The watcher, for kill and pause. Its lines start with the local time to the ms.
watcher=''
start_watcher() {
  ./scripts/watcher.sh > "$dir/$mode.watcher.txt" 2>&1 &
  watcher=$!
}
stop_watcher() {
  [[ -n $watcher ]] || return 0
  kill "$watcher" 2>/dev/null
  wait "$watcher" 2>/dev/null
  watcher=''
}
clock() { # seconds since midnight, local time, to the ms: the watcher's clock
  perl -MTime::HiRes=time -e '$n = time; @t = localtime int $n; printf "%.3f", $t[2] * 3600 + $t[1] * 60 + $t[0] + $n - int $n'
}
# The watcher's lines from FROM (a clock value) on, each with the seconds since.
watcher_since() {
  awk -v from="$1" '{ split($1, p, ":"); s = p[1] * 3600 + p[2] * 60 + p[3] }
    s >= from { sub(/^ *[^ ]+ +/, ""); printf "%+7.2f s  %s\n", s - from, $0 }' "$dir/$mode.watcher.txt"
}
# Waits until the watcher has promoted a node since FROM, for at most SECONDS;
# prints the seconds from FROM to the promotion.
promoted_after() {
  local _ at
  for _ in $(seq $(($2 * 4))); do
    at=$(watcher_since "$1" | awk '/ promoted / {print $1; exit}')
    [[ -n $at ]] && { echo "${at#+}"; return 0; }
    sleep 0.25
  done
  return 1
}

# Starts NODE (stopped or killed) and waits until it streams from the primary: its
# start script makes it a standby, with pg_rewind if it was a primary.
rejoin() {
  local node=$1 since t state='' _
  since=$(utc) t=$(now)
  docker compose up -d --no-deps "$node" 2>/dev/null
  for _ in $(seq 240); do
    state=$(sql "$(primary)" "SELECT state FROM pg_stat_replication WHERE application_name = '$node'" 2>/dev/null)
    [[ $state == streaming ]] && break
    sleep 0.25
  done
  log "$node: ${state:-not streaming} $(perl -e 'printf "%.2f s", $ARGV[1] - $ARGV[0]' "$t" "$(now)") after it started"
  docker compose logs --no-log-prefix --since "$since" "$node" 2>/dev/null |
    grep -E "^node |pg_rewind: (servers diverged|rewinding from|no rewind|Done|error)" |
    sed 's/^/              /' | tee -a "$dir/$mode.timeline.txt"
}

restore() {
  echo "Putting things back: db the primary, the default settings..."
  stop_watcher
  local n id
  for n in db db-replica; do # a paused node, or one the watcher killed
    id=$(docker compose ps -a -q "$n")
    [[ -n $id && $(docker inspect -f '{{.State.Paused}}' "$id") == true ]] && docker unpause "$id" >/dev/null
    [[ $(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null) == true ]] || rejoin "$n" >/dev/null
  done
  ./scripts/switchover.sh db >/dev/null || echo "  couldn't make db the primary; see ./scripts/switchover.sh db" >&2
  (unset DB_SHARDS CACHE_ENABLED RATE_LIMIT_ENABLED
   docker compose up -d --wait ruby click-worker >/dev/null 2>&1) || echo "  docker compose up failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}

if [[ $(primary) != db ]]; then
  echo "runtime/primary names $(primary); run ./scripts/switchover.sh db first" >&2
  exit 1
fi
if [[ -f runtime/watcher.pid ]] && kill -0 "$(cat runtime/watcher.pid)" 2>/dev/null; then
  echo "scripts/watcher.sh is running (pid $(cat runtime/watcher.pid)); stop it first" >&2
  exit 1
fi
trap restore EXIT
trap 'exit 130' INT TERM

DB_SHARDS=0 CACHE_ENABLED=false RATE_LIMIT_ENABLED=false \
  docker compose up -d --wait ruby click-worker >/dev/null 2>&1 || { echo "  the apps didn't come up" >&2; exit 1; }
sleep 6
echo "$RATE reads/s (cache off) and $((RATE / 100 + WRITE_RATE)) writes/s for ${DURATION}s. Results in $dir/"

[[ $mode == switchover ]] || start_watcher
started=$(utc)
read -r queued_before unavailable_before refused_before <<< "$(clicks_made)"
counted_before=$(counted_clicks)
k6 run -q -e RATE="$RATE" -e DURATION="${DURATION}s" load/load.js > "$dir/$mode.load.txt" 2>/dev/null &
reads=$!
k6 run -q -e WRITE_RATE="$WRITE_RATE" -e DURATION="${DURATION}s" load/writes.js 2>/dev/null |
  grep '^{' > "$dir/$mode.writes.json" &
writes=$!
log "load started"

switch() { # $1: the node to make the primary, $2: seconds to wait first
  local from
  sleep "$2"
  from=$(utc)
  ./scripts/switchover.sh "$1" | tee -a "$dir/$mode.switchover.txt" | sed 's/^  /      /'
  sleep 3 # requests still waiting on a connection finish
  log "$(seen "$from" "$(utc)" | tee "$dir/$mode.to-$1.txt")"
}

# What the watcher did from FROM (a clock value) on, and what clients saw from
# FROM_UTC: until 3 s after the promotion, or after WAIT seconds with none.
report() {
  local from=$1 from_utc=$2 took
  if took=$(promoted_after "$from" "$3"); then
    sleep 3 # requests still waiting on a connection finish
    log "no primary for $took s; the watcher, in seconds since then:"
  else
    log "no promotion; the watcher, in seconds since then:"
  fi
  watcher_since "$from" | sed 's/^/              /' | tee -a "$dir/$mode.timeline.txt"
  log "$(seen "$from_utc" "$(utc)" | tee "$dir/$mode.seen.txt")"
  [[ -n $took ]]
}

case $mode in
  switchover)
    switch db-replica 10
    switch db 10
    ;;
  kill)
    sleep 10
    old=$(primary) from_utc=$(utc) from=$(clock)
    docker kill "$(docker compose ps -q "$old")" > /dev/null
    log "killed $old"
    report "$from" "$from_utc" 30 && { sleep 5; rejoin "$old"; }
    ;;
  pause)
    sleep 10
    old=$(primary) from_utc=$(utc) from=$(clock)
    id=$(docker compose ps -q "$old")
    docker pause "$id" > /dev/null
    log "paused $old for ${PAUSE}s"
    sleep "$PAUSE"
    if [[ $(docker inspect -f '{{.State.Paused}}' "$id" 2>/dev/null) == true ]]; then
      docker unpause "$id" > /dev/null
      log "unpaused $old"
    else
      log "$old was killed by the watcher"
    fi
    report "$from" "$from_utc" 3 && { sleep 5; rejoin "$old"; }
    ;;
esac
wait "$reads" "$writes"
log "load done: $(grep '^errors' "$dir/$mode.load.txt" | tr -s ' '); writes.js: $(cat "$dir/$mode.writes.json")"

for _ in $(seq 60); do # the worker catches up on the clicks that waited
  [[ $(redis XLEN clicks) == 0 ]] && break
  sleep 1
done
read -r queued unavailable refused <<< "$(clicks_made)"
counted=$(($(counted_clicks) - counted_before))
log "clicks: $((queued - queued_before)) queued ($((unavailable - unavailable_before)) unavailable, $((refused - refused_before)) refused), $counted counted"
# The restore recreates the apps, and their logs go with them.
docker compose logs --no-log-prefix --since "$started" click-worker > "$dir/$mode.click-worker.log" 2>&1
docker compose logs --timestamps --since "$started" ruby 2>&1 | grep -v '" [0-9]\{3\} ' > "$dir/$mode.ruby.log"
