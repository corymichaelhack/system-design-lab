#!/usr/bin/env bash
# Checks one running implementation against CONTRACT.md and prints PASS/FAIL per check.
#
#   ./scripts/smoke.sh                        # the Ruby app, directly on :8001
#   ./scripts/smoke.sh http://localhost:8080  # whatever sits behind nginx
#
# Run it from the url-shortener folder with the stack up (docker compose up -d).
set -uo pipefail

BASE="${1:-http://localhost:8001}"
pass=0
fail=0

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
body="$(head -n1 <<<"$response")"
code="$(sed -E 's/.*"code":"([^"]+)".*/\1/' <<<"$body")"
check "valid URL returns 201" 201 "$(tail -n1 <<<"$response")"
check "code is 6+ base62 chars" yes "$([[ "$code" =~ ^[0-9a-zA-Z]{6,}$ ]] && echo yes || echo "no ($code)")"
check "short_url ends with the code" yes "$([[ "$body" == *"/$code\""* ]] && echo yes || echo no)"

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

# Expiry needs a row we can age, so this check edits the database directly.
expiring="$(shorten '{"url":"https://example.org/expires"}' | head -n1 | sed -E 's/.*"code":"([^"]+)".*/\1/')"
docker compose exec -T db psql -U app -d shortener -qc \
  "UPDATE urls SET expires_at = now() - interval '1 minute' WHERE code = '$expiring'" >/dev/null
check "expired code returns 404" 404 "$(status_of "$BASE/$expiring")"

echo
echo "$pass passed, $fail failed"
[[ $fail -eq 0 ]]
