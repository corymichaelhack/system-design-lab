# Experiments

Every experiment so far: the question it asks, the command that reruns it, what
we found, and where the details are. The numbers and the reasoning behind them
are in the [README's Results](README.md#results).

## Before the first run

Do these once, from the `url-shortener` folder:

1. Install k6 on your Mac (`brew install k6`). The scripts run it outside Docker.
2. Start the stack: `docker compose up -d`. Then run `docker compose ps -a`. Wait
   until each service with a health check shows `(healthy)`. `edge-cert` makes the
   edge's certificate and exits, so it shows `Exited (0)`.
3. Load the links: `./scripts/seed.sh`. It writes `load/codes.json`, the codes that
   k6 reads.

## Run one

```bash
./scripts/experiment.sh list          # every experiment and its question
./scripts/experiment.sh stop-redis    # ~2.5 minutes
```

[scripts/experiment.sh](scripts/experiment.sh) does the same steps every time:

1. Applies the settings you pass (below) and starts anything a previous run left stopped.
2. Empties Redis and warms every code once ([load/warm.js](load/warm.js)), so each run
   starts from the same fully warm cache.
3. Runs [load/load.js](load/load.js) for 90 s at 2,000 reads/s (20 writes/s).
4. Breaks one thing at 30 s and undoes it at 60 s, if it can be undone.
5. Prints k6's summary and a timeline in 5 s rows, saves both in
   `load/results/experiments/<time>-<name>/`, and prints a Grafana link for the window.
6. Puts back normal settings and every service, even after Ctrl-C.

Settings: `RATE`, `DURATION`, `FAULT_AT`, `FAULT_FOR`, `STEP` (seconds per row), the
app's switches `CACHE_ENABLED`, `READ_REPLICA_ENABLED`, `RATE_LIMIT_ENABLED`, `DB_POOL`,
`PUMA_THREADS`, `RUBY_REPLICAS`, the timeouts `REDIS_TIMEOUT` and `DB_STATEMENT_TIMEOUT`, where the links are `DB_SHARDS` (default 3; `0` is one database), how codes are made `CODE_STRATEGY`, Redis's memory limit `CACHE_MAXMEMORY` (3mb holds
~8,500 of the 100,000 codes), and the traffic's shape: `HOT_SHARE` percent of reads go
to the `HOT_KEYS` hottest codes (default 1% of them). For example:

```bash
RATE=6000 ./scripts/experiment.sh kill-app
RATE=3000 FAULT_AT=20 FAULT_FOR=10 ./scripts/experiment.sh stop-primary
CACHE_MAXMEMORY=3mb HOT_SHARE=90 ./scripts/experiment.sh none
```

The rate limiter is off unless the experiment is about it: k6 sends every request
from one IP, so a real limit would refuse its writes.

k6's PASS/FAIL verdict is about the load test's targets (every request succeeds, p99
under 100 ms), not about the experiment. `stop-primary` shows FAIL because writes are
meant to get 503 while the primary is down. Read the timeline and the totals.

Which setup the results come from:

- Most results were measured on one database (`DB_SHARDS=0`), before 3 shards became
  the default on December 7, 2026. With no setting, they now run on the shards. To
  repeat one as measured, pass `DB_SHARDS=0`.
- Some always use one database: `restart-primary`, `stop-primary`, `stop-replica`,
  `lock-writes`, `failover`, and the scripts `code-generation.sh`,
  `click-batching.sh` and `cpu-per-request.sh`. Their results still compare.
- `stop-shard` needs the shards.
- Either node can be the primary (since December 8). The experiments act on the node
  that `runtime/primary` names.

## See it

