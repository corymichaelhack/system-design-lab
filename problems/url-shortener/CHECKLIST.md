# URL shortener checklist

Progress against the build plan, weekend by weekend. Tick items here as they land,
in the same commit as the work. Where the repo made a different choice from the
original plan, the note says so; the repo is the source of truth.

## Implementations

Each one must pass `./scripts/smoke.sh` against [CONTRACT.md](CONTRACT.md).

- [x] Ruby (Sinatra + Puma), `apps/ruby/`
- [ ] TypeScript
- [ ] Go
- [ ] Rust

## Weekend 1: Core service

Commits: 7, merged as `990a56c`. List them with `git log --oneline 990a56c^1..990a56c^2`.

Goal: `POST /shorten` returns a code and `GET /{code}` redirects, all running in Docker Compose.

- [x] Do the back-of-envelope math: ~40 writes/s, ~4,000 reads/s, ~50 GB/month (the first
  estimate. Measured in Weekend 4: 18 GB/month, see [README](README.md#back-of-envelope-numbers))
- [x] Write the API: `POST /shorten {url}` returns `{code}`; `GET /{code}` redirects
- [x] Create the `urls` table ([db/init/001_schema.sql](db/init/001_schema.sql))
  - Changed from the plan: `code` is `VARCHAR(16)`, not `VARCHAR(10)`
- [x] Generate codes by base62-encoding the row id
  - Changed from the plan: ids start at 62^5, so codes are 6+ characters (first code `100000`)
- [x] Return 302, not 301
- [x] Validate input URLs; return 404 for unknown or expired codes
- [x] Docker Compose with Postgres, Redis and nginx (nginx on :8080 load-balances the apps)
- [x] Seed script: `./scripts/seed.sh` loads 100k links and writes `load/codes.json`

## Weekend 2: Scale it, measure it, break it

Commits: 17, merged as `79f56f0`. List them with `git log --oneline 79f56f0^1..79f56f0^2`.

Record req/s, p99 latency and error rate after every change, in the README's Results section.

- [x] Install k6 (`brew install k6`) and write `load/load.js` (100 reads per write)
- [x] Baseline: 1 app instance, no cache. Ceiling about 3,300 reads/s, limited by the app's CPU (README Results)
  - Changed from the plan: measured with k6 alone, before Prometheus + Grafana
- [x] Add Prometheus + Grafana: request rate, p95/p99 latency, error rate, DB connections (dashboard on :3000)
  - Cache hit rate panels added with the cache
- [x] Cache-aside on `GET`: Redis first, Postgres on a miss, write back with a TTL; cache unknown codes briefly too
  - Postgres CPU at 5,000 req/s: 77% → 6%. Ceiling unchanged: the app's CPU is still the limit (README Results)
- [x] Scale out to 3 instances (`RUBY_REPLICAS`, default 3). Ceiling about 6,000 reads/s, 1.8x one instance (README Results)
  - Needed nginx `worker_connections` raised from 1024 to 8192 first
- [x] Find why 3 instances give 1.8x, not 3x: raise nginx upstream `keepalive` and compare CPU per request
  - Competition for the Mac's cores. Busy loops that touch nothing a request uses raised
    Ruby's CPU per request from 273 to 366 µs (4 loops) and 605 µs (8); 3 instances at
    6,000 req/s: 456–466 µs. The same load split over 3 instances: only +10%
  - Not churn: `keepalive 256` removed every reopened connection; 471 µs, no change.
    Kept at 32. `scripts/cpu-per-request.sh` reruns it (README Results)
- [ ] Deferred: run k6 inside the Docker network, past the macOS listen-queue limit (~8,000 req/s)
  - No result here comes near 8,000 req/s: the apps run out of CPU at ~6,000. And k6 in the
    same VM would compete with the apps for CPU, which raises the cost of every request (the
    1.8x finding), so every number so far would need rerunning to compare
  - Revisit when an implementation can pass 8,000 req/s (Go, Rust); the honest fix then is k6 on
    a separate machine. The optional Kubernetes section runs k6 as a Job in the cluster
- [x] Postgres read replica; send cache-miss reads to it
  - Cache off, 6,000 req/s: primary CPU 64% → 2%, replica 63%. Same ceiling: the app is still the limit
  - A "not found" on the replica is checked on the primary (read-your-writes); smoke.sh pauses replay to prove it
- [x] Rate-limit `POST /shorten` per IP with a Redis counter (read the client IP from `X-Forwarded-For`)
  - Token bucket in a Lua script (atomic): burst 30, then 30/min; 429 with `Retry-After`; fails open
  - The client is the LAST `X-Forwarded-For` entry; Rack's `request.ip` returned a forged one
  - A 3,000 writes/s flood: 170,644 junk links and readers' p99 1.4 s without it; 59 links
    and p99 26 ms with it (README Results)

Break-it experiments: run each under load and write one line on what happened.

- [x] Stop Redis mid-test. Does the app fall back to Postgres or fall over?
  - Fell over: 100% read 500s, p99 2.9 s, and 479 writes reported as failed but saved.
    Added a fallback to Postgres with a circuit breaker: 0% errors, p99 1.8 ms (README Results)
- [x] Restart Postgres mid-test (`docker compose restart db`). Does Ruby recover without restarting?
  - Before: no. Primary restart: ~1,200 writes failed until the apps restarted. Replica
    restart (cache off): ~119,000 reads failed until the apps restarted. Never recovered.
  - After (pools reconnect, reads retry once, replica falls back to the primary): 3
    writes got 503 during a restart, 206 during a 10 s stop; first success 55-63 ms after
    Postgres was ready; replica outages cost 0 requests (README Results)
  - `/healthz` stayed 200 throughout, on purpose: it's a liveness check, and cached reads
    kept working with both databases down
- [x] Kill one app instance mid-test. How many requests fail, and for how long?
  - None, at 2,000, 5,000 or 6,000 reads/s: nginx retried the few that hit the dead instance
  - At 6,000 the two survivors overloaded (87% each before): p99 1.3 s until it came back.
    N+1: each of 3 instances must stay under ~67% at peak (README Results)
  - Compose doesn't restart a killed container; Kubernetes does (Weekend 4)
- [x] Shrink the DB connection pool to 2, below Puma's 5 threads (`DB_POOL=2 docker compose up -d ruby`). Where does latency climb?
  - Cache off, 5,000 reads/s: 5 connections p99 24 ms; 2 connections p99 54 ms (pool wait
    p99 ~8 ms); 1 connection collapsed: p99 1.8 s, 23,277 requests k6 couldn't start
  - 1 connection at 4,000 reads/s was fine (p99 26 ms). Little's law: one connection serves
    ~1,520 queries/s (each held ~0.66 ms); past that, the queue grows without limit
  - New metric `db_pool_wait_seconds`. Users waited 1.8 s while the pool wait p99 was
    ~47 ms: the queue had moved in front of Puma, where no app metric sees it
- [x] Send 90% of reads to 1% of codes (hot keys). What happens to hit rate?
  - With room for every code: nothing, ~100% either way
  - With a 3 MB cache (8,500 of 100,000 codes): 8% hit rate for uniform reads, 91% for
    hot keys; replica 1,800 → 190 tx/s. Skew is why a small cache works
  - A key read 1,000 times/s, expired every 100 ms: ~1 extra query per expiry, no
    stampede, because refilling takes ~1 ms (README Results)
  - First attempt shrank Redis live and Redis refused every write (77,713 OOM errors);
    our metrics only showed misses
- [x] Control panel: the architecture as a clickable diagram with live charts
  (`python3 panel/server.py`, http://localhost:8090)
- [x] Count refused cache writes (`cache_writes_total`), so a full or failing Redis shows
  in the metrics instead of looking like misses
  - Live shrink to 3 MB at 1,000 reads/s: 19,982 refused, matching Redis's own OOM count
    (20,000, the other 18 from the rate limiter). Users saw 0 errors, p99 1 ms
  - A full Redis also switched the rate limiter off (its script writes; it fails open):
    all 200 writes went through unlimited
- [x] Flush Redis under load (cold cache). How long until p99 recovers?
  - Measured with the Redis restart above (it comes back empty), at 2,000 req/s: p99 never moved
    (under 1 ms in the app). Hit rate refills slowly, ~32% after 30 s, because k6 picks codes
    uniformly from 100k; real traffic is skewed. Not measured near the ceiling, where a miss's
    3 round trips would cost more

## Weekend 3: Click tracking, the edge and the network (all local)

Commits: 8, merged as `f0ed1ed`. List them with `git log --oneline f0ed1ed^1..f0ed1ed^2`.

Replanned December 7, 2026. The goal is interview prep, so everything runs on the laptop:
each item of the original plan that needed real infrastructure (a VPS, Cloudflare, a load
test over the internet) became a local stand-in that teaches the same lesson.

Click tracking:

- [x] One Redis or two? The cache evicts any key when full and saves nothing to disk; a
  queue of clicks must not lose them. Two: `queue` refuses writes when full and logs
  them to disk every second; `CLICKS_REDIS_URL=redis://cache:6379` switches to one
- [x] Async click tracking: each redirect pushes to a Redis Stream; a worker writes batched counts to Postgres
- [x] Batches that form: a fast worker read 1.7 events per batch, so it waits 0.5 s after
  a partial one (`CLICK_LINGER`): 52,230 commits → 116 for 90,000 clicks
- [x] `GET /{code}/stats` reads those counts
- [x] Kill the worker under load. Do redirects notice? How far does it fall behind, and how fast does it catch up?
  No; 27 s and 53,065 events behind after 30 s; caught up in 0.94 s
- [x] Measure the queue from outside the worker (`queue-exporter`): its own metrics died with it
- [x] Restart Redis under load. How many clicks are lost? Queue Redis killed for 10 s: 30,052
  dropped at the door, 0 of the queued. One Redis: also the 107 waiting on the stream
- [x] Crash the worker halfway through a batch. Are clicks counted twice? Yes, that batch: 1,000
- [x] Exactly once: save the last counted stream ID in the same statement as the counts,
  and skip what's at or below it on recovery. `crash-mid-batch` again: 0 counted twice
- [x] One viral link: what does batching save? ~81,000 clicks in 30 s became 118 updates to its row

The edge (stands in for Cloudflare):

- [x] An edge proxy container in front of nginx: nginx again (the only local image), on :8081.
  Costs ~75 µs of CPU per request, as much as the load balancer
- [x] Cache redirects at the edge: how much load does it take off the apps, and how many clicks go uncounted?
  Hot traffic: 89.5% answered at the edge, apps' CPU −85%, and every one of those clicks uncounted
- [x] Takedowns: a link expired at the origin kept redirecting at the edge until purged (`edge-purge.sh`)
- [x] Rate-limit at the edge and rerun `write-flood`: what does it save the apps compared with their own limiter?
  3,000 writes/s: 650 of 180,000 reached the apps, apps' CPU 2.64 → 1.15 cores, readers' p99
  94 → 8 ms. 6,000 writes/s: the apps' limiter alone held the links to 60 but readers' p99 was
  1.8 s; through the edge, 12 ms
- [x] Request coalescing (`proxy_cache_lock`) made a request wait 500 ms whenever another for the
  same code was in flight, even with the edge cache off. `proxy_cache_lock_timeout 20ms`: max 502 → 65 ms
- [x] Baseline for the edge's cost per refusal: the same reads through the edge with no flood
  (`ABUSE_RATE=1`). ~60 µs a refusal at the edge, ~620 µs at the origin. (Twice the Mac slept
  mid-run on battery; `experiment.sh` now warns when a run took too long)
- [x] Load tests through the edge failed past ~1,000 reads/s: k6's writes passed the edge's
  10/s. `RATE_LIMIT_ENABLED=false` now turns off the edge's limit with the apps'
- [x] Client IPs through two proxies: the apps trust only the edge's header. Before the fix every
  client was the edge, and one client's flood got another client 429
- [x] TLS at the edge with a self-signed certificate: what does a handshake cost, with and without keep-alive?
  Keep-alive: 7 µs of edge CPU per request. A full handshake: ~316 µs with ECDSA, ~736 µs with RSA;
  resuming saves 12% and 56%. Over a network the round trips cost more: 3 against 1

Slow dependencies (in place of Toxiproxy, which needs an image that isn't local). A dead
dependency fails fast and trips its breaker; a slow one holds threads. Little's law: threads
busy = requests/s × seconds each one waits.

- [x] Slow Redis: each call waits up to 80 ms (`slow-redis`). With the old 0.5 s timeout no call
  fails, so the breaker never opens. What does a 50 ms timeout (`REDIS_TIMEOUT`) change?
  - 0.5 s: reads fell to 0, then nginx marked all 3 instances down (one timeout each) and
    answered 43,219 requests with an instant 502. 27% errors; a stopped Redis cost 0
  - 50 ms: each breaker opened within ~5 s, the replica took the reads: 0 errors, p99 2.7 ms
- [x] Writes blocked by a lock on `urls` (`lock-writes`). With no statement timeout, do stuck
  writes take every Puma thread and stall reads the cache could answer? What does a 200 ms
  `statement_timeout` (`DB_STATEMENT_TIMEOUT`) change?
  - No limit: yes. All 15 threads held an insert within a second; reads fell to 0 for 25 s;
    15 writes were saved after their clients got errors
  - 200 ms: the 597 writes during the lock got 503; reads untouched, p99 1.9 ms
  - Not built: a bulkhead (a cap on concurrent writes per instance), so reads keep their
    threads whatever the timeouts are

Optional (more about the laptop than about design):

- [ ] Latency between k6 and nginx: how much of p99 is the network? The TLS round trips
  above already make the point
- [ ] The whole stack capped at 2 CPUs and 2 GB: what fails first? Weekend 2 already found
  the limit (the apps' CPU) and the cost of sharing cores

## Weekend 4: Scale the data (all local)

Commits: on the branch `weekend-4`, merged into main on December 8, 2026. List them
with `git log --oneline f0ed1ed..weekend-4`.

Replaces the original optional Weekend 4. These are the URL-shortener interview staples the
first three weekends didn't touch, most important first.

- [x] Code generation. Today: base62 of one Postgres sequence, so one primary hands out every
  code and codes are guessable in order. Build and compare random codes with a collision retry,
  ID ranges handed to each instance in advance, and Snowflake-style IDs
  - `CODE_STRATEGY=sequence|ranges|snowflake|random`; `./scripts/code-generation.sh` compares them
  - 500 writes/s: ~1 ms each way. Counter calls for 15,000 links: 15,000, 15, 3, 0. A scanner
    found a link with every guess for sequence and ranges, 13% for Snowflake (knowing its
    layout), 0 for random. Snowflake codes are 10 characters
  - Random collisions measured at exactly 1 / (1 − fill): 7 tries per code at 80–90% full.
    7 characters: 0.03% of writes retry at a billion links. Recommended: random, 7 characters
    (the default stays `sequence`, so earlier results stay comparable)
  - Control panel: a "Codes" switch, counter calls/s on the Postgres primary, "Scan for links"
- [x] Shard the links table across 3 Postgres containers by code. Add a fourth: how many keys
  move with modulo hashing, and how many with consistent hashing?
  - Make random codes the default here, and `code` the primary key: the table's id sequence is
    the last counter left, and with random codes no shard needs a shared one
  - Step 1 of 4, the router: of the 380,001 codes, 3 shards to 4 moves 75.0% with modulo (50.0%
    between the old shards) and 25.1% with a 1,000-point ring, all to the new shard
    (`scripts/shard_moves.rb`)
  - Step 2 of 4, three shard databases behind `DB_SHARDS=3`: links keyed by code, random codes,
    click counts per shard with per-shard progress (no transaction across databases).
    `scripts/shard_backfill.rb` copied 380,001 links in 2.7 s. At 2,000 reads/s (cache off) +
    320 writes/s, each shard ran ~780 transactions/s; p50 unchanged (`./scripts/sharding.sh`)
  - Step 3 of 4, a fourth shard while serving: a layout file every app reads each second,
    reads that try the new shard then the old one, new links only on codes that stay, the
    click worker paused while `scripts/shard_move.rb` copies. Under 1,000 reads/s + 110
    writes/s: 0 errors, every click counted once; the ring moved 25% of links in 6 s, modulo
    75% in 8 s (`./scripts/add-shard.sh`)
  - Step 4 of 4, the default: `DB_SHARDS=3` and random codes unless set. Smoke, seed, ceiling,
    experiments and the panel learn shards; what measures `db` runs on one database by itself.
    `experiment.sh stop-shard`: one shard of 3 down cost 1 write in 3 and no reads (warm
    cache); counting stopped everywhere, then caught up 63,189 clicks in 1.3 s
- [x] Failover: promote the replica when the primary dies. How long are writes down, and how
  many confirmed writes are lost with async replication?
  - Step 1 of 4, either node can be the primary: a leader record (`runtime/primary`), one
    start script for both nodes that fences a returning primary with `pg_rewind`, and
    connection strings that list both nodes (`target_session_attrs`). A planned switchover
    under 500 reads/s + 205 writes/s: writes down 627-810 ms, 39-140 writes got 503,
    0 reads failed, every click counted (`./scripts/failover.sh switchover`). The read pool
    now leaves a promoted node, so reads go back to the standby
  - Step 2 of 4, an unplanned failover: `scripts/watcher.sh` checks the primary every second;
    after 3 missed checks it fences it (`docker kill`), writes the record and promotes. Primary
    killed under load: no primary for 3.25-3.27 s (2.9 s of it noticing), writes down 3.1 s,
    272-503 writes got 503, 0 reads failed; 1.20 s with 1 miss. A 10 s hang: 4.4-4.5 s, and
    every request waited, reads too. A 2 s hang: 3 misses wait it out; 1 miss kills the primary
    and doubles the outage. `pg_rewind` after a crash needed two start script fixes
  - Step 3 of 4, confirmed writes lost: `failover.sh` looks up every link writes.js got a
    201 for. A kill lost none of 34,072 while the standby kept up. With the standby 5 s
    behind (`LAG=5`), 1,067-1,071 went wrong: 15 gone, and the rest's codes given to new
    links, because the sequence was behind too; 12% of the clicks were lost. `SYNC=on`
    lost none, but with no standby left every commit waited: writes down 21-26 s, and
    43-54% of reads failed. `statement_timeout` doesn't end that wait. `pg_promote()` held
    up its own promotion for 30 s; both scripts now use `pg_promote(false)`
  - Step 4 of 4, the tools follow the roles: `./scripts/experiment.sh failover` kills the
    primary with the watcher running, and the restore switches back; the other database
    experiments act on the node the record names. The dashboard labels each node and reads
    its role from the node (`pg_replication_is_replica`), with a roles timeline; the panel
    draws the primary on top and can kill it, switch over and run the watcher. 2,000 reads/s
    (cache on) + 20 writes/s, 2 runs: writes down 2.37 s, 46 failed, 0 reads failed
- [x] README as an interview walkthrough: architecture diagram, back-of-envelope math, load-test
  tables, what broke and why, what changes at 100x
  - Step 1 of 4, the design as it is now: the architecture diagram with the edge, 3 shards,
    the `db`/`db-replica` pair where either can be the primary, the watcher and the records;
    a table of what each part is for and what we measured; request flows for a write, a
    read and a failover
  - Step 2 of 4, back-of-envelope checked against measurements: a link takes 147 B on a
    shard (the estimate said 500), a cached link 177 B, a click event 14 B, a redirect 349 B
    of headers. 40 writes/s needs one primary; 12,000 reads/s at peak needs 6 app instances
    plus 1; 1.1 TB in 5 years, and the time to copy it is what argues for shards
  - Step 3 of 4, the walkthrough at the top of the README: requirements, API, numbers,
    design, six deep dives (each with its cost, a number and an analogy), and what can go
    wrong. Acronyms spelled out at first use, plus a Terms table. Shorter Architecture and
    numbers sections, in simple English
  - Step 4 of 4, at 100 times the traffic: a table of what changes (CDN, load balancers, a
    Redis cluster, 8-character codes, ~60 shards with standbys, consensus failover, Kafka)
    and why. `scripts/insert-ceiling.sh`: one Postgres took 9,300-65,000 single-row inserts
    per second (1-32 connections), with a 0.07 ms disk flush
  - Learner review by a Codex agent, batch 1 of 3: requirements as goals with their
    caveats, the sums behind the 100-times counts, the steps before a first experiment,
    panel hints that follow the setup, and about 25 terms defined
  - Batch 2 of 3: three small diagrams in place of one crowded one, and a worked example
    of the timeline (`stop-redis` before and after the fix, rerun on one database)
  - Batch 3 of 3: a four-line summary on top of each of the 27 results, details folded; the
    journal's tables folded under key numbers; a panel tour, a Grafana reading order, and
    each weekend's commits

Smaller versions are enough:

- [ ] Hot shard: one code's key lives on one Redis node, so sharding doesn't spread its reads.
  A short demo with the local Redis image (3 nodes, 90% of reads to 1% of codes), or on paper
- [ ] The serverless version (Lambda + API Gateway + DynamoDB) compared on paper: cold starts,
  scaling by concurrency, hot partitions. Local emulators don't reproduce any of these

Optional: Terraform, to learn the tool (it adds little system design):

- [ ] Install Terraform, or OpenTofu (its open-source fork, same language)
- [ ] Create the Postgres shards with the Docker provider, shard count as a variable: plan,
  apply, change the count, destroy
- [ ] Change a shard's container by hand and watch `terraform plan` find the drift
- [x] Keep state out of the repo (`*.tfstate*` and `.terraform/` are in `.gitignore`)

## Beyond the URL shortener

Interviews ask other problems. The same building blocks answer most of them; practice using
them without a lab.

- [ ] Sketch 3 or 4 other problems on paper, each with requirements, the math, an API, a
  data model, a diagram and the bottleneck at 10x: a news feed (fan-out on write or on read),
  chat (connections, delivery, ordering), typeahead (a trie or prefix index, caching) or a web
  crawler (a frontier, politeness, dedup)
- [ ] Practise the URL shortener walkthrough out loud in 35-40 minutes, then one of the sketches

## Optional: Kubernetes with kind (local; more operations than design, not needed for interviews)

- [ ] Create a local cluster with `kind create cluster`
- [ ] Turn each Compose service into a Deployment and a Service; move passwords into a Secret
- [ ] Run Postgres as a StatefulSet with a persistent volume
- [ ] Install metrics-server (`--kubelet-insecure-tls` on kind), then a HorizontalPodAutoscaler for the app
- [ ] Run k6 inside the cluster as a Job
- [ ] Delete app pods mid-test and compare recovery with Weekend 2's killed instance
- [ ] Rolling update of the app with no 502s (Compose replaces every instance at once: ~5 s of 502s in Weekend 2)
- [ ] Write down what got simpler and what got harder than Compose + nginx

## Cost guardrails

Nothing in the plan needs a cloud account any more. If one is opened anyway:

- [ ] Billing alert (say, $5) on any cloud account the day you open it
- [ ] Skip managed Kafka, NAT gateways and managed Redis
- [ ] Stop or delete cloud resources at the end of each session
- [ ] Re-check free-tier limits before relying on one
- [x] Secrets in a git-ignored `.env`, never in the repo
