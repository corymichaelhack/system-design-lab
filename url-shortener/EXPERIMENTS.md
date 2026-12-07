# Experiments

Every experiment so far: the question it asks, the command that reruns it, what
we found, and where the details are. The numbers and the reasoning behind them
are in the [README's Results](README.md#results).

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

Settings: `RATE`, `DURATION`, `FAULT_AT`, `FAULT_FOR`, `STEP` (seconds per row), and the
app's switches `CACHE_ENABLED`, `READ_REPLICA_ENABLED`, `RATE_LIMIT_ENABLED`, `DB_POOL`,
`PUMA_THREADS`, `RUBY_REPLICAS`. For example:

```bash
RATE=6000 ./scripts/experiment.sh kill-app
RATE=3000 FAULT_AT=20 FAULT_FOR=10 ./scripts/experiment.sh stop-primary
```

The rate limiter is off unless the experiment is about it: k6 sends every request
from one IP, so a real limit would refuse its writes.

k6's PASS/FAIL verdict is about the load test's targets (every request succeeds, p99
under 100 ms), not about the experiment. `stop-primary` shows FAIL because writes are
meant to get 503 while the primary is down. Read the timeline and the totals.

Every experiment below was last run end to end with this script on December 6, 2026.

## See it

- **Grafana** (http://localhost:3000): every fault is marked on every panel, a red
  line when it starts and a shaded band while it lasts (the "Experiments" annotation
  layer, tag `experiment`). The script prints a link to exactly that time window.
- **The timeline** ([scripts/timeline.py](scripts/timeline.py)): what users saw, from
  nginx's access log (successes, errors including the 502s the apps never see,
  requests nginx retried on another instance, p99), next to what happened inside,
  from Prometheus (cache hit rate, transactions per second on each Postgres server,
  app instances up, the busiest instance's CPU).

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
| Cache on vs. off | What does Redis buy us? | `RATE=5000 READ_REPLICA_ENABLED=false CACHE_ENABLED=false ./scripts/experiment.sh none` vs. the same with the cache on (measured before the replica existed) | Postgres 77% → 6% CPU at 5,000 req/s; same ceiling (the app is the limit) | [Cache-aside](README.md#cache-aside-3-ruby-instances-cache-off-vs-on) |
| Replica on vs. off | What does the replica buy us? | `RATE=6000 CACHE_ENABLED=false READ_REPLICA_ENABLED=false ./scripts/experiment.sh none` vs. the same with the replica on | Primary 64% → 2% CPU at 6,000 req/s; replica 63% | [Read replica](README.md#read-replica-3-ruby-instances-cache-off-replica-off-vs-on) |
| `stop-redis` | Does the app fall back to Postgres? | `./scripts/experiment.sh stop-redis` | Before the fix: every read failed, p99 3 s. After: 0 errors; the replica took ~2,100 tx/s while Redis was down | [Stop Redis](README.md#break-it-stop-redis-mid-test) |
| `flush-redis` | How long until a cold cache recovers? | `./scripts/experiment.sh flush-redis` | p99 stayed under 1 ms; Postgres absorbed every miss | [Cold cache](README.md#break-it-stop-redis-mid-test) |
| `restart-primary`, `stop-primary` | Do writes recover without restarting the apps? | `./scripts/experiment.sh restart-primary` | Before the fix: never. After: 3 failed writes; first success 55–63 ms after Postgres was ready | [Restart Postgres](README.md#break-it-restart-postgres-mid-test) |
| `stop-replica` | Do reads move to the primary? | `./scripts/experiment.sh stop-replica` | Before the fix: every read failed. After: 0 of 181,802 failed | [Restart Postgres](README.md#break-it-restart-postgres-mid-test) |
| `write-flood` | Do readers notice one client flooding writes? | `./scripts/experiment.sh write-flood` (and with `RATE_LIMIT_ENABLED=false`) | No limiter, 3,000 writes/s: readers' p99 1.4 s, 170,644 junk links. Limiter: p99 26 ms, 59 links | [Rate limiting](README.md#rate-limiting-one-client-floods-post-shorten) |
| `kill-app` | How many requests fail when an instance dies? | `./scripts/experiment.sh kill-app`, then `RATE=6000 ...` | 0 failed at 2,000, 5,000 or 6,000 req/s (nginx retried a few). At 6,000 the two survivors overloaded: p99 1.3 s | [Kill an instance](README.md#break-it-kill-one-app-instance) |

Still to come: shrinking the database pool below the thread count, and hot keys
([CHECKLIST.md](CHECKLIST.md)).

## Add an experiment

In [scripts/experiment.sh](scripts/experiment.sh): a line in `about` (the question), one
in `fault` (how to break it), one in `recover` (how to undo it, if possible), and the
name in `experiments`.
