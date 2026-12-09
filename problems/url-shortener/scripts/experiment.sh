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
#   REDIS_TIMEOUT=0.5 ./scripts/experiment.sh slow-redis  # the old timeout (compare with the default)
#
# Settings (environment):
#   RATE       reads/s (default 2000; writes are 1 per 100 reads)
#   DURATION   seconds of load (default 90)
#   BASE       where k6 sends the load (default http://localhost:8080, the origin's
#              load balancer); http://localhost:8081 goes through the edge
#   ABUSE_RATE write-flood only: the flood's writes/s (default 1000)
#   FAULT_AT   seconds into the load when the fault starts (default 30)
#   FAULT_FOR  seconds until it's undone, if it can be (default 30)
#   STEP       seconds per timeline row (default 5)
#   HOT_SHARE  percent of reads that go to the HOT_KEYS hottest codes (default 0:
#              every code equally likely); HOT_KEYS defaults to 1% of the codes
#   CACHE_MAXMEMORY  Redis's memory limit (default 256mb, room for every code);
#              3mb holds about 8,700 of the 100,000 codes
#   CLICKS_REDIS_URL  redis://cache:6379 puts the click queue on the cache's Redis
#              (the one-Redis setup); crash-queue then kills that one
#   App switches, passed to Compose: CACHE_ENABLED, READ_REPLICA_ENABLED,
#   RATE_LIMIT_ENABLED, DB_POOL, PUMA_THREADS, RUBY_REPLICAS, REDIS_TIMEOUT,
#   DB_STATEMENT_TIMEOUT, DB_SHARDS. RATE_LIMIT_ENABLED defaults to false (k6 sends
#   everything from one IP) except for write-flood. The experiments on the Postgres
#   primary and its replica (restart-primary, stop-primary, stop-replica,
#   lock-writes, failover) run on one database, DB_SHARDS=0; stop-shard needs
#   shards. They act on the node that runtime/primary names (db when it's
#   missing) and on the other, its standby. If the primary changed during the run
#   (failover), the restore switches back (scripts/switchover.sh).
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
FAULT_FOR="${FAULT_FOR:-30}" STEP="${STEP:-5}" BASE="${BASE:-http://localhost:8080}"
ABUSE_RATE="${ABUSE_RATE:-1000}"

# The Redis that holds the click stream: the queue, or the cache in the one-Redis setup.
clicks_service() { [[ "${CLICKS_REDIS_URL:-}" == *//cache:* ]] && echo cache || echo queue; }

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
    kill-worker)     echo "Kill the click worker; start it again after $FAULT_FOR s. Do redirects notice? How far do the counts fall behind, and how fast do they catch up?" ;;
    crash-mid-batch) echo "Crash the click worker after it commits a batch, before it acknowledges it. Is that batch counted twice? (Not since click_progress.)" ;;
    crash-queue)     echo "Kill the Redis that holds the clicks ($(clicks_service)); start it after $FAULT_FOR s. Which clicks are lost?" ;;
    slow-redis)      echo "Make the cache's Redis slow for $FAULT_FOR s: each call waits up to 80 ms. It never fails; does the breaker notice? (REDIS_TIMEOUT=0.5: the old timeout)" ;;
    lock-writes)     echo "Lock the urls table against writes for $FAULT_FOR s. Do stuck writes take every thread, and stall reads the cache could answer? (DB_STATEMENT_TIMEOUT=0: no limit)" ;;
    stop-shard)      echo "Stop shard-1 for $FAULT_FOR s. Its codes' writes fail; do the other shards' codes notice? Does click counting stop on every shard?" ;;
    failover)        echo "Kill the primary with the watcher running. It promotes the standby; the old primary rejoins as the standby after $FAULT_FOR s. How long are writes down, and do reads notice?" ;;
    *) return 1 ;;
  esac
}
experiments=(none stop-redis flush-redis restart-primary stop-primary stop-replica kill-app write-flood
             expire-hot kill-worker crash-mid-batch crash-queue slow-redis lock-writes stop-shard failover)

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
# The primary and replica experiments break db or db-replica: sharded, the apps
# wouldn't use them.
case $name in
  restart-primary | stop-primary | stop-replica | lock-writes | failover)
    export DB_SHARDS="${DB_SHARDS:-0}"
    [[ $DB_SHARDS == 0 ]] || { echo "$name breaks db, which the apps don't use with DB_SHARDS=$DB_SHARDS. Leave DB_SHARDS unset." >&2; exit 1; } ;;
  stop-shard)
    [[ "${DB_SHARDS:-3}" != 0 ]] || { echo "stop-shard needs shards: leave DB_SHARDS unset, or set it to 2-4." >&2; exit 1; } ;;
