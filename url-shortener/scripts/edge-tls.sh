#!/bin/bash
# TLS at the edge: what does a handshake cost, with and without keep-alive?
#
#   ./scripts/edge-tls.sh
#
# 1. One request at a time (scripts/tls_timing.rb, in a container on the edge's
#    network): TCP connect, TLS handshake and the request, timed by the client, and
#    the edge's CPU per request from its cgroup. For a new connection over HTTP, over
#    HTTPS with a full handshake and with a resumed session, and for keep-alive.
# 2. Under load (load/tls.js from the Mac, RATE reads/s for DURATION): what clients
#    wait, and the edge's CPU, for HTTPS with keep-alive and with a new connection per
#    request.
# Both with the default ECDSA certificate, then the handshake cases again with RSA
# (EDGE_TLS_KEY=rsa). The edge cache stays off, so every read also goes to the origin:
# the same work in every case except the connection.
#
# Settings (environment): N (requests per case in part 1, default 1000), RATE
# (default 200), DURATION (default 20s). Puts the ECDSA certificate back at the end.
# Run from the url-shortener folder with the stack up and load/codes.json seeded.
set -euo pipefail
cd "$(dirname "$0")/.."

N="${N:-1000}" RATE="${RATE:-200}" DURATION="${DURATION:-20s}"
code=$(python3 -c 'import json; print(json.load(open("load/codes.json"))[3])')
app_image=$(docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q ruby | head -1)")

restore() {
  echo "Putting things back: the ECDSA certificate..."
  (unset EDGE_TLS_KEY; docker compose up -d --wait edge-cert edge >/dev/null 2>&1) ||
    echo "  docker compose up -d --wait failed; check docker compose ps" >&2
}
trap restore EXIT
trap 'exit 130' INT TERM

edge_cpu() { docker compose exec -T edge cat /sys/fs/cgroup/cpu.stat | awk '/^usage_usec/ {print $2}'; }
use_key() { # use_key ecdsa|rsa: a certificate with that key; the edge restarts to load it
  EDGE_TLS_KEY=$1 docker compose up -d --wait edge-cert edge >/dev/null 2>&1
  sleep 6 # the edge asks Docker's DNS for lb every 5 s after a start
}

one_at_a_time() { # one_at_a_time CASE...: a row each, plus the edge's CPU per request
  local case before row
  for case in "$@"; do
    before=$(edge_cpu)
    row=$(docker run --rm --network url-shortener_edge -v "$PWD/scripts/tls_timing.rb:/tls_timing.rb:ro" \
      "$app_image" ruby /tls_timing.rb "$code" "$N" "$case" --no-header)
    printf '%s   edge CPU %4d µs/request\n' "$row" $(( ($(edge_cpu) - before) / N ))
  done
}

under_load() { # under_load LABEL BASE NEW_CONNECTIONS
  local before since out log
  since=$(date +%s) before=$(edge_cpu)
  out=$(k6 run -q -e BASE="$2" -e NEW_CONNECTIONS="$3" -e RATE="$RATE" -e DURATION="$DURATION" load/tls.js 2>&1)
  local used=$(( $(edge_cpu) - before ))
  sleep 1
  log=$(docker compose logs --no-log-prefix --since "$since" edge 2>/dev/null | grep '"GET /' || true)
  python3 - "$1" "$out" "$log" "$used" "${DURATION%s}" <<'PY'
import re, sys
label, out, log, used, secs = sys.argv[1], sys.argv[2], sys.argv[3].splitlines(), int(sys.argv[4]), int(sys.argv[5])
def k6(name, stat):
    m = re.search(rf"^{name}\s.*?{stat} ([\d.]+) ms", out, re.M)
    return float(m.group(1)) if m else float("nan")
new = sum(line.endswith("conn_req=1") for line in log)
full = sum(line.endswith("conn_req=1") and "resumed=." in line for line in log)
print(f"  {label:34} {len(log):6,} {new:7,} {full:7,}   {k6('waited', 'p50'):6.2f} {k6('waited', 'p99'):6.2f}"
      f"   {used / max(len(log), 1):5.0f} µs   {used / 1e6 / secs:.3f} cores")
PY
}

echo "TLS at the edge. Short code /$code; the edge cache is off (EDGE_CACHE_SECONDS=0)."
echo
echo "1. One request at a time, $N per case, from a container on the edge's network. Medians, ms:"
printf '  %-40s %8s %8s %8s %8s  %9s\n' "" connect tls request total "total p90"
use_key ecdsa
echo "  ECDSA P-256 certificate:"
one_at_a_time http-new https-full https-resumed http-keepalive https-keepalive
use_key rsa
echo "  RSA 2048 certificate:"
one_at_a_time https-full https-resumed

echo
echo "2. Under load: $RATE reads/s for $DURATION from k6 on the Mac (through Docker Desktop's port proxy):"
printf '  %-34s %6s %7s %7s   %6s %6s   %8s   %s\n' "" requests "new conn" "full TLS" "p50 ms" "p99 ms" "edge CPU" "edge cores"
use_key ecdsa
under_load "HTTPS, keep-alive" https://localhost:8443 0
under_load "HTTPS, new connection, ECDSA" https://localhost:8443 1
use_key rsa
under_load "HTTPS, new connection, RSA" https://localhost:8443 1
echo "  (p50/p99: connect + TLS + request, what k6 waited. k6 never resumes a TLS session.)"
