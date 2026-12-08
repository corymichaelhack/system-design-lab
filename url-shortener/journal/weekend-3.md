# Weekend 3: Click tracking, the edge and the network (all local)

Commits: 8, merged as `f0ed1ed`. List them with `git log --oneline f0ed1ed^1..f0ed1ed^2`.

Done December 7, 2026 (started the same day). Replanned to run entirely on the laptop: the goal
is interview prep, and each item that needed real infrastructure (a VPS, Cloudflare, a
load test over the internet) became a local stand-in that teaches the same lesson.

Done so far: click tracking. Each redirect puts a click event on a Redis Stream on a
Redis of its own, a worker counts the events into Postgres in batches, and
`GET /{code}/stats` reads the counts. The first measurement showed that the batches
didn't form, and the fix brought Postgres commits from 52,230 to 116 for 90,000 clicks.
Then the pipeline was broken four ways: the worker killed, the worker crashed between
commit and ack, the queue Redis killed, and the same with one Redis for everything.
The crash between commit and ack counted a batch twice, so counting is now exactly once.

Then the edge: a second nginx on :8081 in place of a CDN. Adding it gave every client
the edge's address, until the origin learned to trust the edge's `X-Forwarded-For`.
Caching redirects there took 85% of the CPU off the apps with skewed traffic, and every
redirect it answered was a click nobody counted. A takedown needs a purge. A rate
limit there kept a 6,000 writes/s flood off the apps, which their own limiter couldn't:
it stopped the links, but refusing took every app to 100% CPU. TLS there costs almost
nothing per request on an open connection. A new HTTPS connection cost the edge 5 times
the CPU of a new plain one with an ECDSA certificate, 10 times with RSA.

Last, slow dependencies, in place of Toxiproxy. A slow Redis, with the same breaker that
made a dead one cost nothing, took down every read: no call failed, so the breaker never
opened, and then nginx marked all three instances down. Writes stuck behind a lock did
the same by taking every thread. Timeouts set from normal latency (Redis 50 ms, Postgres
200 ms) turned both into 0 read errors. The remaining items (network latency, a 2 CPU /
2 GB cap) are optional now: they're more about the laptop than about design.

## What runs now

```
k6 ─→ edge :8081 (nginx: caches redirects, limits writes) ─┐ misses, client in X-Forwarded-For
k6 ────────────────────────────────────────────────────────┴→ nginx :8080 (origin) → Ruby × 3

Ruby × 3 ─GET/SET─→ Redis "cache" (LRU, nothing on disk)
         ─XADD────→ Redis "queue" :16380 (noeviction, AOF every 1 s)
         ─────────→ Postgres replica / primary              │
                                                            ↓ XREADGROUP, XACKDEL
            Postgres primary ←── one upsert per batch ── click worker (1 vCPU)

Prometheus :9090 scrapes the apps, the worker and the exporters every 5 s → Grafana :3000;
queue-exporter watches the stream from outside the worker
```

