#!/usr/bin/env bash
# Performance sweep: runs load/load.js at rising read rates to find the throughput
# ceiling, sampling container CPU mid-run to show what saturates. Each row's verdict
# includes load.js's response-status checks and performance thresholds. Failed checks
# matter because load.js attaches a threshold to them; k6 does not require these assertions.
# Run smoke.sh first to verify the API contract (fields, redirects, invalid input, expiry).
# This wrapper summarizes k6 results; it does not add endpoint correctness checks.
#
#   ./scripts/ceiling.sh                        # default steps
#   ./scripts/ceiling.sh 500 1000 2000          # your own steps (reads/s)
#   DURATION=1m ./scripts/ceiling.sh
#
# Run from the url-shortener folder with the stack up and load/codes.json seeded.
set -uo pipefail

# k6 sends every write from one IP, so a real rate limit refuses nearly all of them
# and every step would fail for that reason alone.
if [[ "$(docker compose exec -T ruby printenv RATE_LIMIT_ENABLED 2>/dev/null)" == true ]]; then
  echo "The rate limiter is on, and k6 sends every write from one IP. Turn it off first:" >&2
  echo "  RATE_LIMIT_ENABLED=false docker compose up -d --wait ruby && sleep 6" >&2
  exit 1
fi

mkdir -p load/results
steps=("$@")
[[ ${#steps[@]} -eq 0 ]] && steps=(250 500 1000 1500 2000 3000 4000)
duration="${DURATION:-30s}"
seconds="${duration%s}"; [[ "$duration" == *m ]] && seconds=$(( ${duration%m} * 60 ))

cpu_of() { # cpu_of <service> → CPU % of each of its instances, e.g. 98%/97%/99%
  awk -v s="^url-shortener-$1-[0-9]+$" '$1 ~ s { sub(/\.[0-9]+%/, "%", $2); out = out (out ? "/" : "") $2 } END { print out }' \
    <<<"$(sort <<<"$stats")"
}
# Sharded (the default), the links are on the shards: their CPU goes in the db
# column, one value per shard, and there's no replica.
shards="$(docker compose exec -T ruby printenv DB_SHARDS 2>/dev/null)"
[[ "$shards" =~ ^[1-9][0-9]*$ ]] || shards=0
db_cpu() {
  ((shards)) || { cpu_of db; return; }
  local i out=""
  for ((i = 0; i < shards; i++)); do out+="${out:+/}$(cpu_of "shard-$i")"; done
  echo "$out"
}

printf '\n%-7s %-9s %-9s %-9s %-9s %-7s %-8s %-14s %-9s %-8s %-6s %s\n' \
  target achieved p50_ms p95_ms p99_ms err% dropped ruby db replica lb verdict
for rate in "${steps[@]}"; do
  result="load/results/rate-$rate.k6.json"
  rm -f "$result"   # so a k6 run that dies early can't leave an old result to be read as new
  k6 run -q -e RATE="$rate" -e DURATION="$duration" load/load.js > /tmp/ceiling-$$.txt 2>&1 &
  k6_pid=$!
  sleep $(( seconds * 2 / 3 ))   # sample CPU once the step has settled
  stats="$(docker stats --no-stream --format '{{.Name}} {{.CPUPerc}}')"
  wait "$k6_pid"
  k6_status=$?

  # k6 exits 99 when thresholds fail (a normal FAIL row) and with other codes when
  # the run itself broke. No fresh result file means there is nothing to report.
  if [[ ! -s "$result" ]]; then
    printf '%-7s k6 did not finish (exit %s). Last lines of its output:\n' "$rate" "$k6_status"
    tail -5 /tmp/ceiling-$$.txt | sed 's/^/        /'
    continue
  fi

  python3 - "$rate" "$(cpu_of ruby)" "$(db_cpu)" "$( ((shards)) || cpu_of db-replica)" "$(cpu_of lb)" <<'EOF'
import json, sys
rate, ruby, db, replica, lb = sys.argv[1:]
m = json.load(open(f"load/results/rate-{rate}.k6.json"))["metrics"]
r = m["http_req_duration{scenario:reads}"]["values"]
ok = all(t["ok"] for x in m.values() for t in x.get("thresholds", {}).values())
dropped = m.get("dropped_iterations", {}).get("values", {}).get("count", 0)
print(f"{rate:<7} {m['http_reqs']['values']['rate']:<9.0f} {r['p(50)']:<9.1f} {r['p(95)']:<9.1f} "
      f"{r['p(99)']:<9.1f} {m['http_req_failed']['values']['rate']*100:<7.2f} {dropped:<8} "
      f"{ruby:<14} {db:<9} {replica or '-':<8} {lb:<6} {'PASS' if ok else 'FAIL'}")
EOF
  sleep 5   # let queues drain between steps
done
rm -f /tmp/ceiling-$$.txt
echo
echo "Latencies are for reads (GET /{code}). Full k6 output per step: load/results/rate-<N>.k6.json"
echo "CPU: 100% = one full core. Each ruby instance is capped at 1 core; one value per instance."
if ((shards)); then echo "db is each of the $shards shards (DB_SHARDS), which take reads and writes; they have no replica."
else echo "db is the Postgres primary (writes); replica is the read replica (lookups)."; fi
