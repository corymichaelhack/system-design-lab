#!/usr/bin/env bash
# Add a fourth shard while the service runs: the links move from 3 shards to 4
# under load, and no app restarts. For each router (ring, then modulo):
#
#   1. Start on 3 shards: the shards emptied and filled again from db
#      (scripts/shard_backfill.rb); the apps and the click worker on DB_SHARDS=3.
#   2. Load for DURATION seconds: load/load.js with the cache off (every read
#      reaches a shard, and each redirect is a click) and load/writes.js.
#   3. The move, 10 s in (scripts/shard_move.rb does the copying):
#      a. Layout file: DB_SHARDS=4, DB_SHARDS_FROM=3. Within a second every app
#         reads a code's new shard, then its old one, and gives new links codes
#         that stay where they are. The click worker pauses: clicks wait in the
#         stream.
#      b. copy: the links whose shard changes, and their click counts.
#      c. Layout file: DB_SHARDS=4. The apps read only the new shards, and the
#         click worker counts what waited.
#      d. clean: delete the moved rows from their old shards.
#   4. Check: every link on the shard the new layout names and on no other, and
#      every click the apps queued counted once.
#
#   ./scripts/add-shard.sh                 # ring, then modulo; ~4 minutes
#   ./scripts/add-shard.sh modulo
#   RATE=2000 WRITE_RATE=300 DURATION=90 ./scripts/add-shard.sh
#
# Each run starts from db's links, so the shards' own links (the ones made since
# the default became DB_SHARDS=3) are saved first, in tables on each shard, and put
# back at the end with the layout file: the shards end as they started, and the
# apps go back to the default settings.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