esac
# The leader record names the primary of db and db-replica (db/node/start.sh).
primary_node() { local p; p=$(cat runtime/primary 2>/dev/null); echo "${p:-db}"; }
primary=$(primary_node) # the primary at the start, which the experiments break
standby=$([[ $primary == db ]] && echo db-replica || echo db)
watcher_running() { [[ -f runtime/watcher.pid ]] && kill -0 "$(cat runtime/watcher.pid)" 2>/dev/null; }
if [[ $name == failover ]] && watcher_running; then
  echo "scripts/watcher.sh is running (pid $(cat runtime/watcher.pid)); stop it first: failover starts its own" >&2
  exit 1
fi
hot=() # k6 options for hot keys, only when asked for
[[ -n "${HOT_SHARE:-}" ]] && hot+=(-e "HOT_SHARE=$HOT_SHARE")
[[ -n "${HOT_KEYS:-}" ]] && hot+=(-e "HOT_KEYS=$HOT_KEYS")
export CACHE_ENABLED READ_REPLICA_ENABLED DB_POOL PUMA_THREADS RUBY_REPLICAS RUBY_SRC CACHE_MAXMEMORY \
       REDIS_TIMEOUT DB_STATEMENT_TIMEOUT DB_SHARDS 2>/dev/null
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
slower="" # slow-redis: the scripts that keep Redis busy
locker="" # lock-writes: the transaction that holds the lock
watcher="" # failover: scripts/watcher.sh, started before the load
promoter="" # failover: waits for the watcher's promotion, to mark it
fault() {
  case "$name" in
    expire-hot)      expire_hot & expirer=$! ;;
    slow-redis)      slow_redis & slower=$! ;;
    lock-writes)     lock_writes & locker=$! ;;
    stop-redis)      docker compose stop cache ;;
    flush-redis)     docker compose exec -T cache redis-cli FLUSHALL ;;
    restart-primary) docker compose restart --no-deps "$primary" ;;
    stop-primary)    docker compose stop "$primary" ;;
    stop-replica)    docker compose stop "$standby" ;;
    failover)        docker kill "$(docker compose ps -q "$primary")" ;;
    stop-shard)      docker compose stop shard-1 ;;
    kill-app)        docker kill "$victim" ;;
    kill-worker)     docker compose kill click-worker ;;
    crash-mid-batch) docker compose kill -s USR1 click-worker ;; # it crashes after its next commit
    crash-queue)     docker compose kill "$(clicks_service)" ;;
  esac >/dev/null 2>&1
}
cached_keys() { docker compose exec -T cache redis-cli DBSIZE 2>/dev/null | tr -d '\r'; }
# Clicks: the total in Postgres (the primary of db and db-replica, and every shard:
# only the ones in use change), and the events still on the stream.
clicks_counted() {
  local d n total=0
  for d in $(primary_node) $(docker compose ps --services --status running | grep -E '^shard-[0-9]+$'); do
    n=$(docker compose exec -T "$d" psql -U app -d shortener -Atc 'SELECT coalesce(sum(clicks), 0) FROM click_counts' < /dev/null)
    total=$((total + n))
  done
  echo "$total"
}
clicks_waiting() { docker compose exec -T "$(clicks_service)" redis-cli XLEN clicks 2>/dev/null | tr -d '\r'; }
clicks_drain() { # wait up to $1 s for the worker to count everything on the stream
  local i
  for ((i = 0; i < $1; i++)); do [[ "$(clicks_waiting)" == 0 ]] && return 0; sleep 1; done
  return 1
}
# What the apps did with each click so far, summed over the instances: queued refused unavailable.
clicks_recorded() {
  python3 - <<'PY_'
import json, urllib.parse, urllib.request
url = "http://localhost:9090/api/v1/query?" + urllib.parse.urlencode({"query": "sum by (result) (clicks_total)"})
result = json.load(urllib.request.urlopen(url))["data"]["result"]
by = {r["metric"]["result"]: float(r["value"][1]) for r in result}
print(" ".join(f"{by.get(k, 0):.0f}" for k in ("queued", "refused", "unavailable")))
PY_
}
# POST /shorten answers the apps gave so far, summed over the instances: 201s 429s.
writes_answered() {
  python3 - <<'PY_'
import json, urllib.parse, urllib.request
url = "http://localhost:9090/api/v1/query?" + urllib.parse.urlencode(
    {"query": 'sum by (status) (http_requests_total{route="POST /shorten"})'})
result = json.load(urllib.request.urlopen(url))["data"]["result"]
by = {r["metric"]["status"]: float(r["value"][1]) for r in result}
print(" ".join(f"{by.get(k, 0):.0f}" for k in ("201", "429")))
PY_
}
# CPU time used so far by each service in cpu_services, in µs: its containers' cgroups.
cpu_services=(ruby lb edge)
cpu_used() {
  local service id n total
  for service in "${cpu_services[@]}"; do
    total=0
    for id in $(docker compose ps -q "$service"); do
      n=$(docker exec "$id" cat /sys/fs/cgroup/cpu.stat 2>/dev/null | awk '/^usage_usec/ {print $2}')
      total=$((total + ${n:-0}))
    done
    printf '%s ' "$total"
  done
}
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
# Keep Redis busy for FAULT_FOR s with ~80 ms scripts, back to back (50 million
# turns of an empty Lua loop take ~80 ms here). Redis runs one command at a time,
# so each call from the apps waits for the script ahead of it: Redis is slow, not
# down. Not a loop on TIME: inside a script, time stands still (Redis 7+), so that
# loop never ends and Redis answers BUSY to everyone. The count is fixed, so the
# scripts stop by themselves; restore stops them early (killing `docker compose
# exec` doesn't stop what it started in the container).
slow_redis() {
  docker compose exec -T cache sh -c "echo \$\$ > /tmp/slow-redis.pid
    exec redis-cli -r $((FAULT_FOR * 1000 / 80)) EVAL 'for i = 1, tonumber(ARGV[1]) do end' 0 50000000" >/dev/null
}
# Hold a lock that blocks every INSERT into urls for FAULT_FOR s, as a long
# migration or a forgotten transaction would. SHARE mode: reads carry on.
lock_writes() {
  docker compose exec -T -e PGAPPNAME=lock-writes "$primary" psql -U app -d shortener -qc \
    "BEGIN; LOCK TABLE urls IN SHARE MODE; SELECT pg_sleep($FAULT_FOR); COMMIT;" >/dev/null
}
# failover: mark the watcher's promotion on the timeline and the dashboard (up to
# 0.25 s late), or say that none came while the old primary was down.
watch_promotion() {
  local _ line
  for _ in $(seq $((FAULT_FOR * 4))); do
    if line=$(grep -m1 ' promoted ' "$dir/watcher.txt"); then
      event "the watcher promoted $(sed -E 's/.* promoted ([a-z-]+).*/\1/' <<< "$line")"
      return
    fi
    sleep 0.25
  done
  event "no promotion in $FAULT_FOR s"
}
recover() { # returns 1 if this experiment has nothing to undo
  case "$name" in
    expire-hot)   wait "$expirer" ;;
    slow-redis)   wait "$slower" ;;
    lock-writes)  wait "$locker" ;;
    stop-redis)   docker compose start cache ;;
    stop-primary) docker compose start "$primary" ;;
    stop-replica) docker compose start "$standby" ;;
    failover)     docker compose start "$primary" ;; # its start script makes it the new standby
    stop-shard)   docker compose start shard-1 ;;
    kill-app)     docker start "$victim" ;;
    kill-worker | crash-mid-batch) docker compose start click-worker ;;
    crash-queue)  docker compose start "$(clicks_service)" ;;
    *) return 1 ;;
  esac >/dev/null 2>&1
}

