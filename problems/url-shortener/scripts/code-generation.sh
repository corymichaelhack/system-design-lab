#!/usr/bin/env bash
# Compare the ways to make codes (CONTRACT.md, "Code generation"). For each
# strategy: restart the apps with CODE_STRATEGY set, send WRITE_RATE writes/s for
# DURATION seconds (load/writes.js), then report what it cost and what it made:
#
#   counter calls  round trips to a shared id counter in Postgres (the apps' metric)
#   collisions     random codes already taken, each one another INSERT
#   length         code length in characters
#   write p50/p99  what clients waited, from k6
#   scan           a scanner that knows 200 real codes tries the next 5 numbers
#                  after each: how many real links it finds
#   lost ids       ranges: ids reserved in blocks but never used, lost when the
#                  instances stop
#
#   ./scripts/code-generation.sh                    # all four, ~4 minutes
#   ./scripts/code-generation.sh random snowflake   # some
#   WRITE_RATE=1000 DURATION=20 ./scripts/code-generation.sh
#
# It runs on one database (DB_SHARDS=0): the strategies other than random make codes
# from a counter in db, and refuse to start on shards. The links it makes all have
# long URLs under https://example.com/codes/; it deletes them after each strategy.
# The default settings (random codes on 3 shards) come back at the end.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

WRITE_RATE="${WRITE_RATE:-500}" DURATION="${DURATION:-30}"
strategies=("$@")
((${#strategies[@]})) || strategies=(sequence ranges snowflake random)

dir="load/results/code-generation/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$dir"

psql_db() { docker compose exec -T db psql -U app -d shortener -Atc "$1"; }
delete_links() { psql_db "DELETE FROM urls WHERE long_url LIKE 'https://example.com/codes/%'" >/dev/null; }
# One metric summed over the app instances, read from each one's /metrics.
app_metric() {
  local id total=0 n
  for id in $(docker compose ps -q ruby); do
    n=$(docker exec "$id" ruby -rnet/http -e 'puts Net::HTTP.get(URI("http://localhost:8000/metrics"))' |
      awk -v m="$1" '$1 ~ "^"m"[{ ]" {s += $NF} END {printf "%d", s}')
    total=$((total + ${n:-0}))
  done
  echo "$total"
}

restore() {
  echo "Putting things back: the default settings, links from this run deleted..."
  delete_links
  (unset CODE_STRATEGY CODE_LENGTH RATE_LIMIT_ENABLED DB_SHARDS
   docker compose up -d --wait ruby click-worker >/dev/null 2>&1) || echo "  docker compose up failed; check docker compose ps" >&2
  sleep 6 # nginx asks Docker's DNS for the app instances every 5 s
}
trap restore EXIT
trap 'exit 130' INT TERM

delete_links # leftovers from an interrupted run
echo "Writes: $WRITE_RATE/s for ${DURATION}s per strategy. Results in $dir/"
for s in "${strategies[@]}"; do
  echo "$s:"
  # --force-recreate: fresh counters, and ranges start without a block.
  CODE_STRATEGY=$s DB_SHARDS=0 RATE_LIMIT_ENABLED=false \
    docker compose up -d --wait --force-recreate ruby click-worker >/dev/null 2>&1 ||
    { echo "  the apps didn't come up with CODE_STRATEGY=$s" >&2; exit 1; }
  sleep 6
  k6 run -q -e WRITE_RATE="$WRITE_RATE" -e DURATION="${DURATION}s" load/writes.js 2>/dev/null |
    grep '^{' > "$dir/$s.k6.json"
  {
    echo "{\"counter_calls\": $(app_metric code_counter_calls_total), \"collisions\": $(app_metric code_collisions_total)}"
    docker compose run --rm --no-deps -T -v ./scripts/code_report.rb:/code_report.rb:ro \
      ruby ruby /code_report.rb "$s" 2>/dev/null | grep '^{'
  } > "$dir/$s.report.json"
  delete_links
  echo "  done"
done

python3 - "$dir" "${strategies[@]}" <<'PY_' | tee "$dir/summary.txt"
import json, sys
d, names = sys.argv[1], sys.argv[2:]
print()
print(f"{'strategy':10} {'links':>7} {'counter calls':>14} {'collisions':>11} {'length':>7} "
      f"{'write p50':>10} {'write p99':>10} {'scan hits':>14} {'lost ids':>9}")
for s in names:
    k6 = json.loads(open(f"{d}/{s}.k6.json").read() or "{}")
    rep = {}
    for line in open(f"{d}/{s}.report.json"):
        rep.update(json.loads(line))
    length = f"{rep['length_min']}" + ("" if rep["length_min"] == rep["length_max"] else f"-{rep['length_max']}")
    scan = f"{rep['scan_hits']}/{rep['scan_guesses']}"
    lost = f"{rep['reserved'] - rep['links']:,}" if "reserved" in rep else "-"
    print(f"{s:10} {rep['links']:>7,} {rep['counter_calls']:>14,} {rep['collisions']:>11,} {length:>7} "
          f"{k6.get('p50', 0):>8.1f}ms {k6.get('p99', 0):>8.1f}ms {scan:>14} {lost:>9}")
    if k6.get("failed") or k6.get("dropped"):
        print(f"{'':10} k6: {k6['failed']} failed, {k6['dropped']} dropped of {k6['sent']}")
    if "smart_hits" in rep:
        print(f"{'':10} a scanner that knows the layout (next 5 ms x workers {rep['workers']}): "
              f"{rep['smart_hits']}/{rep['smart_guesses']} found")
PY_
