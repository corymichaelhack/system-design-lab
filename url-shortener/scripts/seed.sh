#!/usr/bin/env bash
# Seeds the shared database with N links and writes their codes to load/codes.json.
#
#   ./scripts/seed.sh           # 100,000 links
#   ./scripts/seed.sh 1000000   # a million, to see how the database copes
#
# Run it from the url-shortener folder with the stack up. Running it again adds
# N more links and replaces codes.json with the new batch.
set -euo pipefail

count="${1:-100000}"
mkdir -p load

# -T: no terminal, so stdout (the JSON) can be redirected into a file cleanly.
docker compose exec -T ruby bundle exec ruby bin/seed.rb "$count" > load/codes.json

echo "Wrote $(wc -c < load/codes.json | tr -d ' ') bytes to load/codes.json"
docker compose exec -T db psql -U app -d shortener -tAc \
  "SELECT 'Total links in the database: ' || count(*) FROM urls"