k6pid=""
restore() {
  [[ -n "$k6pid" ]] && kill "$k6pid" 2>/dev/null
  [[ -n "$expirer" ]] && kill "$expirer" 2>/dev/null
  # Still running only after Ctrl-C: `docker compose exec` lasts as long as what it started.
  if [[ -n "$slower" ]] && kill -0 "$slower" 2>/dev/null; then # stop the scripts, in the container
    docker compose exec -T cache sh -c 'kill $(cat /tmp/slow-redis.pid) 2>/dev/null; rm -f /tmp/slow-redis.pid'
    kill "$slower" 2>/dev/null
  fi
  if [[ -n "$locker" ]] && kill -0 "$locker" 2>/dev/null; then # release the lock
    docker compose exec -T "$primary" psql -U app -d shortener -qAtc \
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'lock-writes'" >/dev/null
    kill "$locker" 2>/dev/null
  fi
  [[ -n "$promoter" ]] && kill "$promoter" 2>/dev/null
  if [[ -n "$watcher" ]]; then kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; fi
  echo "Putting things back: normal settings, every service running..."
  (unset CACHE_ENABLED READ_REPLICA_ENABLED RATE_LIMIT_ENABLED DB_POOL PUMA_THREADS RUBY_REPLICAS RUBY_SRC CACHE_MAXMEMORY \
          CLICKS_ENABLED CLICKS_REDIS_URL QUEUE_MAXMEMORY CLICK_BATCH CLICK_LINGER EDGE_CACHE_SECONDS REDIS_TIMEOUT DB_STATEMENT_TIMEOUT \
          DB_SHARDS
   docker compose up -d --wait ${build[@]+"${build[@]}"} >/dev/null 2>&1) || echo "  docker compose up -d --wait failed; check docker compose ps" >&2
  if [[ $(primary_node) != "$primary" ]]; then # a failover: the roles as they were
    ./scripts/switchover.sh "$primary" >/dev/null || echo "  couldn't make $primary the primary again; see ./scripts/switchover.sh" >&2
  fi
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}

