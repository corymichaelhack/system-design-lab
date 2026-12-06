# API contract

Every implementation in `apps/` must behave exactly like this. That's what lets
any of them sit behind the load balancer and pass the same tests.

## Endpoints

### `POST /shorten`

Request: `Content-Type: application/json`, body `{"url": "https://example.com/a/long/path"}`.
Parse the body as JSON even if the `Content-Type` header is missing or different
(`curl -d` sends form encoding by default).

| Response | When |
| --- | --- |
| `201 Created`, body `{"code": "100000", "short_url": "http://localhost:8080/100000"}` | The URL is valid and was stored |
| `400 Bad Request`, body `{"error": "<reason>"}` | Body isn't JSON, `url` is missing, isn't `http`/`https`, or is longer than 2048 characters |

### `GET /{code}`

| Response | When |
| --- | --- |
| `302 Found`, header `Location: <long_url>` | The code exists and hasn't expired |
| `404 Not Found` | Unknown or expired code |

Why 302 and not 301: browsers cache a 301 forever, so repeat clicks would never
reach us and click analytics would undercount.

### `GET /healthz`

`200 OK`, body `ok`. Used by Docker and nginx health checks.

## Code generation

1. Reserve an id: `SELECT nextval('urls_id_seq')`.
2. Encode it in base62, most significant digit first, with this alphabet:
   `0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`
3. Store it: `INSERT INTO urls (id, code, long_url) VALUES ($1, $2, $3)`.

The sequence starts at 62^5 (916132832), so the first code is `100000` and every
code is at least 6 characters. All implementations must produce the same code for
the same id.

Trade-off to remember: sequential ids make codes guessable. Random codes or a
pre-generated key pool fix that at the cost of an extra read or more moving parts.

## Configuration

| Variable | Example | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://app:app@db:5432/shortener` | Postgres connection |
| `REDIS_URL` | `redis://cache:6379` | Redis connection (used from Weekend 2) |
| `BASE_URL` | `http://localhost:8080` | Prefix for `short_url` |
| `PORT` | `8000` | Port the app listens on inside its container |
