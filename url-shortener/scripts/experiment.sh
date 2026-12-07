#!/usr/bin/env bash
# Break-it experiments, one command each. Applies the settings, resets state, warms
# the cache, runs the load test, breaks one thing on schedule and puts it back, then
# prints what users saw and what happened inside. The fault is also marked on the
# Grafana dashboard, so you can watch it there. Normal settings and every stopped
# service come back at the end, even after Ctrl-C.
#
#   ./scripts/experiment.sh list                      # what each experiment asks
#   ./scripts/experiment.sh stop-redis                # what happens when Redis dies?
#   CACHE_ENABLED=false ./scripts/experiment.sh none  # what does Redis buy us? (compare with plain `none`)
#   RATE=3000 FAULT_AT=20 FAULT_FOR=10 ./scripts/experiment.sh stop-primary
#
# Settings (environment):
#   RATE       reads/s (default 2000; writes are 1 per 100 reads)
#   DURATION   seconds of load (default 90)
#   FAULT_AT   seconds into the load when the fault starts (default 30)
#   FAULT_FOR  seconds until it's undone, if it can be (default 30)
#   STEP       seconds per timeline row (default 5)
#   HOT_SHARE  percent of reads that go to the HOT_KEYS hottest codes (default 0:
#              every code equally likely); HOT_KEYS defaults to 1% of the codes
#   CACHE_MAXMEMORY  Redis's memory limit (default 256mb, room for every code);
#              3mb holds about 8,700 of the 100,000 codes
#   App switches, passed to Compose: CACHE_ENABLED, READ_REPLICA_ENABLED,
#   RATE_LIMIT_ENABLED, DB_POOL, PUMA_THREADS, RUBY_REPLICAS. RATE_LIMIT_ENABLED
#   defaults to false (k6 sends everything from one IP) except for write-flood.
#   RUBY_SRC   build the app from another folder, e.g. an old commit:
#              git worktree add ../old 483718d
#              RUBY_SRC=../old/url-shortener/apps/ruby ./scripts/experiment.sh stop-redis
#
# Results: load/results/experiments/<time>-<name>/ (settings, events, k6, timeline).
# Run from the url-shortener folder with the stack up and load/codes.json seeded.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

name="${1:-}"
RATE="${RATE:-2000}" DURATION="${DURATION:-90}" FAULT_AT="${FAULT_AT:-30}"
FAULT_FOR="${FAULT_FOR:-30}" STEP="${STEP:-5}"

about() {
  case "$1" in
    none)            echo "No fault: a reference run. Compare settings, e.g. CACHE_ENABLED=false (what does Redis buy us?)" ;;
    stop-redis)      echo "Stop Redis for $FAULT_FOR s. Does the app fall back to Postgres, and what does that cost?" ;;
    flush-redis)     echo "Empty the cache at $FAULT_AT s. How long until it's warm again, and does p99 move?" ;;
    restart-primary) echo "Restart the Postgres primary. Do writes recover without restarting the apps?" ;;
    stop-primary)    echo "Stop the primary for $FAULT_FOR s. Writes get 503; do reads carry on?" ;;
    stop-replica)    echo "Stop the replica for $FAULT_FOR s, cache off so reads need it. Do reads move to the primary?" ;;
    kill-app)        echo "Kill one app instance; start it again after $FAULT_FOR s. How many requests fail, for how long?" ;;
    write-flood)     echo "One client floods POST /shorten (load/abuse.js) with the rate limiter on. Do readers notice?" ;;
    expire-hot)      echo "One code gets ${HOT_SHARE:-50}% of reads; expire it every 100 ms for $FAULT_FOR s. How many queries does each expiry cost?" ;;
    *) return 1 ;;
  esac
}
experiments=(none stop-redis flush-redis restart-primary stop-primary stop-replica kill-app write-flood
             expire-hot)

if [[ "$name" == list || -z "$name" ]] || ! about "$name" >/dev/null; then
  [[ "$name" == list || -z "$name" ]] || echo "Unknown experiment: $name" >&2
  echo "Usage: ./scripts/experiment.sh <experiment>    (settings: see the top of this file)"
  for e in "${experiments[@]}"; do printf '  %-16s %s\n' "$e" "$(about "$e")"; done
  [[ "$name" == list || -z "$name" ]]; exit
fi