echo "Experiment: $name. $(about "$name")"
{
  echo "experiment $name"
  echo "RATE=$RATE DURATION=$DURATION FAULT_AT=$FAULT_AT FAULT_FOR=$FAULT_FOR"
  echo "load sent to $BASE$([[ $name == write-flood ]] && echo ", flood of $ABUSE_RATE writes/s")"
  echo "CACHE_ENABLED=${CACHE_ENABLED:-default} READ_REPLICA_ENABLED=${READ_REPLICA_ENABLED:-default}" \
       "RATE_LIMIT_ENABLED=$RATE_LIMIT_ENABLED DB_POOL=${DB_POOL:-default} RUBY_REPLICAS=${RUBY_REPLICAS:-default}"
  echo "REDIS_TIMEOUT=${REDIS_TIMEOUT:-default (0.05)} DB_STATEMENT_TIMEOUT=${DB_STATEMENT_TIMEOUT:-default (0.2)}" \
       "DB_SHARDS=${DB_SHARDS:-default}"
  if [[ -n "${HOT_KEYS:-}" ]]; then echo "reads: ${HOT_SHARE:-0}% to the $HOT_KEYS hottest codes"
  elif [[ -n "${HOT_SHARE:-}" ]]; then echo "reads: $HOT_SHARE% to the hottest 1% of codes"
  else echo "reads: every code equally likely"; fi
  echo "cache memory: ${CACHE_MAXMEMORY:-256mb (default)}"
  echo "app code: ${RUBY_SRC:-apps/ruby (this checkout)}"
  echo "Postgres primary at the start: $primary (runtime/primary; DB_SHARDS=0 only)"
} | tee "$dir/settings.txt" | tail -7 | sed 's/^/  /'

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
# The warm-up's 100,000 redirects are clicks too: count from after they're in Postgres.
clicks_drain 60 || echo "  the click worker hasn't emptied the stream ($(clicks_waiting) left); click totals will be off" >&2
sleep 5 # a scrape after the last of them
read -r queued_before refused_before unavailable_before <<<"$(clicks_recorded)"
counted_before=$(clicks_counted)
read -r stored_before limited_before <<<"$(writes_answered)"

if [[ $name == failover ]]; then # it watches the primary from before the load
  ./scripts/watcher.sh > "$dir/watcher.txt" 2>&1 &
  watcher=$!