RATE="${RATE:-1000}" WRITE_RATE="${WRITE_RATE:-100}" DURATION="${DURATION:-60}"
routers=("$@")
((${#routers[@]})) || routers=(ring modulo)
shards=(shard-0 shard-1 shard-2 shard-3)
layout_file=runtime/shard-layout

dir="load/results/add-shard/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$dir"
router=ring
log() { echo "  $(date +%H:%M:%S)  $*" | tee -a "$dir/$router.timeline.txt"; }
psql_on() { docker compose exec -T "$1" psql -U app -d shortener -Atc "$2" < /dev/null; }
redis() { docker compose exec -T queue redis-cli "$@" < /dev/null; }
# move STEP: scripts/shard_move.rb, moving from 3 shards to 4 with this run's router
move() {
  docker compose run --rm --no-deps -T -e DB_SHARDS=4 -e DB_SHARDS_FROM=3 -e SHARD_ROUTER="$router" \
    -v ./apps/ruby:/app:ro -v ./scripts/shard_move.rb:/shard_move.rb:ro ruby ruby /shard_move.rb "$1" 2>&1 |
    grep -v Container
}
total_clicks() {
  local s n total=0
  for s in "${shards[@]}"; do
    n=$(psql_on "$s" "SELECT coalesce(sum(clicks), 0) FROM click_counts")
    total=$((total + n))
  done
  echo "$total"
}
# What clients waited between two times (UTC), from the load balancer's log: k6
# reports the whole run, and its slowest requests come in the first second, from
# freshly started apps.
waited() {
  docker compose logs lb --no-log-prefix --since "$1" --until "$2" 2>/dev/null | awk '
    / upstream=/ && !/healthz/ { split($0, a, "total="); s = a[2] * 1000; n++; if (s > max) max = s; if (s >= 20) slow++ }
    END { printf "%d requests, slowest %d ms, %d over 20 ms\n", n, max, slow }'
}
queued_clicks() { # clicks_total{result="queued"}, summed over the app instances
  local id total=0 n
  for id in $(docker compose ps -q ruby); do
    n=$(docker exec "$id" ruby -rnet/http -e 'puts Net::HTTP.get(URI("http://localhost:8000/metrics"))' |
      awk '$1 == "clicks_total{result=\"queued\"}" {printf "%d", $NF}')
    total=$((total + ${n:-0}))
  done
  echo "$total"
}
# Empties every shard, then fills the first 3 from db with ROUTER's layout.
fill_three() {
  local s
  : > "$layout_file"
  for s in "${shards[@]}"; do psql_on "$s" "TRUNCATE urls, click_counts, click_progress" >/dev/null; done
  docker compose run --rm --no-deps -T -e DB_SHARDS=3 -e SHARD_ROUTER="$1" -v ./apps/ruby:/app:ro \
    -v ./scripts/shard_backfill.rb:/shard_backfill.rb:ro ruby ruby /shard_backfill.rb 2>&1 | grep -E '^  urls'
}

tables="urls click_counts click_progress"
saved_layout=$(cat "$layout_file" 2>/dev/null)
save() { # each shard's tables, as saved_<table> on the same shard
  local s t sql
  for s in "${shards[@]}"; do
    sql="SET client_min_messages = warning; BEGIN;"
    for t in $tables; do sql+=" DROP TABLE IF EXISTS saved_$t; CREATE TABLE saved_$t AS TABLE $t;"; done
    psql_on "$s" "$sql COMMIT;" >/dev/null || return 1
  done
}
restore() {
  echo "Putting things back: the shards as they were, the default settings..."
  local s t sql
  for s in "${shards[@]}"; do
    sql="BEGIN; TRUNCATE ${tables// /, };"
    for t in $tables; do sql+=" INSERT INTO $t SELECT * FROM saved_$t; DROP TABLE saved_$t;"; done
    psql_on "$s" "$sql COMMIT;" >/dev/null || echo "  couldn't restore $s: its saved_* tables are still there" >&2
  done
  printf '%s' "$saved_layout" > "$layout_file"
  (unset DB_SHARDS SHARD_ROUTER CACHE_ENABLED RATE_LIMIT_ENABLED CODE_STRATEGY
   docker compose up -d --wait ruby click-worker >/dev/null 2>&1) || echo "  docker compose up failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}
save || { echo "Couldn't save the shards' tables; nothing was changed" >&2; exit 1; }
trap restore EXIT
trap 'exit 130' INT TERM

echo "$RATE reads/s (cache off) and $((RATE / 100 + WRITE_RATE)) writes/s for ${DURATION}s per router. Results in $dir/"
for router in "${routers[@]}"; do
  echo "$router:"
  log "3 shards: $(fill_three "$router" | sed 's/^ *//')"
  DB_SHARDS=3 SHARD_ROUTER=$router CACHE_ENABLED=false RATE_LIMIT_ENABLED=false \
    docker compose up -d --wait --force-recreate ruby click-worker >/dev/null 2>&1 ||
    { echo "  the apps didn't come up" >&2; exit 1; }
  sleep 6
  clicks_before=$(total_clicks)

  k6 run -q -e RATE="$RATE" -e DURATION="${DURATION}s" load/load.js > "$dir/$router.load.txt" 2>/dev/null &
  k6 run -q -e WRITE_RATE="$WRITE_RATE" -e DURATION="${DURATION}s" load/writes.js 2>/dev/null |
    grep '^{' > "$dir/$router.writes.json" &
  log "load started"
  sleep 10

  started=$SECONDS
  move_from=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  printf 'DB_SHARDS=4\nDB_SHARDS_FROM=3\n' > "$layout_file"
  log "layout file: moving from 3 shards to 4"
  for _ in $(seq 20); do # the worker finishes its batch, then pauses
    docker compose logs click-worker 2>/dev/null | grep -q 'paused while shards move' &&
      [[ "$(redis XPENDING clicks counter | head -1)" == 0 ]] && break
    sleep 0.5
  done
  log "click worker paused; $(redis XLEN clicks) clicks waiting"
  move copy | tee -a "$dir/$router.move.txt" | sed 's/^/            /'
  printf 'DB_SHARDS=4\n' > "$layout_file"
  log "layout file: 4 shards"
  sleep 2 # every app reads the layout file each second
  move clean | tee -a "$dir/$router.move.txt" | sed 's/^/            /'
  log "move done in $((SECONDS - started)) s"
  move_to=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  wait
  waited "$move_from" "$move_to" > "$dir/$router.during-move.txt"
  log "during the move: $(cat "$dir/$router.during-move.txt")"

  for _ in $(seq 60); do # the worker catches up on the clicks that waited
    [[ "$(redis XLEN clicks)" == 0 ]] && break
    sleep 1
  done
  log "$(move check | tee -a "$dir/$router.move.txt")"
  echo "$(queued_clicks) $(($(total_clicks) - clicks_before))" > "$dir/$router.clicks"
done

python3 - "$dir" "${routers[@]}" <<'PY_' | tee "$dir/summary.txt"
import json, re, sys
d, routers = sys.argv[1], sys.argv[2:]
print()
print(f"{'router':8} {'links moved':>12} {'copy':>6} {'clean':>6} {'errors':>14} {'reads p99/max':>18} "
      f"{'writes p99/max':>18} {'clicks queued':>14} {'counted':>8}  during the move")
for r in routers:
    move = open(f"{d}/{r}.move.txt").read()
    moved = re.search(r"urls\s+[\d,]+ read,\s+[\d,]+ to move,\s+([\d,]+) written", move)
    copy = sum(float(s) for s in re.findall(r"written in ([\d.]+) s", move))
    clean = sum(float(s) for s in re.findall(r"deleted in ([\d.]+) s", move))
    check = re.search(r"check: (.*)", move)
    load = open(f"{d}/{r}.load.txt").read()
    reads = re.search(r"reads .*p99 ([\d.]+) ms\s+max ([\d.]+) ms", load)
    errors = re.search(r"errors\s+[\d.]+% \((\d+) of (\d+)", load)
    w = json.loads(open(f"{d}/{r}.writes.json").read() or "{}")
    queued, counted = (int(x) for x in open(f"{d}/{r}.clicks").read().split())
    failed = (int(errors.group(1)) if errors else 0) + w.get("failed", 0)
    sent = (int(errors.group(2)) if errors else 0) + w.get("sent", 0)
    rd = f"{reads.group(1)} / {reads.group(2)} ms" if reads else "?"
    wr = f"{w.get('p99', 0):.1f} / {w.get('max', 0):.1f} ms"
    during = open(f"{d}/{r}.during-move.txt").read().strip()
    print(f"{r:8} {moved.group(1) if moved else '?':>12} {copy:>5.1f}s {clean:>5.1f}s {f'{failed:,} of {sent:,}':>14} "
          f"{rd:>18} {wr:>18} {queued:>14,} {counted:>8,}  {during}")
    print(f"{'':8} {check.group(1) if check else 'check: ?'}")
    if w.get("dropped"):
        print(f"{'':8} k6 dropped {w['dropped']} writes: the apps fell behind")
PY_
