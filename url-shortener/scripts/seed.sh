#!/usr/bin/env bash
# Seeds the shared database with N links and writes their codes to load/codes.json.
# With DB_SHARDS, it then copies db's links to the shards, in the layout the apps
# use: the links are on both sides, so the load test finds its codes with either.
#
#   ./scripts/seed.sh           # 100,000 links
#   ./scripts/seed.sh 1000000   # a million, to see how the database copes
#
# Run it from the url-shortener folder with the stack up. Running it again adds
# N more links and replaces codes.json with the new batch.
set -euo pipefail

count="${1:-100000}"
mkdir -p load

# Write to a temporary file and move it into place only on success: a plain
# `> load/codes.json` empties the old file before Docker even starts, so a failed
# seed would leave the load test with nothing.
tmp="$(mktemp load/codes.json.XXXXXX)"
trap 'rm -f "$tmp"' EXIT

# -T: no terminal, so stdout (the JSON) can be redirected into a file cleanly.
docker compose exec -T ruby bundle exec ruby bin/seed.rb "$count" > "$tmp"
mv "$tmp" load/codes.json

echo "Wrote $(wc -c < load/codes.json | tr -d ' ') bytes to load/codes.json"
# Credentials come from the db container's own environment, as in smoke.sh.
docker compose exec -T db sh -c \
  'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT '"'"'Total links in the database: '"'"' || count(*) FROM urls"'

# Inside an app instance, the backfill has the apps' own shard settings. It copies
# only what the shards don't have yet.
if [[ "$(docker compose exec -T ruby printenv DB_SHARDS)" =~ ^[1-9] ]]; then
  docker compose exec -T ruby ruby - < scripts/shard_backfill.rb
else
  echo "The apps use one database (DB_SHARDS=0), so the shards weren't filled"
fi
