#!/bin/bash
# CPU per request: how much CPU each part of the system spends on one request, so
# setups can be compared on cost, not only on throughput.
#
#   ./scripts/cpu-per-request.sh                                  # 3 instances, 6,000 req/s
#   RUBY_REPLICAS=1 RATE=2000 ./scripts/cpu-per-request.sh        # 1 instance, 2,000 req/s
#   RUBY_REPLICAS=1 RATE=2000 BURN=4 ./scripts/cpu-per-request.sh # the same, plus 4 busy loops
#
# Runs on one database with the cache, read replica and rate limiter off (the setup
# of the scaling sweep in README Results), sends RATE req/s for 60 s, and measures the window from
# 20 s to 50 s:
#   - CPU per request for each container: its cgroup's CPU time in the window, divided
#     by the requests nginx logged in the window
#   - connections between nginx and the apps: open at the end, and closed in the last
#     ~60 s (Linux keeps a closed connection in TIME_WAIT for 60 s on the side that
#     closed it)
# BURN=N first starts N busy loops in a container of their own: CPU load that touches
# nothing on the request path. If a busy loop raises the cost of a request, the cause
# is competition for CPU cores, not anything in the request path.
#
# Prints the report and saves it in load/results/cpu/. Puts normal settings back at the end.
set -euo pipefail
cd "$(dirname "$0")/.."

RUBY_REPLICAS="${RUBY_REPLICAS:-3}" RATE="${RATE:-6000}" BURN="${BURN:-0}"
out="load/results/cpu/$(date +%Y%m%d-%H%M%S)-x$RUBY_REPLICAS-$RATE"
if ((BURN > 0)); then out="$out-burn$BURN"; fi
mkdir -p "$out"
k6pid=""

restore() {
  [[ -n "$k6pid" ]] && kill "$k6pid" 2>/dev/null
  docker rm -f burner >/dev/null 2>&1 || true
  echo "Putting things back: normal settings, every service running..."
  (unset CACHE_ENABLED READ_REPLICA_ENABLED RATE_LIMIT_ENABLED RUBY_REPLICAS CLICKS_ENABLED CLICKS_REDIS_URL QUEUE_MAXMEMORY CLICK_BATCH CLICK_LINGER EDGE_CACHE_SECONDS REDIS_TIMEOUT DB_STATEMENT_TIMEOUT DB_SHARDS
   docker compose up -d --wait >/dev/null 2>&1) || echo "  docker compose up -d --wait failed; check docker compose ps" >&2
}
trap restore EXIT
trap 'exit 130' INT TERM

echo "Settings: $RUBY_REPLICAS app instance(s), $RATE req/s, $BURN busy loop(s); one database; cache, replica and rate limiter off."
export RUBY_REPLICAS CACHE_ENABLED=false READ_REPLICA_ENABLED=false RATE_LIMIT_ENABLED=false DB_SHARDS=0
docker compose up -d --wait >/dev/null 2>&1
sleep 8 # nginx asks Docker's DNS for the app instances every 5 s

docker rm -f burner >/dev/null 2>&1 || true
if ((BURN > 0)); then
  # nginx's image is already here (no download) and has a shell.
  docker run -d --rm --name burner --entrypoint sh "$(docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q lb)")" \
    -c "for i in \$(seq $BURN); do (while :; do :; done) & done; wait" >/dev/null
fi

snapshot() {
  for svc in ruby lb db cache; do
    for id in $(docker compose ps -q "$svc"); do
      echo "cpu $svc $id $(docker exec "$id" sh -c 'grep usage_usec /sys/fs/cgroup/cpu.stat' | awk '{print $2}')"
    done
  done
  if ((BURN > 0)); then
    echo "cpu burner burner $(docker exec burner sh -c 'grep usage_usec /sys/fs/cgroup/cpu.stat' | awk '{print $2}')"
  fi
  # /proc/net/tcp: field 2 = local ip:port, 3 = remote, 4 = state (01 ESTABLISHED, 06 TIME_WAIT); 1F40 = port 8000
  docker compose exec -T lb cat /proc/net/tcp | awk '$3 ~ /:1F40$/ { if ($4 == "01") o++; if ($4 == "06") c++ } END { print "nginx", o+0, c+0 }'
  for id in $(docker compose ps -q ruby); do
    docker exec "$id" cat /proc/net/tcp | awk '$2 ~ /:1F40$/ && $4 == "06" { c++ } END { print "puma", c+0 }'
  done
  echo "vm $(docker compose exec -T lb head -1 /proc/stat)" # the whole Docker VM, all containers
  echo "k6 $(ps -o cputime= -p "$k6pid" | tr -d ' ')"
}

echo "Sending $RATE req/s for 60 s; measuring from 20 s to 50 s..."
k6 run -q -e RATE="$RATE" -e DURATION=60s load/load.js > "$out/k6.txt" 2>&1 &
k6pid=$!
sleep 20
t1=$(date +%s); snapshot > "$out/start.txt"
sleep 30
t2=$(date +%s); snapshot > "$out/end.txt"
wait "$k6pid" || true
k6pid=""
requests=$(docker compose logs --no-log-prefix --since "$t1" --until "$t2" lb 2>/dev/null | grep -c 'upstream=' || true)

vm_cores=$(docker compose exec -T lb nproc)

python3 - "$out" "$((t2 - t1))" "$requests" "$vm_cores" <<'EOF' | tee "$out/report.txt"
import sys
out, window, requests, cores = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])

def read(name):
    cpu, other = {}, {}
    for line in open(f"{out}/{name}.txt"):
        f = line.split()
        if f[0] == "cpu":
            cpu[(f[1], f[2])] = int(f[3])
        else:
            other.setdefault(f[0], []).append(f[1:])
    return cpu, other

def seconds(cputime):  # ps prints 0:12.34 or 1:02:03.45
    total = 0.0
    for part in cputime.split(":"):
        total = total * 60 + float(part)
    return total

c1, o1 = read("start")
c2, o2 = read("end")
print(f"{requests / window:,.0f} requests/s in the {window} s window")
print(f"{'':8} {'cores busy (each instance)':28} CPU per request")
by_service = {}
for key in c2:
    if key in c1:
        by_service.setdefault(key[0], []).append((c2[key] - c1[key]) / 1e6)
for service, secs in by_service.items():
    each = " / ".join(f"{s / window:.2f}" for s in secs)
    per_request = f"{sum(secs) / requests * 1e6:,.0f} µs" if requests else "-"
    print(f"{service:8} {each:28} {per_request}")
vm1, vm2 = [int(x) for x in o1["vm"][0][1:]], [int(x) for x in o2["vm"][0][1:]]
d = [b - a for a, b in zip(vm1, vm2)]
busy = (sum(d) - d[3] - d[4]) / sum(d) * cores  # all time minus idle and iowait
k6 = (seconds(o2["k6"][0][0]) - seconds(o1["k6"][0][0])) / window
print(f"Whole Docker VM: {busy:.1f} of {cores} cores busy. k6 (on macOS, outside the VM): {k6:.2f} cores.")
nginx_open, nginx_closed = (int(x) for x in o2["nginx"][0])
puma_closed = sum(int(x[0]) for x in o2["puma"])
print(f"nginx -> app connections: {nginx_open} open; closed in the last ~60 s: "
      f"{nginx_closed} by nginx, {puma_closed} by Puma.")
EOF
grep -E '^(reads|errors|dropped|verdict)' "$out/k6.txt" | sed 's/^/k6: /'
echo "Saved in $out/"
