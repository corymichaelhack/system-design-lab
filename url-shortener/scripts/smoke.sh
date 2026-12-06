#!/usr/bin/env bash
# API correctness checks: validates one running implementation against CONTRACT.md,
# including response fields, redirects, invalid input and expiry. Run before load tests.
# This script is independent of k6; load.js measures performance and ceiling.sh sweeps rates.
#
#   ./scripts/smoke.sh                        # through nginx on :8080
#   ./scripts/smoke.sh http://localhost:8002  # another implementation's direct port
#
# Requires curl, Python 3 (JSON parsing), and Docker Compose. Run from url-shortener
# with the stack up (docker compose up -d). The expiry check edits that stack's DB,
# so BASE must point at an app using it. DB credentials come from the db container.
set -uo pipefail

BASE="${1:-http://localhost:8080}"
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
shorten()   { curl -s -w '\n%{http_code}' -X POST "$BASE/shorten" -H 'Content-Type: application/json' -d "$1"; }

echo "Testing $BASE"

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

if ! updated="$(docker compose exec -T db sh -c \
  'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -Atq --set=code="$1"' \
  sh "$expiring" <<'SQL'
WITH expired AS (
  UPDATE urls SET expires_at = now() - interval '1 minute'
  WHERE code = :'code' RETURNING id
)
SELECT count(*) FROM expired;
SQL
)"; then
  echo "Failed to update expiry fixture in the Compose database" >&2
  exit 1
fi
check "expiry update affects one row" 1 "$updated"
[[ "$updated" == 1 ]] || exit 1
# The redirect above cached this link. Changing the database behind the cache's
# back leaves that copy stale, so invalidate it, as an "expire link" action would
# (cache key format: CONTRACT.md, Caching).
docker compose exec -T cache redis-cli DEL "url:$expiring" >/dev/null
check "expired code returns 404" 404 "$(status_of "$BASE/$expiring")"

echo
echo "$pass passed, $fail failed"
[[ $fail -eq 0 ]]
