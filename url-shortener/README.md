# URL shortener

A Bitly-style shortener, built several times over: Ruby first, then TypeScript, Go
and Rust. Every implementation follows the same [API contract](CONTRACT.md) and
shares the same Postgres, Redis and (later) nginx, so they can be swapped or
load tested side by side.

## Architecture

Solid boxes run today. Dashed boxes arrive in later weekends; the label says when.

```mermaid
flowchart LR
  client([Client<br/>browser or k6])
  cdn["Cloudflare<br/>DNS, TLS, edge cache<br/>(Weekend 3)"]:::later
  lb["nginx load balancer<br/>:8080<br/>(next step)"]:::later

  subgraph apps ["App instances: same contract, any language"]
    ruby["Ruby / Sinatra<br/>:8001"]
    more["more Ruby replicas,<br/>TypeScript, Go, Rust<br/>(Weekend 2+)"]:::later
  end

  cache[("Redis<br/>cache-aside, rate limit<br/>(Weekend 2)")]:::later
  db[("Postgres primary<br/>urls table")]
  replica[("Postgres read replica<br/>(Weekend 2)")]:::later
  stream[["Redis Stream<br/>click events<br/>(Weekend 3)"]]:::later
  worker["Click worker<br/>batched counts<br/>(Weekend 3)"]:::later
  metrics["Prometheus + Grafana<br/>(Weekend 2)"]:::later

  client --> cdn --> lb --> apps
  client -- "today: direct" --> ruby
  apps -- "~4,000 reads/s<br/>GET /code" --> cache
  cache -. "cache miss" .-> replica
  apps -- "~40 writes/s<br/>POST /shorten" --> db
  db -. replication .-> replica
  apps -. "click event, async" .-> stream --> worker --> db
  metrics -. scrapes .-> apps

  classDef later stroke-dasharray: 5 5,color:#777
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
  CONTRACT.md          the API every implementation must match
  docker-compose.yml   shared Postgres + Redis, plus one service per app
  db/init/             schema, applied the first time the database starts
  apps/                one folder per language, added step by step
    ruby/              Sinatra + Puma, on host port 8001
  scripts/smoke.sh     checks any running app against CONTRACT.md
```

## Run the shared infrastructure

```sh
docker compose up -d
docker compose ps                                        # both services should show "healthy"
docker compose exec db psql -U app -d shortener -c '\d urls'
```

Postgres is on host port 15432 and Redis on 16379, so they won't clash with
anything already running on your Mac.

To wipe the database and re-apply the schema: `docker compose down -v`, then `up -d` again.

## Back-of-envelope numbers

- 100M new links a month is about 40 writes/s.
- At 100 reads per write, that's about 4,000 reads/s.
- At ~500 bytes a row, storage grows ~50 GB a month.

## Results

_Fill in as you go: load-test numbers per implementation, and what broke and why._