- **Grafana** (http://localhost:3000): every fault is marked on every panel, a red
  line when it starts and a shaded band while it lasts (the "Experiments" annotation
  layer, tag `experiment`). The script prints a link to exactly that time window.
- **The timeline** ([scripts/timeline.py](scripts/timeline.py), and
  [how to read it](#read-a-timeline)): what users saw, from nginx's access log. That
  is successes, errors (with the 502s the apps never see), requests nginx retried on
  another instance, and p99. Next to it is what happened inside, from Prometheus:
  cache hit rate, exact cache misses, transactions per second on each Postgres
  server, app instances up, the busiest instance's CPU, and the p99 wait for a
  database connection. Below the totals it says when Redis refused cache writes or
  the rate limiter couldn't use Redis, which the columns alone don't show.
- **The control panel** (`python3 panel/server.py`, then http://localhost:8090): the
  architecture as a diagram. Click Redis, a Postgres server or an app instance to stop,
  start, empty or kill it, with live charts of what users see. The same faults as here,
  by hand: use the panel to explore, and this script for numbers you can compare.
  Ctrl-C puts normal settings back.

## Read a timeline

A worked example: `stop-redis` on one database, before and after the fix. Each row is
5 s. Redis stops at 30 s and starts again at 60 s. These are 7 of the columns.

**Before the fix.** The app from commit `483718d`, with no fallback, on December 6, 2026:

```
 t(s)  reads/s  read errs  p99 ms  hit %  primary tx/s  replica tx/s
   25     2000          0       1    100            44             6
   30      162       2739    2405    100            47             6  <- FAULT: Stop Redis
   35        0       3396    3014    100            37             6
   40        0       3353    3116    nan            24             6
   60     2077        709    3167      0            42             6  <- recovered
   65     2000          0       1      3           403             6
```

**After the fix.** The app from commit `17dfe87`, with a fallback to Postgres, on
December 8, 2026 (`DB_SHARDS=0 ./scripts/experiment.sh stop-redis`):

```
 t(s)  reads/s  read errs  p99 ms  hit %  primary tx/s  replica tx/s
   25     2000          0       2    100            53             6
   30     2000          0       5    100            49             6  <- FAULT: Stop Redis
   35     2000          0       3     77            46          8.20
   40     2000          0       2      0            54          1871
   60     2000          0       5      0            53          2044  <- recovered
   70     1998          0       2   0.94            49          1790
```

How to read a row:

- `reads/s` counts successful reads per second. `read errs` counts failed reads in the
  whole row (5 s).
- `p99 ms` is the 99th percentile of what clients waited, from nginx's log: 99 of
  100 requests in the row finished faster.
- The columns after `p99 ms` come from Prometheus. A rate (`hit %`, `tx/s`) covers
  the 10 s before its row starts. So it trails the request columns by up to 2 rows.
  Two columns not shown here differ: `apps up` is the value at the row's start, and
  `misses` counts the whole row.
- `-` means no data. Older runs print `nan`. Before the fix, row 40 has no hit
  rate because the app counted no cache lookups.

Row 30 before the fix, with all four together: 162 good reads per second, and 2,739
failed reads in the 5 s. 99% of requests finished within 2,405 ms. The hit rate is
100 because it covers the 10 s before Redis stopped.

Compare three columns, before, during and after the fault:

| Column | The question | Before the fix | After the fix |
| --- | --- | --- | --- |
| `read errs` | Did users see errors? | Yes, from 30 s to 60 s | No |
| `p99 ms` | Did users wait? | 3 s | 2-5 ms |
| Postgres tx/s | Where did the reads go? | Nowhere: they failed | The standby: 6 to ~2,000 tx/s |

After Redis starts again, it is empty, so the hit rate climbs slowly: 0.94% at 70 s.
Each read of a code refills one key.

## Read the dashboard

Grafana (http://localhost:3000) shows the same fault from inside the system. Run
`DB_SHARDS=0 ./scripts/experiment.sh stop-redis`, open the link that the script
prints, and look in this order:

1. **The fault marker.** A red line on every chart marks the start, and a shaded
   band lasts until the recovery.
2. **Cache hit rate.** It falls to 0 inside the band, and climbs slowly after it.
3. **Cache lookups by result.** `unavailable` replaces `hit`: the apps could not
   reach Redis, so they read Postgres.
4. **Postgres transactions per second, by node and role.** The standby jumps from a few to ~2,000.
   The shards have no exporter, so this chart shows only `db` and `db-replica`.
   That is why this run uses `DB_SHARDS=0`. The control panel shows each shard's
   transactions.
5. **Responses by status** and **5xx error share.** No 5xx: users got their
   redirects.

One trap: **Redirect latency inside the app** stays low even when users wait. It
starts when the app gets the request, so it leaves out the time in nginx's queue.
For what users waited, read `p99 ms` in the [timeline](#read-a-timeline).

## Two kinds of "take it out"

| Question | Command |
| --- | --- |
| What does Redis buy us? (take it out of the design) | `RATE=5000 CACHE_ENABLED=false ./scripts/experiment.sh none`, then the same without `CACHE_ENABLED=false`, and compare the Postgres columns |
| What happens when Redis dies? (break it) | `./scripts/experiment.sh stop-redis` |
| What did it do before we fixed it? (old code) | Build the app from an old commit, below |

## Old code: rerun an experiment from before a fix

Check out the old commit in a separate folder and point `RUBY_SRC` at its app.
Everything else (Postgres, Redis, nginx, monitoring, settings) stays as it is now. The
script rebuilds the current app when it finishes.

```bash
git worktree add ../sdl-old 483718d          # from the repo root
RUBY_SRC=../sdl-old/url-shortener/apps/ruby ./scripts/experiment.sh stop-redis
git worktree remove ../sdl-old
```

| Commit | The app before | Rerun with |
| --- | --- | --- |
| `483718d` | Redis fallback and circuit breaker | `stop-redis`: every read fails while Redis is down |
| `d8972bc` | Connections that reconnect after a Postgres restart | `restart-primary`: writes fail until the apps restart |

Switches (`CACHE_ENABLED`, `RATE_LIMIT_ENABLED`, ...) are for comparing designs. Bugs
stay in history: keeping a buggy path alive behind a switch costs more than a checkout.

## Every experiment so far

| Experiment | Question | Rerun | Found | Details |
| --- | --- | --- | --- | --- |
| Ceiling, 1 vs 3 instances | How many reads/s before p99 passes 100 ms? | `RUBY_REPLICAS=1`, then `./scripts/ceiling.sh` (limiter off first) | ~3,300 with one instance, ~6,000 with three (1.8×); the app's CPU is the limit | [Baseline](README.md#baseline-1-ruby-instance-1-vcpu-no-cache), [Scale out](README.md#scale-out-3-ruby-instances-1-vcpu-each-no-cache) |
| CPU per request, 1 vs. 3 instances | Why do 3 instances give 1.8×, not 3×? | `RUBY_REPLICAS=1 RATE=2000 ./scripts/cpu-per-request.sh`, then `./scripts/cpu-per-request.sh` (3 at 6,000), then `RUBY_REPLICAS=1 RATE=2000 BURN=4 ...` | Competition for the Mac's cores: 4 busy loops alone took Ruby from 273 to 366 µs per request (3 instances: 456). Not churn: `keepalive 256` changed nothing | [Why 1.8x](README.md#why-3-instances-gave-18x-not-3x) |
| Cache on vs. off | What does Redis buy us? | `RATE=5000 READ_REPLICA_ENABLED=false CACHE_ENABLED=false ./scripts/experiment.sh none` vs. the same with the cache on (measured before the replica existed) | Postgres 77% → 6% CPU at 5,000 req/s; same ceiling (the app is the limit) | [Cache-aside](README.md#cache-aside-3-ruby-instances-cache-off-vs-on) |
| Replica on vs. off | What does the replica buy us? | `RATE=6000 CACHE_ENABLED=false READ_REPLICA_ENABLED=false ./scripts/experiment.sh none` vs. the same with the replica on | Primary 64% → 2% CPU at 6,000 req/s; replica 63% | [Read replica](README.md#read-replica-3-ruby-instances-cache-off-replica-off-vs-on) |
| `stop-redis` | Does the app fall back to Postgres? | `DB_SHARDS=0 ./scripts/experiment.sh stop-redis` (as measured; with no setting it runs on the shards) | One database. Before the fix: every read failed, p99 3 s. After: 0 errors; the standby took ~2,000 tx/s while Redis was down | [Stop Redis](README.md#break-it-stop-redis-mid-test), [Read a timeline](#read-a-timeline) |
| `flush-redis` | How long until a cold cache recovers? | `./scripts/experiment.sh flush-redis` | p99 stayed under 1 ms; Postgres absorbed every miss | [Cold cache](README.md#break-it-stop-redis-mid-test) |
| `restart-primary`, `stop-primary` | Do writes recover without restarting the apps? | `./scripts/experiment.sh restart-primary` | Before the fix: never. After: 3 failed writes; first success 55–63 ms after Postgres was ready | [Restart Postgres](README.md#break-it-restart-postgres-mid-test) |
| `stop-replica` | Do reads move to the primary? | `./scripts/experiment.sh stop-replica` | Before the fix: every read failed. After: 0 of 181,802 failed | [Restart Postgres](README.md#break-it-restart-postgres-mid-test) |
| `write-flood` | Do readers notice one client flooding writes? | `./scripts/experiment.sh write-flood` (and with `RATE_LIMIT_ENABLED=false`) | No limiter, 3,000 writes/s: readers' p99 1.4 s, 170,644 junk links. Limiter: p99 26 ms, 59 links | [Rate limiting](README.md#rate-limiting-one-client-floods-post-shorten) |
| `kill-app` | How many requests fail when an instance dies? | `./scripts/experiment.sh kill-app`, then `RATE=6000 ...` | 0 failed at 2,000, 5,000 or 6,000 req/s (nginx retried a few). At 6,000 the two survivors overloaded: p99 1.3 s | [Kill an instance](README.md#break-it-kill-one-app-instance) |
| Pool below the thread count | Where does latency climb? | `DB_POOL=2 RATE=5000 CACHE_ENABLED=false ./scripts/experiment.sh none` (and `DB_POOL=5`, `DB_POOL=1`) | 5 connections: p99 24 ms. 2: 54 ms. 1: fine at 4,000, collapsed at 5,000 (p99 1.8 s) | [Pool](README.md#break-it-a-database-pool-smaller-than-the-thread-count) |
| Hot keys, small cache | What happens to hit rate? | `CACHE_MAXMEMORY=3mb ./scripts/experiment.sh none`, then with `HOT_SHARE=90` | 8% hit rate uniform, 91% hot; with room for every code, ~100% both | [Hot keys](README.md#hot-keys-90-of-reads-to-1-of-codes) |
| `expire-hot` | Does a hot key expiring cause a stampede? | `./scripts/experiment.sh expire-hot` | ~1 extra query per expiry at 1,000 reads/s on one key: refilling takes ~1 ms | [Hot keys](README.md#hot-keys-90-of-reads-to-1-of-codes) |
| Click batching | Does the click queue take the writes off Postgres? | `CLICK_LINGER=0 ./scripts/click-batching.sh`, then `./scripts/click-batching.sh`, then `HOT_SHARE=90 HOT_KEYS=10 ./scripts/click-batching.sh` | Not by itself: a fast worker read 1.7 events per batch, 52,230 commits for 90,001 clicks. Waiting 0.5 s after a partial batch: 116 commits. 90% on 10 links: 10,231 rows | [Click tracking](README.md#click-tracking-a-queue-a-worker-and-batches-that-dont-form-by-themselves) |
| `kill-worker` | Do redirects notice? How far do counts fall behind, how fast do they catch up? | `./scripts/experiment.sh kill-worker` | No errors. Queue metrics vanished with the worker (now from `queue-exporter`); 53,065 waiting, 27 s behind; caught up in 0.94 s | [Click pipeline](README.md#break-it-the-click-pipeline) |
| `crash-mid-batch` | Is a batch counted twice if the worker dies between commit and ack? | `FAULT_FOR=10 ./scripts/experiment.sh crash-mid-batch` | Before the fix (`f3273c9`; the worker always builds from this checkout, so check that commit out to rerun it): yes, 1,000, exactly the batch it crashed on. After (the last counted ID saved with the counts): 0 | [Click pipeline](README.md#break-it-the-click-pipeline) |
| `crash-queue` | Which clicks does a Redis crash lose? | `FAULT_FOR=10 ./scripts/experiment.sh crash-queue`, then with `CLICKS_REDIS_URL=redis://cache:6379` | Queue Redis: 30,052 dropped at the door, 0 of the queued. One Redis: also 107 queued clicks lost with the stream | [Click pipeline](README.md#break-it-the-click-pipeline) |
| Client IPs through the edge | Does each client behind the edge keep its own rate limit? | `./scripts/client-ip.sh` | Before the fix: every client was the edge (`172.30.250.10`), so client B got client A's 429. After (`set_real_ip_from` the edge only): own buckets; forged headers ignored | [The edge](README.md#the-edge-a-second-nginx-in-place-of-a-cdn) |
| Edge cache | What does caching redirects at the edge save, and cost? | `EDGE_CACHE_SECONDS=0 ./scripts/edge-cache.sh`, then `./scripts/edge-cache.sh`, then with `HOT_SHARE=90` | Hot traffic: 89.5% answered by the edge, apps' CPU −85%, p99 7.8 → 1.5 ms, and 80,528 clicks never counted (= the hits). Uniform: 24.9% hits, edge CPU +50% | [The edge](README.md#the-edge-a-second-nginx-in-place-of-a-cdn) |
| Edge rate limit | What does refusing a flood at the edge save the apps, compared with their own limiter? | `ABUSE_RATE=3000 DURATION=60 ./scripts/experiment.sh write-flood`, then with `BASE=http://localhost:8081`; again with `ABUSE_RATE=6000` | 3,000 writes/s: 650 of 180,000 reached the apps; apps' CPU 2.64 → 1.15 cores; readers' p99 94 → 8 ms. 6,000: origin only, readers' p99 1.8 s (FAIL); through the edge 12 ms. 59–60 links stored every time. A refusal: ~60 µs of CPU at the edge (against `ABUSE_RATE=1`), ~620 µs at the origin | [The edge](README.md#the-edge-a-second-nginx-in-place-of-a-cdn) |
| Edge TLS | What does a TLS handshake cost, with and without keep-alive? | `./scripts/edge-tls.sh` | Keep-alive: TLS adds 7 µs of edge CPU and 0.02 ms per request. A new connection: 399 µs and 1.17 ms with ECDSA, 819 µs and 1.57 ms with RSA, against 83 µs and 0.53 ms over HTTP. Resumed: 350–363 µs, either key | [The edge](README.md#tls-at-the-edge) |
| Edge cache lock | Why did a read through the edge take exactly 501 ms? | 50 requests at once for one code at `:8081` (`seq 50 \| xargs -P 50 …`), before and after `proxy_cache_lock_timeout 20ms` | Before: half waited ~500 ms (nginx's lock waiters check every 500 ms), with the cache off. After: none over 100 ms; with the cache on, still 1 MISS and 49 HITs. Under load: max 502 → 65 ms | [The edge](README.md#the-edge-a-second-nginx-in-place-of-a-cdn) |
| Edge takedown | Does a link taken down at the origin stop redirecting at the edge? | Expire a cached link in Postgres, `DEL` its Redis key, request it at `:8081`; then `./scripts/edge-purge.sh CODE` | No: `X-Cache: HIT`, 302, while the origin said 404. After the purge: 404 | [The edge](README.md#the-edge-a-second-nginx-in-place-of-a-cdn) |
| `slow-redis` | Redis is slow, not down: does the breaker notice? | `REDIS_TIMEOUT=0.5 ./scripts/experiment.sh slow-redis` (the old timeout), then `./scripts/experiment.sh slow-redis` | 0.5 s: no call failed, the breaker never opened, reads fell to 0; nginx marked all 3 instances down: 43,219 instant 502s, 27% errors. 50 ms: each breaker opened within ~5 s, the replica took the reads, 0 errors, p99 2.7 ms | [Slow dependencies](README.md#break-it-slow-dependencies) |
| `lock-writes` | Do writes stuck on a lock take every thread, and stall reads the cache could answer? | `DB_STATEMENT_TIMEOUT=0 ./scripts/experiment.sh lock-writes` (no limit), then `./scripts/experiment.sh lock-writes` | No limit: all 15 threads held a stuck insert within a second, reads fell to 0 for 25 s, 15 writes saved after their clients got errors. 200 ms: the 597 writes got 503, reads untouched (p99 1.9 ms) | [Slow dependencies](README.md#break-it-slow-dependencies) |
| Code generation | How do sequence, ranges, Snowflake and random codes compare? | `./scripts/code-generation.sh` (`WRITE_RATE`, `DURATION`; or name some strategies) | Writes ~1 ms with all four. Counter calls for 15,000 links: 15,000, 15, 3, 0. A scanner walked sequence and ranges codes (1,000 of 1,000 guesses); Snowflake 13% knowing the layout; random 0. Snowflake codes 10 characters | [Code generation](README.md#code-generation-four-ways-to-make-a-code) |
| Random code collisions | How many tries does a random code take as the space fills? | `docker compose run --rm --no-deps -T -v ./scripts/code_collisions.rb:/code_collisions.rb:ro ruby ruby /code_collisions.rb 3 0.9` | Exactly 1 / (1 − fill): 1.05 tries at 0–10% full, 7.01 at 80–90% (math 6.93) | [Code generation](README.md#code-generation-four-ways-to-make-a-code) |
| Shard moves | From 3 shards to 4: how many codes change shard with modulo, and with a consistent-hash ring? | `docker compose run --rm --no-deps -T -v ./apps/ruby:/app:ro -v ./scripts/shard_moves.rb:/shard_moves.rb:ro ruby ruby /shard_moves.rb` | Of 380,001 codes: modulo moves 75.0%, 50.0% between the old shards; a ring with 1,000 points per shard moves 25.1%, all to the new shard. 1 point per shard: shards held 22-45% | [Sharding](README.md#sharding-which-shard-holds-a-code) |
| One database against three shards | Does splitting the links across three Postgres containers change what clients wait, and where the work lands? | `./scripts/sharding.sh` (after `scripts/shard_backfill.rb`; `RATE`, `WRITE_RATE`, `DURATION`; or name the settings, e.g. `3`) | 2,000 reads/s (cache off) + 320 writes/s: p50 the same (0.8 ms reads). Each shard ran ~780 transactions/s where one replica ran 2,010. p99 5.1-6.7 ms sharded; 5.2-40.4 ms on one database with sequence codes, 6.7 ms with random codes | [Three shard databases](README.md#three-shard-databases) |
| Add a fourth shard while serving | Can links move from 3 shards to 4 under load with no errors, no lost click and no restart? Modulo against the ring | `./scripts/add-shard.sh` (`RATE`, `WRITE_RATE`, `DURATION`; or name a router) | 1,000 reads/s (cache off) + 110 writes/s, three runs each: 0 errors, 60,001 clicks queued and counted, 0 rows misplaced. Ring: 25% of links moved, copy 1.5 s, move 6 s. Modulo: 75%, copy 3.1 s, move 8 s. 3-9 of 6,660-9,990 requests over 20 ms during the move; p99 unchanged | [Adding a fourth shard](README.md#adding-a-fourth-shard-while-serving) |
| `stop-shard` | One shard of 3 down for 30 s: what fails, and does click counting stop everywhere? | `./scripts/experiment.sh stop-shard` | Reads: 0 errors (the warm cache answered). Writes: 199 got 503, about 1 in 3. Counting stopped on every shard; 63,189 clicks waited, then were counted in 1.3 s; 180,001 queued, 180,001 counted, 341 skipped as already counted | [One shard down](README.md#one-shard-down) |
| Planned switchover | How long are writes down when the standby becomes the primary on purpose, and is anything lost? | `./scripts/failover.sh switchover` (`RATE`, `WRITE_RATE`, `DURATION`); by hand: `./scripts/switchover.sh` | 500 reads/s (cache off) + 205 writes/s, 6 switches: no primary for 0.78-0.93 s, writes down 627-810 ms, 39-140 writes got 503, 0 reads failed, every click counted; an earlier 6: 0.96-1.20 s, some requests waited out the 2 s connect timeout. The old primary streamed again 0.33-0.39 s after it started. Reads went back to the new standby within 12 s once the read pool left promoted nodes | [A planned switchover](README.md#a-planned-switchover) |
| Unplanned failover: the primary dies | How long until the watcher promotes the standby, and what do clients see? | `./scripts/failover.sh kill` (`MISSES`, `INTERVAL`, `TIMEOUT` for the watcher; `RATE`, `WRITE_RATE`, `DURATION`) | 500 reads/s (cache off) + 205 writes/s. 3 misses, 3 runs: no primary for 3.25-3.27 s (the 3rd miss at 2.87-2.88 s, fence and promote 0.36-0.38 s), writes down 3.1 s, 272-503 writes got 503, 0 reads failed, 2-690 requests waited out the 2 s connect timeout. 1 miss: 1.20 s, writes down 1.0 s, 103 failed. The old primary rewound and streamed again 1.41-1.99 s after it started | [An unplanned failover](README.md#an-unplanned-failover-the-watcher) |
| Unplanned failover: the primary hangs | A primary that freezes with its connections open: what do clients see, and does the watcher kill a primary that would come back? | `./scripts/failover.sh pause` (`PAUSE`, default 10 s; `MISSES`) | 10 s, 3 misses, 4 runs: no primary for 4.42-4.51 s, writes down 4.1-6.1 s but only 36-42 failed; 844-858 requests over 1 s, reads too, slowest 6.0 s. 2 s with 3 misses: no failover, writes down 2.1 s, 2 failed. 2 s with 1 miss: the watcher killed it anyway, writes down 4.0 s, 34 failed, plus a rewind | [An unplanned failover](README.md#an-unplanned-failover-the-watcher) |
| Confirmed writes lost: async replication | How many writes that got a 201 does an unplanned failover lose? | `./scripts/failover.sh kill`; `LAG=5` (the standby stops receiving WAL 5 s before), `LAG_BY=replay` (it stops applying instead) | 500 reads/s (cache off) + 205 writes/s, every 201 looked up after. The standby keeping up, 4 runs: 0 of 34,072 lost. 5 s behind (1.1-1.3 MB), 2 runs: 1,067-1,071 confirmed writes went wrong: 15 gone, and 1,052-1,056 codes given to new links (the sequence was behind too); 2,767-2,774 clicks lost (12%). Behind on applying only: 0 lost, but `pg_promote()` waited 30 s for its own query until fixed | [Confirmed writes a failover loses](README.md#confirmed-writes-a-failover-loses) |
| Confirmed writes lost: sync replication | Does synchronous replication keep every confirmed write, and what does it cost? | `SYNC=on ./scripts/failover.sh kill` (`LAG=5` too) | 0 lost of 2,844 and 3,002. But the new primary had no standby, so every commit waited until the old primary rejoined: writes down 21.4-26.0 s, and 43-54% of reads failed once nginx timed out the waiting writes. The apps' 200 ms `statement_timeout` doesn't end a commit's wait for the standby | [Confirmed writes a failover loses](README.md#confirmed-writes-a-failover-loses) |
| `failover` | The primary dies with the watcher running: how long are writes down, and do reads notice? | `./scripts/experiment.sh failover` (`FAULT_FOR`: when the old primary is started again) | 2,000 reads/s (cache on) + 20 writes/s, 2 runs: promoted 2.3 s after the first miss, writes down 2.37 s, 46 writes failed, 0 reads failed (all cache hits), reads p99 6.3-6.4 ms. No standby until the old primary rejoined, 30 s later. The apps dropped 6,782 clicks in one run (their Redis breaker), 116 in the other. The restore switches back | [Failover in the experiments](README.md#failover-in-the-experiments-the-panel-and-the-dashboard) |
| Insert ceiling | How many single-row inserts does one Postgres take by itself? | `./scripts/insert-ceiling.sh` (connections as arguments; `SECONDS_EACH`) | On the spare shard-3, each insert its own commit: 9,300/s on 1 connection (0.11 ms each), 21,000-22,000 on 4, 47,000 on 16, 65,000 on 32. The disk flushes in 62-69 µs (`pg_test_fsync`), so a commit costs little here; a server disk is slower | [At 100 times the traffic](README.md#7-at-100-times-the-traffic-5-minutes) |

## Add an experiment

In [scripts/experiment.sh](scripts/experiment.sh): a line in `about` (the question), one
in `fault` (how to break it), one in `recover` (how to undo it, if possible), and the
name in `experiments`.
