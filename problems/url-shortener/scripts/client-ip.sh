#!/bin/bash
# Which client IP do the apps see, and does each client get its own rate limit?
# The rate limiter keeps one Redis key per client IP (ratelimit:shorten:<ip>), so
# the keys show who the apps think sent each write.
#
#   ./scripts/client-ip.sh
#
# 1. One write each way: direct to the origin (:8080), through the edge (:8081),
#    and both again with a forged X-Forwarded-For. Prints the key each one made.
# 2. Client A (this Mac) sends 35 writes through the edge, past its burst of 30;
#    then client B, a container on the edge's network (another machine, as far as
#    the edge knows), sends one. B should get 201, not A's 429.
#
# Before the origin trusted the edge's X-Forwarded-For (nginx/conf.d/default.conf,
# set_real_ip_from), every client through the edge was the edge's address, so B got
# 429. Needs the rate limiter on (the default). Uses only the local nginx image.
set -euo pipefail
cd "$(dirname "$0")/.."

keys() { docker compose exec -T cache sh -c "redis-cli --scan --pattern 'ratelimit:*'" | tr -d '\r' | sort | tr '\n' ' '; }
clear_keys() { docker compose exec -T cache sh -c "redis-cli --scan --pattern 'ratelimit:*' | xargs -r redis-cli DEL" >/dev/null; }
post() { # post <base> [extra curl args...]
  curl -s -o /dev/null -w '%{http_code}' -X POST "$1/shorten" -H 'Content-Type: application/json' \
    "${@:2}" -d '{"url":"https://example.com/client-ip"}'
}
trap clear_keys EXIT

echo "1. The client IP the apps see:"
for way in "direct to the origin (:8080)|http://localhost:8080|" \
           "through the edge (:8081)|http://localhost:8081|" \
           "through the edge, forged X-Forwarded-For: 6.6.6.6|http://localhost:8081|X-Forwarded-For: 6.6.6.6" \
           "direct to the origin, forged X-Forwarded-For: 6.6.6.6|http://localhost:8080|X-Forwarded-For: 6.6.6.6"; do
  IFS='|' read -r label base header <<<"$way"
  clear_keys
  if [[ -n "$header" ]]; then status=$(post "$base" -H "$header"); else status=$(post "$base"); fi
  printf '   %-54s %s  key: %s\n' "$label" "$status" "$(keys)"
done

echo "2. Two clients through the edge:"
clear_keys
codes=$(for _ in $(seq 35); do post http://localhost:8081; echo; done | sort | uniq -c | awk '{printf "%s x %s, ", $1, $2}')
echo "   client A (this Mac), 35 writes: ${codes%, }"
b=$(docker run --rm --network url-shortener_edge "$(docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q edge)")" sh -c \
  "wget -S -O /dev/null --header 'Content-Type: application/json' --post-data '{\"url\":\"https://example.com/b\"}' \
   http://edge/shorten 2>&1 | grep -m1 'HTTP/'; hostname -i")
echo "   client B ($(tail -1 <<<"$b")), 1 write: $(head -1 <<<"$b" | sed 's/^ *//')"
echo "   rate-limit keys: $(keys)"