| Piece | Where | What it does |
| --- | --- | --- |
| Click recorder | [apps/ruby/lib/click_recorder.rb](../apps/ruby/lib/click_recorder.rb) | `XADD clicks * code X` after each 302; a full or down queue drops the click, never the redirect |
| Click counter | [apps/ruby/lib/click_counter.rb](../apps/ruby/lib/click_counter.rb) | Reads a batch as consumer `counter-1`, one `unnest` upsert, then `XACKDEL`; recovers its own pending events after a crash |
| Click worker | [apps/ruby/bin/click_worker](../apps/ruby/bin/click_worker) | Runs the counter in a loop; its own `/metrics` on :9394 (events counted, rows, batch times); logs each catch-up; `USR1` crashes it after its next commit |
| Queue exporter | [docker-compose.yml](../docker-compose.yml) `queue-exporter` | redis_exporter with `--check-streams=clicks`: length, pending, oldest event, worker idle time |
| Click experiments | [scripts/experiment.sh](../scripts/experiment.sh) | `kill-worker`, `crash-mid-batch`, `crash-queue`; each one compares the clicks queued with those counted |
| Counts table | [db/init/003_clicks.sql](../db/init/003_clicks.sql) | `click_counts (code, clicks, last_click_at)`, no foreign key |
| Stats endpoint | [apps/ruby/app.rb](../apps/ruby/app.rb) | `GET /{code}/stats`: clicks and the last click's time, from the replica; never cached |
| Batching measurement | [scripts/click-batching.sh](../scripts/click-batching.sh) | Exact counts before and after a load run: clicks, batches, rows, worker CPU, Postgres commits |
| Dashboard | [monitoring/](../monitoring/) | Two new panels: clicks queued vs. counted (with batches and rows), and how far the counts trail |
| Edge | [edge/default.conf](../edge/default.conf) | nginx in front of the origin on :8081: appends the client to `X-Forwarded-For`, caches what `s-maxage` allows, keyed by path; refuses `POST /shorten` past 10/s per IP |
| Client IP rule | [nginx/conf.d/default.conf](../nginx/conf.d/default.conf) | `set_real_ip_from 172.30.250.10`: believe `X-Forwarded-For` from the edge only |
| Edge scripts | [scripts/](../scripts/) | `edge-cache.sh` (savings and lost clicks), `edge-purge.sh` (a takedown), `client-ip.sh` (who the apps think sent each write), `edge-tls.sh` (what a handshake costs) |
| Edge TLS | [docker-compose.yml](../docker-compose.yml) | HTTPS on :8443 with a self-signed certificate that the one-shot `edge-cert` makes into a volume; `EDGE_TLS_KEY=ecdsa\|rsa` |
| Timeouts | [apps/ruby/app.rb](../apps/ruby/app.rb), [pg_pool.rb](../apps/ruby/lib/pg_pool.rb) | `REDIS_TIMEOUT` (0.05 s, was a fixed 0.5) for every Redis call; `DB_STATEMENT_TIMEOUT` (0.2 s, was none) as the session's `statement_timeout`; a cancelled statement answers 503 |
| Slow-dependency experiments | [scripts/experiment.sh](../scripts/experiment.sh) | `slow-redis` (80 ms Lua scripts back to back), `lock-writes` (`LOCK TABLE urls IN SHARE MODE`); every run now counts writes saved after their client got an error |

## Numbers

