# Weekend 4: Scale the data (all local)

Commits: on the branch `weekend-4`, merged into main on December 8, 2026. List them
with `git log --oneline f0ed1ed..weekend-4`.

In progress, started December 7, 2026. The URL-shortener interview staples the first
three weekends didn't touch, most important first: code generation, sharding with
consistent hashing, failover, then the README as an interview walkthrough.

Done so far: code generation. Every code was base62 of one Postgres sequence: short,
but every write asks one primary for its id, and anyone with one code can walk to
the next. `CODE_STRATEGY` now switches between four ways, compared at 500 writes/s.
All four write in ~1 ms; what differs is how often a write asks a shared counter
(every link, every 1,000, once per process, never), how long the code is, and how
easily a scanner finds links. Random 7-character codes come out best. Their
collisions follow 1 / (1 − fill) to two decimals, so at a billion links 0.03% of
writes retry.

Sharding, step 1 of 4: the rule for which shard holds a code, with no new databases
yet. Modulo and a consistent-hash ring, both on the first 4 bytes of the code's MD5.
Routing the 380,001 real codes from 3 shards to 4: modulo moves 75.0% of them, two
thirds of those between shards that were already there; a ring with 1,000 points
per shard moves 25.1%, all to the new shard.

Sharding, step 2 of 4: three shard databases behind `DB_SHARDS=3`. Each shard's
table is keyed by code, with no id; codes are random; a code's click counts live on
its shard. A backfill copied the 380,001 links in 2.7 s. Under 2,000 reads/s with
the cache off plus 320 writes/s, each shard ran about 780 transactions/s, where one
replica had run 2,010; p50 didn't move. On one laptop that's all sharding can show:
the work moves, the CPUs stay the same.

Failover, step 1 of 4: either of `db` and `db-replica` can be the primary. A leader
record names it, one start script makes the other node its standby (after
`pg_rewind` if it was a primary: the fence), and the apps' connection strings list
both nodes and ask for the role they need. A planned switchover under load took
writes down for 0.6-0.8 s, failed 39-140 writes with 503, failed no read, and lost
no click. It also showed that reads stayed on the promoted node; the read pool now
moves back to the standby.

Failover, step 2 of 4: a watcher promotes the standby when the primary stops
answering. It checks every second; after 3 missed checks it fences the primary
(`docker kill`), writes the record and promotes. A killed primary cost 3.3 s with
no primary, 2.9 s of it noticing; with 1 miss, 1.2 s. A primary that hangs is
worse: its connections stay open, every app thread waits on it, and reads stop
too, though few requests fail. And 1 miss turns a 2 s hang the primary would come
back from into a 4 s failover.

Failover, step 3 of 4: how many confirmed writes a failover loses. writes.js logs
every link it gets a 201 for, and the script looks each one up afterwards. While
the standby kept up, a kill lost none of 34,072. With the standby 5 s behind, it
lost every write of those 5 s, and worse: the new primary's sequence was behind
too, so it gave 1,052-1,056 of those codes to new links. Synchronous replication
lost nothing, but with no standby left after the failover, every commit waited:
writes were down 21-26 s, and half the reads failed with them.

Failover, step 4 of 4: the tools from earlier weekends follow the roles.
`experiment.sh failover` kills the primary with the watcher running and switches
back at the end, and the other database experiments act on whichever node is the
primary. The dashboard names each node and reads its role from the node itself;
the panel draws the node the leader record names as the primary. At the
experiment's load (2,000 reads/s with the cache on, 20 writes/s), two runs gave
the same numbers: writes down 2.37 s, 46 failed, no read failed. Then the cluster
ran with no standby for 30 s, until the old primary rejoined.

README as an interview walkthrough, step 1 of 4: the design as it is now. The
README's diagram still showed one primary and one replica, and an edge that caches
redirects, which it doesn't by default. It now shows what runs: the edge, the 3
shards, the pair where either node can be the primary, the watcher, and the two
files the apps and nodes follow. A table gives each part's reason and its key
number, linked to the evidence, and three request flows show a write, a read and
a failover.

README walkthrough, step 2 of 4: the back-of-envelope numbers, each next to what
was measured. The estimate's 500 bytes a link was 2.8× too high: a link takes 147
bytes on a shard with its index, so 5 years of links is about 1.1 TB, not 3. The
writes (40/s) need one primary; the reads (12,000/s at peak) need 6-7 app
instances, because the app's CPU, not Postgres, is the limit. And the cache's
size depends on how reads spread: the same 3 MB gave 8% or 91% hits.

README walkthrough, step 3 of 4: the walkthrough itself, at the top of the README.
It follows a 35-40 minute interview: requirements, API, numbers, design, deep
dives, and what can go wrong. Each deep dive gives the choice, its cost, a number,
and an analogy. Every acronym is spelled out at first use, and a Terms table lists
them.

README walkthrough, step 4 of 4: what changes at 100 times the traffic. The biggest
change is to stop requests early: a CDN that answers hot redirects. Shards come
from the time to copy a database, not from the writes. A new script measured one
Postgres at 9,300 single-row inserts per second on one connection and 65,000 on
32. That is 5 times the 100-times peak, on a disk that flushes in 0.07 ms.

Learner review, batch 1 of 3. A Codex agent read the whole project as a learner: a
web developer new to replication and sharding. It could retell the core design, but
it found ten problems. Batch 1 fixes the small ones. The requirements now call
"keep every confirmed link" a goal, because a failover lost links. Section 7 shows
the sum behind each count. EXPERIMENTS.md lists the steps before a first run. The
panel's Redis hints follow the setup. About 25 terms got a definition. A second
Codex agent then checked the fixes, and its findings are fixed too.

Learner review, batch 2 of 3: the diagrams and the timeline. The overview diagram
showed both database setups at once. It is now three small ones: the default
request path, the shards in detail, and failover in detail. EXPERIMENTS.md has a
worked example of the timeline: `stop-redis` before and after the fix, both on one
database. Today's run had 0 errors, and the standby went from 6 to ~2,000 tx/s
while Redis was down. It also explains why the Prometheus columns trail by up to
2 rows.

Learner review, batch 3 of 3: less to read before the point. Each of the 27 results
in the README now opens with four lines: the question, the setup, one result and
the lesson. The tables and the debugging fold away below. This journal's numbers
are one table of key numbers, with the full tables folded. The panel has a
3-minute tour, Grafana has a reading order, and each weekend names its commits.

## What runs now

