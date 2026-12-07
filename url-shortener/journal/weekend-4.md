# Weekend 4: Scale the data (all local)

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
| Shard routers | [apps/ruby/lib/shard_router.rb](../apps/ruby/lib/shard_router.rb) | `ShardHash` (first 4 bytes of MD5), `ModuloRouter`, `HashRing` (points per shard at the hash of `name#n`); not used by the app yet |
| Shard moves | [scripts/shard_moves.rb](../scripts/shard_moves.rb) | Routes every code in Postgres to 3 shards, then 4: how even, and how many move |

## Numbers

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
- **Random links still get a row id from the table's sequence.** It's internal and
  never leaves the database; a sharded table would have one per shard, or use the
  code as its key.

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

## What broke, and what it taught

| Symptom | Cause | Lesson |
| --- | --- | --- |
| The scanner found 457 of 1,000 for `ranges`, where nearly all should hit | It counted distinct links found, and neighbouring samples guess the same codes | Count what you mean (each guess), and check the counter on a case you can work out: blocks of 10 must give 70%, and then it did |
| I guessed Snowflake codes would reach 11 characters in 2029 | A guess | Computed: May 2032. Compute it |
| The ring test said codes moved between every pair of shards | The test, not the ring: in `(to = x) unless to == y`, Ruby checks the condition first, while `to` is still nil | Make the tests fail on purpose too: with modulo swapped into the ring, the 5 ring tests failed, so they can catch it |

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

## Next: the rest of sharding

2. Three shard databases behind `DB_SHARDS=3`. Each shard's table has `code` as its
   primary key; codes are random; click counts live with their link, and the click
   worker keeps one "counted up to here" marker per shard, so each shard counts a
   click exactly once with no transaction across databases. A load test: one
   database against three.
3. Add a fourth shard while serving: new writes go to the new layout, reads try the
   new owner and then the old one, and a script copies the codes that move. Rows
   moved, time taken and errors under load, with modulo and with the ring.
4. The panel, `experiment.sh` and the other scripts learn shards; sharding and
   random codes become the default.
