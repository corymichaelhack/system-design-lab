# Weekend 2: Scale it, measure it, break it

In progress, started December 6, 2026. Done so far: a load test, a baseline,
Prometheus + Grafana, 3 app instances behind nginx, container hardening, a
Redis cache, two break-it experiments (stop Redis, cold cache) and a Postgres read
replica. Still to come: rate limiting and the other break-it experiments ([CHECKLIST.md](../CHECKLIST.md)).

## What runs now

```
k6 → nginx :8080 (127.0.0.1 only) → Ruby × 3 (1 vCPU, 512 MB each) → Redis 8 (cache-aside)
                                                                     → Postgres replica (cache misses)
                                                                     → Postgres primary (writes)
                                             primary ──WAL streaming──→ replica
Prometheus :9090 scrapes the apps + postgres-exporter every 5 s → Grafana :3000
```

| Piece | Where | What it does |
| --- | --- | --- |
| Load test | [load/load.js](../load/load.js) | 100 reads per write at a fixed arrival rate, with p99 and error thresholds |
| Ceiling sweep | [scripts/ceiling.sh](../scripts/ceiling.sh) | Runs the load test at rising rates; samples CPU per container |
| App metrics | [apps/ruby/lib/metrics.rb](../apps/ruby/lib/metrics.rb) | `/metrics`: requests, latency, CPU, DB pool, labeled by route pattern |
| Monitoring | [monitoring/](../monitoring/) | Prometheus scrape config, Grafana datasource and 11-panel dashboard (one exporter per Postgres server, a replication-lag panel) |
| Cache-aside | [apps/ruby/lib/cached_url_store.rb](../apps/ruby/lib/cached_url_store.rb) | Wraps the Postgres store: TTL with jitter, capped at expiry; negative caching; `DEL` on create |
| Circuit breaker | [apps/ruby/lib/circuit_breaker.rb](../apps/ruby/lib/circuit_breaker.rb) | Skips Redis for 5 s after 3 failures in a row, so an outage costs no timeouts |
| Read replica | [db/replica/start.sh](../db/replica/start.sh), [db/init/002_replication.sh](../db/init/002_replication.sh) | Copies the primary on first start, then streams; a `replicator` role that can't read tables |
| Replica reads | [apps/ruby/lib/url_store.rb](../apps/ruby/lib/url_store.rb) | Lookups on the replica; a "not found" is checked on the primary |
| Cache rules | [CONTRACT.md](../CONTRACT.md#caching) | Key format and TTLs, shared by every language so they share one cache |
| nginx main config | [nginx/nginx.conf](../nginx/nginx.conf) | `worker_connections 8192` (the default 1024 collapsed throughput) |
| Instance count | [docker-compose.yml](../docker-compose.yml) | `RUBY_REPLICAS`, default 3 |

## Numbers

| Setup | Ceiling (reads/s, p99 < 100 ms) | First thing to saturate |
| --- | --- | --- |
| 1 Ruby instance, no cache | ~3,300 | The app's one core; Postgres at ~20% |
| 3 Ruby instances, no cache | ~6,000 (1.8x) | All three app cores; Postgres at ~60–77% |
| 3 Ruby instances, cache off vs. on (same busier session) | ~4,000–4,500 both | App cores. Postgres at 5,000 req/s: 77% off, 6% on |
| 3 Ruby instances, cache off, replica off vs. on (quieter session) | ~6,000 both | App cores. Primary at 6,000 req/s: 64% off, 2% on; replica 63% |

| Other measurements | Value |
| --- | --- |
| Latency at 2,000 req/s, inside the app vs. at k6 | p99 1.9 ms vs. 10.9 ms |
| One instance at 4,000 req/s (overloaded) | 0% errors, median 353 ms (vs. 0.6 ms) |
| 3 instances at 10,000 req/s, before the nginx fix | 1,500 req/s achieved, 31% errors |
| CPU per request, 3 instances vs. 1 (2,000 req/s each) | ~95% vs. 45% of a core |
| Cache hit rate after warm-up | 99.4%; 99,484 keys in 16.6 MB |
| Redis stopped for 30 s at 2,000 req/s, no fallback | 100% read 500s, p99 2.9 s, 16% errors over the run |
| The same, with fallback + circuit breaker | 0% errors, p99 1.8 ms |
| Cold cache at 2,000 req/s (Redis back, empty) | App p99 under 1 ms throughout; hit rate ~32% after 30 s |
| Replication lag, idle primary | ~24 ms replay lag (`pg_stat_replication`) |

Full tables: the Results section of the [README](../README.md#results).

## Decisions and their trade-offs

- **Baseline before monitoring.** k6 alone gave the first number in minutes;
  Grafana came next to see inside the system. The plan had them the other way round.
- **Fixed arrival rate, not fixed users.** k6 starts requests on schedule whether
  or not earlier ones finished, so a slow server shows as latency and dropped
  requests. With fixed users, a slow server quietly lowers the request rate and
  hides its own slowness ("coordinated omission").
- **Metrics labeled by route pattern, never by path.** One label value per code
  would create 100k time series. Latency buckets start at 0.25 ms because our
  redirects take ~0.5 ms and the defaults start at 5 ms.
- **Pull, not push.** Prometheus scrapes each instance and finds new ones through
  Docker DNS, so scaling needs no config change and a dead instance shows as `down`.
- **Scale by containers, each capped at 1 vCPU.** One container acts like one small
  server, so "add instances" means "add servers". Set in Compose (`RUBY_REPLICAS`),
  not `--scale`, so a plain `docker compose up -d` can't silently drop back to one.
- **The app's direct port is gone.** Three instances can't share one host port, and
  all traffic going through nginx is how production works.
- **Hardened by default.** Non-root user, read-only filesystem, no Linux
  capabilities, ports bound to 127.0.0.1. Costs nothing at runtime; the only price
  was making Bundler never write at startup.
- **Cache comes after scale-out, not before.** With one instance Postgres was at 20%,
  so a cache would barely have helped. With three it was at 60–77%, the next limit.
- **Cache-aside, not write-through.** The app reads Redis, falls back to Postgres and
  fills the cache on a miss. Only links someone reads take memory, and Redis can be
  flushed at any time without losing data. Price: the first read of each link is slower.
- **TTL with ±10% jitter, capped at the link's expiry.** Jitter spreads expiries so
  links cached together don't all miss together. The cap means the cache can't serve
  an expired link.
- **Unknown codes are cached too, for 30 s.** A flood of made-up codes would otherwise
  all reach Postgres. Creating a link deletes its key, so a cached "not found" can't
  hide a new link.
- **No fallback at first, on purpose.** The "stop Redis" experiment ran without one
  to see the real failure, then again with the fix.
- **Redis is optional: fall back to Postgres, behind a circuit breaker.** A fallback
  alone isn't enough: if Redis hangs instead of refusing, every request would wait the
  0.5 s connect timeout first. After 3 failures in a row the breaker skips Redis for
  5 s. It's per process, so each instance decides for itself; no shared state needed.
- **Physical streaming replication, asynchronous.** The replica replays the primary's
  write-ahead log, so it's an exact, read-only copy. Asynchronous means a write commits
  without waiting for the replica: fast, but the replica lags a little, and a crash of
  the primary can lose the last few milliseconds of writes. Synchronous replication
  would wait on every write.
- **Read-your-writes: a "not found" on the replica asks the primary.** Found links can
  be served stale (they never change except for expiry), but "not found" might just be
  lag. Only unknown codes reach the primary, and negative caching caps that at one query
  per code per 30 s. Alternatives: read the primary for a few seconds after a write
  (needs per-user state), or wait for the replica to catch up (slower writes).
- **`wal_keep_size` 256 MB, not a replication slot.** A slot keeps WAL until the replica
  reads it, so a replica that's gone for good fills the primary's disk. Keeping a fixed
  256 MB is safe for the primary; a replica further behind than that is rebuilt.
- **A dedicated `replicator` role.** It can stream WAL but can't read any table, so its
  password, stored on the replica, gives no access to data.
- **Invalidate the cache only after the replica has the change.** Deleting the key
  earlier lets a read copy the replica's old row back into the cache for an hour.
- **A failed cache delete doesn't fail the write.** The link is saved; the risk is a
  cached "not found" hiding it for up to 30 s. A 500 for a saved link is worse: the
  client retries and creates a duplicate.
- **`CACHE_ENABLED` switch.** The same build runs with and without the cache, so the
  before/after comparison changes exactly one thing.

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| nginx config edits didn't reach the container | A single-file bind mount stays on the old file after an editor replaces it | Mount folders, not files |
| Grafana's 5xx axis showed 0–10,000% | All-zero data and no max: Grafana chose 0–100 for a 0–1 ratio | Give ratio panels a soft max |
| 3 instances collapsed above 6,000 req/s | nginx `worker_connections 1024`; slow responses made clients open more connections | Overload can make a system worse than a smaller one; check every hop's limits |
| App crashed on startup after hardening | Read-only filesystem; Bundler tried to update `Gemfile.lock` at boot | Freeze the bundle at build time so runtime never writes |
| `connection refused` above ~8,000 req/s | macOS's 128-connection listen queue in Docker Desktop's port forwarder | Know when the test rig, not the system, is the bottleneck |
| A crashed k6 step could show as PASS (found in review) | `ceiling.sh` reused each rate's result file and ignored k6's exit status | Delete old results before a run; no fresh file, no verdict |
| A run could PASS without delivering its rate (found in review) | No threshold on k6's dropped iterations | Assert throughput too: under 1% dropped |
| "Shrink the pool to 5" would have changed nothing (found in review) | 5 was already the default, and Compose didn't pass `DB_POOL` through | Pass settings through Compose; shrink below the thread count (2) |
| 3 instances gave 1.8x, not 3x | Each request cost ~2x the CPU. Probably shared host cores; not proven | Scaling isn't linear on shared hardware |
| Smoke test's expiry check got a 302, not a 404 | Test aged the link in Postgres, but the redirect had cached it for an hour | Any change behind the cache's back must delete the key |
| First cache sweep looked like the cache halved the ceiling | 55% hit rate at the start (a miss is 3 round trips) on a busy host; cache-off rerun failed too | A/B back to back under the same conditions; one noisy run proves nothing |
| Stopping Redis took the whole site down, slowly | No fallback; each failure paid a DNS lookup and a logged stack trace, so instances fell behind | A cache outage must not be a site outage; fail fast and log once |
| 479 writes returned 500 but were saved | `create` deleted the cache key after the insert, and the delete raised | Report success once the source of truth has the data; side effects mustn't undo that |
| Writes returned 500 after `db` was recreated, until the apps restarted | Pooled connections pointed at the old Postgres process; nothing reconnects. `/healthz` stayed 200 | A health check must cover what the app depends on; pools must replace dead connections |
| ~5 s of 502s on every deploy | `docker compose up --build` replaces all app instances at once | Deploy one instance at a time (rolling), so some always serve |
| Replica run failed at 4,000 but passed at 5,000 right after | Host noise at only 57% app CPU; the rerun passed | Rerun a result that contradicts its neighbors before believing it |
| Guessed the pure-Ruby Redis driver made hits expensive | Refuted: the fair A/B showed the same app CPU with or without the cache | Test a hypothesis before acting on it |

## Interview questions this weekend answers

- *What's your system's capacity?* About 3,300 reads/s per 1-vCPU Ruby instance,
  measured; 6,000 with three. And how I found the ceiling: step the rate, watch p99.
- *Would you add a cache?* Not first. The baseline showed the app, not the database,
  was the bottleneck. Measure before optimizing. When I did add it, Postgres went from
  77% to 6% CPU and the ceiling didn't move, because the app was still the limit.
- *What happens when the cache goes down?* At first, a full outage, measured. Now
  reads fall back to the database behind a circuit breaker, which works because the
  database can carry the full read load. If it couldn't, I'd shed load instead.
- *What if the cache is flushed?* Measured at 2,000 req/s: the database absorbed every
  miss and p99 didn't move. The risk grows near capacity, and with uniform traffic the
  cache takes minutes to refill; skewed real traffic refills it faster.
- *How do you scale reads?* A cache first (99% of reads), then read replicas for what
  misses. Measured: the replica took the primary from 64% to 2% CPU at 6,000 req/s. It
  didn't raise the ceiling, because the app servers were the bottleneck.
- *What's the catch with read replicas?* Replication lag. A user who just created a link
  might not find it on the replica. Here a "not found" on the replica is checked on the
  primary, and a test forces lag by pausing replay to prove it.
- *How do you keep the cache correct?* TTLs capped at expiry, delete on write, and
  every out-of-band database change deletes the key. Negative caching stops floods
  of unknown codes from reaching the database.
- *What happens when the system is overloaded?* Requests queue: latency explodes
  long before errors appear. Past a point, without connection limits, throughput
  collapses.
- *How do you know latency is good?* Measure where the user is. The app's own p99
  was 1.9 ms while clients saw 10.9 ms.
- *Does adding servers scale linearly?* Not here: 1.8x for 3x the instances, because
  something shared (CPU, then the database) becomes the limit.
- *How do you monitor it?* Pull-based metrics with service discovery, a few golden
  signals (rate, errors, latency, saturation), labels kept low-cardinality.

## Next

1. Restart Postgres under load, then make the pools replace dead connections and
   `/healthz` report a broken database.
2. Find why 3 instances give 1.8x: raise nginx's upstream `keepalive`, compare CPU per request.
3. Run k6 inside the Docker network to get past the macOS connection limit.
4. Rate limiting, then the other break-it experiments.
