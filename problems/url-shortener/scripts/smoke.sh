#!/usr/bin/env bash
# API correctness checks: validates one running implementation against CONTRACT.md,
# including response fields, redirects, invalid input and expiry. Run before load tests.
# This script is independent of k6; load.js measures performance and ceiling.sh sweeps rates.
#
#   ./scripts/smoke.sh                        # through nginx on :8080
#   ./scripts/smoke.sh http://localhost:8081  # through the edge: passes with its cache off
#   ./scripts/smoke.sh https://localhost:8443 # the same over TLS (self-signed: not verified)
#   ./scripts/smoke.sh http://localhost:8002  # another implementation's direct port
#
# Through the edge with EDGE_CACHE_SECONDS above 0, two checks fail, by design: the edge
# answers repeat redirects, so their clicks aren't counted, and it keeps redirecting a
# link the check expires in Postgres until purged (README, The edge).
#
# Requires curl, Python 3 (JSON parsing), and Docker Compose. Run from url-shortener
# with the stack up (docker compose up -d). The expiry check edits the database that
# holds the links: db, or with DB_SHARDS every running shard (only the code's shard
# has its row). So BASE must point at an app using this stack, and the Ruby app's
# DB_SHARDS says which. DB credentials come from each database's container.
set -uo pipefail