# Settings an experiment needs unless you say otherwise.
export RATE_LIMIT_ENABLED="${RATE_LIMIT_ENABLED:-$([[ $name == write-flood ]] && echo true || echo false)}"
[[ $name == stop-replica ]] && export CACHE_ENABLED="${CACHE_ENABLED:-false}"
[[ $name == expire-hot ]] && HOT_SHARE="${HOT_SHARE:-50}" HOT_KEYS="${HOT_KEYS:-1}"
hot=() # k6 options for hot keys, only when asked for
[[ -n "${HOT_SHARE:-}" ]] && hot+=(-e "HOT_SHARE=$HOT_SHARE")
[[ -n "${HOT_KEYS:-}" ]] && hot+=(-e "HOT_KEYS=$HOT_KEYS")
export CACHE_ENABLED READ_REPLICA_ENABLED DB_POOL PUMA_THREADS RUBY_REPLICAS RUBY_SRC CACHE_MAXMEMORY 2>/dev/null
build=() # rebuild the app image only when it comes from another folder
if [[ -n "${RUBY_SRC:-}" ]]; then
  [[ -f "$RUBY_SRC/Dockerfile" ]] || { echo "RUBY_SRC=$RUBY_SRC has no Dockerfile" >&2; exit 1; }
  RUBY_SRC="$(cd "$RUBY_SRC" && pwd)"
  build=(--build)
fi

now_ms() { python3 -c 'import time; print(int(time.time() * 1000))'; }
dir="load/results/experiments/$(date +%Y%m%d-%H%M%S)-$name"
mkdir -p "$dir"
: > "$dir/events.txt"

event() { # event <label>: record it for the timeline and mark it on the dashboard
  echo "$(date +%s) $1" >> "$dir/events.txt"
  echo "  $(date +%T)  $1"
  curl -s -o /dev/null -X POST localhost:3000/api/annotations -H 'Content-Type: application/json' \
    -d "{\"time\": $(now_ms), \"tags\": [\"experiment\", \"$name\"], \"text\": \"$name: $1\"}" >/dev/null
}
region() { # region <start_ms> <label>: shade the fault's whole span on the dashboard
  curl -s -o /dev/null -X POST localhost:3000/api/annotations -H 'Content-Type: application/json' \
    -d "{\"time\": $1, \"timeEnd\": $(now_ms), \"tags\": [\"experiment\", \"$name\"], \"text\": \"$name: $2\"}" >/dev/null
}

victim="" # kill-app: the instance that gets killed
expirer="" # expire-hot: the loop that deletes the hot key
fault() {
  case "$name" in
    expire-hot)      expire_hot & expirer=$! ;;
    stop-redis)      docker compose stop cache ;;
    flush-redis)     docker compose exec -T cache redis-cli FLUSHALL ;;
    restart-primary) docker compose restart --no-deps db ;;
    stop-primary)    docker compose stop db ;;
    stop-replica)    docker compose stop db-replica ;;
    kill-app)        docker kill "$victim" ;;
  esac >/dev/null 2>&1
}
cached_keys() { docker compose exec -T cache redis-cli DBSIZE 2>/dev/null | tr -d '\r'; }
# Delete the hottest code's key every 100 ms, as if its TTL ran out, and count
# how many deletes found it there (each is one expiry the app had to refill).
expire_hot() {
  local key
  key="url:$(python3 -c 'import json; print(json.load(open("load/codes.json"))[0])')"
  docker compose exec -T cache sh -c "n=0; i=0
    while [ \$i -lt $((FAULT_FOR * 10)) ]; do
      n=\$((n + \$(redis-cli DEL $key))); i=\$((i + 1)); sleep 0.1
    done; echo \$n" > "$dir/expiries.txt"
}
recover() { # returns 1 if this experiment has nothing to undo
  case "$name" in
    expire-hot)   wait "$expirer" ;;
    stop-redis)   docker compose start cache ;;
    stop-primary) docker compose start db ;;
    stop-replica) docker compose start db-replica ;;
    kill-app)     docker start "$victim" ;;
    *) return 1 ;;
  esac >/dev/null 2>&1
}