fi
script=load/load.js
[[ $name == write-flood ]] && script=load/abuse.js
cpu_before=$(cpu_used)
start=$(date +%s)
event "load starts: $RATE reads/s for ${DURATION}s"
k6 run -e BASE="$BASE" -e RATE="$RATE" -e ABUSE_RATE="$ABUSE_RATE" -e DURATION="${DURATION}s" \
  ${hot[@]+"${hot[@]}"} "$script" > "$dir/k6.txt" 2>&1 &
k6pid=$!

if [[ $name != none && $name != write-flood ]]; then
  sleep "$FAULT_AT"
  [[ $name == kill-app ]] && victim="$(docker compose ps --format '{{.Name}}' ruby | sort | sed -n 2p)"
  fault_ms=$(now_ms)
  fault
  event "FAULT: $(about "$name" | cut -d. -f1)${victim:+ ($victim)}"
  [[ $name == failover ]] && { watch_promotion & promoter=$!; }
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
cpu_after=$(cpu_used)
event "load ends (k6 exit $k6_status)"
# k6 stops within 30 s of DURATION. Much longer means the machine slept (a Mac on
# battery does, lid closed): the load paused while the clock ran on.
if ((end - start > DURATION + 30)); then
  echo "WARNING: the load took $((end - start)) s, not $DURATION. Did the machine sleep? Then the numbers below are off." |
    tee -a "$dir/settings.txt" >&2
fi
sleep 5 # one more Prometheus scrape
drain_start=$(date +%s)
clicks_drain 120 && drained=yes || drained=no
drain_secs=$(($(date +%s) - drain_start))
sleep 5 # a scrape after the worker's last batch
read -r queued_after refused_after unavailable_after <<<"$(clicks_recorded)"
counted_after=$(clicks_counted)
read -r stored_after limited_after <<<"$(writes_answered)"

python3 - "$((end - start))" "$cpu_before" "$cpu_after" "${cpu_services[*]}" > "$dir/cpu.txt" <<'PY_'
import sys
secs = int(sys.argv[1])
before, after, names = (a.split() for a in sys.argv[2:5])
label = {"ruby": "apps", "lb": "load balancer", "edge": "edge"}
cells = []
for name, b, a in zip(names, before, after):
    used = (int(a) - int(b)) / 1e6
    # A container restarted during the run starts its count again: then this is off.
    cells.append(f"{label.get(name, name)} {used:.1f} s ({used / secs:.2f} cores)" if used >= 0
                 else f"{label.get(name, name)} - (restarted)")
print(f"CPU during the load ({secs} s): " + ", ".join(cells))
PY_
if [[ $name == write-flood ]]; then
  python3 - "$dir/k6.txt" "$stored_before" "$stored_after" "$limited_before" "$limited_after" \
    > "$dir/flood.txt" <<'PY_'
import re, sys
k6 = open(sys.argv[1]).read()
def k6_count(label):
    m = re.search(rf"^{label}\s+(\d+)", k6, re.M)
    return int(m.group(1)) if m else 0
stored, limited = (int(float(a)) - int(float(b)) for b, a in (sys.argv[2:4], sys.argv[4:6]))
refused = k6_count("refused")
# abuse.js's readers never write, so every POST /shorten the apps saw was the flood's.
print("Who answered the flood (the apps' counters; k6's 429s beyond the apps' came from the edge):")
print(f"  reached the apps:    {stored + limited:,} ({stored:,} stored, {limited:,} refused by the apps' limiter)")
print(f"  refused at the edge: {refused - limited:,}")
PY_
fi

# Writes the apps saved against writes whose client got a 201. A write can be saved
# after its client gave up (a timeout at nginx or k6): the client saw an error, and
# a retry would save it twice.
k6json="load/results/rate-$RATE.k6.json"
if [[ $name != write-flood && "$k6json" -nt "$dir/settings.txt" ]]; then
  python3 - "$stored_before" "$stored_after" "$k6json" > "$dir/writes.txt" <<'PY_'
import json, sys
stored = int(float(sys.argv[2])) - int(float(sys.argv[1]))
checks = json.load(open(sys.argv[3]))["root_group"]["checks"]
told = next((c["passes"] for c in checks if c["name"] == "write is 201"), 0)
print(f"Writes: the apps saved {stored:,}; their clients got a 201 for {told:,}")
if stored > told:
    print(f"  => {stored - told:,} saved after the client got an error or gave up: a retry would save them twice")
