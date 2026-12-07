#!/bin/bash
# Removes codes from the edge's cache, so the next request for each goes to the
# origin. Use it whenever a link changes after the edge may have cached it, e.g. a
# phishing link taken down: Postgres and Redis forget it at once, but the edge would
# keep redirecting it until its s-maxage ran out (up to EDGE_CACHE_SECONDS).
#
#   ./scripts/edge-purge.sh 102Kwl [more codes...]
#
# Open-source nginx has no purge command. It keeps each entry in a file named by the
# MD5 of its cache key (the path, see edge/default.conf), in folders named by the
# hash's last characters (levels=1:2). Deleting the file is a purge: nginx treats a
# missing file as a miss and asks the origin again.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -gt 0 ]] || { echo "Usage: $0 CODE..." >&2; exit 2; }

for code in "$@"; do
  docker compose exec -T edge sh -c '
    hash=$(printf "%s" "/$1" | md5sum | cut -c1-32)
    file=/var/cache/nginx/edge/$(echo "$hash" | cut -c32)/$(echo "$hash" | cut -c30-31)/$hash
    if rm "$file" 2>/dev/null; then echo "purged /$1"; else echo "not in the edge cache: /$1"; fi
  ' sh "$code"
done