BASE="${1:-http://localhost:8080}"
# The edge's certificate is self-signed (edge-cert in docker-compose.yml): don't verify it.
if [[ $BASE == https://* ]]; then curl() { command curl -k "$@"; }; fi
pass=0
fail=0

command -v python3 >/dev/null || { echo "Python 3 is required to parse API responses" >&2; exit 1; }

json_string() { # json_string <field>: read a JSON object from stdin, print its string field
  python3 -c '
import json, sys
try:
    body = json.load(sys.stdin)
    value = body[sys.argv[1]]
    if not isinstance(value, str):
        raise ValueError("field must be a string")
    print(value)
except (ValueError, TypeError, KeyError) as error:
    print(f"Invalid API response for {sys.argv[1]}: {error}", file=sys.stderr)
    sys.exit(1)
' "$1"
}

check() { # check <name> <expected> <actual>
  if [[ "$2" == "$3" ]]; then
    printf '  PASS  %-38s %s\n' "$1" "$3"
    pass=$((pass + 1))
  else
    printf '  FAIL  %-38s expected %s, got %s\n' "$1" "$2" "$3"
    fail=$((fail + 1))
  fi
}

status_of() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# SQL helpers. Each runs inside a database's container and uses its credentials;
# the replica is reached from db over the Docker network. Codes are validated as
# base62 before they appear in SQL.
sql_on() { docker compose exec -T "$1" sh -c \
  'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -Atq -c "$1"' sh "$2"; }
primary() { sql_on db "$1"; }
replica() { docker compose exec -T db sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -h db-replica -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -Atq -c "$1"' sh "$1"; }
has_replica() { [[ "$(replica 'SELECT pg_is_in_recovery()' 2>/dev/null)" == t ]]; }

wait_for_replica() { # until the replica has replayed all the primary has written (max 5 s)
  has_replica || return 0
  local lsn
  lsn="$(primary 'SELECT pg_current_wal_lsn()')" || return 1
  for _ in {1..50}; do
    [[ "$(replica "SELECT pg_last_wal_replay_lsn() >= '$lsn'")" == t ]] && return 0
    sleep 0.1
  done
  echo "The replica did not catch up within 5 s" >&2
  return 1
}
shorten()   { curl -s -w '\n%{http_code}' -X POST "$BASE/shorten" -H 'Content-Type: application/json' -d "$1"; }
clicks_of() { # clicks_of <code>: the clicks field of GET /{code}/stats, or the HTTP status if not 200
  local body; body="$(curl -s -w '\n%{http_code}' "$BASE/$1/stats")"
  [[ "$(tail -n1 <<<"$body")" == 200 ]] || { tail -n1 <<<"$body"; return; }
  sed '$d' <<<"$body" | python3 -c 'import json, sys; print(json.load(sys.stdin).get("clicks"))'
}

# Where the links are: db, or with DB_SHARDS (CONTRACT.md, Sharding) every running shard.
if [[ "$(docker compose exec -T ruby printenv DB_SHARDS 2>/dev/null)" =~ ^[1-9] ]]; then
  read -ra link_dbs <<<"$(docker compose ps --services --status running | grep '^shard-' | sort | tr '\n' ' ')"
  sharded=true
else
  link_dbs=(db)
  sharded=false
fi

echo "Testing $BASE (links on ${link_dbs[*]})"

# This script creates ~15 links from one client (your machine). Empty the rate-limit
# buckets first so they fit in the burst however often it runs (CONTRACT.md, Rate limiting).
docker compose exec -T cache sh -c "redis-cli --scan --pattern 'ratelimit:*' | xargs -r redis-cli DEL" >/dev/null

echo "GET /healthz"
check "returns 200" 200 "$(status_of "$BASE/healthz")"
check "body is ok" ok "$(curl -s "$BASE/healthz")"

echo "POST /shorten"
response="$(shorten '{"url":"https://example.com/a/long/path"}')"
body="${response%$'\n'*}" # curl appends the status on its own line; JSON may span many lines
check "valid URL returns 201" 201 "$(tail -n1 <<<"$response")"
code="$(json_string code <<<"$body")" || exit 1
short_url="$(json_string short_url <<<"$body")" || exit 1
check "code is 6-16 base62 chars" yes "$([[ "$code" =~ ^[0-9a-zA-Z]{6,16}$ ]] && echo yes || echo "no ($code)")"
check "short_url ends with the code" yes "$([[ -n "$code" && "$short_url" == *"/$code" ]] && echo yes || echo no)"

check "JSON without Content-Type returns 201" 201 \
  "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/shorten" -d '{"url":"https://example.com/no-header"}')"

too_long="https://example.com/$(printf 'a%.0s' {1..2040})"
check "body not JSON returns 400" 400 "$(shorten 'hello' | tail -n1)"
check "missing url returns 400" 400 "$(shorten '{}' | tail -n1)"
check "ftp:// URL returns 400" 400 "$(shorten '{"url":"ftp://example.com"}' | tail -n1)"
check "URL over 2048 chars returns 400" 400 "$(shorten "{\"url\":\"$too_long\"}" | tail -n1)"

echo "GET /{code}"
check "known code returns 302" 302 "$(status_of "$BASE/$code")"
check "Location is the long URL" "https://example.com/a/long/path" \
  "$(curl -s -o /dev/null -w '%{redirect_url}' "$BASE/$code")"
check "unknown code returns 404" 404 "$(status_of "$BASE/ZZZZZZZZ")"
check "non-base62 code returns 404" 404 "$(status_of "$BASE/abc-def")"

# Each redirect adds a click event; the click worker counts them a batch later, so
# wait for the count (up to 10 s) instead of expecting it at once.
echo "GET /{code}/stats"
counted="$(shorten '{"url":"https://example.com/counted"}' | sed '$d' | json_string code)"
check "new link has 0 clicks" 0 "$(clicks_of "$counted")"
for _ in 1 2 3; do status_of "$BASE/$counted" >/dev/null; done
for _ in $(seq 20); do [[ "$(clicks_of "$counted")" == 3 ]] && break; sleep 0.5; done
check "3 redirects are counted as 3 clicks" 3 "$(clicks_of "$counted")"
check "unknown code's stats return 404" 404 "$(status_of "$BASE/ZZZZZZZZ/stats")"
check "non-base62 code's stats return 404" 404 "$(status_of "$BASE/abc-def/stats")"

# Read-your-writes with a lagging replica. Pause the replica's replay so it falls
# behind, create a link, and read it at once: the app must find it on the primary,
# not answer 404 (and cache "not found" for 30 s). Inside Docker, lag is usually
# under a millisecond, so without the pause this check would pass by luck.
echo "Read replica"
if $sharded; then
  echo "  SKIP  the shards have no read replicas"
elif has_replica; then
  trap 'replica "SELECT pg_wal_replay_resume()" >/dev/null 2>&1' EXIT # never leave replay paused
  replica 'SELECT pg_wal_replay_pause()' >/dev/null
  response="$(shorten '{"url":"https://example.com/fresh"}')"
  fresh="$(json_string code <<<"${response%$'\n'*}")" || exit 1
  [[ "$fresh" =~ ^[0-9a-zA-Z]{6,16}$ ]] || { echo "Invalid code: $fresh" >&2; exit 1; }
  check "new link not yet on the paused replica" 0 "$(replica "SELECT count(*) FROM urls WHERE code = '$fresh'")"
  check "new link redirects at once" 302 "$(status_of "$BASE/$fresh")"
  replica 'SELECT pg_wal_replay_resume()' >/dev/null
  trap - EXIT
else
  echo "  SKIP  no read replica running"
fi

# A Postgres restart closes every connection. Do the same without the downtime:
# close the app's connections on every database it uses. The next requests must
# succeed, because the app reconnects, rather than fail until the app restarts.
# Fresh links are read once each, so the reads use the database, not the cache.
echo "Dropped database connections"
drop_connections() { # drop_connections <SQL helper and its arguments>: prints how many it closed
  "$@" "SELECT count(*) FILTER (WHERE pg_terminate_backend(pid, 1000)) FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND datname = current_database() AND pid <> pg_backend_pid()"
}
if $sharded; then
  closed=""
  for d in "${link_dbs[@]}"; do closed+="${closed:+, }$(drop_connections sql_on "$d") on $d"; done
  echo "  closed $closed"
else
  echo "  closed $(drop_connections primary) on the primary, $(has_replica && drop_connections replica || echo 0) on the replica"
fi
writes=0
reads=0
for i in {1..6}; do # 6 = two per instance with 3 instances behind nginx
  response="$(shorten "{\"url\":\"https://example.com/reconnect/$i\"}")"
  [[ "${response##*$'\n'}" == 201 ]] || continue
  writes=$((writes + 1))
  new="$(json_string code <<<"${response%$'\n'*}")" || continue
  [[ "$new" =~ ^[0-9a-zA-Z]{6,16}$ ]] || continue
  [[ "$(status_of "$BASE/$new")" == 302 ]] && reads=$((reads + 1))
done
check "writes after dropped connections" "6 of 6" "$writes of 6"
check "reads after dropped connections" "6 of 6" "$reads of 6"

# Expiry needs a real, working row in this stack before we age it. A setup failure
# must fail the suite, rather than letting an unrelated 404 count as an expiry pass.
response="$(shorten '{"url":"https://example.org/expires"}')"
fixture_status="${response##*$'\n'}"
check "expiry fixture returns 201" 201 "$fixture_status"
[[ "$fixture_status" == 201 ]] || exit 1
expiring="$(json_string code <<<"${response%$'\n'*}")" || exit 1
if [[ ! "$expiring" =~ ^[0-9a-zA-Z]{6,16}$ ]]; then
  echo "Invalid code for expiry fixture: $expiring" >&2
  exit 1
fi
fixture_status="$(status_of "$BASE/$expiring")"
check "expiry fixture initially redirects" 302 "$fixture_status"
[[ "$fixture_status" == 302 ]] || exit 1

updated=0
for d in "${link_dbs[@]}"; do # sharded, only the code's shard has the row
  if ! n="$(docker compose exec -T "$d" sh -c \
    'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -Atq --set=code="$1"' \
    sh "$expiring" <<'SQL'
WITH expired AS (
  UPDATE urls SET expires_at = now() - interval '1 minute'
  WHERE code = :'code' RETURNING code
)
SELECT count(*) FROM expired;
SQL
  )"; then
    echo "Failed to update expiry fixture on $d" >&2
    exit 1
  fi
  updated=$((updated + n))
done
check "expiry update affects one row" 1 "$updated"
[[ "$updated" == 1 ]] || exit 1
# The redirect above cached this link. Changing the database behind the cache's
# back leaves that copy stale, so invalidate it, as an "expire link" action would
# (cache key format: CONTRACT.md, Caching). Wait for the replica first: if the key
# were deleted while the replica still had the old row, the next read could copy
# that stale row straight back into the cache.
$sharded || wait_for_replica || exit 1
docker compose exec -T cache redis-cli DEL "url:$expiring" >/dev/null
check "expired code returns 404" 404 "$(status_of "$BASE/$expiring")"

# The limit is per client IP. Everything from this machine arrives from one address,
# so the second client is curl inside the nginx container (127.0.0.1). One `exec`
# for the whole burst: separate execs take long enough for tokens to refill.
echo "Rate limit"
if [[ "$(docker compose exec -T ruby printenv RATE_LIMIT_ENABLED)" == true ]]; then
  burst="$(docker compose exec -T ruby printenv RATE_LIMIT_BURST)"
  docker compose exec -T cache redis-cli DEL ratelimit:shorten:127.0.0.1 >/dev/null
  codes="$(docker compose exec -T lb sh -c '
    for i in $(seq "$1"); do
      curl -s -o /dev/null -w "%{http_code} " -H "Content-Type: application/json" \
        -d "{\"url\":\"https://example.com/limited/$i\"}" http://127.0.0.1/shorten
    done' sh "$((burst + 1))")"
  check "burst of $burst accepted" "$burst" "$(grep -o 201 <<<"$codes" | wc -l | tr -d ' ')"
  check "request $((burst + 1)) refused" 429 "$(awk '{print $NF}' <<<"$codes")"
  limited="$(docker compose exec -T lb curl -s -i -H 'Content-Type: application/json' \
    -d '{"url":"https://example.com/limited"}' http://127.0.0.1/shorten)"
  check "429 has Retry-After in seconds" yes \
    "$(grep -qiE '^retry-after: [1-9][0-9]*' <<<"$limited" && echo yes || echo no)"
  check "forged X-Forwarded-For still refused" 429 "$(docker compose exec -T lb curl -s -o /dev/null \
    -w '%{http_code}' -H 'X-Forwarded-For: 198.51.100.7' -H 'Content-Type: application/json' \
    -d '{"url":"https://example.com/limited"}' http://127.0.0.1/shorten)"
  check "other clients unaffected" 201 "$(shorten '{"url":"https://example.com/not-limited"}' | tail -n1)"
else
  echo "  SKIP  RATE_LIMIT_ENABLED is not true"
fi

echo
echo "$pass passed, $fail failed"
[[ $fail -eq 0 ]]
