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
| `429 Too Many Requests`, header `Retry-After: <seconds>`, body `{"error": "<reason>"}` | This client used up its rate limit (see [Rate limiting](#rate-limiting)). Checked before anything else, so invalid requests count too |
| `503 Service Unavailable`, header `Retry-After: 1`, body `{"error": "database unavailable, try again"}` | The primary can't be reached (see [Database connections](#database-connections)) |

### `GET /{code}`

| Response | When |
| --- | --- |
| `302 Found`, header `Location: <long_url>` | The code exists and hasn't expired |
| `404 Not Found` | Unknown or expired code |
| `503 Service Unavailable`, as for `POST /shorten` | The link isn't in the cache, and the database that must answer can't be reached |

Why 302 and not 301: browsers cache a 301 forever, so repeat clicks would never
reach us and click analytics would undercount.

With `EDGE_CACHE_SECONDS` above 0, a 302 also carries
`Cache-Control: public, max-age=0, s-maxage=N`, so the edge (see [The edge](#the-edge))
may answer it for N seconds and browsers still ask every time. N is
`EDGE_CACHE_SECONDS`, capped at how long the answer stays true: the time left until
the link's `expires_at`, or for an answer from Redis, its key's remaining TTL (`PTTL`,
sent in the same round trip as the `GET`; that TTL never outlives the link). Under 1
second: no header. A redirect the edge answers never reaches the app, so its click
isn't counted.

Each 302 also records a click (see [Click tracking](#click-tracking)). Recording never
changes the response: a click that can't be recorded is dropped, not an error.

### `GET /{code}/stats`

| Response | When |
| --- | --- |
| `200 OK`, body `{"code": "102Elw", "clicks": 3, "last_click_at": "2026-12-07T13:04:26.349Z"}` | The code exists and hasn't expired. Before its first click: `"clicks": 0, "last_click_at": null` |
| `404 Not Found` | Unknown or expired code, or not a possible code |
| `503 Service Unavailable`, as for `POST /shorten` | The database that must answer can't be reached |

Read like a redirect: the replica first, the primary if the replica doesn't have the
code yet. Never cached. The counts trail the real clicks by about one worker batch.

### `GET /healthz`

`200 OK`, body `ok`. Used by Docker and nginx health checks.

Liveness only: "this process answers HTTP". It must **not** check Postgres or Redis.
Every instance shares them, so if they were in the check, one database restart would
mark every instance unhealthy at the same moment, even though cached reads still work,
and an orchestrator would restart or remove all of them. Database trouble shows up as
503s in the metrics instead.

### `GET /metrics`

Prometheus text format, scraped by Prometheus over the Docker network. nginx blocks
it from the outside (404 on :8080). Every implementation exposes these names, so one
Grafana dashboard covers all of them. The types:

- A counter only goes up. It starts again from 0 when the process restarts, and
  Prometheus's `rate()` allows for that.
- A gauge is a value at this moment.
- A histogram puts timings in buckets. Each bucket counts the timings up to its
  bound, for example up to 5 ms. From the buckets, Prometheus works out percentiles
  such as p99.

The names:

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `http_requests_total` | counter | `route`, `status` | Requests handled |
| `http_request_duration_seconds` | histogram | `route` | Time inside the app, request to response |
| `process_cpu_seconds_total` | counter | – | CPU time used; `rate()` of it = cores busy |
| `db_pool_size` | gauge | `pool` | Database connections in the pool; `pool` is `primary` or `replica` |
| `db_pool_in_use` | gauge | `pool` | Connections checked out right now |
| `db_pool_wait_seconds` | histogram | `pool` | Time a request waited for a free connection; buckets from 10 µs to 5 s |
| `cache_lookups_total` | counter | `result` | Redis lookups for `GET /{code}`: `hit`, `negative_hit`, `miss`, or `unavailable` (Redis down, read from Postgres) |
| `cache_writes_total` | counter | `result` | Cache fills after a miss: `stored`, `refused` (Redis answered with an error, usually out of memory), or `unavailable` (Redis didn't answer). Not counted when the lookup already found Redis down |
| `clicks_total` | counter | `result` | Redirects recorded as click events: `queued`, `refused` (the queue Redis answered with an error, usually full), or `unavailable` (it didn't answer) |
| `rate_limit_checks_total` | counter | `result` | Rate limit checks for `POST /shorten`: `allowed`, `limited` (answered 429), or `unavailable` (Redis down, not limiting) |

`route` is the route pattern (`GET /:code`), never the real path: one label value
per code would create a time series per link.

At startup, create these series at 0: `http_requests_total` for `GET /:code` with
`302`, `404`, `500`, `503`, `GET /:code/stats` with `200`, `404`, `500`, `503` and
`POST /shorten` with `201`, `400`, `429`, `500`, `503`, and `cache_lookups_total`,
`cache_writes_total`, `clicks_total` and `rate_limit_checks_total` for every `result`. A series that first appears at 1 has no
earlier sample, so `rate()` and `increase()` miss that first request: the first 503s
after a deploy would be invisible. Histogram buckets start at 0.25 ms:
`0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5`.

## Code generation

With shards (the default, see [Sharding](#sharding)), codes are `random`, below. On
one database (`DB_SHARDS=0`), unset `CODE_STRATEGY` means `sequence`:

1. Reserve an id: `SELECT nextval('urls_id_seq')`.
2. Encode it in base62, most significant digit first, with this alphabet:
   `0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ`
3. Store it: `INSERT INTO urls (id, code, long_url) VALUES ($1, $2, $3)`.

The sequence starts at 62^5 (916132832), so the first code is `100000` and every
code is at least 6 characters. All implementations must produce the same code for
the same id.

`CODE_STRATEGY` switches to another way of making codes, to compare them
(`./scripts/code-generation.sh`; results in the README). An implementation that
offers one must make codes the same way:

| `CODE_STRATEGY` | How | Round trips to a shared counter | Codes |
| --- | --- | --- | --- |
| `sequence` (default on one database) | Steps 1-3 above | One per link | 6 characters for the first 56 billion; consecutive |
| `ranges` | `SELECT nextval('url_id_blocks')` reserves ids N to N+999 (that sequence counts in thousands, from 10^10). Hand them out in order from memory, then reserve another block. Steps 2-3 | One per 1,000 links per instance | 6 characters; an instance that stops loses the rest of its block |
| `snowflake` | id = (milliseconds since 2026-01-01T00:00:00Z) << 22 \| worker << 12 \| counter. The worker is `nextval('snowflake_workers') % 1024`, taken once per process on its first write. The counter starts at 0 each millisecond; after 4,096 ids in one, wait for the next. If the clock steps back up to 10 ms, wait until it passes the last id's time; further back, refuse (500). Steps 2-3 | One per process | 10 characters (11 from May 2032); ordered by time |
| `random` (default with shards; the only one they take) | `CODE_LENGTH` (6-16, default 7) characters from the base62 alphabet, from a cryptographically secure generator. `INSERT INTO urls (code, long_url) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code`; no row back means the code was taken: try another, up to 5 times in all, then answer 500 | None | `CODE_LENGTH` characters; no order to guess |

The sequences for `ranges` and `snowflake` are in
[db/init/005_code_generation.sql](db/init/005_code_generation.sql).

## Reading from the replica

On one database (`DB_SHARDS=0`). The shards have no replicas.

- Writes (`POST /shorten`) go to the primary, `DATABASE_URL`.
- Lookups for `GET /{code}` go to the read replica, `DATABASE_REPLICA_URL`, unless
  `READ_REPLICA_ENABLED` is `false`.
- **If the replica doesn't find the code, look it up on the primary before answering
  404 or caching "not found".** The replica applies the primary's changes a few
  milliseconds late, so a link created a moment ago may not be there yet
  (read-your-writes). Found links never need the primary.
- **If the replica can't be reached, read from the primary.** After 3 failures in a
  row, skip the replica for 5 s, then try it again (a circuit breaker, as for Redis).
  Log once when the circuit opens and once when it closes.
- **Either node can be the primary**, so both connection strings list both nodes
  and say which role they want (libpq `target_session_attrs`): `read-write` for
  `DATABASE_URL`, `prefer-standby` for `DATABASE_REPLICA_URL`. Every reconnect asks
  again, so after a failover the same settings reach the new primary, with no
  restart. A client without this feature must find the primary itself, for
  example by asking each node `SELECT pg_is_in_recovery()`.
- **Read connections leave a node that was promoted.** A promotion keeps its open
  connections, so without this every read stays on the new primary. Before using a
  read connection, check the `in_hot_standby` parameter Postgres reports (14 and
  later); if it is `off`, reconnect. If that finds no standby, try again after 5 s,
  not on every read.
- **A 201 means the primary has the link.** Replication is asynchronous, so an
  unplanned failover loses the links that the standby didn't have yet. With
  `sequence` codes, the new primary can then give a lost link's code to a new link.
  When the standby keeps up, a kill lost none; 5 s behind, it lost every link of
  those 5 s (README, "Confirmed writes a failover loses").

## Sharding

The links are on 3 databases, the shards, in place of `DATABASE_URL` and its
replica: `DB_SHARDS=3`, the default. `DB_SHARDS=N` picks another number; `0` keeps
the links on one database, as above.

- **The shards** are the first N URLs in `DATABASE_SHARD_URLS` (comma-separated),
  named `shard-0`, `shard-1`, ... by position. Each has the schema in
  [db/shards/001_schema.sql](db/shards/001_schema.sql): `urls` keyed by `code`, with no
  id and no sequence, plus `click_counts` and `click_progress`. No replicas.
- **The hash of a code** is the first 4 bytes of its MD5, read as an unsigned
  big-endian number: `MD5("abc")` = `90015098...`, so 2416005272. In SQL:
  `('x' || substr(md5(code), 1, 8))::bit(32)::bigint`.
- **Which shard holds a code** (`SHARD_ROUTER`):
  - `ring` (default): each shard has `SHARD_VNODES` (1000) points at the hash of
    `"<name>#<n>"`, n from 0. Sort the points by position, then name. A code belongs
    to the first point at or after its hash; past the last point, to the first.
  - `modulo`: shard number hash mod N.
- **Writes need random codes.** Unset, `CODE_STRATEGY` means `random` when sharded;
  any other strategy refuses to start, since it makes codes from one shared counter.
  Make a code, then store it on its shard: `INSERT INTO urls (code, long_url) VALUES
  ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code`. Taken: make another, which
  may go to another shard; 5 tries in all, then 500.
- **Reads ask the code's shard only:** lookups, redirects and stats. A shard that
  can't be reached is a 503 for its codes (the cache still answers the ones it has);
  the other shards' codes are unaffected.
- **Click counts live on the code's shard.** The worker splits each batch by shard
  and writes one upsert per shard, in name order, each recording this consumer's
  progress on that shard (see [Click tracking](#click-tracking)).
- **From one database to shards:** [scripts/shard_backfill.rb](scripts/shard_backfill.rb)
  copies every link and click count to its shard. Run it before switching
  `DB_SHARDS` on; links made on one side afterwards aren't on the other.

### Adding a shard while serving

The layout (how many shards, and whether links are moving) can change while the
apps run, without a restart:

- **The layout file** (`SHARD_LAYOUT_FILE`) holds lines like the settings:
  `DB_SHARDS=4`, and while links move, `DB_SHARDS_FROM=3`. It wins over the
  settings. The apps read it again every second, the click worker before each batch.
  An empty or missing file means the settings; a file that makes no sense (another
  key, more shards than `DATABASE_SHARD_URLS` lists) is logged and ignored.
- **While moving** (`DB_SHARDS_FROM` set and not equal to `DB_SHARDS`), the new
  layout routes and the old one is the fallback:
  - A read asks the code's shard in the new layout. Not found there, it asks the
    code's shard in the old layout, if that's another shard.
  - A new link gets only a code that both layouts put on the same shard. Codes that
    don't are refused before any insert, so they count neither as tries nor as
    collisions (1,000 refusals in a row: 500). An instance that hasn't read the file
    yet still finds the link.
  - The click worker counts nothing: clicks wait in the stream, so no count changes
    while it's copied.
- **The move**, by [scripts/shard_move.rb](scripts/shard_move.rb):
  1. Write `DB_SHARDS=4` and `DB_SHARDS_FROM=3` to the layout file. Wait until every
     instance and the worker follow it.
  2. `copy`: every link and click count whose shard changes, to its new shard. Counts
     overwrite; a link the new shard has already stays.
  3. Write `DB_SHARDS=4` alone. Wait a second.
  4. `clean`: delete the moved rows from their old shards.
  5. `check`: every row is on the shard the layout names, and on no other.

To check an implementation's routing:

| Code | Hash | Ring, 3 shards | Ring, 4 shards | Modulo, 3 shards |
| --- | --- | --- | --- | --- |
| `100000` | 351150826 | shard-2 | shard-3 | shard-1 |
| `aUL5BH` | 1850918077 | shard-1 | shard-3 | shard-1 |
| `6H7OVg6` | 12922974 | shard-1 | shard-3 | shard-0 |
| `1x3W1WZ` | 789112395 | shard-2 | shard-2 | shard-0 |
| `gdevGpr` | 3906559373 | shard-1 | shard-1 | shard-2 |

## Database connections

Postgres closes every connection when it restarts, and a pool doesn't notice by
itself: it hands out the dead connections and every query fails until the app
restarts. So:

1. **Before using a pooled connection, check that the server hasn't closed it, and
   reconnect if it has.** Use a check without a round trip (Ruby `pg`:
   `check_socket`; most drivers have a similar "is the socket still open" check).
2. **If a connection breaks during a read, reconnect and run the read once more.**
   A lookup is safe to repeat.
3. **Never repeat a write.** If the connection broke after Postgres ran the `INSERT`,
   a retry would store the link twice. Answer 503 and let the client decide.
4. **Connect timeout: 2 s.** Without one, a database host that doesn't answer holds
   the request for the operating system's TCP timeout, a minute or more.
5. **Statement timeout: `DB_STATEMENT_TIMEOUT` (default 0.2 s).** Set it on the session
   (`statement_timeout`), so Postgres cancels the statement itself and the connection
   stays usable. Without one, a statement stuck behind a lock holds its connection and
   its request thread for as long as the lock lasts. A cancelled statement is treated
   like an unreachable database (rule 6), and never repeated: the next try would most
   likely wait just as long.
6. If the database still can't be reached, answer **503** with `Retry-After: 1`
   (not 500: the failure is temporary and not a bug in the app).

## Caching

Cache-aside in Redis for `GET /{code}`, the same in every implementation so they
share one cache:

- **Key** `url:{code}`, value the long URL. An empty string means "no such code".
- **Read:** `GET` the key. Hit → answer from it. Miss → read Postgres, then
  `SET key value EX ttl`.
- **TTL** `CACHE_TTL` seconds (default 3600) ± 10% random jitter, capped at the time
  left until the link's `expires_at`. The jitter spreads the expiries, so keys cached
  together do not all expire together. A link with under 1 second left isn't cached.
- **Unknown codes** are cached as `""` for `CACHE_NEGATIVE_TTL` seconds (default 30),
  so floods of bad codes don't all reach Postgres.
- **Write:** after inserting a link, `DEL` its key, clearing any cached "not found".
- **Anything that changes or expires a link in Postgres must `DEL` its key**, or the
  cache keeps serving the old answer until the TTL runs out. With the edge caching
  redirects, also purge it at the edge (`./scripts/edge-purge.sh CODE`), or it keeps
  redirecting for up to `EDGE_CACHE_SECONDS`. With a read replica,
  delete the key only once the replica has the change: a read in between would copy
  the replica's old row straight back into the cache.
- Redis runs as a cache: `maxmemory 256mb`, `allkeys-lru` eviction, no persistence.
- **Redis is optional.** If a Redis call fails, read from or write to Postgres alone and
  answer normally; never return a 500 because of the cache. After 3 failures in a row,
  skip Redis for 5 seconds (circuit breaker), then try again. Log when that starts and
  stops, not on every request.
- **`CACHE_FALLBACK=false` turns that fallback off** (Ruby only, for a course
  mission). If Redis can't be reached, is too slow, or the circuit breaker is open,
  the request fails with **503**, `Retry-After: 1` and `{"error":"cache unavailable"}`.
  A `POST /shorten` saves the link first, so the link exists even though the
  answer says the request failed. A Redis that answers with an error (for
  example, it is full) still behaves as normal. The default, `true`, is the
  behaviour above.
- **A slow call is a failed call.** Every Redis call (connect, read, write) gives up after
  `REDIS_TIMEOUT` (default 0.05 s; Redis normally answers in under 1 ms). The breaker
  counts only failures, so with a long timeout a slow Redis never trips it, and every
  request waits.

## Rate limiting

`POST /shorten` is limited per client IP with a token bucket in Redis, the same in
every implementation so they share one limit:

- **Client IP: the last address in `X-Forwarded-For`**, the one our nginx appends.
  Earlier entries were sent by the client and can be forged. With no header (a request
  that didn't come through nginx), use the connection's address. Through the edge,
  nginx appends the client the edge saw, not the edge itself: it trusts the edge's
  `X-Forwarded-For` from the edge's address only (`set_real_ip_from 172.30.250.10`). Don't use a framework's
  "client IP" helper unless it's configured to trust exactly one proxy: Rack's skips
  private addresses, and here every real client arrives from Docker's `172.18.0.1`.
- **Bucket:** key `ratelimit:shorten:{ip}`, a hash `{tokens, at}`. It holds up to
  `RATE_LIMIT_BURST` tokens and refills at `RATE_LIMIT_PER_MINUTE` / 60 per second.
  Each request takes one; with less than one left, answer 429 with `Retry-After` set to
  the whole seconds until the next token (at least 1).
- **One atomic step:** read, refill, take and write back the bucket inside Redis, with
  the Lua script in [apps/ruby/lib/token_bucket.lua](apps/ruby/lib/token_bucket.lua)
  (`EVALSHA`; on `NOSCRIPT`, `EVAL`). As separate commands, concurrent requests would
  each see the last token: 50 at once let up to 50 through a limit of 10.
- **Time comes from Redis** (`TIME` inside the script), so app clocks don't matter.
- **The key expires** after `ceil(burst / rate)` seconds, when the bucket would be full
  again anyway, so Redis only holds recent clients.
- **Through the edge, a flood is cut down first:** the edge passes at most 10 writes a
  second per client IP ([The edge](#the-edge)), and this limit decides which of those
  are stored.
- **Redis down: allow the request (fail open)**, behind the same circuit breaker as the
  cache, and count it as `unavailable`. A Redis outage must not become a write outage.

## Click tracking

A redirect doesn't write to Postgres. It adds one event to a Redis Stream, and the
click worker ([apps/ruby/bin/click_worker](apps/ruby/bin/click_worker)) adds the events
up into Postgres in batches. Every implementation records clicks the same way, so they
share one queue and one worker.

- **Its own Redis, not the cache** (`CLICKS_REDIS_URL`, `redis://queue:6379`). The cache
  evicts keys when full and keeps nothing on disk: right for cached links, wrong for
  clicks. The queue Redis refuses new writes when full (`noeviction`) and logs every
  write to disk once a second (`appendfsync everysec`): a clean restart loses nothing,
  a crash at most about one second of clicks.
- **The event:** after a 302, `XADD clicks * code {code}`. Nothing for 404s. The
  stream entry's ID carries the click's time in milliseconds.
- **Queue full or down: drop the click, still redirect,** and count it in
  `clicks_total` as `refused` or `unavailable`. Only failures to reach Redis count
  toward the circuit breaker (3 in a row, skip for 5 s); a refusal is a fast answer.
- **The worker** reads up to 1,000 events as consumer `counter-1` of group `counter`,
  adds them up per code, writes every code in one upsert into `click_counts` (codes
  sorted, so two workers lock rows in the same order and can't deadlock), then
  acknowledges and deletes the events in one command (`XACKDEL`).
- **After a batch that isn't full, the worker waits** `CLICK_LINGER` seconds (0.5) so
  the next one is bigger. Without the wait, a worker faster than the clicks reads them
  one or two at a time and commits to Postgres almost once per click. A full batch
  means a backlog, so it reads again right away. `GET /{code}/stats` trails the clicks
  by about this long.
- **Exactly once, for one consumer.** The upsert statement also records, in
  `click_progress`, the ID of the last event this consumer counted: both are committed
  or neither. Events read but not acknowledged stay pending for that consumer, and a
  restarted worker reads them first. Those at or below the recorded ID were counted
  before a crash between commit and `XACKDEL`: it acknowledges them without counting
  them again, and logs how many. This relies on each consumer getting its events in ID
  order. Moving events between consumers (`XAUTOCLAIM`) would need them checked
  against the progress of the consumer that first read them.
- **Sharded (`DB_SHARDS`), one upsert per shard.** A code's counts go to the shard
  that holds its link, and each shard keeps its own `click_progress` row, written by
  that shard's upsert. No transaction spans two databases: if one shard commits and
  the next fails, the retry finds the first shard's events at or below its recorded
  ID and counts only the rest. The batch is acknowledged once every shard has it, so
  with one shard down, counting stops for every shard until it's back (the clicks
  wait in the stream).
- **If the stream and group are gone** (a Redis with nothing on disk restarted), the
  worker creates them again and logs that the clicks waiting on it are lost.
- **The queue is measured from outside the worker** by `queue-exporter`
  (redis_exporter, `--check-streams=clicks`): stream length, pending, the oldest
  event's ID (its time in ms) and the worker's idle time. A worker that reported its
  own backlog would stop reporting it when it died, which is when the backlog grows.
- **Fault injection:** `USR1` makes the worker exit right after its next commit,
  before acknowledging that batch (`./scripts/experiment.sh crash-mid-batch`).

## The edge

A second nginx in front of the origin's load balancer, standing in for a CDN:
[edge/default.conf](edge/default.conf), on `:8081`, and over HTTPS on `:8443`. `:8080`
still reaches the origin directly.

- **Client IPs:** the edge appends the address that connected to it to
  `X-Forwarded-For`. The origin's nginx believes that header only from the edge's fixed
  address, so each client keeps its own rate limit and a forged header changes nothing.
- **Caching:** the edge keeps what the origin allows (`s-maxage`, see
  [`GET /{code}`](#get-code)), keyed by the path alone: `/abc?x=1` is `/abc`, so query
  strings can't skip the cache. Concurrent misses for one entry send one request to the
  origin (`proxy_cache_lock`); the others wait for its answer up to 20 ms
  (`proxy_cache_lock_timeout`), then ask the origin themselves. `X-Cache` says `HIT`,
  `MISS` or `EXPIRED`.
- **Rate limit:** `POST /shorten` past 10 per second per client IP, after a burst of 50,
  gets a 429 from the edge itself: `Retry-After: 1`, body
  `{"error": "too many requests (edge), try again in 1 s"}`. Looser than
  [the apps' limit](#rate-limiting) on purpose: it caps the load one address can put
  on the origin, and the apps' limit stays the rule. Each edge node counts on its own.
  Other requests aren't limited here. `RATE_LIMIT_ENABLED=false` turns it off with the
  apps' limit.
- **TLS:** `:8443` serves the same API over TLS 1.2 or 1.3, HTTP/1.1. The certificate is
  self-signed for `localhost` (clients don't verify it), made by the one-shot
  `edge-cert` service into the `edgetls` volume; `EDGE_TLS_KEY` picks its key. Sessions
  can be resumed (TLS 1.3 tickets, a TLS 1.2 session cache). The edge talks to the
  origin over plain HTTP. The edge's log says, per request, the TLS version, whether the
  session was resumed, and the request's number on its connection.
- **Purge:** `./scripts/edge-purge.sh CODE` deletes the entry's file, which nginx then
  treats as a miss.

## Configuration

| Variable | Example | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://app:app@db:5432,db-replica:5432/shortener?target_session_attrs=read-write` | The primary, with `DB_SHARDS=0`: whichever node takes writes |
| `DATABASE_REPLICA_URL` | `postgres://app:app@db-replica:5432,db:5432/shortener?target_session_attrs=prefer-standby` | Reads, with `DB_SHARDS=0`: the standby, or the primary while there is none |
| `READ_REPLICA_ENABLED` | `true` | `false` sends lookups to the primary, for before/after load tests |
| `REDIS_URL` | `redis://cache:6379` | Redis connection |
| `CODE_STRATEGY` | (unset) | How new links get their codes: `sequence`, `ranges`, `snowflake` or `random` (see [Code generation](#code-generation)). Unset: `sequence` on one database, `random` when sharded |
| `DB_SHARDS` | `3` | Shards to spread the links over (default 3); `0` is one database and its replica (see [Sharding](#sharding)) |
| `DATABASE_SHARD_URLS` | `postgres://app:app@shard-0:5432/shortener,...` | Every shard's connection, in order, including ones a later layout may add; the first `DB_SHARDS` hold links |
| `DB_SHARDS_FROM` | (unset) | Set while links move: the shard count they move from (see [Adding a shard while serving](#adding-a-shard-while-serving)) |
| `SHARD_LAYOUT_FILE` | `/runtime/shard-layout` | A file whose `DB_SHARDS` and `DB_SHARDS_FROM` lines win over the settings; read again every second |
| `SHARD_ROUTER` | `ring` | Which shard holds a code: `ring` (consistent hashing) or `modulo` |
| `SHARD_VNODES` | `1000` | Points per shard on the ring |
| `CODE_LENGTH` | `7` | Characters in a random code (6-16); `random` only |
| `REDIS_TIMEOUT` | `0.05` | Seconds a Redis call (connect, read or write) may take before it fails; both Redis connections |
| `DB_STATEMENT_TIMEOUT` | `0.2` | Seconds a Postgres statement may run before Postgres cancels it and the app answers 503; `0` for no limit |
| `BASE_URL` | `http://localhost:8080` | Prefix for `short_url` |
| `PORT` | `8000` | Port the app listens on inside its container |
| `CACHE_ENABLED` | `true` | `false` reads Postgres directly, for before/after load tests |
| `CACHE_TTL` | `3600` | Seconds a cached link lives, before jitter |
| `CACHE_NEGATIVE_TTL` | `30` | Seconds a cached "not found" lives |
| `RATE_LIMIT_ENABLED` | `true` | `false` turns the limit off, the apps' and the edge's, for load tests (k6 sends everything from one IP) |
| `RATE_LIMIT_BURST` | `30` | Requests a client can make at once |
| `RATE_LIMIT_PER_MINUTE` | `30` | Steady rate after the burst |
| `CLICKS_ENABLED` | `true` | `false` records no clicks, for before/after load tests |
| `CLICKS_REDIS_URL` | `redis://queue:6379` | The click queue's Redis; `redis://cache:6379` shares the cache's, for the one-Redis experiment |
| `EDGE_CACHE_SECONDS` | `0` | Seconds the edge may keep a redirect (`s-maxage`); 0 sends no `Cache-Control` |
| `EDGE_TLS_KEY` | `ecdsa` | The edge certificate's key: `ecdsa` (P-256) or `rsa` (2048 bits). A new value makes a new certificate and restarts the edge |
