# Weekend 1: Core service

Commits: 7, merged as `990a56c`. List them with `git log --oneline 990a56c^1..990a56c^2`.

Finished December 6, 2026. A working URL shortener in Ruby runs behind nginx in Docker
Compose and passes all 15 contract checks. 100,000 seeded links are ready for load testing.

## What runs now

```
client → nginx :8080 → Ruby/Sinatra (1 vCPU, 512 MB) → Postgres 17
                                                         Redis 8 (running, not used yet)
```

| Piece | Where | What it does |
| --- | --- | --- |
| API contract | [CONTRACT.md](../CONTRACT.md) | The behavior all four implementations must match |
| Schema | [db/init/001_schema.sql](../db/init/001_schema.sql) | `urls` table; ids start at 62^5 |
| Ruby app | [apps/ruby/](../apps/ruby/) | Sinatra on Puma, 5 threads, 5 pooled DB connections |
| Load balancer | [nginx/nginx.conf](../nginx/nginx.conf) | Single entry point on :8080 |
| Contract tests | [scripts/smoke.sh](../scripts/smoke.sh) | 15 black-box HTTP checks, any language |
| Seed | [scripts/seed.sh](../scripts/seed.sh) | 100k links via `COPY`, codes to `load/codes.json` |

## Numbers

| Measure | Value |
| --- | --- |
| Expected load (100M links/month), the first estimate | ~40 writes/s, ~4,000 reads/s, ~50 GB/month. Weekend 4 measured 18 GB/month: a link takes ~180 B, not 500 |
| Seed: 100,000 rows with `COPY` | 0.35 s (~282,000 rows/s) |
| Single request through nginx, no load | 0–5 ms |
| Seeded codes checked against a second base62 encoder (SQL) | 100,000 checked, 0 mismatches |

No load test yet. That's Weekend 2's baseline.

## Decisions and their trade-offs

- **Codes are base62 of a database sequence.** Simple, never collides, and every
  language gets the same code for the same id. The cost: codes are guessable
  (`100000`, `100001`, ...). Random codes or a pre-generated key pool would fix that.
- **Ids start at 62^5,** so every code is at least 6 characters and they all look alike.
- **302, not 301.** Browsers cache a 301 forever, so repeat clicks would never reach us
  and click counts would come out too low.
- **The database hands out ids (`nextval`).** Any number of app instances can create
  links at once without coordinating.
- **One Puma process per container, capped at 1 vCPU and 512 MB.** Each container acts
  like one small server, so adding containers in Weekend 2 means adding servers.
  Ruby's GVL makes one process per core the natural size.
- **nginx re-resolves the app's name every 5 s** (`server ruby:8000 resolve`), so scaled
  instances join the pool without restarting nginx. It also keeps connections to the
  app open (`keepalive`) and passes the client IP in `X-Forwarded-For`.
- **The seed skips the API.** `COPY` loads 100k rows in one command and one transaction;
  100k `POST` calls would take minutes.
- **One contract test for all languages.** `smoke.sh` only speaks HTTP, so the same 15
  checks will hold TypeScript, Go and Rust to the same behavior.
- **`POST /shorten` parses JSON whatever the `Content-Type`,** because `curl -d` sends form
  encoding by default.

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| Valid JSON rejected as "body must be JSON" | Without a JSON `Content-Type`, Rack read the body to parse form fields and, in Rack 3, didn't rewind it | Rewind the request body before reading it yourself |
| nginx served traffic but Docker said "unhealthy" | In Alpine, `localhost` resolves to IPv6 `::1` first; nginx listened on IPv4 only | Use `127.0.0.1` in health checks; a failing health check can be the check's fault |
| `curl` response body vanished from the terminal | The JSON had no trailing newline, and zsh redrew its prompt over the line | Add `-w '\n'`, or look at raw bytes with `od -c` |
| Every `curl` printed a `.curlrc` warning | zsh's `echo` turned `\n` into a real line break and split the setting in two | Use `printf '%s\n'` to write text exactly as given |

## Interview questions this weekend answers

- *How do you generate short codes?* Base62 of a sequence, and the guessability trade-off.
- *301 or 302?* 302, and why analytics decides it.
- *How do instances avoid creating the same code?* The database sequence is the one source of ids.
- *What does the load balancer do beyond spreading requests?* Health-based retries,
  connection reuse, client IP forwarding.
- *How would you load 100M existing links?* Bulk `COPY` in batches, not the public API.

## Next: Weekend 2

Install k6, measure a baseline (1 instance, no cache), then add Prometheus + Grafana,
cache-aside with Redis, more instances, a read replica, rate limiting, and the
break-it experiments. See [CHECKLIST.md](../CHECKLIST.md).
