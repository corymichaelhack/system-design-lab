#!/usr/bin/env bash
# One database against three shards (CONTRACT.md, "Sharding"). For each DB_SHARDS
# setting: restart the apps and the click worker with it, run load/load.js with the
# cache off (so every lookup reaches Postgres) and load/writes.js at the same time,
# then report what clients waited and how many transactions each database ran.
#
#   ./scripts/sharding.sh                        # DB_SHARDS=0, then 3; ~2 minutes
#   RATE=1000 WRITE_RATE=500 DURATION=60 ./scripts/sharding.sh 3
#
# The shards need today's links first (scripts/shard_backfill.rb), or the reads of
# seeded codes find nothing there. The links writes.js makes (long URLs under
# https://example.com/codes/) are deleted after each run. Normal settings come back
# at the end.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

RATE="${RATE:-2000}" WRITE_RATE="${WRITE_RATE:-300}" DURATION="${DURATION:-30}"
settings=("$@")
((${#settings[@]})) || settings=(0 3)
databases=(db db-replica shard-0 shard-1 shard-2)

dir="load/results/sharding/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$dir"

psql_on() { docker compose exec -T "$1" psql -U app -d shortener -Atc "$2" < /dev/null; }
commits() { psql_on "$1" "SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()"; }
delete_links() {
  local d
  for d in db shard-0 shard-1 shard-2; do
    psql_on "$d" "DELETE FROM urls WHERE long_url LIKE 'https://example.com/codes/%'" >/dev/null
  done
}

restore() {
  echo "Putting things back: the default settings (3 shards), cache and rate limiter on..."
  delete_links
  (unset DB_SHARDS CACHE_ENABLED RATE_LIMIT_ENABLED CODE_STRATEGY
   docker compose up -d --wait ruby click-worker >/dev/null 2>&1) || echo "  docker compose up failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}
trap restore EXIT
trap 'exit 130' INT TERM

echo "$RATE reads/s (cache off) and $((RATE / 100 + WRITE_RATE)) writes/s for ${DURATION}s per setting. Results in $dir/"
for n in "${settings[@]}"; do
  echo "DB_SHARDS=$n:"
  # --force-recreate: fresh pools, and every instance starts with the new setting.
  DB_SHARDS=$n CACHE_ENABLED=false RATE_LIMIT_ENABLED=false \
    docker compose up -d --wait --force-recreate ruby click-worker >/dev/null 2>&1 ||
    { echo "  the apps didn't come up with DB_SHARDS=$n" >&2; exit 1; }
  sleep 6
  for d in "${databases[@]}"; do commits "$d"; done > "$dir/$n.commits-before"
  k6 run -q -e RATE="$RATE" -e DURATION="${DURATION}s" load/load.js > "$dir/$n.load.txt" 2>/dev/null &
  k6 run -q -e WRITE_RATE="$WRITE_RATE" -e DURATION="${DURATION}s" load/writes.js 2>/dev/null |
    grep '^{' > "$dir/$n.writes.json"
  wait
  sleep 11 # an idle Postgres connection reports its last counts within 10 s
  for d in "${databases[@]}"; do commits "$d"; done > "$dir/$n.commits-after"
  delete_links
  echo "  done"
done

python3 - "$dir" "$DURATION" "${databases[*]}" "${settings[@]}" <<'PY_' | tee "$dir/summary.txt"
import json, re, sys
d, duration, databases, settings = sys.argv[1], float(sys.argv[2]), sys.argv[3].split(), sys.argv[4:]
print()
print(f"{'DB_SHARDS':10} {'reads p50/p99':>16} {'writes p50/p99':>16} {'errors':>16}   "
      + "".join(f"{name:>11}" for name in databases) + "   (transactions/s)")
for n in settings:
    text = open(f"{d}/{n}.load.txt").read()
    reads = re.search(r"reads\s+p50 ([\d.]+) ms.*p99 ([\d.]+) ms", text)
    errors = re.search(r"errors\s+[\d.]+% \((\d+) of (\d+)", text)
    w = json.loads(open(f"{d}/{n}.writes.json").read() or "{}")
    before = [int(x) for x in open(f"{d}/{n}.commits-before").read().split()]
    after = [int(x) for x in open(f"{d}/{n}.commits-after").read().split()]
    r = f"{reads.group(1)} / {reads.group(2)} ms" if reads else "?"
    wr = f"{w.get('p50', 0):.1f} / {w.get('p99', 0):.1f} ms"
    failed = (int(errors.group(1)) if errors else 0) + w.get("failed", 0)
    sent = (int(errors.group(2)) if errors else 0) + w.get("sent", 0)
    tps = "".join(f"{(a - b) / duration:>11,.0f}" for a, b in zip(after, before))
    print(f"{n:10} {r:>16} {wr:>16} {f'{failed:,} of {sent:,}':>16}   {tps}")
    if w.get("dropped"):
        print(f"{'':10} k6 dropped {w['dropped']} writes: the apps fell behind")
PY_