k6pid=""
restore() {
  [[ -n "$k6pid" ]] && kill "$k6pid" 2>/dev/null
  [[ -n "$expirer" ]] && kill "$expirer" 2>/dev/null
  echo "Putting things back: normal settings, every service running..."
  (unset CACHE_ENABLED READ_REPLICA_ENABLED RATE_LIMIT_ENABLED DB_POOL PUMA_THREADS RUBY_REPLICAS RUBY_SRC CACHE_MAXMEMORY \
          CLICKS_ENABLED CLICKS_REDIS_URL QUEUE_MAXMEMORY CLICK_BATCH CLICK_LINGER
   docker compose up -d --wait ${build[@]+"${build[@]}"} >/dev/null 2>&1) || echo "  docker compose up -d --wait failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}

echo "Experiment: $name. $(about "$name")"
{
  echo "experiment $name"
  echo "RATE=$RATE DURATION=$DURATION FAULT_AT=$FAULT_AT FAULT_FOR=$FAULT_FOR"
  echo "CACHE_ENABLED=${CACHE_ENABLED:-default} READ_REPLICA_ENABLED=${READ_REPLICA_ENABLED:-default}" \
       "RATE_LIMIT_ENABLED=$RATE_LIMIT_ENABLED DB_POOL=${DB_POOL:-default} RUBY_REPLICAS=${RUBY_REPLICAS:-default}"
  if [[ -n "${HOT_KEYS:-}" ]]; then echo "reads: ${HOT_SHARE:-0}% to the $HOT_KEYS hottest codes"
  elif [[ -n "${HOT_SHARE:-}" ]]; then echo "reads: $HOT_SHARE% to the hottest 1% of codes"
  else echo "reads: every code equally likely"; fi
  echo "cache memory: ${CACHE_MAXMEMORY:-256mb (default)}"
  echo "app code: ${RUBY_SRC:-apps/ruby (this checkout)}"
} | tee "$dir/settings.txt" | tail -5 | sed 's/^/  /'

# Apply the settings. Compose recreates the apps only if a setting changed, and
# starts anything a previous run left stopped.
before="$(docker compose ps -q ruby | sort)"
trap restore EXIT
trap 'exit 130' INT TERM
docker compose up -d --wait ${build[@]+"${build[@]}"} >/dev/null 2>&1 || { echo "The stack didn't come up healthy." >&2; exit 1; }
[[ "$(docker compose ps -q ruby | sort)" != "$before" ]] && sleep 6

echo "Resetting: empty the cache, then warm every code once (load/warm.js)..."
docker compose exec -T cache redis-cli FLUSHALL >/dev/null
k6 run -q load/warm.js 2>/dev/null | sed 's/^/  /'
echo "  the cache holds $(cached_keys) keys" | tee -a "$dir/settings.txt"
sleep 5 # let the warm-up's queues drain
docker compose exec -T cache sh -c "redis-cli --scan --pattern 'ratelimit:*' | xargs -r redis-cli DEL" >/dev/null

script=load/load.js
[[ $name == write-flood ]] && script=load/abuse.js
start=$(date +%s)
event "load starts: $RATE reads/s for ${DURATION}s"
k6 run -e RATE="$RATE" -e DURATION="${DURATION}s" ${hot[@]+"${hot[@]}"} "$script" > "$dir/k6.txt" 2>&1 &
k6pid=$!

if [[ $name != none && $name != write-flood ]]; then
  sleep "$FAULT_AT"
  [[ $name == kill-app ]] && victim="$(docker compose ps --format '{{.Name}}' ruby | sort | sed -n 2p)"
  fault_ms=$(now_ms)
  fault
  event "FAULT: $(about "$name" | cut -d. -f1)${victim:+ ($victim)}"
  sleep "$FAULT_FOR"
  if recover; then
    event "recovered"
    region "$fault_ms" "fault window"
  fi
fi

wait "$k6pid"
k6_status=$?
k6pid=""
end=$(date +%s)
event "load ends (k6 exit $k6_status)"
sleep 5 # one more Prometheus scrape

docker compose logs -t --no-log-prefix --since "$start" --until "$((end + 1))" lb 2>/dev/null |
  python3 scripts/timeline.py "$start" "$end" "$STEP" "$dir/events.txt" > "$dir/timeline.txt"

echo
sed -n '/^target/,/^verdict/p' "$dir/k6.txt"
echo
cat "$dir/timeline.txt"
echo "The cache held $(cached_keys) keys at the end."
if [[ -s "$dir/expiries.txt" ]]; then
  echo "The hot key expired $(cat "$dir/expiries.txt") times; compare with the misses column, which is"
  echo "nearly all that key: every other code stays cached for the whole run."
fi
echo
echo "Grafana, this window: http://localhost:3000/d/url-shortener/?from=$(( (start - 30) * 1000 ))&to=$(( (end + 30) * 1000 ))"
echo "Saved in $dir/"