| Piece | Where | What it does |
| --- | --- | --- |
| Code strategies | [apps/ruby/lib/code_generators.rb](../apps/ruby/lib/code_generators.rb) | `SequenceCodes` (the default), `RangeCodes` (a block of 1,000 ids per call), `SnowflakeCodes`, `RandomCodes` (`ON CONFLICT DO NOTHING`, up to 5 tries); `CODE_STRATEGY` picks one |
| Snowflake ids | [apps/ruby/lib/snowflake.rb](../apps/ruby/lib/snowflake.rb) | 41 bits of milliseconds since 2026, 10 of worker, 12 of counter; waits out a clock step back of up to 10 ms |
| Counters | [db/init/005_code_generation.sql](../db/init/005_code_generation.sql) | `url_id_blocks` (counts in thousands, from 10^10) and `snowflake_workers` |
| Metrics | [apps/ruby/lib/metrics.rb](../apps/ruby/lib/metrics.rb) | `code_counter_calls_total` (round trips to a shared counter), `code_collisions_total` |
| Comparison | [scripts/code-generation.sh](../scripts/code-generation.sh) | Each strategy in turn: restart the apps, [load/writes.js](../load/writes.js), then [code_report.rb](../scripts/code_report.rb) (lengths, a scanner's hits, lost ids); deletes its links after |
| Collision demo | [scripts/code_collisions.rb](../scripts/code_collisions.rb) | Fills a scratch table with short random codes; tries per code against 1 / (1 − fill) |
| Control panel | [panel/](../panel/), [scripts/code_scan.rb](../scripts/code_scan.rb) | A "Codes" switch, counter calls/s on the Postgres primary with a chart, its newest codes, and "Scan for links" |
| Shard routers | [apps/ruby/lib/shard_router.rb](../apps/ruby/lib/shard_router.rb) | `ShardHash` (first 4 bytes of MD5), `ModuloRouter`, `HashRing` (points per shard at the hash of `name#n`) |
| Shard moves | [scripts/shard_moves.rb](../scripts/shard_moves.rb) | Routes every code in Postgres to 3 shards, then 4: how even, and how many move |
| Shards | `shard-0`..`shard-3` in [docker-compose.yml](../docker-compose.yml), [db/shards/001_schema.sql](../db/shards/001_schema.sql) | Four more Postgres containers, always running; used only with `DB_SHARDS` (shard-3 once a fourth is added) |
| Sharded store | [apps/ruby/lib/sharded_url_store.rb](../apps/ruby/lib/sharded_url_store.rb), `ShardConfig` in [shard_router.rb](../apps/ruby/lib/shard_router.rb) | One `UrlStore` per shard; makes a random code, then stores it on its shard (`RandomCodes#attempt`) |
| Sharded click counting | [apps/ruby/lib/click_counter.rb](../apps/ruby/lib/click_counter.rb) | One upsert per shard, each with its own `click_progress` row |
| Backfill | [scripts/shard_backfill.rb](../scripts/shard_backfill.rb) | Copies db's links and click counts to their shards, 10,000 rows a batch; safe to run again |
| Comparison | [scripts/sharding.sh](../scripts/sharding.sh) | Each `DB_SHARDS` setting under reads (cache off) and writes: latency, and transactions/s on each database |
| Layout file | `ShardLayoutFile` in [shard_router.rb](../apps/ruby/lib/shard_router.rb), `runtime/shard-layout` | `DB_SHARDS` and `DB_SHARDS_FROM` lines that win over the settings; the apps read it every second, the click worker before each batch |
| Moving | [sharded_url_store.rb](../apps/ruby/lib/sharded_url_store.rb), [click_counter.rb](../apps/ruby/lib/click_counter.rb) | While `DB_SHARDS_FROM` is set: reads try the new shard, then the old; new links get codes that stay put; the worker pauses |
| Move | [scripts/shard_move.rb](../scripts/shard_move.rb) | `copy` the rows whose shard changes, `clean` them from their old shards, `check` every row is on its shard and only there |
| Add a shard | [scripts/add-shard.sh](../scripts/add-shard.sh) | 3 shards to 4 under load, ring then modulo: rows moved, time, errors, clicks queued against counted; saves the shards first and puts them back |
| Shards by default | [docker-compose.yml](../docker-compose.yml) | `DB_SHARDS=3` unless set; random codes with it. `db` and its replica stay for `DB_SHARDS=0` |
| One shard down | `stop-shard` in [scripts/experiment.sh](../scripts/experiment.sh) | Stops shard-1 for 30 s under load; the primary and replica experiments run on one database by themselves |
| Scripts and panel | [smoke.sh](../scripts/smoke.sh), [seed.sh](../scripts/seed.sh), [ceiling.sh](../scripts/ceiling.sh), [panel/](../panel/) | Check, seed and measure the shards; the panel draws a box per shard (transactions/s, links, stop and start) and a "Links on" switch |
| Leader record | `runtime/primary` | Which of `db` and `db-replica` is the primary; `db` when missing. Only the failover scripts write it |
| Node start | [db/node/start.sh](../db/node/start.sh) | Both nodes: the named one starts as the primary, the other as its standby, after `pg_rewind` if it was a primary (the fence), or a new copy if that fails |
| Finding the primary | [docker-compose.yml](../docker-compose.yml) | Both nodes in each connection string: `target_session_attrs=read-write` for writes, `prefer-standby` for reads |
| Switchover | [scripts/switchover.sh](../scripts/switchover.sh) | Checkpoint, stop the primary, check the standby has its last checkpoint, write the record, promote, start the old primary as a standby |
| Watcher | [scripts/watcher.sh](../scripts/watcher.sh) | Checks the primary every second from this machine; after 3 missed checks: the standby answers? then fence (`docker kill`), write the record, promote (`pg_promote(false)`, then check until it takes writes) |
| Failover under load | [scripts/failover.sh](../scripts/failover.sh) | `switchover`: there and back; `kill`: the primary dies, the watcher fails over, the old primary rejoins; `pause`: the primary hangs for `PAUSE` s. Writes down, failures, slow requests, clicks queued against counted, and every confirmed write looked up: lost, or its code moved to another link |
| Lag and sync | `LAG`, `LAG_BY`, `SYNC` in [failover.sh](../scripts/failover.sh) | The standby stops receiving (empty `primary_conninfo`) or applying (`pg_wal_replay_pause()`) `LAG` s before the failure; `SYNC=on` sets `synchronous_standby_names = '*'` on both nodes for the run |
| Confirmed writes | `CONFIRMED=1` in [load/writes.js](../load/writes.js) | Logs `<code> <long URL> <ms>` for each 201, to a file with `--console-output` |
| Failover experiment | `failover` in [scripts/experiment.sh](../scripts/experiment.sh) | Starts the watcher before the load, kills the primary at `FAULT_AT`, marks the promotion, starts the old primary after `FAULT_FOR`; the restore switches back. `restart-primary`, `stop-primary`, `stop-replica` and `lock-writes` act on the node the record names |
| Roles in the metrics | [monitoring/prometheus.yml](../monitoring/prometheus.yml), [the dashboard](../monitoring/grafana/dashboards/url-shortener.json), [timeline.py](../scripts/timeline.py) | A fixed `node` label per exporter; the role from `pg_replication_is_replica` on nodes that are up (`pg_up`). Transactions by node and role, the standby's lag, a roles timeline (primary, standby, down) |
| Failover in the panel | [panel/](../panel/) | The primary drawn on top, whichever node it is; Kill the primary, Switch over, Start or Stop the watcher (`runtime/watcher.log`; clicking the primary shows its last line). The replication line reads "watched" while it runs |

## Numbers

The key number of each step. The README's Results has the full story of each one.

| Step | Key number | Details |
| --- | --- | --- |
| Code generation | Random codes: no counter calls, and a scanner found 0 of 1,000. Sequence codes: 1,000 of 1,000 | [README](../README.md#code-generation-four-ways-to-make-a-code) |
| Which shard holds a code | From 3 shards to 4: modulo moves 75.0% of the codes, a ring with 1,000 points 25.1% | [README](../README.md#sharding-which-shard-holds-a-code) |
| Three shard databases | Each shard ran ~780 transactions/s, where one replica ran 2,010. p50 stayed 0.8 ms | [README](../README.md#three-shard-databases) |
| Adding a fourth shard | The ring's move took 6 s under load, with 0 errors | [README](../README.md#adding-a-fourth-shard-while-serving) |
| One shard down | 199 writes got 503, about 1 in 3. 0 read errors | [README](../README.md#one-shard-down) |
| Planned switchover | Writes down 627-810 ms. 0 reads failed | [README](../README.md#a-planned-switchover) |
| Unplanned failover | No primary for 3.25-3.27 s with 3 missed checks. Writes down 3.1 s | [README](../README.md#an-unplanned-failover-the-watcher) |
| Confirmed writes | Standby 5 s behind: 15 links lost, 1,052-1,056 codes given out again. Sync: writes down 21.4-26.0 s | [README](../README.md#confirmed-writes-a-failover-loses) |
| Failover experiment | Writes down 2.37 s, 46 failed, 0 reads failed | [README](../README.md#failover-in-the-experiments-the-panel-and-the-dashboard) |
| Sizes | A link takes 147 B on a shard. 5 years of links: 1.1 TB | [README](../README.md#back-of-envelope-numbers) |
| Insert ceiling | One Postgres: 9,300 inserts/s on 1 connection, 65,000 on 32 | [README](../README.md#7-at-100-times-the-traffic-5-minutes) |
| `stop-redis`, rerun | 0 errors. The standby went from 6 to ~2,000 tx/s while Redis was down | [EXPERIMENTS](../EXPERIMENTS.md#read-a-timeline) |

<details>
<summary>The full tables of this weekend</summary>

500 writes/s for 30 s per strategy ([README](../README.md#code-generation-four-ways-to-make-a-code)):

| | Counter calls | Length | Write p50 / p99 | Scanner's guesses that found a link |
| --- | --- | --- | --- | --- |
| `sequence` | 15,000 | 6 | 0.9 / 2.6 ms | 1,000 of 1,000 |
| `ranges` | 15 | 6 | 1.0 / 2.2 ms | 1,000 of 1,000 |
| `snowflake` | 3 | 10 | 0.9 / 2.2 ms | 0 of 1,000; 400 of 3,000 knowing the layout |
| `random` | 0 | 7 | 1.0 / 2.0 ms | 0 of 1,000 |

In the control panel at 2,000 reads/s (20 new links/s): counter calls 19.8/s with
`sequence`, 0 with the others; the scan found 100 of 100 with `sequence` and
`ranges`, 0 of 100 with `random` and `snowflake`. Snowflake's layout-aware scan
found 0 of 300 there, because at 20 links/s each worker uses only ~0.7% of its
milliseconds.

Random 3-character codes filled to 90%: 1.05 tries per code at 0–10% full, 1.83 at
40–50%, 7.01 at 80–90% (the math: 1.05, 1.82, 6.93).

From 3 shards to 4, the 380,001 codes in Postgres ([README](../README.md#sharding-which-shard-holds-a-code)):

| Router | % on each of 3 shards | % on each of 4 | Codes that move | ...between old shards |
| --- | --- | --- | --- | --- |
| Modulo | 33.3 / 33.3 / 33.4 | 25.0 / 25.1 / 25.0 / 25.0 | 284,928 (75.0%) | 190,102 (50.0%) |
| Ring, 1 point per shard | 22.3 / 45.1 / 32.6 | 22.3 / 45.1 / 27.5 / 5.0 | 19,083 (5.0%) | 0 |
| Ring, 100 points | 34.5 / 34.6 / 31.0 | 21.9 / 24.5 / 22.4 / 31.3 | 118,827 (31.3%) | 0 |
| Ring, 1,000 points | 33.3 / 33.2 / 33.4 | 25.0 / 25.0 / 25.0 / 25.1 | 95,329 (25.1%) | 0 |

A lookup takes 0.5 µs with modulo and 0.9 µs on the 1,000-point ring.

Backfill to 3 shards: 380,001 links in 2.7 s (126,626 / 126,269 / 127,106) and
100,237 click counts in 0.5 s; a second run copied 0.

2,000 reads/s with the cache off and 320 writes/s, 30 s ([README](../README.md#three-shard-databases)):

| | Reads p50 / p99 | Writes p50 / p99 | Transactions/s |
| --- | --- | --- | --- |
| One database, sequence codes (5 runs) | 0.8 / 5.2-40.4 ms | 1.1 / 6.6-41.2 ms | primary 653, replica 2,010 |
| One database, random codes (1 run) | 0.8 / 6.7 ms | 1.0 / 6.7 ms | primary 332, replica 2,010 |
| Three shards (5 runs) | 0.8 / 5.1-6.7 ms | 1.0 / 5.9-7.4 ms | 773 / 771 / 790 |

From 3 shards to 4 under 1,000 reads/s (cache off) and 110 writes/s, starting from
383,688 links; three runs each ([README](../README.md#adding-a-fourth-shard-while-serving)):

| | Links moved | Copy / clean | Whole move | Errors | Clicks queued / counted | During the move |
| --- | --- | --- | --- | --- | --- | --- |
| Ring | 96,551-96,577 | 1.5-1.6 s / 0.9 s | 6 s | 0 | 60,001 / 60,001 | 3-5 requests in ~6,660 over 20 ms, slowest 42 ms |
| Modulo | 288,502-288,530 | 3.0-3.1 s / 1.4-1.5 s | 8 s | 0 | 60,001 / 60,001 | 4-9 in 8,879-9,990 over 20 ms, slowest 35 ms |

Reads p99 3.0-3.3 ms in every run. Removing the fourth shard again (4 to 3) put
every link back on the shard it came from.

shard-1 stopped for 30 s under 2,000 reads/s and 20 writes/s, cache warm
([README](../README.md#one-shard-down)): 0 read errors; 199 writes got 503, about 1 in
3; click counting stopped on every shard, and the 63,189 clicks that waited were
counted in 1.3 s once it was back (180,001 queued, 180,001 counted).

A planned switchover, there and back, under 500 reads/s with the cache off and 205
writes/s; three runs, six switches ([README](../README.md#a-planned-switchover)):

| Each switch | Measured |
| --- | --- |
| No primary | 0.78-0.93 s: stop 0.21-0.24 s, check 0.32-0.44 s, promote 0.20-0.25 s |
| Writes down (gap between two 201s) | 627-810 ms |
| Writes that got 503 | 39-140 |
| Reads that failed | 0 |
| Slowest request | 1.03-1.11 s |
| Old primary streams again | 0.33-0.39 s |
| Clicks queued / counted, per run | equal (22,313-22,487) |

Three earlier runs gave 0.96-1.20 s with no primary and 817-1,054 ms of writes
down, and 2-5 requests per switch waited out the 2 s connect timeout: host noise.
Where reads went at 300 reads/s, cache off (transactions/s, standby / primary):
before 309 / 14; after a switch, before the fix about 5 / 322, for good; with it,
0-6 s after 157-167 / 158-165, then 308-313 / 14-17.

An unplanned failover by the watcher, the same load
([README](../README.md#an-unplanned-failover-the-watcher)):

| | Kill, 3 misses (3 runs) | Kill, 1 miss | Hang 10 s, 3 misses (4 runs) | Hang 2 s, 3 misses | Hang 2 s, 1 miss |
| --- | --- | --- | --- | --- | --- |
| No primary | 3.25-3.27 s | 1.20 s | 4.42-4.51 s | no failover | 2.32 s |
| The last missed check | 2.87-2.88 s | 0.84 s | 3.94-4.00 s | 1 missed only | 1.80 s |
| Writes down | 3.1 s | 1.0 s | 4.1-6.1 s | 2.1 s | 4.0 s |
| Writes that got 503 | 272-503 | 103 | 36-42 | 2 | 34 |
| Reads that failed | 0 | 0 | 0 | 0 | 0 |
| Requests over 1 s | 2-690 | 225 | 844-858 | 393 | 802 |
| Old primary streams again | 1.41-1.99 s | 1.44 s | 1.37-1.65 s | - | 1.52 s |

Clicks: counted was never below queued (equal, or 1-9 above: clicks the apps
called `unavailable` that Redis had stored). In 2 of 7 runs the apps' Redis circuit
breaker opened around the failover and dropped 1,693 and 2,555 clicks; in two runs
without a failover, no Redis write timed out.

Confirmed writes after a kill, the same load, every 201 looked up on the new
primary ([README](../README.md#confirmed-writes-a-failover-loses)):

| | Async, keeps up (4 runs) | Async, stopped receiving 5 s before (2 runs) | Async, stopped applying 5 s before | Sync, keeps up | Sync, stopped receiving 5 s before |
| --- | --- | --- | --- | --- | --- |
| Standby behind at the kill | 0 kB | 1,127-1,298 kB | 0 kB; 746 kB not applied | 0 kB | 33 kB, none confirmed |
| Confirmed writes | 8,493-8,578 | 8,604-8,626 | 8,352 | 2,844 | 3,002 |
| Lost | 0 | 15 | 0 | 0 | 0 |
| Moved to another link | 0 | 1,052-1,056 | 0 | 0 | 0 |
| Clicks lost | 0 | 2,767-2,774 | 0 | 0 | 0 |
| No primary | 2.83-2.94 s | 2.65-2.67 s | 3.93 s | 2.86 s | 2.65 s |
| Writes down | 2.7-2.8 s | 2.5 s | 3.7 s | 21.4 s | 26.0 s |
| Reads that failed | 0 | 0 | 0 | 9,605 (54%) | 6,563 (43%) |

The sync run in phases (lb log): before the kill, 2,137 writes and 5,189 reads,
none failed, slowest 25 ms; the failover, 457 writes got 503; promoted with no
standby (17 s), 0 writes ok and all 4,602 reads failed (502 and 504); after the old
primary rejoined, writes down 9.5 s more while nginx still counted the apps as
failed. With the standby stopped 5 s before the kill: 97 writes and 282 reads
finished in those 5 s. The writes p50 with sync, 0.9-1.0 ms, was no slower than
async (0.9-1.1 ms) on one machine. The planned switchover after the changes: no
primary for 0.80 and 0.89 s, writes down 665 and 727 ms, 0 of 8,774 lost.

`./scripts/experiment.sh failover`: 2,000 reads/s with the cache on, 20 writes/s,
the primary killed at 30 s and started again at 60 s
([README](../README.md#failover-in-the-experiments-the-panel-and-the-dashboard)):

| | Run 1 | Run 2 |
| --- | --- | --- |
| First miss to promoted | 2.36 s (0.33 s after the 3rd miss) | 2.34 s (0.30 s after the 3rd miss) |
| Writes down (gap between two 201s) | 2.37 s | 2.37 s |
| Writes that failed | 46 of 1,800 | 46 of 1,800 |
| Slowest write | 2,024 ms | 233 ms |
| Reads that failed | 0 of 180,001 | 0 of 180,001 |
| Reads p99 | 6.4 ms | 6.3 ms |
| Clicks dropped by the apps | 6,782 (the breaker) | 116 |
| No standby | 30 s, until the old primary rejoined | 30 s |

The roles, as Prometheus saw them in run 1: `db` primary, down 5 s after the kill,
standby 4 s after it was started again, primary again after the restore's
switchover; `db-replica` primary 6 s after the kill (one scrape late), then standby.

Sizes, for the back-of-envelope numbers
([README](../README.md#back-of-envelope-numbers)):

| What | Measured | How |
| --- | --- | --- |
| A link on a shard | 147-148 B (URLs average 67 B) | `pg_total_relation_size('urls')` / rows, shard-0..2: 128,000-129,039 rows, 18 MB each |
| A link on `db` | 190 B (URLs average 58 B) | The same on `db`: 650,700 rows, 118 MB; it also has an `id` and a second index |
| A click count | 85 B per clicked link | `click_counts` on shard-0: 33,310 rows |
| A cached link | 177 B (URLs average 75 B) | Redis `used_memory` 17.7 MB with 100,000 keys; `MEMORY USAGE` of 2,000 keys: 123 B each, without the key table and TTLs |
| A click event on the stream | 14 B | 100,000 `XADD`s to a scratch stream: 1.40 MB |
| A redirect | 349 B of headers, no body | `curl -D -` through `:8080` |

Single-row inserts on one Postgres (`./scripts/insert-ceiling.sh`, shard-3, each
insert its own commit, two runs):

| Connections | Inserts/s | ms each |
| --- | --- | --- |
| 1 | 9,263-9,290 | 0.108 |
| 4 | 21,338-22,030 | 0.18-0.19 |
| 16 | 46,815-47,168 | 0.34 |
| 32 | 64,926-64,937 | 0.49 |

The disk's flush (`pg_test_fsync`, `fdatasync`): 62-69 µs.

</details>

## Decisions and their trade-offs

- **The default stays `sequence` until sharding.** Every earlier result was measured
  with it, and the contract's default is what other implementations match. Random
  is the recommendation, one setting away. It becomes the default with sharding
  (step 4), together with `code` as the primary key: then the table's own id
  sequence, the last counter left, goes too. Switching is only a setting: links keep their
  codes, and all four kinds still redirect after a switch back (checked).
- **A block is one `nextval` of a sequence that counts in thousands.** Not a ticket
  table updated with `UPDATE ... RETURNING`: that serializes every instance on one
  row lock, and a sequence never waits. It starts at 10^10, so switching strategies
  back and forth never reuses an id, and codes stay 6 characters.
- **Snowflake worker ids come from a Postgres sequence, once per process.** Not from
  the cache's Redis (experiments empty it, and a repeated worker id repeats ids), and
  not from container IP addresses (unique only within one network). Taken on the
  first write, so an app starts even with the database down. It wraps after 1,024
  starts, harmless unless a process that old is still running.
- **The clock: wait out a step back of up to 10 ms, refuse more.** An id made from an
  earlier time could repeat one already made; waiting longer would hold every
  request.
- **Random codes come from `SecureRandom`.** Ruby's `rand` is predictable from enough
  of its outputs, which would make codes guessable again.
- **`ON CONFLICT (code) DO NOTHING`, not catching the unique violation.** No error to
  handle and no failed statement; an empty result means "taken, try another". After
  5 taken in a row the space is too full, and the app answers 500.
- **Random links still get a row id from the table's sequence, on one database.**
  It's internal and never leaves the database. A shard's table has no id: the code
  is its key, so a shard needs no sequence at all.

- **Sharding comes in as a setting, and becomes the default last.** Steps: the
  router (1), three shard databases behind `DB_SHARDS` (2), adding a fourth while
  serving (3), then the panel and experiments learn shards and it becomes the
  default (4). Until then every earlier experiment runs as measured, and one
  database against three is one setting.
- **The hash is the first 4 bytes of MD5.** Every language has MD5, Postgres too,
  so another implementation (or a SQL query) puts a code on the same shard. Not a
  language's built-in string hash: Ruby's changes with every process.
- **A shard is known by a name, not an address.** The ring places shards by name,
  so moving a database to another host moves no keys.
- **The ring, with 1,000 points per shard.** 1,000 points spread the codes within
  0.2 points of even; a lookup costs 0.9 µs. Not modulo: it moves 3 codes in 4.
  Not jump consistent hashing (Lamping and Veach), which is even with no table but
  can only add or remove the last shard. Not a fixed set of slots mapped to shards
  (Redis Cluster's 16,384): as good, with a table to keep instead of points to
  compute; it comes back with the Redis cluster.

- **Each shard is a `UrlStore` of its own; `ShardedUrlStore` only routes.** Same
  methods as `UrlStore`, so the cache and the app didn't change. The code has to
  exist before the insert (it picks the shard), so `RandomCodes#attempt` hands each
  new code to a block that stores it on its shard; a taken code's replacement may
  land on another shard.
- **Shards are named by their place in `DATABASE_SHARD_URLS`.** The apps use the
  first `DB_SHARDS`, so the list can name a shard before it's used: step 3 adds one
  by changing one number.
- **Click counting: a progress row per shard, not a transaction across shards.**
  Two-phase commit would make a batch atomic across databases, at the price of a
  coordinator and locks held while it waits. Per-shard progress makes each shard's
  part safe to repeat instead: if shard-0 commits and shard-1 fails, the retry skips
  what shard-0 recorded. The cost: one stream for all shards, so a batch is
  acknowledged only when every shard has it, and with one shard down counting stops
  everywhere (nothing is lost; it waits). A stream per shard would fix that.
- **Unset, `CODE_STRATEGY` means sequence on one database and random on shards.**
  Asking for another strategy with `DB_SHARDS` stops the app at startup, saying why.
- **The shards always run, without replicas.** Three idle Postgres containers cost
  little, and the apps need them only with `DB_SHARDS`. Replicas would double them;
  the cache takes most reads, and failover is the next checklist item.
- **The backfill reads by key (`WHERE id > last`), not `OFFSET`,** so every batch
  costs the same, and inserts with `ON CONFLICT DO NOTHING`, so it can run again.

- **The layout changes through a file the apps read every second, not a restart.**
  A restart fails requests while instances start, and a rolling one leaves some
  instances on 3 shards and some on 4. The file stands in for a config service
  (etcd, ZooKeeper) that every server watches. The trade-off: nothing confirms that
  every instance has read it. The script waits 2 s and trusts the timing; a real
  system would have each server report the version it uses, and wait for all of them.
- **Expand, then contract.** Copy while both layouts can be read, switch, and only
  then delete. Each step is safe to run again, and up to the switch the move can be
  undone by emptying the file. After the switch, the way back is the reverse move.
- **New links only on codes that stay put, so link writes never stop.** Links never
  change after they're made, so if no new link needs to move, the copy can't miss
  one. No double writes, no change log to replay. The cost: while moving, random
  codes are drawn until one stays (1 in 4 refused with the ring, 3 in 4 with modulo),
  in memory.
- **Pause the click worker, not the clicks.** Counts are the only rows that change
  after they're written. The stream holds the clicks while counts are copied, and
  they're counted on the new shard afterwards. Counts lag for the length of the
  move: seconds here, minutes at 100x.
- **Counts are copied before links**, so a link that shows up on its new shard has
  its counts there already. A copied count overwrites; nothing else wrote it.
- **The experiment measures the move's own seconds** from the load balancer's log.
  k6's maximum covers the whole run, and its slowest requests came from the apps
  starting, not from the move.

- **Sharding is the default; `db` and its replica stay.** The scaled design is now
  the normal state, and every new link is on a shard. The one database stays for
  `DB_SHARDS=0`, the experiments on a primary and its replica, and failover next.
- **Experiments that break `db` run on one database by themselves, and refuse shards.**
  Sharded, stopping `db` would change nothing for the apps, and the experiment would
  report that nothing happened. The same for the scripts that measure `db`
  (code generation, click batching, CPU per request): pinned to `DB_SHARDS=0`, their
  results still compare with the earlier ones.
- **Seeding still writes to `db`, then copies to the shards.** The load test's codes
  then exist with either setting. The cost: a link made through the API is only on
  the side that made it.
- **`add-shard.sh` saves the shards and puts them back,** in tables on each shard.
  Refilling them from `db`, as before, would now delete every link made since.
- **The panel asks each shard itself.** The shards have no Prometheus exporter: one
  `psql` per shard every 2 s, and transactions/s over the last ~10 s, since Postgres
  reports a connection's commits up to a second late.
- **Clients find the primary with libpq's multi-host connection strings,** not a DNS
  name moved to the new primary (like an RDS endpoint) and not a proxy (HAProxy or
  PgBouncer in front, as Patroni setups often use). No new image, no app change: the
  pool's reconnect already asks again. The cost: each client must support it, and a
  reconnect that tries the standby first pays ~5 ms.
- **A returning primary rejoins with `pg_rewind`, not a new copy.** It copies back
  only the pages that changed since the histories split: 0.35 s here, where a copy
  of 101 MB takes seconds and grows with the data. It needs `wal_log_hints` (one
  restart of `db`) and the new primary's WAL from the split onwards (256 MB kept).
- **The leader record is written before the promotion.** If the promotion then
  fails, there is no primary until someone promotes the named node: safe, but
  down. The other order risks two primaries: a promoted node the record doesn't
  name, and an old primary that starts as the primary because the record still
  names it.
- **The start script is the fence; the switchover stops the old primary first.** A
  node can only start as the primary the record names, so a running old primary is
  the remaining risk. In a planned switchover it is stopped before anything else.
  An unplanned failover (next step) must stop it too, or be sure it's dead.
- **The switchover checks before it promotes.** It reads the stopped primary's last
  checkpoint and asks the standby whether it has it. That check is the biggest part
  of the outage (0.3-0.4 s of 0.8-0.9 s; 0.66 s before it lost a container and a
  query). Real tools read the control file on the node's own host in milliseconds.
- **The read pool leaves a promoted node by itself.** Postgres 14+ tells open
  connections when their server is promoted (`in_hot_standby` turns `off`); the
  pool checks that at checkout and reconnects. The alternative, a maximum age for
  every connection (HikariCP's `maxLifetime`), reconnects all the time to catch a
  rare event. If no standby is up, a connection waits 5 s before it looks again:
  reads come back a few seconds late rather than reconnecting on every request.
- **The watcher fences before it promotes, and promotes nothing if the fence
  fails.** It can't tell a dead primary from a slow one, or from one it alone can't
  reach. Killing first means a primary that wakes up can't take writes next to the
  new one. The cost: a primary that was fine gets killed, and must rewind. The
  other order is faster by the kill (0.16-0.32 s) and risks split brain.
- **It checks the standby before it kills anything.** With no standby to promote,
  killing the primary turns "slow" into "down".
- **3 misses, 1 s apart, 1 s timeout.** Measured: 1 miss notices a kill in 0.84 s
  but killed a primary that a 2 s hang would have given back. 3 misses ride out a
  2 s hang and cost 2 s more on a real death. Patroni's defaults are slower still
  (a 30 s lease, renewed every 10 s): a false failover costs more than a few
  seconds of writes.
- **One watcher, on the host, through the published ports.** The simplest thing
  that can fence (it needs Docker). It's a single point of failure and sees the
  primary from one place; real setups need a majority of several watchers, or a
  lease in etcd that the primary itself must renew. `switchover.sh` refuses to
  run while it runs.
- **A perl `alarm` ends each check, not `connect_timeout`.** libpq counts
  `connect_timeout=1` as 2 s. The alarm also covers a query that hangs after the
  connection is made.
- **Confirmed means what the client got: a 201.** The database can't say which of
  its writes a client was told about, so writes.js logs each 201, and the check
  compares the long URL as well as the code. A check of codes alone would have
  found 15 lost and missed the 1,052-1,056 codes that went to new links.
- **The lag is an empty `primary_conninfo`, not a slow network.** Slowing the
  network needs `tc` and `NET_ADMIN` in the container. A broken network does the
  same to the standby: it stops receiving. A reload starts it, and a restart (the
  start script writes the setting again) undoes it.
- **`pg_promote(false)`, then short checks, in both scripts.** `pg_promote()` waits
  inside a query, and that query can block its own promotion for 30 s. The cost is
  a loop of `pg_is_in_recovery()` checks; the switchover still takes 0.8-0.9 s.
- **`SYNC=on` on both nodes, for the run only.** Production would set it on both,
  so it holds after a failover, and that is what showed the hang with no standby.
  `ALTER SYSTEM` and a reload set it with no restart; the restore resets it.
- **No lag guard and no sync manager yet.** Patroni refuses to promote a standby
  too far behind (`maximum_lag_on_failover`) and turns sync off when no standby is
  left (`synchronous_mode`). First measure what their absence costs: here, 5 s of
  writes with their codes given out again, and 21-26 s of writes down.
- **A node keeps its name; its role is read from it.** The exporters had fixed
  `role` labels, which a failover makes wrong. Now the label says which node, and
  `pg_replication_is_replica` says what it is at that moment. The leader record
  could give the role too, but it says what the node should be, not what it is.
- **Only a node that is up has a role.** Its exporter keeps the last value it got,
  so a dead primary still said "primary". Every role filter also needs `pg_up == 1`,
  and the roles timeline shows down before any role.
- **The experiment starts its own watcher, and the restore switches back.** Each
  run then starts from `db`, so runs compare. It refuses to start while another
  watcher runs: two watchers would both fence and both promote.
- **The panel leaves the roles as they are.** It is for exploring: after a kill,
  you start the old primary yourself and see it rejoin as the standby. Switch over
  puts it back. Ctrl-C stops only a watcher the panel started.
- **The estimate assumes 100-byte URLs, not ours.** The seeded URLs are made up
  (58-75 bytes). The measured overhead per link (~80 bytes) carries over; the URL
  length is the guess.
- **Bytes per link measured on the shards, not on `db`.** `db` has an extra id
  column and index, and dead rows from the experiments. A shard's table is what a
  link costs in the design that runs by default.
- **Acronyms spelled out, an analogy for each deep dive, short sentences.** The
  README is for learning. A term that the reader does not know stops the reading.
  The new sections keep sentences to 25 words or fewer (Simplified Technical
  English).
- **One place for each number.** The table of parts in the Architecture section
  repeated the deep dives, so it went.

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| The scanner found 457 of 1,000 for `ranges`, where nearly all should hit | It counted distinct links found, and neighbouring samples guess the same codes | Count what you mean (each guess), and check the counter on a case you can work out: blocks of 10 must give 70%, and then it did |
| I guessed Snowflake codes would reach 11 characters in 2029 | A guess | Computed: May 2032. Compute it |
| A new sharded click test found nothing counted on shard-0 | The test: a fresh counter first reads every shard's progress, so with shard-1 down it failed before writing anything | Start the test from a running counter, as the one-database tests do. The behaviour is right: no counting until every shard answers |
| The first one-database run had a p99 of 40.4 ms and dropped 14 writes | A stall in that run; later runs gave 5.2-10.1 ms | One run is an anecdote. Run again, in the other order, before explaining a difference |
| Transactions came up 3-4% short of the requests | Postgres reports a connection's counts at most once a second, and an idle one only after 10 s | Wait 11 s before reading `pg_stat_database`; then 2,320 requests/s showed as 2,334 transactions/s |
| A check of six new codes looked at only the first | `docker compose exec` inside a `while read` loop read the loop's input | Give commands inside such loops `< /dev/null` |
| The ring test said codes moved between every pair of shards | The test, not the ring: in `(to = x) unless to == y`, Ruby checks the condition first, while `to` is still nil | Make the tests fail on purpose too: with modulo swapped into the ring, the 5 ring tests failed, so they can catch it |
| The move script refused to copy: `DB_SHARDS_FROM isn't set` | In zsh, `${2:+-e DB_SHARDS_FROM=$2}` stays one word, so Docker got a variable named ` DB_SHARDS_FROM` | The guard did its job. Run shell snippets in the shell the scripts use (bash) |
| A bash heredoc of five move steps ran only the first | `docker compose run -T` read the rest of the heredoc as its input | The same lesson as `docker compose exec` in a loop: give it `< /dev/null` |
| A second copy said it copied 96,049 links; it wrote none | It counted rows sent, and `ON CONFLICT DO NOTHING` skipped them all | Count what the database did (`cmd_tuples`): now `to move` and `written` are separate |
| Modulo's slowest request, 71.7 ms, looked like the cost of moving 3 times the rows | The load balancer's log put it in the first second of load, from freshly started apps | Look at the seconds you care about. The move's own worst was 35 ms |
| `date +%s.%N` gave no fractions | macOS `date` (BSD) has no `%N`, and its bash is 3.2 | Use the timings the Ruby script prints |
| A short `add-shard.sh` run died with a syntax error on a line that was fine | I edited the script while it ran, and bash reads a script as it goes | Don't edit a running script. The restore trap still ran, and the shards matched their fingerprint |
| All three app instances stopped: `DB_SHARDS needs CODE_STRATEGY=random, not sequence` | Cory's panel from before step 4 was still running. My test panel couldn't get the port, and my test request went to the old panel, which applied its settings: sequence codes, on the new default of 3 shards | Look for what's already running first. The panel now takes its port before it touches the stack, so a second one stops without changing anything |
| The old primary took 5.9 s to rejoin as a standby | `docker compose up --wait` waited for the healthcheck, which runs every 5 s | Wait for what counts: the new primary's `pg_stat_replication` showed it streaming 0.35 s after it started |
| After a switchover the new primary took every read (322 transactions/s) and the new standby about 5, for good | A promotion keeps the standby's connections open, and the read pool reconnects only when one breaks | Check where the work goes after a change, not only that nothing failed. The read pool now watches `in_hot_standby` |
| The safety check before the promotion was 0.66 s of a 1.1 s outage | A `docker compose run` container to read the control file (0.28 s), and two `psql` calls | Time each step of an outage. `docker run --volumes-from` (0.12 s) and one query brought the check to 0.5 s |
| After a kill, `pg_rewind` failed: "another postmaster (PID 1) running", and the node copied the primary again | The killed node's `postmaster.pid` names PID 1. In the new container PID 1 is the start script, alive, and the Postgres that `pg_rewind` runs for crash recovery believed it | Clean stops (step 1) never left the file. Test the crash path too. `PG_GRANDPARENT_PID=$$` tells Postgres that PID is its launcher |
| Then: "target server needs to use either data checksums or wal_log_hints = on" | That Postgres reads only the config files, not the command line, so it ran with `wal_log_hints` off and wrote that in the control file | A setting on the command line doesn't reach every Postgres that runs on the folder. The start script writes it in `postgresql.auto.conf` before the rewind |
| Both failures looked fine at first: the node rejoined in under 1 s | The fallback copied the whole primary, which takes 0.5 s for this database | Read what a fallback did, not only that things work. On a big database it would take hours |
| A rerun said 0 clicks queued | My awk read the label from the wrong field: with `{`, `}` and `"` as separators it's the 3rd, not the 4th | Test a parser on one known line before trusting a zero |
| A hang dropped 8 more clicks than it queued, it seemed | The apps' Redis write timed out (50 ms) after Redis had stored the click: counted, but reported `unavailable` | Count every outcome (queued, unavailable, refused), and save the apps' logs before a restore recreates them |
| With the standby behind on applying, the watcher's `pg_promote()` didn't return for 30 s, and writes were down 33 s | That query's snapshot conflicted with a cleanup record in the backlog, and a standby waits up to `max_standby_streaming_delay` (30 s) for such a query before it cancels it | A call that waits can block what it waits for. Ask without waiting (`pg_promote(false)`), then check with short queries: 1.39 s |
| That run said "writes down 7 ms" | The gap was measured only between two 201s, and no 201 came after the failure | A gap needs an end. One still open at the end of the window now counts to the last failure, as "at least" |
| The first lag reading said the standby was 6 kB behind; it was not | The script read the standby's position, then the primary's 0.1 s later: 0.1 s of WAL | Read both in one place: the primary's `pg_stat_replication` has what the standby last reported |
| I expected the 200 ms `statement_timeout` to end a commit's wait for a sync standby, so writes would return 201 unreplicated | Postgres stops the statement timer before the commit | Test the assumption on one session first: `psql` waited the full 3 s, and the runs showed 0 cancels |
| My test's cleanup missed: the test row appeared after I deleted it | The waiting commit was invisible to my `DELETE`, and finished when I turned sync off | A commit that waits for a standby is neither there nor gone. Find it by its wait event (`SyncRep`) and end it before you clean up |
| The new role filters matched series with no `node` label | The old series, labeled only with `role`, were still in the range I queried, and `and on (node)` matched their empty `node` to each other | Old series stay after a label change. Filter them out (`{node!=""}`) |
| The roles timeline showed two rows for `db`, and `db` as the primary while it was dead | Its exporter repeated the last `pg_replication_is_replica` it had read, while `pg_up` was 0, and the two queries made separate series | An exporter that can't reach its target can still serve old values. Check `pg_up` with every value, and `max by (node)` merges the rows |
| The experiment's FAULT label read "Kill the primary while scripts/watcher" | The label is the question's text up to its first ".", and the file name `scripts/watcher.sh` has one | Read the output the reader sees, not only the code. The question no longer names the file |
| The summary said "14 clicks counted twice" | It said that for any count above the clicks queued. Here they were clicks the apps reported `unavailable` (their Redis write timed out) that Redis had stored | A message that names a cause must be the only cause. Now it says "most likely ... timed out" when the excess fits in the unavailable count |
| The README's diagram said the edge caches redirects | By default it doesn't (`EDGE_CACHE_SECONDS=0`): a redirect the edge answers is a click never counted. The label said what the edge can do, not what it does | A diagram goes stale silently. Check each box against the settings it runs with |
| The failover diagram didn't render: "Parse error ... Expecting 'SOLID_ARROW'" | In a Mermaid sequence diagram a `;` ends the line, so "(1 s limit; a primary says false)" became two statements | Render a diagram before committing it. Here: the page in a browser with Mermaid from a CDN |
| One Postgres committed 9,290 inserts per second on one connection: 0.11 ms each, with `fsync` on | The disk, as Docker's virtual machine sees it, flushes in 62-69 µs | Measure the flush (`pg_test_fsync`) before trusting a commit rate. A server disk gives fewer commits per connection |
| `insert-ceiling.sh` printed its numbers, then exited 255. The next run exited 1 with no flush line | `grep -m1` closed the pipe early, and `pipefail` failed the script. `docker exec` doesn't stop a process whose client went away, so most likely the first `pg_test_fsync` ran on and deleted the file that the second one used | Read the whole output before grep. Give each run its own test file |
| The requirements said "Never lose a link that it confirmed" | The lab lost 15 confirmed links in a failover test. The line said what the design wants, not what it does | A goal is not a fact. Say which goals the lab meets, and where it falls short |
| The panel's "Stop Redis" hint said the replica's transactions jump | The hint was written before the shards became the default | A hint goes stale with a default, like a diagram. The hint now comes from the setting |
| A learner read a saved `stop-redis` run with every read failing as today's result | It was the old app (`483718d`), run 13 minutes after the fixed one, and nothing on the page said so. Saved runs are git-ignored, so the docs could not link them anyway | Label a before and after with the commit and the setup, and quote the rows in the docs |
| The timeline showed a 100% hit rate in the row where Redis stopped | The Prometheus columns are rates over the 10 s before the row starts | Say what window each column covers. A rate trails the counts by up to 2 rows |
| The Grafana guide first said the timeline shows the shards' transactions | It does not: the shards have no exporter, so neither Prometheus nor the timeline has them. Only the panel asks each shard | Check a claim about a tool against its output. A sharded run's timeline has only the primary and replica columns |

## Interview questions this weekend answers

- *How would you generate short codes?* Four ways, and what each costs. A sequence:
  short, but one counter for every write, and walkable. Ranges: one call per 1,000
  links, still walkable, with gaps. Snowflake: no calls, but 10-11 characters and it
  reveals when each was made. Random: no counter, unguessable, and a retry on a rare
  collision. Measured, all four write in ~1 ms.
- *Won't random codes collide?* Yes, and that's fine if each collision costs one
  retry. A try collides with probability links stored / 62^length: 0.03% at a
  billion 7-character codes. Tries per code are 1 / (1 − fill), measured to two
  decimals; keep the space mostly empty.
- *Why not hash the URL?* The same URL then always gets the same code, which can be
  a feature (no duplicates). But a hash cut to 7 characters collides by the birthday
  problem: even odds of a first collision at ~2.2 million links. So it still needs a
  uniqueness check and a fallback, and two people shortening one URL share its
  stats and its expiry.
- *How do you avoid a single counter?* Hand out ranges (a ticket server, one call
  per block), or need no counter at all (random codes, checked by the unique index
  on the shard that holds the code).
- *Is Snowflake a good choice here?* For ids that must sort by time, yes. For short
  codes, no: 10 characters, and each one tells when and on which worker it was made.
  A scanner that used that found a link with 13% of its guesses at 500 writes/s.
- *How do you decide which shard holds a link?* Hash the code (a hash every
  instance computes the same way) and map the hash to a shard. Shard by code, the
  key every read and write has, so each request goes to one shard.
- *What happens when you add a shard?* With hash mod N, 3 keys in 4 change shard
  going from 3 to 4, most of them between the old shards. With consistent hashing
  only the new shard's share moves (25.1% of 380,001 codes), and only to it.
- *Why virtual nodes?* One point per shard cuts the ring into a few arcs of random
  length: one shard of 3 held 45%. 1,000 points per shard brought every shard
  within 0.2 points of even, for 0.4 µs more per lookup.
- *How do you keep codes unique across shards?* Let the code pick the shard. A code
  can only ever be on one shard, so that shard's primary key is a global uniqueness
  check, with no coordination between shards.
- *How do you count clicks exactly once across shards?* Not with one transaction
  across databases. Each shard records, with its counts, the last event it counted;
  a retry skips what each shard already has.
- *Does sharding make it faster?* It moves work: each of 3 shards ran a third of the
  transactions. On one machine p50 didn't change. Capacity comes from giving each
  shard its own machine, and it costs queries across shards and a harder failover.

- *How do you add a shard without downtime?* Expand, then contract. Tell every
  server the new layout with the old one as a fallback: reads try the new shard,
  then the old. Copy the keys that move, switch to the new layout alone, then delete
  the old copies. Measured: 0 errors, and 3-9 requests in 6,660-9,990 over 20 ms.
- *What about writes during the move?* Make sure nothing written needs moving. Here
  new links get codes that both layouts put on the same shard, and click counting
  pauses (the stream buffers it). Rows that do change need double writes or a change
  log replayed after the copy (Vitess, Citus), with writes stopped only for the switch.
- *Why does consistent hashing matter for a live move?* It's the work. Modulo moved
  3 times the rows (288,516 against 96,577), between every pair of old shards, and
  took twice as long. The ring sent everything to the new shard.
- *How do servers agree on the layout?* A config service they all watch (etcd,
  ZooKeeper; here a file read every second), and a move that waits until every
  server uses the new version.

- *What happens when one shard dies?* Only its share fails: here a third of the
  writes, and none of the reads, because the cache had them. When the system picks
  the key (random codes), a write could pick one for a live shard instead. A user's
  own key (a custom alias) can't move. Work that spans every shard, like one click
  stream for all, stops everywhere unless it's split per shard.

- *How do clients find the new primary after a failover?* Three ways: move a DNS
  name (clients cache it for its TTL), put a proxy in front that asks each node
  its role (HAProxy with Patroni, PgBouncer), or list every node in the client's
  connection string and ask for the role (libpq `target_session_attrs`). Here the
  third: a reconnect asks again, so the apps follow with no restart.
- *What is split brain, and how do you stop it?* Two primaries taking writes, with
  histories that can't be merged. One record names the primary. A node starts as
  the primary only if the record names it, and a returning primary first rewinds
  to the new primary's history and follows it. A primary that is still running
  must be stopped, or cut off, before another is promoted (fencing).
- *Can a switchover lose writes with async replication?* Not a planned one: stop
  the primary cleanly first, and its shutdown sends the standby all its WAL. Then
  check that the standby has it, and promote. Measured: about 1 s of writes down,
  nothing lost. An unplanned one can lose writes (below).
- *How do you know the primary is dead?* You don't: you know it didn't answer.
  Check it on a schedule and fail over after N misses. Few misses notice a death
  fast (1.2 s here) but kill primaries that were only slow; more misses wait those
  out (a 2 s hang: no failover) and cost seconds on a real death (3.3 s).
- *Why fence before promoting?* A primary that was only slow, or cut off from the
  watcher alone, still takes writes when it comes back. Kill it, or cut it off
  (STONITH, revoke its lease), before another is promoted. If the fence fails,
  promote nothing.
- *What is worse than a dead database?* A hung one. Its connections stay open, so
  every request that touches it waits instead of failing, and the threads fill up:
  here reads stopped too, though they go to the standby. Timeouts in the client
  and separate pools (bulkheads) keep one slow dependency from taking the rest.
- *Who watches the watcher?* One watcher is a single point of failure and sees
  the network from one place. Run several and fail over only on a majority (Redis
  Sentinel's quorum), or make the primary hold a lease in a consensus store and
  stop when it can't renew it (Patroni with etcd).
- *How many writes does async replication lose in a failover?* The ones the
  standby didn't have when the primary died. While it keeps up, that is a fraction
  of a millisecond of writes: 0 of 34,072 here. When it falls behind (a network
  problem, a slow disk, a standby that restarted), all of them since: 5 s behind
  lost 5 s of writes and 12% of the clicks. So watch the lag, and decide how far
  behind a standby may be and still be promoted (Patroni: 1 MB by default).
- *What is worse than a lost write?* Its id given out again. The new primary's
  sequence was as far behind as its data, so codes that clients already had went
  to new links: someone's shared short link now leads to someone else's page.
  Random codes avoid it, or a failover moves the sequence far ahead first.
- *Why not make replication synchronous?* A commit then waits for a standby. With
  one standby, losing either node stops every write: here the new primary had no
  standby, writes were down 21-26 s, and the waiting writes took the reads down
  with them. Use two or more standbys and wait for any one (`ANY 1 (a, b)`), or
  turn sync off when none is left and accept the risk until one is back.
- *If a write times out, did it fail?* Not always. A commit that waits for a sync
  standby ignores `statement_timeout`, outlives its client, and can finish later;
  a cancel ends the wait, and the write stays on the primary. A client can't
  know, so a retry needs an idempotency key.
- *How do dashboards and alerts survive a failover?* Name each node by what it is
  (its host), not by its role, and read the role from the node: here
  `pg_replication_is_replica`, on nodes that are up. Then the graphs follow the
  failover by themselves, and you can alert on "no primary" or "no standby".
- *After a failover, is everything fine?* No: the cluster has one copy of the data
  until a new standby is made. The old primary must rewind, or be copied again,
  before it can follow. Here that was 30 s with no standby, because the test
  started it again. A real dead node doesn't come back by itself.
- *How much storage, and when do you shard?* 100M links a month at ~180 bytes
  each is 18 GB a month, 1.1 TB in 5 years: one Postgres can hold that, and 40
  writes/s is nothing for it. Shard when copying a node takes too long (a new
  standby, a restore, a move) or when the writes outgrow one primary, which here
  is 100× away.
- *How big a cache?* Not "all the links": the hot ones. The hit rate is the share
  of reads that go to cached links. With uniform reads, caching 8.7% of the links
  gave 8% hits; with 90% of reads on 1% of the links, the same cache gave 91%.
- *What changes at 100 times the traffic?* First, stop requests early: a CDN answers
  hot redirects, and the clicks come from its logs. Then split what one machine
  holds: a Redis cluster, about 60 shards with standbys, and Kafka for the clicks.
  Codes get one more character. And failover needs several watchers that vote,
  because with 120 nodes a failure is routine.

## Next: ideas from sharding

- Route a write around a dead shard: draw another code, for a shard that's up. Then
  one shard down costs writers nothing.
- A click stream per shard, so one shard down stops only its own counting.
- Replicas for the shards, once failover (the next item) works for one primary.
- A client-side timeout on database calls, or separate thread pools for reads and
  writes, so a hung primary can't stop reads.
- The click Redis timeout (50 ms) is tight for a burst: around a failover it opened
  the circuit breaker twice in 7 runs and dropped 8-13% of a run's clicks (and
  twice more in step 3's 11 runs: 817 and 829 clicks).
- A lag guard in the watcher: keep the primary's WAL position from each check, and
  don't promote a standby more than N bytes behind it (Patroni's
  `maximum_lag_on_failover`). Writes then stay down until a person decides.
- Move the sequence far ahead (`setval`) right after a promotion, so a lost link's
  code is never given to another link.
- Sync that survives a lost standby: turn it off when no standby is left, and
  promote only a standby that was synchronous (Patroni's `synchronous_mode`).
- An alert when there is no standby, and a script that makes one from the primary
  (`pg_basebackup`) when the old primary doesn't come back.
