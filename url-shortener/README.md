# URL shortener

A Bitly-style shortener, built several times over: Ruby first, then TypeScript, Go
and Rust. Every implementation follows the same [API contract](CONTRACT.md) and
shares the same Postgres, Redis and (later) nginx, so they can be swapped or
load tested side by side.

## Layout

```
url-shortener/
  CONTRACT.md          the API every implementation must match
  docker-compose.yml   shared Postgres + Redis (apps and nginx come later)
  db/init/             schema, applied the first time the database starts
  apps/                one folder per language, added step by step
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