print("  (The apps' counters reset if an app restarts during the run; then this is off.)")
PY_
fi
# What the apps said about their dependencies: each distinct cache:/db: line, counted.
case $name in slow-redis | lock-writes)
  docker compose logs --no-log-prefix --since "$start" --until "$((end + 1))" ruby 2>&1 |
    grep -oE '(cache|db|rate limit): .*' | sort | uniq -c | sort -rn > "$dir/app-log.txt" ;;
esac

case $name in kill-worker | crash-mid-batch | crash-queue) export TIMELINE_CLICKS=1 ;; esac
docker compose logs -t --no-log-prefix --since "$start" --until "$((end + 1))" lb 2>/dev/null |
  python3 scripts/timeline.py "$start" "$end" "$STEP" "$dir/events.txt" > "$dir/timeline.txt"
python3 - "$queued_before" "$queued_after" "$refused_before" "$refused_after" "$unavailable_before" \
  "$unavailable_after" "$counted_before" "$counted_after" "$(clicks_waiting)" "$drained" "$drain_secs" \
  > "$dir/clicks.txt" <<'PY_'
import sys
qb, qa, rb, ra, ub, ua, cb, ca = (int(float(x)) for x in sys.argv[1:9])
left, drained, secs = sys.argv[9], sys.argv[10], sys.argv[11]
queued, refused, unavailable, counted = qa - qb, ra - rb, ua - ub, ca - cb
print("Clicks, from the first redirect to the last batch:")
print(f"  redirects that recorded a click: {queued + refused + unavailable:,}")
print(f"  dropped by the apps:             {refused + unavailable:,} ({refused:,} refused: queue full; {unavailable:,} unavailable: queue down or too slow)")
print(f"  queued:                          {queued:,}")
print(f"  counted into Postgres:           {counted:,}")
when = f"emptied {secs} s after the load ended" if drained == "yes" else f"still holds {left} after {secs} s"
print(f"  the stream:                      {when}")
diff = counted - queued
if 0 < diff <= unavailable:
    # A Redis write can time out in the app after Redis stored it: counted once,
    # but reported unavailable. (The worker's click_progress stops double counts.)
    print(f"  => {diff:,} more counted than queued: most likely clicks the apps reported unavailable"
          " (their Redis write timed out) that Redis had stored anyway")
elif diff > 0:
    print(f"  => {diff:,} clicks counted twice")
elif diff < 0:
    print(f"  => {-diff:,} queued clicks never counted" + (" (some may still be on the stream)" if drained != "yes" else ""))
else:
    print("  => every queued click counted exactly once (or losses and double counts cancelled out)")
print("  (Apps' counters reset if an app restarts during the run; then these totals are off.)")
PY_

echo
sed -n '/^target/,/^verdict/p' "$dir/k6.txt"
echo
cat "$dir/timeline.txt"
echo
cat "$dir/cpu.txt"
[[ -s "$dir/flood.txt" ]] && cat "$dir/flood.txt"
[[ -s "$dir/writes.txt" ]] && cat "$dir/writes.txt"
if [[ -s "$dir/app-log.txt" ]]; then
  echo "The apps' log during the run (count, line; all of it in app-log.txt):"
  head -8 "$dir/app-log.txt"
fi
echo
cat "$dir/clicks.txt"
if [[ -n "${TIMELINE_CLICKS:-}" ]]; then
  echo "The click worker's log during the run:"
  docker compose logs --no-log-prefix --since "$start" click-worker 2>&1 | sed 's/^/  /'
fi
if [[ -s "$dir/watcher.txt" ]]; then
  echo "The watcher (all of it in watcher.txt):"
  grep -vE '^ +[0-9:.]+  watching' "$dir/watcher.txt"
fi
echo "The cache held $(cached_keys) keys at the end."
if [[ -s "$dir/expiries.txt" ]]; then
  echo "The hot key expired $(cat "$dir/expiries.txt") times; compare with the misses column, which is"
  echo "nearly all that key: every other code stays cached for the whole run."
fi
echo
echo "Grafana, this window: http://localhost:3000/d/url-shortener/?from=$(( (start - 30) * 1000 ))&to=$(( (end + 30) * 1000 ))"
echo "Saved in $dir/"
