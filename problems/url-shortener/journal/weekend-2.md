# Weekend 2: Scale it, measure it, break it

Commits: 17, merged as `79f56f0`. List them with `git log --oneline 79f56f0^1..79f56f0^2`.

Finished December 7, 2026 (started December 6). Three Ruby instances run behind nginx
with a Redis cache, a Postgres read replica and a per-IP rate limit, measured under load
with k6, Prometheus and Grafana. Every break-it experiment on the checklist ran (stop
Redis, cold cache, restart Postgres, kill an instance, a pool smaller than the thread
count, hot keys), and one command reruns any of them on today's code or an old commit.
A control panel shows the architecture as a diagram you can click to break things. Also
measured: why 3 instances gave only 1.8x (competition for the Mac's cores). One item
deferred: k6 inside Docker (see Decisions).

## What runs now

```
k6 → nginx :8080 (127.0.0.1 only) → Ruby × 3 (1 vCPU, 512 MB each) → Redis 8 (cache-aside)
                                                                     → Postgres replica (cache misses)
                                                                     → Postgres primary (writes)
                                             primary ──WAL streaming──→ replica
Prometheus :9090 scrapes the apps + postgres-exporter every 5 s → Grafana :3000
```

Prometheus scrapes: it fetches each service's numbers every 5 s. An exporter is a small
program that reads numbers from a service that has no `/metrics` (here Postgres) and
serves them to Prometheus.

| Piece | Where | What it does |
| --- | --- | --- |
| Load test | [load/load.js](../load/load.js) | 100 reads per write at a fixed arrival rate, with p99 and error thresholds |
| Ceiling sweep | [scripts/ceiling.sh](../scripts/ceiling.sh) | Runs the load test at rising rates; samples CPU per container |
| App metrics | [apps/ruby/lib/metrics.rb](../apps/ruby/lib/metrics.rb) | `/metrics`: requests, latency, CPU, DB pool, labeled by route pattern |
| Monitoring | [monitoring/](../monitoring/) | Prometheus scrape config, Grafana datasource and 14-panel dashboard (one exporter per Postgres server, replication lag, DB pool waits, refused cache writes); faults marked as annotations |
| Cache-aside | [apps/ruby/lib/cached_url_store.rb](../apps/ruby/lib/cached_url_store.rb) | Wraps the Postgres store: TTL with jitter, capped at expiry; negative caching; `DEL` on create |
| Circuit breaker | [apps/ruby/lib/circuit_breaker.rb](../apps/ruby/lib/circuit_breaker.rb) | Skips Redis for 5 s after 3 failures in a row, so an outage costs no timeouts |
| Read replica | [db/replica/start.sh](../db/node/start.sh) (now `db/node/start.sh`, for either role), [db/init/002_replication.sh](../db/init/002_replication.sh) | Copies the primary on first start, then streams; a `replicator` role that can't read tables |
| Replica reads | [apps/ruby/lib/url_store.rb](../apps/ruby/lib/url_store.rb) | Lookups on the replica; a "not found" is checked on the primary; a down replica sends reads to the primary (circuit breaker) |
| Reconnecting pool | [apps/ruby/lib/pg_pool.rb](../apps/ruby/lib/pg_pool.rb) | Replaces connections Postgres closed before handing them out; reads retry once, writes never; 503 when the database can't be reached |
| Connection rules | [CONTRACT.md](../CONTRACT.md#database-connections) | The same reconnect, retry and 503 rules for every language |
| Rate limiter | [apps/ruby/lib/rate_limiter.rb](../apps/ruby/lib/rate_limiter.rb), [token_bucket.lua](../apps/ruby/lib/token_bucket.lua) | Per-IP token bucket for `POST /shorten`, atomic inside Redis; 429 with `Retry-After`; fails open |
| Abuse test | [load/abuse.js](../load/abuse.js) | Normal reads plus one client flooding `POST /shorten` |
| Experiment runner | [scripts/experiment.sh](../scripts/experiment.sh) | One command per break-it experiment: settings, warm cache, load, fault on schedule, restore; marks the fault in Grafana |
| Timeline | [scripts/timeline.py](../scripts/timeline.py) | 5 s rows: what users saw (nginx log, including 502s and retries) and what happened inside (Prometheus) |
| Full warm-up | [load/warm.js](../load/warm.js) | Reads every code once, so every run starts from the same warm cache |
| Experiment index | [EXPERIMENTS.md](../EXPERIMENTS.md) | Each experiment's question, rerun command, result, and the old commits to rerun "before the fix" |
| Pool wait metric | [apps/ruby/lib/pg_pool.rb](../apps/ruby/lib/pg_pool.rb) | `db_pool_wait_seconds`: how long each request waited for a free database connection |
| CPU per request | [scripts/cpu-per-request.sh](../scripts/cpu-per-request.sh) | Each container's CPU time per request at a fixed rate; `BURN=N` adds busy loops that touch nothing a request uses |
| Cache write metric | [apps/ruby/lib/cached_url_store.rb](../apps/ruby/lib/cached_url_store.rb) | `cache_writes_total`: did each miss's answer get into the cache (stored, refused, unavailable)? Shown by the timeline, the panel and Grafana |
| Hot-key traffic | [load/load.js](../load/load.js) | `HOT_SHARE` percent of reads to the `HOT_KEYS` hottest codes |
| Control panel | [panel/](../panel/) | The architecture as a diagram: click a box to stop, start, empty or kill it; live charts from nginx's log and Prometheus |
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
| Ruby CPU per request: 1 instance at 2,000 / 3 at 2,000 / 3 at 6,000 | 273 / 299 / 456–466 µs |
| The same 1 instance plus 4 / 8 busy loops | 366–375 / 605 µs (8 loops: only 1,450 of 2,000 req/s) |
| 3 at 6,000 with `keepalive 256` instead of 32 | 471 µs; reopened connections 43–91/s → 0 |
| Cache hit rate after warm-up | 99.4%; 99,484 keys in 16.6 MB |
| Redis stopped for 30 s at 2,000 req/s, no fallback | 100% read 500s, p99 2.9 s, 16% errors over the run |
| The same, with fallback + circuit breaker | 0% errors, p99 1.8 ms |
| Cold cache at 2,000 req/s (Redis back, empty) | App p99 under 1 ms throughout; hit rate ~32% after 30 s |
| Replication lag, idle primary | ~24 ms replay lag (`pg_stat_replication`) |
| Primary restarted at 2,000 reads/s + 20 writes/s, before the fix | ~1,200 writes failed, until the apps restarted |
| The same, after the fix | 3 writes got 503; first success 63 ms after Postgres was ready |
| Primary stopped for 10 s, after the fix | 206 writes got 503 (20/s × 10 s); first success 55 ms after ready; 0 failed reads |
| Replica restarted, cache off, before the fix | ~119,000 reads failed, until the apps restarted |
| Replica restarted or stopped for 10 s, after the fix | 0 of 181,802 requests failed; reads moved to the primary and back |
| Write flood 1,000/s + 2,000 reads/s, no limiter | 60,001 junk links in 60 s; readers' p99 2.9 ms |
| Write flood 3,000/s + 2,000 reads/s, no limiter | 170,644 junk links; readers' p99 1,394 ms; apps at 100% CPU |
| The same floods with the limiter (burst 30, 30/min) | 59 links each; readers' p99 2.0 ms and 26 ms; primary at 0.1–1% CPU |
| One of 3 instances killed at 2,000 / 5,000 reads/s | 0 failed requests (3 and 10 retried by nginx); survivors at 28% and ~95% CPU |
| The same at 6,000 reads/s (87% CPU each before) | 0 failed, but p99 1.3 s and 21,752 requests k6 couldn't start, until the instance came back |
| `stop-redis` rerun on the pre-fallback code (483718d) | 14.5% errors, p99 3.1 s (originally 16.1%, 2.9 s): the old failure reproduces |
| 200 concurrent writes from one IP, across 3 instances | Exactly 30 accepted; a naive GET-then-INCR limiter let 22–50 of 50 through a limit of 10 |
| DB pool 5 / 2 / 1 per instance, cache off, 5,000 reads/s | p99 24 / 54 / 1,823 ms; pool wait p99 0.08 / ~8 / ~47 ms; 1 connection: 23,277 requests k6 couldn't start |
| DB pool 1 at 4,000 reads/s | p99 26 ms: one connection busy ~88% of the time, still fine |
| One connection's ceiling | ~1,520 queries/s per instance, so ~0.66 ms held per query (Little's law) |
| 3 MB cache (~8,500 of 100k codes), uniform vs. 90% to 1% of codes | Hit rate 8% vs. 91%; replica ~1,800 vs. ~190 tx/s |
| One key at 1,000 reads/s, expired every 100 ms | 317 misses for 300 expiries: ~1 query each, p99 1.4 ms |
| Redis shrunk to 3 MB while running, 1,000 reads/s for 20 s | 19,982 refused cache writes (Redis counted 20,000 OOM replies; 18 were the rate limiter's); 0 errors, p99 1 ms; all 200 writes unlimited |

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
- **Replace dead connections before use, with no round trip.** Postgres closes every
  connection when it restarts. Checking each one with `check_socket` (~0.4 µs, reads
  only what the server already sent) catches all of those. The alternatives: a test
  query on every checkout costs a round trip per request; restarting the apps is what
  we had. It can't catch a connection that dies silently (no FIN, e.g. a network cut),
  hence the read retry below.
- **Reads retry once after a broken connection; writes never.** A lookup is safe to
  repeat. An `INSERT` isn't: if it ran and only the reply was lost, a retry stores the
  link twice. Rails 7.1 follows the same rule. The full fix for writes is an
  idempotency key from the client (like Stripe's), not built here.
- **503 with `Retry-After: 1`, not 500.** A 503 says "temporary, try again"; a 500 says
  "our bug". Clients, load balancers and dashboards can tell them apart.
- **`/healthz` doesn't check the database, on purpose.** I first wrote the opposite
  lesson. The restart experiment changed my mind: with both databases down, cached
  links still redirected. A database check would have failed all three instances at
  once, turning a write outage into a full outage, and an orchestrator would restart
  apps that a restart can't fix. Shared dependencies belong in metrics and alerts, not
  in liveness checks.
- **A down replica sends reads to the primary, behind a circuit breaker.** Safe because
  the primary can carry the whole read load (64% CPU at 6,000 req/s, measured). If it
  couldn't, shedding load would be better than overloading the primary, the one
  server writes depend on.
- **Counters start at 0.** Otherwise Prometheus can't see the first error of each kind
  after a deploy, the one you most want to see.
- **Rate limit in the app, counted in Redis.** One shared bucket per client across all
  instances. A counter in each process, or in each nginx node, would allow N × the
  limit. nginx's `limit_req` stays an option as an extra, cheaper layer in front.
- **Token bucket, not a fixed window.** A burst for a person pasting a few links, then
  a steady rate. A fixed window ("30 per calendar minute") lets 2× through across a
  minute boundary. Stripe and AWS API Gateway use token buckets.
- **The bucket update is one Lua script.** Read, refill, take a token and write back in
  one atomic step inside Redis. Separate commands race: measured, 50 concurrent
  requests got up to 50 through a limit of 10. The script also uses Redis's clock, so
  the app instances' clocks don't matter.
- **The client is the last `X-Forwarded-For` entry.** Our nginx appends the address it
  saw; everything before that came from the client. Trusting exactly one proxy hop is
  the rule. With an edge proxy or CDN in front (Weekend 3), nginx must trust only the
  edge's addresses and take the client from the edge's header instead.
- **Fail open when Redis is down.** A broken limiter shouldn't stop all writes. The
  price: no limit during a Redis outage. The `unavailable` metric makes that visible.
- **Limit before parsing.** Invalid requests count too; a refused one costs one Redis
  call and no body parsing or database work.
- **Per IP is coarse.** An office or a mobile carrier puts many users behind one IP, and
  one IPv6 user has billions of addresses (limit per /64 then). With accounts, limit
  per API key instead.
- **One command per experiment, the same steps every time.** Warm the whole cache,
  run the same load, break one thing at the same moment, put everything back. Before
  this, each experiment was a one-off script in a scratch folder that nobody else
  could rerun.
- **What users saw comes from nginx's log, not the apps' metrics.** An app can't count
  a 502 it never received, or a request nginx retried elsewhere. The internals
  (cache, Postgres, CPU) come from Prometheus, side by side in one timeline.
- **Faults are marked on the dashboard.** A shaded band across every panel shows
  exactly when Redis was down, so cause and effect line up on screen.
- **Old code through a build path, not switches.** `RUBY_SRC` builds the app from an
  old commit checked out with `git worktree`, against today's infrastructure. Switches
  compare designs (cache on or off); keeping old bugs alive behind switches would cost
  more than a checkout.
- **No restart policy for the apps.** It wouldn't help with what we tested: Docker
  doesn't restart a container stopped with `docker kill`. Bringing instances back is an
  orchestrator's job (Weekend 4), and that's the comparison the checklist asks for.
- **`CACHE_ENABLED` switch.** The same build runs with and without the cache, so the
  before/after comparison changes exactly one thing.
- **A small cache from the start, not a cache shrunk mid-run.** Shrinking a live Redis
  refused every write (see What broke). `CACHE_MAXMEMORY=3mb` starts small, and the
  runner counts the keys it really holds instead of assuming.
- **Count refused writes; leave the circuit breaker alone.** A refused write still counts
  as a breaker failure, but the next successful read resets the count, so the cache's
  breaker stayed closed and hits kept being served. The limiter's breaker opened, since
  every limiter call writes. Both fail open either way, so changing the breaker would
  change behavior for no measured gain. The fix was to make the failure visible.
- **k6 stays on the Mac, outside Docker (deferred).** Inside Docker it would get past
  the ~8,000 req/s limit of the Mac's port forwarder, but nothing here comes near that:
  the apps run out of CPU at ~6,000. In the same VM it would also compete with the apps
  for CPU, which the 1.8x runs showed raises the cost of every request, so every earlier
  number would need rerunning. Revisit when an implementation can pass 8,000 req/s;
  the honest fix then is k6 on a separate machine.
- **`keepalive 32` stays.** 256 removed every reopened connection and saved no CPU.
  A bigger number would only be a setting nobody can explain.
- **No request coalescing for hot keys.** Measured: an expiring key read 1,000 times/s
  cost one extra query. Coalescing would add code for a problem this system doesn't have.
- **A control panel next to the runner, not instead of it.** The panel is for poking at
  the system and seeing cause and effect; the runner gives numbers that can be compared,
  from the same warm start every time. Both run the same Docker commands.
- **The panel can run only a fixed list of commands.** It's a local server that runs
  Docker, so it listens on 127.0.0.1, takes no command text from requests, and refuses
  other web pages (a custom header on every action, and its own `Host` only).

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
| 3 instances gave 1.8x, not 3x | Each request cost ~1.7x the CPU. Measured: competition for the Mac's cores (busy loops alone raised it); not connection churn (removing it changed nothing) | Scaling isn't linear on shared hardware. Test a suspected cause both ways: add it alone, and take it away |
| Smoke test's expiry check got a 302, not a 404 | Test aged the link in Postgres, but the redirect had cached it for an hour | Any change behind the cache's back must delete the key |
| First cache sweep looked like the cache halved the ceiling | 55% hit rate at the start (a miss is 3 round trips) on a busy host; cache-off rerun failed too | A/B back to back under the same conditions; one noisy run proves nothing |
| Stopping Redis took the whole site down, slowly | No fallback; each failure paid a DNS lookup and a logged stack trace, so instances fell behind | A cache outage must not be a site outage; fail fast and log once |
| 479 writes returned 500 but were saved | `create` deleted the cache key after the insert, and the delete raised | Report success once the source of truth has the data; side effects mustn't undo that |
| Writes returned 500 after `db` was recreated, until the apps restarted | Pooled connections pointed at the old Postgres process; nothing reconnects. `/healthz` stayed 200 | Pools must replace dead connections. (I first added "health checks must cover dependencies"; the restart experiment showed why not: see Decisions) |
| After the first fix, failed requests said `connection is closed`, not the real reason | A failed reconnect leaves a `pg` connection "finished", and then even `status` raises | Probe the driver's real behavior, copy it into the test fake, then fix |
| Prometheus counted 0 of 3 failed writes | A counter series that first appears at 1 has no earlier sample for `increase()` | Create the expected label sets at 0 at startup |
| k6 said "0.00% errors" and FAIL | 3 failures in 181,802 rounds to 0.00% | Print counts next to percentages |
| Rack's `request.ip` returned a forged IP | It skips private addresses as trusted proxies; every real client here arrives from Docker's `172.18.0.1` | Know exactly which proxy you trust; take the client IP that proxy recorded |
| The first runner run started with a 35% cache hit rate | A 20 s random warm-up touches only ~45% of 100k codes (random picks repeat) | Warm deterministically: read every key once |
| Every short check run failed at its first step | `"${build[@]}"` of an empty array is an "unbound variable" in macOS's bash 3.2 with `set -u` | Test scripts with the shell that will run them; use `${a[@]+"${a[@]}"}` |
| I nearly published CPU numbers I never measured | The CPU column was added after two of the three runs; I filled the gaps from memory | Measure it (Prometheus still had the data) or write "not measured" |
| A flood of 1,000 writes/s hurt nobody | The system had room; the damage was 60,000 junk links a minute | Abuse costs more than CPU: storage, data quality, money |
| With the limiter on, a 3,000/s flood still put the apps at 77% CPU | Every 429 is still a request plus a Redis call | Refuse floods as early as possible: at the edge, before the app |
| ~5 s of 502s on every deploy | `docker compose up --build` replaces all app instances at once | Deploy one instance at a time (rolling), so some always serve |
| Replica run failed at 4,000 but passed at 5,000 right after | Host noise at only 57% app CPU; the rerun passed | Rerun a result that contradicts its neighbors before believing it |
| Guessed the pure-Ruby Redis driver made hits expensive | Refuted: the fair A/B showed the same app CPU with or without the cache | Test a hypothesis before acting on it |
| Shrinking Redis to "10% of the keys" gave a 0% hit rate, hot keys too | Redis counts its own bookkeeping against `maxmemory`, and it doesn't shrink as keys go: Redis evicted everything and refused 77,713 writes (OOM) | Check what a limit really counts. And our metrics hid it: failed cache writes are ignored, so it looked like misses |
| I predicted a pool of 1 would "start to queue" at 5,000 reads/s | It collapsed: one connection can serve ~1,520 queries/s per instance, and each needed 1,667 | Past 100% utilization a queue never drains; do the Little's-law arithmetic with a measured hold time |
| Users waited 1.8 s, but the pool's wait metric said ~47 ms | Threads stuck on the pool stopped Puma accepting; requests queued in the socket, outside the app | Measure latency at the edge too; a queue moves to wherever nobody is looking |
| A full Redis switched the rate limiter off, silently for the cache | The limiter's script writes, so Redis refused it (OOM), and the limiter fails open by design | Failing open means any Redis error turns the protection off: alert on the limiter's `unavailable`, not only on Redis being down |
| Stopping the panel didn't put settings back | I signalled the wrapper shell, not Python; and a background process starts with Ctrl-C ignored | Install the signal handler explicitly; check which process you're signalling |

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
- *What happens when the database restarts?* At first, every write failed until the
  apps restarted: the pool kept handing out dead connections. Now each connection is
  checked before use and replaced, reads retry once, writes answer 503. A restart
  cost 3 failed writes, and requests succeeded again 55–63 ms after Postgres was ready.
- *Should a health check include the database?* Not a liveness check. Every instance
  shares the database, so it fails them all at once, even though cached reads still
  work, and restarting them fixes nothing. Alert on 503s and database metrics instead.
- *When is it safe to retry?* When the operation is idempotent. Reads, yes. A write that
  may have run, no, unless the client sends an idempotency key.
- *Design a rate limiter.* Token bucket per client in Redis, shared by every
  instance, updated atomically in a Lua script; 429 with `Retry-After`. Measured: 200
  concurrent requests, exactly 30 through. A naive read-then-write limiter let 50
  through a limit of 10.
- *How do you identify the client behind a load balancer?* The last
  `X-Forwarded-For` entry, the one your own proxy added; the rest can be forged.
  Here, a framework's default helper returned the forged one.
- *What if the rate limiter's store goes down?* Fail open for an abuse limit (keep the
  product working, alert on it); fail closed where the limit protects money or
  security, such as login attempts.
- *What happens when a server dies?* Measured: no request failed, because the load
  balancer retried on another instance and stopped sending to the dead one within
  5 s. The catch is capacity: at 87% CPU each, two survivors overloaded (p99 1.3 s).
  Plan N+1: each of N instances under (N−1)/N at peak.
- *How do you test resilience?* Fault injection on a schedule, under load, with the
  results visible and the run repeatable: chaos engineering, here at small scale. Real
  tools: Toxiproxy (slow or broken connections), Chaos Mesh (Kubernetes), AWS FIS.
- *How do you keep the cache correct?* TTLs capped at expiry, delete on write, and
  every out-of-band database change deletes the key. Negative caching stops floods
  of unknown codes from reaching the database.
- *What happens when the system is overloaded?* Requests queue: latency explodes
  long before errors appear. Past a point, without connection limits, throughput
  collapses.
- *How do you know latency is good?* Measure where the user is. The app's own p99
  was 1.9 ms while clients saw 10.9 ms.
- *Does adding servers scale linearly?* Not here: 1.8x for 3x the instances. They
  share one machine, and each request cost 1.7x the CPU once it was busy. Busy loops
  that touch nothing a request uses did the same to one instance, so it's competition
  for cores, a noisy neighbour, not the design. Then the database is the next shared
  limit.
- *How do you monitor it?* Pull-based metrics with service discovery, a few golden
  signals (rate, errors, latency, saturation), labels kept low-cardinality.
- *How big should a connection pool be?* Little's law: connections busy = queries/s ×
  time each holds a connection. Measured: one connection held for ~0.66 ms serves
  ~1,520 queries/s; at 88% busy p99 was fine, just past 100% it went from 26 ms to
  1.8 s. Add headroom, and keep the total across instances under `max_connections`
  (or put PgBouncer in front).
- *What are hot keys, and what do they do to a cache?* A few keys getting most of the
  traffic. They make a small cache work: with room for 8.5% of the codes, the hit rate
  was 8% for uniform reads and 91% with 90% of reads on 1% of the codes. The risks are
  a stampede when a hot key expires (measured: ~1 extra query here, because a refill
  takes 1 ms; it matters when the refill is slow) and a hot shard in a cluster. Fixes:
  request coalescing, refreshing early, a copy in each app's memory.
- *How would you notice a cache that's failing quietly?* Count the writes, not only the
  reads. A full Redis still answers every GET, so the hit rate just falls, and that looks
  like cold keys. `cache_writes_total{result="refused"}` showed 19,982 refusals that
  users and the lookup metrics never saw.

## Next: Weekend 3

All local, replanned for interview prep (no VPS, no Cloudflare account). Async click
tracking (a Redis Stream and a worker that writes batched counts) and `GET /{code}/stats`,
broken on purpose; an edge proxy in place of a CDN (edge caching against click counts,
rate limiting at the edge, client IPs through two proxies, TLS); injected network latency
with Toxiproxy; the whole stack on a small CPU and memory budget. Weekend 4 scales the
data: code generation, sharding, failover. See [CHECKLIST.md](../CHECKLIST.md).
