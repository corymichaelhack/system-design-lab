# Weekend 3: Click tracking, the edge and the network (all local)

In progress, started December 7, 2026. Replanned to run entirely on the laptop: the goal
is interview prep, and each item that needed real infrastructure (a VPS, Cloudflare, a
load test over the internet) became a local stand-in that teaches the same lesson.

Done so far: click tracking. Each redirect puts a click event on a Redis Stream on a
Redis of its own, a worker counts the events into Postgres in batches, and
`GET /{code}/stats` reads the counts. The first measurement showed that the batches
didn't form, and the fix brought Postgres commits from 52,230 to 116 for 90,000 clicks.
Then the pipeline was broken four ways: the worker killed, the worker crashed between
commit and ack, the queue Redis killed, and the same with one Redis for everything.

## What runs now

```
k6 → nginx :8080 → Ruby × 3 ─GET/SET─→ Redis "cache" (LRU, nothing on disk)
                            ─XADD────→ Redis "queue" :16380 (noeviction, AOF every 1 s)
                            → Postgres replica / primary            │
                                                                    ↓ XREADGROUP, XACKDEL
                    Postgres primary ←── one upsert per batch ── click worker (1 vCPU)
Prometheus :9090 scrapes the apps, the worker and the exporters every 5 s → Grafana :3000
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

## Decisions and their trade-offs

- **Two Redis servers, not one.** The cache evicts any key when it's full and keeps
  nothing on disk: right for cached links, wrong for a queue. The queue Redis refuses
  new writes when full (`noeviction`) and writes to disk every second
  (`appendfsync everysec`), so a crash loses about a second of clicks.
  `CLICKS_REDIS_URL=redis://cache:6379` puts them back on one, for the experiment.
- **A Stream with a consumer group, not a list or pub/sub.** Pub/sub forgets a message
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

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| 52,230 Postgres commits for 90,001 clicks | The worker is faster than the clicks, so each blocking read returns one or two | A queue makes batches only when the consumer falls behind. Make them form: a size limit plus a time limit, like Kafka's `batch.size` and `linger.ms` |
| A test fake lost track of events after they were acknowledged | It tracked delivery by position in the stream, and `XACKDEL` deletes entries | Track delivery by ID, the way Redis does |
| `increase()` reported 99,000 clicks for a 90,000-click run | Prometheus extrapolates `increase()` to the edges of the window | For exact totals, subtract raw counter values taken before and after |
| The queue's metrics went blank while the worker was dead | The worker reported its own backlog | Measure consumer lag from outside the consumer (redis_exporter here; Burrow or kafka-exporter for Kafka) |
| A worker's SIGKILL to itself did nothing | It's PID 1 in its container, and Linux ignores that signal from inside the namespace | Fault injection exits with `exit!` instead |
| One Redis crash lost 107 clicks, and nothing said so | The worker recreated the missing group silently | Data loss must be loud: it now logs it |
| `docker pull` hung | Docker's credential helper waited on a macOS permission prompt for T3 | Pull images by hand; experiments use only local images |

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
- *What's the cost of batching?* Freshness. The stats trail the clicks by up to the
  wait (0.5 s here), plus a growing backlog if the worker falls behind, which the
  `click_queue_oldest_age_seconds` gauge shows.
