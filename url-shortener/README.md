# URL shortener

A Bitly-style shortener, built several times over: Ruby first, then TypeScript, Go
and Rust. Every implementation follows the same [API contract](CONTRACT.md) and
shares the same Postgres, Redis and (later) nginx, so they can be swapped or
load tested side by side.

## Architecture

Solid boxes run today. Dashed boxes arrive in later weekends; the label says when.

```mermaid
flowchart TB
  client([Client<br/>browser or k6])
  cdn["Cloudflare<br/>DNS, TLS, edge cache<br/>(Weekend 3)"]:::later
  lb["nginx load balancer<br/>:8080"]

  subgraph apps ["App instances (any language)"]
    ruby["Ruby / Sinatra<br/>1 vCPU, 512 MB"]
    more["more Ruby replicas,<br/>TypeScript, Go, Rust<br/>(Weekend 2+)"]:::later
  end

  cache[("Redis<br/>cache-aside, rate limit<br/>(Weekend 2)")]:::later
  db[("Postgres primary<br/>urls table")]
  replica[("Postgres read replica<br/>(Weekend 2)")]:::later
  stream[["Redis Stream<br/>click events<br/>(Weekend 3)"]]:::later
  worker["Click worker<br/>batched counts<br/>(Weekend 3)"]:::later
  metrics["Prometheus + Grafana<br/>:9090, :3000"]

  client -.-> cdn -.-> lb
  client -- "today" --> lb
  lb --> apps
  apps -- "~4,000 reads/s<br/>GET /code" --> cache
  cache -. "cache miss" .-> replica
  apps -- "~40 writes/s<br/>POST /shorten" --> db
  db -. replication .-> replica
  apps -. "click event, async" .-> stream --> worker --> db
  metrics -- "scrapes /metrics" --> apps
  metrics -- "scrapes, via exporter" --> db

  classDef later stroke-dasharray: 5 5
```

### Request flows

Shortening a URL (two database round trips, no cache involved):

```mermaid
sequenceDiagram
  participant C as Client
  participant A as App
  participant P as Postgres
  C->>A: POST /shorten {"url": "https://..."}
  A->>A: validate: JSON, http(s), ≤ 2048 chars
  A->>P: SELECT nextval('urls_id_seq')
  P-->>A: 916132832
  A->>A: base62(916132832) = "100000"
  A->>P: INSERT INTO urls (id, code, long_url)
  A-->>C: 201 {"code": "100000", "short_url": ".../100000"}
```

Following a short link (cache-aside is the Weekend 2 change; today every read goes to Postgres):

```mermaid
sequenceDiagram
  participant C as Client
  participant A as App
  participant R as Redis
  participant P as Postgres
  C->>A: GET /100000
  A->>A: not base62? → 404 with no DB call
  A->>R: GET url:100000 (Weekend 2)
  alt cache hit
    R-->>A: long_url
  else cache miss
    A->>P: SELECT long_url WHERE code = $1 AND not expired
    P-->>A: long_url (or nothing → 404)
    A->>R: SET url:100000 long_url EX ttl
  end
  A-->>C: 302 Location: long_url
  A--)R: XADD clicks (async, Weekend 3)
```

## Layout

```
url-shortener/
  CHECKLIST.md         progress, weekend by weekend
  journal/             one write-up per weekend: what was built, decided and broken
  CONTRACT.md          the API every implementation must match
  docker-compose.yml   shared Postgres + Redis, plus one service per app
  db/init/             schema, applied the first time the database starts
  apps/                one folder per language, added step by step
    ruby/              Sinatra + Puma, on host port 8001
  nginx/nginx.conf     load balancer config: upstream pool, keepalive, timing log
  monitoring/          Prometheus scrape config, Grafana datasource and dashboard
  scripts/smoke.sh     checks any running app against CONTRACT.md
  scripts/seed.sh      bulk-loads links and writes load/codes.json (git-ignored)
  scripts/ceiling.sh   runs the load test at rising rates, one table row per step
  load/load.js         k6 load test: 100 reads per write at a fixed arrival rate
```

## Run the shared infrastructure

```sh
docker compose up -d
docker compose ps                                        # every service should show "healthy"
docker compose exec db psql -U app -d shortener -c '\d urls'
```

| Port | What | Use it for |
| --- | --- | --- |
| 8080 | nginx | Everything: this is the public entry point, and what `short_url` points at |
| 8001 | Ruby app, bypassing nginx | Debugging one implementation directly |
| 15432 | Postgres | `psql`, or a GUI client |
| 16379 | Redis | `redis-cli` |
| 3000 | Grafana | The "URL shortener" dashboard opens as the home page, no login |
| 9090 | Prometheus | Raw metrics queries; Status → Targets shows what's being scraped |

The odd host ports for Postgres and Redis avoid clashing with anything already
running on your Mac.

Check an implementation against the contract with `./scripts/smoke.sh http://localhost:8080`
(through nginx) or `./scripts/smoke.sh` (straight to the Ruby app). Watch traffic,
including which instance served each request, with `docker compose logs -f lb`.

To wipe the database and re-apply the schema: `docker compose down -v`, then `up -d` again.

## Seed data

```sh
./scripts/seed.sh            # 100,000 links; ./scripts/seed.sh 1000000 for a million
```

This loads links straight into Postgres with `COPY` (100k rows in about 0.35s on
an M-series Mac), not through `POST /shorten`, and writes their codes to
`load/codes.json` for the load test to pick from. It runs inside the Ruby container
so it uses the same base62 encoder as the app.

## Back-of-envelope numbers

- 100M new links a month is about 40 writes/s.
- At 100 reads per write, that's about 4,000 reads/s.
- At ~500 bytes a row, storage grows ~50 GB a month.

## Results

All runs: Apple M3 Pro (12 cores), Docker Desktop with 12 CPUs and 8 GB, k6 on the
same Mac through nginx on :8080. Mix: 100 reads per write. Pass = read p99 under
100 ms, write p99 under 200 ms, errors under 1%. Numbers compare one setup with
another; they aren't absolute capacity.

Current load tests also require every response-status check to pass. Run
`./scripts/smoke.sh http://localhost:8080` first for the API contract checks.

Run it yourself: `k6 run -e RATE=1000 load/load.js`, or `./scripts/ceiling.sh` for the stepped table.

### Baseline: 1 Ruby instance (1 vCPU), no cache

| Reads/s asked | Achieved req/s | p50 ms | p95 ms | p99 ms | Errors | Ruby CPU | Postgres CPU | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 1,010 | 0.6 | 0.8 | 1.5 | 0% | 31% | 7% | Pass |
| 2,000 | 2,020 | 0.5 | 0.7 | 2.6 | 0% | 45% | 9% | Pass |
| 3,000 | 3,030 | 0.5 | 5.7 | 26.8 | 0% | 82% | 18% | Pass |
| 3,250 | 3,283 | 0.6 | 16.0 | 44.9 | 0% | 90% | 18% | Pass |
| 3,500 | 3,531 | 1.2 | 53.0 | 111.2 | 0% | 99% | 21% | Fail |
| 4,000 | 3,840 | 353.2 | 624.4 | 867.2 | 0% | 100% | 24% | Fail |

**Ceiling: about 3,300 reads/s.** The Ruby app's single core is the bottleneck;
Postgres never passes 24% CPU. Past the ceiling, nothing errors: requests queue,
so latency explodes (p50 goes from 0.6 ms to 353 ms) and k6 drops 3,301 requests it
couldn't start on time.