3,000 redirects/s for 30 s ([README](../README.md#click-tracking-a-queue-a-worker-and-batches-that-dont-form-by-themselves)):

| | No wait | Wait 0.5 s after a partial batch | 90% of clicks on 10 links | 90% on 1 link |
| --- | --- | --- | --- | --- |
| Batches (Postgres commits) | 52,230 | 116 | 118 | 118 |
| Events per batch | 1.7 | 776 | 763 | 763 |
| Rows upserted | 90,001 | 89,623 | 10,231 | 9,009 |
| Worker CPU per click | 112 µs | 10 µs | 9 µs | 9 µs |

Break it, 2,000 redirects/s for 90 s ([README](../README.md#break-it-the-click-pipeline)):

| Experiment | Dropped at the door | Queued | Counted | Result |
| --- | --- | --- | --- | --- |
| `kill-worker`, 30 s | 0 | 179,940 | 179,940 | Exact; 53,065 waiting at worst, caught up in 0.94 s |
| `crash-mid-batch` | 0 | 180,001 | 181,001 | 1,000 counted twice |
| `crash-mid-batch`, after the fix | 0 | 180,001 | 180,001 | Exact |
| `crash-queue`, 10 s | 30,052 | 149,949 | 149,949 | Exact |
| `crash-queue`, one Redis, 10 s | 30,156 | 149,845 | 149,738 | 107 lost |

The edge, 3,000 reads/s for 30 s through it ([README](../README.md#the-edge-a-second-nginx-in-place-of-a-cdn)):

| | Edge cache off | 60 s, uniform | 60 s, 90% to 1% of codes |
| --- | --- | --- | --- |
| Answered by the edge | 0% | 24.9% | 89.5% |
| Apps' CPU | 38.8 s | 31.8 s | 5.8 s |
| Edge CPU per redirect | 76 µs | 113 µs | 56 µs |
| p99 | 7.8 ms | 9.9 ms | 1.5 ms |
| Clicks never counted | 0 | 22,412 | 80,528 |

One client floods `POST /shorten` while 2,000 reads/s go on, 60 s
([README](../README.md#rate-limiting-at-the-edge)):

| Flood | Where it's refused | Reached the apps | Stored | Apps' CPU | Readers' p99 |
| --- | --- | --- | --- | --- | --- |
| 3,000 writes/s | The apps' limiter | 179,926 | 60 | 2.64 cores | 94 ms |
| 3,000 writes/s | The edge, then the apps | 650 | 59 | 1.15 cores | 7.6 ms |
| 6,000 writes/s | The apps' limiter | 248,848 | 60 | 2.78 cores (all at 100%) | 1,797 ms |
| 6,000 writes/s | The edge, then the apps | 650 | 59 | 1.46 cores | 11.8 ms |

A refusal cost ~620 µs of CPU at the origin and ~60 µs at the edge.

TLS at the edge, one request at a time, 1,000 per case
([README](../README.md#tls-at-the-edge)):

| Each request | Client waited | Edge CPU |
| --- | --- | --- |
| HTTP, keep-alive | 0.51 ms | 66 µs |
| HTTPS, keep-alive | 0.53 ms | 73 µs |
| HTTP, new connection | 0.53 ms | 83 µs |
| HTTPS, new connection, resumed | 1.06 ms | 350–363 µs |
| HTTPS, new connection, ECDSA | 1.17 ms | 399 µs |
| HTTPS, new connection, RSA | 1.57 ms | 819 µs |

Slow dependencies, 2,000 reads/s and 20 writes/s, the fault for 30 s
([README](../README.md#break-it-slow-dependencies)):

| | Errors | Read p99 | Reads/s during the fault | Writes saved after the client got an error |
| --- | --- | --- | --- | --- |
| Slow Redis, 0.5 s timeout | 27%; 43,219 instant 502s from nginx | 10,000 ms | 426, then 0 | 26 |
| Slow Redis, 50 ms timeout | 0 | 2.7 ms | 2,000, from the replica | 0 |
| Write lock, no statement timeout | 25% | 10,000 ms | 0 for 25 s | 15, one per thread |
| Write lock, 200 ms statement timeout | 0.33%: the 597 writes, 503 | 1.9 ms | 2,000 | 0 |

## Decisions and their trade-offs

- **Two Redis servers, not one.** The cache evicts any key when it's full and keeps
  nothing on disk: right for cached links, wrong for a queue. The queue Redis refuses
  new writes when full (`noeviction`) and writes to disk every second
  (`appendfsync everysec`), so a crash loses about a second of clicks.
  `CLICKS_REDIS_URL=redis://cache:6379` puts them back on one, for the experiment.
- **A Stream with a consumer group, not a list or pub/sub.** A consumer group is a
  group of workers that share one stream's events. Pub/sub (publish/subscribe) sends
  each message only to the listeners connected at that moment, so it forgets a message
  nobody is listening for. A plain list loses the item a worker popped if the worker dies.
  A consumer group remembers what each consumer read but didn't acknowledge, so
  a restarted worker counts it then.
- **The consumer name stays the same across restarts** (`counter-1`). Pending events
  belong to a name; under a new name they'd stay pending until something claims
  them (`XAUTOCLAIM`).
- **Exactly once, by saving the position with the data.** First built at least once:
  a crash after the upsert and before `XACKDEL` counted that batch twice, measured at
  1,000 clicks. Now the same statement that adds the batch also records the last
  event's ID in `click_progress`, and recovery acknowledges pending events at or below
  it instead of counting them again. Cost: one more row per batch. Limit: it relies on
  each consumer reading its events in ID order, so moving events between consumers
  (`XAUTOCLAIM`) would need more.
- **Drop the click, never the redirect.** A full or down queue costs a click, counted
  in `clicks_total` as `refused` or `unavailable`. Only failures to reach Redis open
  the circuit breaker; "full" is a fast answer and doesn't add a timeout to every
  redirect.
- **One upsert per batch, codes sorted, no foreign key.** One statement with arrays
  (`unnest`) instead of one per code. Sorting means any two workers lock rows in the
  same order, so they can't deadlock. A foreign key would make one deleted link fail
  the whole batch, again and again.
- **Wait after a partial batch (`CLICK_LINGER`, 0.5 s).** Found by measuring, not
  planned: see below. Fewer commits in exchange for counts up to half a second old.
- **The edge is nginx again.** The only proxy image on the laptop; it has what a CDN
  edge needs here (cache, rate limit, real-IP rules, TLS). Its own network, with a
  fixed address the origin can trust.
- **The origin decides what the edge keeps** (`s-maxage`), capped at the link's expiry.
  For a Redis hit that's the key's remaining TTL, fetched with `PTTL` in the same round
  trip as the `GET`. Off by default (`EDGE_CACHE_SECONDS=0`): it hides clicks.
- **Cache key: the path alone.** So query strings can't skip the cache, and a purge
  knows which file to delete.
- **Two rate limits, different jobs.** The edge's (10 writes/s per IP, a burst of 50) is
  looser than the apps' (a burst of 30, then 30 a minute). It caps how much one address
  can cost the origin, and it's cheap: no Redis, no Ruby. The apps' limit stays the
  rule, because it's exact and shared: each edge node counts only what it sees. One
  number, two places, is the price: change the apps' limit and the edge's must stay
  above it.
- **Coalesce misses, but wait 20 ms at most** (`proxy_cache_lock_timeout`). Right for an
  origin 1 ms away; one 100 ms away would need longer, or the waiters give up and go to
  the origin anyway.
- **One switch for both rate limits.** `RATE_LIMIT_ENABLED=false` turns off the edge's
  too, by choosing which file Compose mounts: nginx can't read environment variables.
- **The certificate is made, not stored.** A one-shot service writes it into a volume
  before the edge starts, like an init container, so no private key sits in the repo or
  on the host. It uses the Postgres image only because that's local and has openssl.
- **ECDSA, not RSA.** The server signs every full handshake; with RSA 2048 that doubled
  the edge's CPU for a new HTTPS connection (819 against 399 µs).
- **TLS ends at the edge; edge to origin stays plain HTTP** over kept-alive connections.
  On a real network, a CDN would encrypt that hop too, still over reused connections.
- **Redis timeout 50 ms, not 0.5 s.** Redis answers in under 1 ms; at 50 times normal,
  healthy calls still never fail, and a slow Redis now trips the breaker. The cost: a
  pause longer than 50 ms (a long command such as `KEYS *`, say) sends reads to Postgres
  for 5 s, which Postgres can carry.
- **Statement timeout 200 ms, set on the session, not a timer in Ruby.** Postgres cancels
  the statement itself and the connection stays usable. A cancelled statement answers
  503 and is never retried: the next try would most likely wait just as long. The click
  worker has no limit: its batch upserts may be slower, and nothing waits on them.
- **Toxiproxy dropped.** It needs an image that isn't local. An 80 ms Lua script makes
  Redis slow, and a table lock makes writes slow, with only what's here. What they can't
  do: add latency to the network itself, or jitter.
- **Network latency and a 2 CPU / 2 GB cap made optional.** The TLS round trips already
  make the network's point, and Weekend 2 already found the CPU limit.

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| 52,230 Postgres commits for 90,001 clicks | The worker is faster than the clicks, so each blocking read returns one or two | A queue makes batches only when the consumer falls behind. Make them form: a size limit plus a time limit, like Kafka's `batch.size` and `linger.ms` |
| A test fake lost track of events after they were acknowledged | It tracked delivery by position in the stream, and `XACKDEL` deletes entries | Track delivery by ID, the way Redis does |
| `increase()` reported 99,000 clicks for a 90,000-click run | Prometheus extrapolates `increase()` to the edges of the window | For exact totals, subtract raw counter values taken before and after |
| The queue's metrics went blank while the worker was dead | The worker reported its own backlog | Measure consumer lag from outside the consumer (redis_exporter here; Burrow or kafka-exporter for Kafka) |
| The planned fault injection, a SIGKILL from the worker to itself, would have done nothing (caught before running it) | The worker is PID 1 in its container, and Linux ignores that signal from inside the namespace | Fault injection exits with `exit!` instead |
| One Redis crash lost 107 clicks, and nothing said so | The worker recreated the missing group silently | Data loss must be loud: it now logs it |
| `docker pull` hung | Docker's credential helper waited on a macOS permission prompt for T3 | Pull images by hand; experiments use only local images |
| Through the edge, one client's flood got another client 429 | The load balancer wrote the edge's address as the client for everyone | Trust forwarded client IPs from your proxy's exact address only |
| A taken-down link kept redirecting at the edge | The edge kept its copy until `s-maxage` ran out | Every change to a link needs a purge at the edge, or a short TTL |
| The edge used 50% more CPU per redirect with uniform traffic | It writes every miss to a cache file, and most are never read again | A cache with a low hit rate costs more than no cache |
| The apps' limiter stored 60 links from a 6,000/s flood, and readers waited 1.8 s | Each 429 still cost the origin ~620 µs of CPU; 6,000 a second filled every app | A limiter in the app protects the data, not the capacity. Refuse floods before they reach it |
| Reads through the edge took exactly 501 ms, now and then | A request arriving while another for the same code was at the origin waited on `proxy_cache_lock`, and nginx's waiters check only every 500 ms | A round number in a latency is a timer. Find it in the log (`total=0.502s origin=0.001s`) |
| Two runs measured a sleeping laptop: one read "took" 6 minutes | The Mac, on battery, slept mid-run, and the VM with it | Check the run's length; `experiment.sh` now warns when the load ran long |
| Load tests through the edge failed past ~1,000 reads/s | k6's writes (1 per 100 reads, all from one address) passed the edge's new 10/s limit; the load-test switch only turned off the apps' | A new limit needs the same off switch as the old ones |
| The TLS timer's 1,001st keep-alive request found the connection closed | nginx ends a keep-alive connection after 1,000 requests (`keepalive_requests`) | Keep-alive isn't forever; clients must reconnect |
| The first TLS timings came from a translated client | The only Python with modern TLS here is x86_64, run under Rosetta | Check what the client runs on; the timer moved into a container on the edge's network |
| A slow Redis took down every read, with a breaker that made a dead Redis cost nothing | No call failed (0.5 s timeout, 80 ms waits), so the breaker never opened; at ~40 ms per call the reads needed 80 threads and had 15 | A breaker sees only failures. Set every timeout from the dependency's normal latency, so slow becomes a failure |
| nginx answered 43,219 requests with an instant 502, "no live upstreams" | One 10 s timeout takes an instance out for 10 s (`max_fails=1`, `fail_timeout=10s`); a shared dependency made all three time out | Removing sick instances only helps if some are healthy. Cap the share removed (Envoy's `max_ejection_percent`) |
| Reads that the cache could answer fell to 0 during a write lock | Each insert held its thread for the whole lock; 20 writes/s took all 15 threads in under a second | One slow path starves the rest through the shared thread pool. Time it out, or give it its own threads (a bulkhead) |
| A test script meant to slow Redis for 80 ms ran forever, and the cache's Redis answered `BUSY` to every client (no load was running) | It looped until `TIME` moved on, but inside a script time stands still (Redis 7+). Killing the `docker compose exec` client didn't stop the loop in the container, which kept starting new scripts | Bound a fault by a count, not a clock. Stop what runs in a container from inside it (a PID file), or by name (`pg_terminate_backend` by `application_name`). `SCRIPT KILL` stops a script that hasn't written |

## Interview questions this weekend answers

- *How would you count clicks without slowing down redirects?* Put an event on a queue
  and count it asynchronously in batches. The redirect pays one Redis write.
  Then measure whether the batches actually form, because here at first they didn't.
- *Can the cache's Redis also hold the queue?* Not safely: an evicting, non-persistent
  Redis silently drops queued work when it's full or restarts. Use a separate Redis
  with `noeviction` and AOF, or a log built for it (Kafka).
- *What does the worker guarantee?* Exactly once, and how: the queue alone gives at
  least once (acknowledge after the commit; a crash between them recounts the batch,
  measured at 1,000 clicks). Storing the stream position in the same transaction as
  the counts lets recovery tell counted from uncounted. Measured after: 0 recounted.
- *A link goes viral. What happens to its row?* Per-click updates would queue on one
  row lock at 2,700 a second. Batches merge its clicks first: ~81,000 clicks became 118
  updates.
- *How do you know the consumer is behind?* Not from the consumer: its metrics die
  with it. Measure from the queue: length, the oldest event's age, and how long the
  consumer has been idle. Here the worker's own gauges went blank during the outage.
- *How long does a backlog take to clear?* Backlog ÷ (drain rate − arrival rate).
  Here 64,349 ÷ (68,202 − 2,000) ≈ 1 s. Headroom is what makes outages cheap.
- *Does `appendfsync everysec` lose a second of data when Redis crashes?* Not when only
  the process dies: its writes are already in the OS's file cache. It loses up to a
  second if the machine goes down. Measured: a SIGKILL lost none of the queued clicks.
- *You put a CDN in front. What breaks?* Client IPs first: every request comes from the
  CDN, so per-IP rate limits become one global limit. Trust the CDN's forwarded header
  from its address ranges only. Then analytics: every request the CDN answers never
  reaches you (measured: 80,528 of 90,001 clicks). Count at the edge, from its logs or
  edge code. Then takedowns: a cached redirect outlives the change until purged.
- *Should a shortener cache redirects at the CDN?* With skewed traffic it's most of the
  work (89.5% here), but only with counting moved to the edge, a short TTL capped at
  expiry, and a purge path for takedowns. `s-maxage`, not `max-age`, so browsers still
  ask every time.
- *Where do you rate-limit?* Both places, for different reasons. The app's limit is
  exact and shared (Redis), so it decides what's stored. But each refusal there still
  costs a request through the whole stack: at 6,000 refusals a second the apps hit 100%
  and readers waited 1.8 s, with only 60 links stored. The edge's limit is cheap and
  per node, so it's looser, and it sheds the flood before the origin sees it: 650 of
  360,000 got through, readers' p99 11.8 ms.
- *What does request coalescing cost?* Waiters wait. In nginx they check every 500 ms
  unless `proxy_cache_lock_timeout` is shorter, so a request that collided with a miss
  took half a second. Set the timeout near the origin's normal response time.
- *What does TLS cost?* Almost nothing per request on an open connection (7 µs here).
  The handshake is the cost: CPU on the server (316 µs with ECDSA, 736 µs with RSA) and,
  on a real network, round trips: a new HTTPS connection waits 3 before its first
  answer, keep-alive 1. So reuse connections, resume sessions, prefer ECDSA
  certificates, and end TLS close to the user, where round trips are short.
- *What's the cost of batching?* Freshness. The stats trail the clicks by up to the
  wait (0.5 s here), plus a growing backlog if the worker falls behind, which the
  oldest event's age on the queue panel shows (from queue-exporter).
- *Which is worse, a dead dependency or a slow one?* Slow. A dead one fails fast and
  trips the breaker (here: 0 errors with Redis stopped). A slow one fails nothing and
  holds threads: Little's law, threads busy = requests/s × seconds each waits. 2,000
  reads/s × 40 ms is 80 threads; with 15, reads fell to 0, and the load balancer marked
  every instance down. A 50 ms timeout made the same slowdown cost 0 errors.
- *How do you choose a timeout?* Above the dependency's slowest normal calls, so
  healthy calls never fail, and below what you can afford to hold a thread for
  (requests/s × timeout = threads busy). Here 50 ms for Redis and 200 ms for Postgres,
  against ~1 ms normal. Put the database's timeout on the server (`statement_timeout`),
  so the statement stops too.
- *A client got a timeout. Was the write saved?* Maybe: here 15 inserts stuck on a lock
  went through after their clients had been told they failed. So don't let writes wait
  longer than the client will, and make retries safe with an idempotency key.
