# URL shortener

A Bitly-style link shortener, built to learn system design for interviews. It runs
on one laptop with Docker Compose: nginx (a web server, here the load balancer), Ruby
apps, Redis and Postgres. Each part
was load tested and broken on purpose. The numbers are in [Results](#results).

[CONTRACT.md](CONTRACT.md) fixes the app's API (application programming
interface), so other languages (TypeScript, Go, Rust) can take the Ruby app's place
later.

## Interview walkthrough

A 35-40 minute answer to "Design a URL shortener", in the order that interviewers
expect. Each part says what to tell the interviewer, with a number this lab
measured. Acronyms are spelled out at first use, and [Terms](#terms) lists them all.

### 1. Requirements (3 minutes)

The system must:

- Make a short link for a long URL (`POST /shorten`).
- Send a visitor from the short link to the long URL (`GET /{code}`).
- Count the clicks on each link (`GET /{code}/stats`).

It must also:

- Redirect fast: 99 of 100 redirects in less than 100 ms. This is the p99 (99th
  percentile) latency.
- Handle 100 reads for each write.
- Keep every link that it confirmed, and never give its code to another URL.
- Make codes that a stranger cannot find by counting from a known code.

Not in scope: user accounts, custom codes, and changes to a link.

These are the goals. Two of them need a caveat in your answer:

- **Confirmed links.** In one failover test, the standby (the copy that takes over
  from the primary database) was 5 s behind, and the failover lost links. Making each write wait for the standby kept them, but at a
  cost ([Failover](#failover)).
- **Guessing.** Random codes meet the goal: a stranger cannot count from one code to
  the next. But they do not make a link private. Anyone with the code can open it.
  At 6 billion links, 1 random guess in ~590 finds some link.

### 2. API (2 minutes)

The API has three requests:

| Request | Answer |
| --- | --- |
| `POST /shorten` with `{"url": "https://..."}` | `201 Created` with `{"code": "aUL5BH7", "short_url": ".../aUL5BH7"}`. `400` for a bad URL, `429` when one client sends too many |
| `GET /aUL5BH7` | `302 Found`, with the long URL in the `Location` header. `404` for an unknown code |
| `GET /aUL5BH7/stats` | `200 OK` with `{"clicks": 3, "last_click_at": "..."}` |

Why 302 (a temporary redirect) and not 301 (a permanent one): browsers keep a 301
forever. Then repeat clicks never get to the server, and nobody counts them. The
full rules are in [CONTRACT.md](CONTRACT.md).

### 3. Numbers (5 minutes)

- 100 million new links a month is about 40 writes per second.
- At 100 reads per write, that is about 4,000 reads per second. The peak is about 3
  times more.
- A link takes about 180 bytes. 5 years of links (6 billion) is about 1.1 TB
  (terabytes).

What the numbers tell you:

- Writes are few. One database can take them all.
- Reads are many. Put a cache in front of the database, and add app servers.
- Storage grows for years. Plan how to split it.

The estimate, next to what this lab measured: [Back-of-envelope numbers](#back-of-envelope-numbers).

### 4. High-level design (5 minutes)

Draw the [architecture diagram](#architecture) in the order that a request travels:

1. The client calls the load balancer, or the edge in front of it. The edge takes
   the place of a CDN (content delivery network): servers close to the users.
2. The load balancer sends each request to one of 3 app instances. The apps keep
   no state, so more instances give more capacity.
3. An app looks for the link in the Redis cache first, then in the database.
4. The links are split over 3 Postgres databases (shards) by their code.
5. Each redirect puts a click event in a queue. A worker counts the events in
   batches.

Measured: one app instance with 1 vCPU (virtual processor core) took about 3,300
reads per second. Three took about 6,000, not 9,900, because they share the
cores of one laptop ([scale out](#scale-out-3-ruby-instances-1-vcpu-each-no-cache)).

### 5. Deep dives (15 minutes)

The interviewer picks one or two topics. Each topic gives the choice, its cost, and
what this lab measured.

#### Short codes

The choice: 7 random characters from 62 (a-z, A-Z, 0-9). That gives 3.5 trillion
codes.

- A counter (link 1, 2, 3, written in base62: 62 symbols per place, not 10) gives
  shorter codes. But each write asks one database for the next number. And a
  stranger can walk from one code to the next, like house numbers on a street.
- A random code needs no counter. The chance that it is in use already is the share
  of codes in use: 0.17% at 6 billion links. Then the app tries another code.
- Measured: each method wrote a link in about 1 ms. A scanner guessed the codes next
  to known ones. It hit a link 1,000 times in 1,000 with counter codes, and 0 times
  with random codes ([code generation](#code-generation-four-ways-to-make-a-code)).
- The limit: random codes stop counting, not guessing. A code is not a password.

#### Cache

The choice: cache-aside with Redis. The app looks in Redis first. After a miss, it
reads Postgres and puts the answer in Redis.

- Analogy: a sticky note on your desk with the numbers that you call most. The phone
  book (Postgres) has all the others.
- Measured: at 5,000 requests per second, the cache took Postgres from 77% to 6% CPU
  (processor) ([cache-aside](#cache-aside-3-ruby-instances-cache-off-vs-on)). With
  Redis stopped, reads went to Postgres with 0 errors.
- The cost: a changed link stays old in Redis until its TTL (time to live) ends, or
  until the app deletes the key.
- What a cache gives depends on how reads spread. The same 3 MB (megabytes) gave
  8% hits with even reads, and 91% when 90% of reads went to 1% of the links
  ([hot keys](#hot-keys-90-of-reads-to-1-of-codes)).

#### Shards

The choice: each code belongs to one of 3 databases. A hash turns the code into a
number that looks random. A consistent-hash ring then maps that number to a
database.

- Analogy: a clock face with marks for each shard. A link goes to the first mark
  after its own place on the clock. A new shard adds marks, and takes only the
  links just before them.
- Measured: from 3 shards to 4, the ring moved 25% of the links. Modulo moved 75%.
  Modulo picks the shard from the remainder of the hash divided by the number of
  shards. When 3 becomes 4, most remainders change. The move ran under load in 6 s,
  with 0 errors
  ([adding a shard](#adding-a-fourth-shard-while-serving)).
- The cost: a question about all links, for example "the most clicked", must ask
  every shard.

#### Failover

The choice: a standby copies each change from the primary (replication). If the
primary dies, a watcher makes the standby the new primary.

- Analogy: a co-pilot who copies the pilot. Before the co-pilot takes control, the
  watcher takes the pilot's keys (fencing). Then two pilots never fly at once (split
  brain).
- Measured: the watcher noticed a killed primary after 3 missed checks, 1 s apart.
  Writes were down for 2.4-3.1 s. While the standby kept up, 0 of 34,072 confirmed
  writes were lost ([failover](#failover-either-node-can-be-the-primary)).
- The cost of async (asynchronous) replication: the primary does not wait for the
  standby. When the standby was 5 s behind, a failover lost those 5 s of writes. It
  also gave 1,052-1,056 of their codes to new links.
- Sync (synchronous) replication lost nothing. But after the failover no standby was
  left, so each write waited for one: writes were down for 21-26 s
  ([confirmed writes](#confirmed-writes-a-failover-loses)).
- In this lab, only the one-database setup has a standby. The shards do not have
  one yet.

#### Clicks

The choice: a redirect never waits for a database write. It adds one event to a
Redis Stream (a queue), and a worker counts the events in batches.

- Analogy: a shop that counts its till once an hour, not after each coin.
- Measured: the batches formed only when the worker waited 0.5 s after a part-full
  batch. Then about 90,000 clicks took 116 database commits, not 52,230
  ([click tracking](#click-tracking-a-queue-a-worker-and-batches-that-dont-form-by-themselves)).
- A worker that crashed between its commit and its acknowledgment counted 0 clicks
  twice. It saves the last event that it counted in the same transaction as the
  counts ([click pipeline](#break-it-the-click-pipeline)).

#### Abuse

The choice: a token bucket for each client IP (Internet Protocol) address. Each
write takes a token, and the tokens refill at a fixed rate. An empty bucket gives
`429 Too Many Requests`.

- Measured: a flood of 3,000 writes per second stored 59 links, not 170,644. The p99
  of other users' reads went from 1.4 s to 26 ms
  ([rate limiting](#rate-limiting-one-client-floods-post-shorten)).
- The edge refused the same flood before it got to the apps: 650 of 180,000 writes
  got through ([the edge](#the-edge-a-second-nginx-in-place-of-a-cdn)).

### 6. What can go wrong (5 minutes)

Failures that this lab caused on purpose, and the lesson from each one:

| What broke | The lesson |
| --- | --- |
| Redis stopped, and every read failed (p99 3 s) | A cache must be optional. On a cache error, read the database. After the fix: 0 errors |
| Redis became slow, not down, and reads stopped | Keep timeouts short (50 ms, not 0.5 s). A circuit breaker, like a fuse, then stops calls to the slow part for a time |
| Postgres restarted, and writes failed until the apps restarted | Connect again after a lost connection. After the fix: 3 writes failed |
| A primary that hung stopped the reads too | Its open connections held every app thread. Short timeouts, or separate pools for reads and writes, keep one slow part from stopping the rest (not built yet) |
| After a failover, old codes went to new links | The standby's counter was behind too. Random codes prevent it |
| Sync replication stopped all writes | With one standby, the loss of either node stops every write. Wait for any 1 of 2 standbys instead (not built yet) |
| A crash counted a batch of clicks twice | Save the progress in the same transaction as the counts |

### 7. At 100 times the traffic (5 minutes)

At 100 times the traffic: 10 billion new links a month, 4,000 writes and 400,000
reads per second (1.2 million at peak), and 108 TB of links in 5 years.

| Part | Today | At 100 times | Why |
| --- | --- | --- | --- |
| Edge | Does not cache redirects, because a cached redirect hides its click | A real CDN caches hot redirects. The clicks come from its logs | It answered 89.5% of hot traffic. The peak then needs ~60 app instances, not ~600 |
| Load balancer | One nginx | Many, behind DNS (Domain Name System) or anycast (one address that many servers share) | nginx used ~0.1 ms of CPU per request: 1.2 million requests per second need ~120 cores |
| Cache | One Redis, 256 MB | A Redis cluster, and a small cache inside each app for the hottest links | One month of links is 1.8 TB. One viral link sends all its reads to one Redis node |
| Codes | 7 random characters | 8 characters | 600 billion links fill 17% of the 7-character codes: 1 guess in 6 finds a link. With 8 characters: 1 in 360 |
| Shards | 3, with no standby | About 60 shards of ~2 TB, each with a standby | At 200 MB/s, a copy of 2 TB takes ~3 hours. A new shard moves ~1.7 TB, so the click counting cannot pause for the move |
| Failover | One watcher on one machine | An agent on each node, and a consensus store (etcd), as Patroni does | With ~120 database nodes, a failure is routine, not rare. Several watchers vote, like a jury, so one wrong watcher cannot kill a healthy primary |
| Clicks | One Redis Stream, one worker | Kafka, split by shard, with a group of workers | 1.2 million events per second at peak. Full events (~200 B) are 7 TB a day: a log on disk, not memory |

How the counts come out:

| Count | The sum | The assumption |
| --- | --- | --- |
| ~600 app instances with no CDN | 1.2 million reads/s ÷ 2,000 per instance = 600 | One app took ~2,000 reads/s when 3 shared this laptop |
| ~60 app instances with a CDN | The CDN answers 89.5%, so 10.5% gets through: 126,000 ÷ 2,000 = 63 | The CDN answers as much as the lab's edge did with hot traffic |
| ~120 nginx cores | 1.2 million requests/s × 0.1 ms of CPU = 120 CPU-seconds each second | nginx's CPU per request here holds on a server |
| ~60 shards | 108 TB ÷ 2 TB per shard = 54, plus room to grow | 2 TB is a choice: at 200 MB/s, a copy takes ~3 hours |
| ~120 database nodes | 60 shards × 2 (a primary and a standby) | One standby for each shard |

These are starting points, not orders. Server cores are often faster than one laptop
core shared by 3 apps. Measure one instance on the real hardware, then do the
sums again.

What to say:

- **Do the cheapest thing first: stop requests early.** A CDN answers most redirects
  near the user, so they never get to the servers.
- **Shard because of the time to copy, not the writes.** The peak at 100 times is
  12,000 writes per second. One Postgres here took 65,000 inserts per second on 32
  connections, 5 times that peak. On one connection it took 9,300, less than the
  peak. And this laptop's disk flushes in 0.07 ms, but a server disk is slower.
- **With many machines, failures are normal.** Failover must be automatic, and the
  decision must not depend on one machine.

## Terms

| Term | Meaning |
| --- | --- |
| AOF | Append-only file. Redis writes each change to a file (here, once a second), so a restart keeps the data |
| API | Application programming interface: the requests that a service accepts, and its answers |
| async, sync replication | Asynchronous: the primary confirms a write before the standby has it. Synchronous: the primary waits for the standby first |
| base62 | A number written with 62 characters (0-9, a-z, A-Z), so that it is short in a URL |
| cache-aside | The app reads the cache first, and fills it from the database after a miss |
| CDN | Content delivery network: servers near the users that answer for the main servers |
| circuit breaker | After repeated errors, the app stops calls to a part for a time, then tries again. Like a fuse |
| consistent hashing, hash ring | A way to place keys on shards, so that a new shard moves only its share of the keys |
| CPU, vCPU | Central processing unit: a processor. A vCPU (virtual CPU) is one processor core for a container or a virtual machine |
| DNS, anycast | Domain Name System: turns a name into server addresses. Anycast gives many servers one address, and the network picks the nearest |
| etcd, Patroni, consensus | etcd is a consensus store: several servers agree on each value by a vote. Patroni uses it to manage Postgres failover |
| exporter | A small program that reads a service's numbers (Postgres, Redis) and serves them to Prometheus |
| failover, switchover | The standby becomes the primary: after a failure (failover), or on purpose, with nothing lost (switchover) |
| fencing | Stopping the old primary for certain before a new primary takes writes |
| hash, MD5 | A function that turns a key into a number that looks random. MD5 (message digest 5) is one such function |
| histogram, buckets | A metric that counts requests by time range (its buckets), so that Prometheus can work out p99 |
| HTTP, HTTPS, TLS | Hypertext Transfer Protocol: how the web sends requests. HTTPS is HTTP over TLS (Transport Layer Security), which encrypts it |
| IP address | Internet Protocol address: the network address of a client |
| jitter | A small random change to a time, so that many cache keys do not expire at the same moment |
| k6, nginx, Prometheus, Grafana | The load-testing tool, the web server (load balancer and edge), the metrics store, and its dashboards |
| Kafka | A log of events on disk, split into partitions. Workers read the events in order, at their own speed |
| libpq | The Postgres client library. It can pick the right node from a list of nodes |
| LRU | Least recently used: when the cache is full, Redis removes the keys that were used longest ago |
| Lua | A small scripting language. Redis runs a Lua script as one step, so no other request gets in between |
| MB, GB, TB | Megabyte, gigabyte, terabyte: about a million, a billion, a trillion bytes |
| noeviction | A Redis setting: when memory is full, refuse new writes and delete nothing |
| OOM | Out of memory |
| p50, p99 | Percentiles of latency: 50% (or 99%) of requests finished faster than this |
| `pg_is_in_recovery()`, `pg_promote()`, `pg_rewind` | Postgres failover tools. The first is true on a standby. The second makes a standby the primary. The third removes an old primary's extra changes, so that it can follow the new primary |
| pgbench, `pg_test_fsync` | Postgres test tools. pgbench sends one query many times and counts them. `pg_test_fsync` measures a disk flush |
| primary, standby, replica | The primary takes the writes. A standby copies its changes and can take over. A read replica is a standby that also answers reads |
| Redis Stream, `XADD`, consumer group | A queue in Redis. `XADD` adds an event. `XREADGROUP` reads events for a consumer group: a group of workers that share the events. `XACKDEL` marks them done and deletes them |
| req/s | Requests per second |
| scrape | Prometheus fetches each service's numbers on a timer, here every 5 s |
| shard | One of several databases that each hold part of the data |
| split brain | Two primaries take writes at the same time, and their data cannot be joined again |
| `target_session_attrs` | A connection setting. `read-write` connects only to the primary. `prefer-standby` tries the standby first |
| token bucket | A rate limit: a bucket of tokens that refills at a fixed rate. Each request takes one token |
| TTL | Time to live: how long a cached answer stays before it expires |
| upsert | Add a row, or change it if it exists already |
| WAL | Write-ahead log: Postgres writes each change here first. Replication sends the WAL to the standby |
| X-Forwarded-For | An HTTP header in which a proxy passes on the client's IP address |

## Architecture

The default setup, in the order that a request travels. Solid arrows carry
requests. Dotted arrows carry metrics.

```mermaid
flowchart TB
  client(["Client: a browser or k6"])
  edge["Edge: nginx in place of a CDN<br/>limits writes per client.<br/>Caches redirects only if<br/>EDGE_CACHE_SECONDS > 0"]
  lb["Load balancer: nginx<br/>tries another app after<br/>an error or a timeout"]
  apps["App instances: Ruby × 3<br/>1 vCPU each, no state"]
  cache[("Redis: cache<br/>links read lately, 256 MB")]
  shards[("Postgres × 3 shards<br/>each has the links for some codes")]
  queue[["Redis: queue<br/>one event per click"]]
  worker["Click worker<br/>counts clicks in batches"]
  metrics["Prometheus + Grafana<br/>metrics and dashboards"]

  client -- "through the edge" --> edge
  edge -- "what it does not answer" --> lb
  client -- "or direct" --> lb
  lb --> apps
  apps -- "1: look up the code" --> cache
  apps -- "2: after a miss, and for each write" --> shards
  apps -- "3: one event per redirect" --> queue
  worker -- "reads the events" --> queue
  worker -- "adds the counts" --> shards
  metrics -. "scrapes" .-> apps
```

The two diagrams that follow add the file names and the scripts.

### The shards in detail

A hash ring picks each code's shard. A fourth shard can join while the lab serves
traffic ([adding a shard](#adding-a-fourth-shard-while-serving)).

```mermaid
flowchart LR
  apps["App instances"]
  ring["Hash ring<br/>MD5 of the code picks a shard"]
  s0[("shard-0")]
  s1[("shard-1")]
  s2[("shard-2")]
  s3[("shard-3")]
  layout[/"runtime/shard-layout<br/>the shards in use"/]

  apps --> ring
  ring --> s0
  ring --> s1
  ring --> s2
  ring -. "after scripts/add-shard.sh" .-> s3
  apps -. "read it every second" .-> layout
```

`DB_SHARDS=3` is the default. The shards have no standby yet.

### Failover in detail (one database)

With `DB_SHARDS=0`, the links are on one database with a standby. Either node can be
the primary. The leader record says which one it is.

```mermaid
flowchart LR
  apps["App instances"]
  db[("db<br/>the primary")]
  replica[("db-replica<br/>the standby,<br/>answers reads")]
  watcher["scripts/watcher.sh"]
  record[/"runtime/primary<br/>the leader record"/]

  apps -- "writes" --> db
  apps -- "cache misses:<br/>the standby first" --> replica
  db -- "WAL, streamed (async)" --> replica
  watcher -- "checks every second.<br/>After 3 misses: docker kill" --> db
  watcher -- "promotes" --> replica
  watcher -- "names the new primary" --> record
  record -. "read by each node's<br/>start script" .-> db
  record -.-> replica
```

After a failover, the roles swap: `db-replica` is the primary, and `db` becomes its
standby when it starts again. The [failover flow](#request-flows) shows the steps
in order.

### Request flows

Shortening a URL (the default: random codes, 3 shards):

```mermaid
sequenceDiagram
  participant C as Client
  participant A as App
  participant R as Redis (cache)
  participant S as The code's shard
  C->>A: POST /shorten {"url": "https://..."}
  A->>A: validate: JSON, http(s), ≤ 2048 chars
  A->>R: token bucket for the client's IP (one Lua call)
  R-->>A: allowed (or 429 with Retry-After)
  A->>A: code = 7 random base62 characters, e.g. "aUL5BH7"
  A->>A: shard = the ring's owner of MD5(code) → shard-1
  A->>S: INSERT (code, long_url) ON CONFLICT (code) DO NOTHING RETURNING code
  alt the code was taken (rare: links stored / 62^7)
    S-->>A: no row: a new code, up to 5 tries
  end
  S-->>A: "aUL5BH7"
  A-->>C: 201 {"code": "aUL5BH7", "short_url": ".../aUL5BH7"}
```

On one database (`DB_SHARDS=0`), the code comes from a counter by default
(`CODE_STRATEGY=sequence`).

Following a short link (cache-aside, with the rules in [CONTRACT.md](CONTRACT.md#caching)):

```mermaid
sequenceDiagram
  participant C as Client
  participant A as App
  participant R as Redis (cache)
  participant Q as Redis (queue)
  participant S as The code's shard
  C->>A: GET /aUL5BH7
  A->>A: not base62? → 404 with no DB call
  A->>R: GET url:aUL5BH7
  alt cache hit
    R-->>A: long_url (or "" = cached not-found → 404)
  else cache miss
    A->>S: SELECT long_url WHERE code = $1 AND not expired
    S-->>A: long_url (or nothing → 404)
    A->>R: SET url:aUL5BH7 long_url EX ttl (unknown code: "" for 30 s)
  end
  A->>Q: XADD clicks * code aUL5BH7 (full or down: drop the click)
  A-->>C: 302 Location: long_url
  Note over Q,S: later, the click worker counts the event into the code's shard
```

On one database, a miss asks the standby first. If the standby does not have the
link yet, the app asks the primary.

The primary dies (`DB_SHARDS=0`, [details](#an-unplanned-failover-the-watcher)):

```mermaid
sequenceDiagram
  participant W as watcher.sh
  participant P as db (primary)
  participant S as db-replica (standby)
  participant F as runtime/primary
  participant A as Apps
  loop every second
    W->>P: SELECT pg_is_in_recovery() within 1 s (a primary says false)
  end
  Note over P: dies
  W->>P: 3 checks in a row get no answer (~2-3 s)
  W->>S: do you answer, and how much WAL do you have?
  W->>P: docker kill (the fence: it can't come back as a primary)
  W->>F: db-replica
  W->>S: pg_promote(false), then pg_is_in_recovery() until false
  A->>S: next connect: target_session_attrs=read-write finds it
  Note over P,S: when db starts again, its start script reads the record,<br/>runs pg_rewind, and follows db-replica as its standby
```

The Postgres names in this diagram:

- `pg_is_in_recovery()` is true on a standby and false on a primary.
- `pg_promote()` makes a standby the primary.
- `target_session_attrs=read-write` connects only to a node that takes writes.
- `pg_rewind` removes the old primary's last changes, so it can follow the new one.

## Back-of-envelope numbers

The interview estimate, next to what this lab measured. The lab runs on one laptop,
so its numbers check the estimate. They do not give capacity.

Assumptions:

- 100 million new links a month, and 100 reads per write.
- 5 years of links: 6 billion.
- A peak 3 times the average.
- URLs of about 100 bytes.

| | Estimate | Measured | So |
| --- | --- | --- | --- |
| Writes | 40/s, 120/s at peak | One Postgres: 9,300 inserts/s on one connection, 65,000 on 32 (its disk flushes in 0.07 ms) | One primary takes all the writes |
| Reads | 4,000/s, 12,000/s at peak | One app (1 vCPU): ~3,300 reads/s alone, ~2,000 when 3 share the laptop | 6 app instances at peak, plus 1 spare |
| A link on disk | 500 B | 147 B on a shard: a 67 B URL plus ~80 B of row and index | ~180 B with 100 B URLs |
| Storage | 50 GB a month, 3 TB in 5 years | 18 GB a month, 1.1 TB in 5 years (twice that with a standby) | One Postgres can hold it. A copy of it takes hours |
| Codes | 62^7 = 3.5 trillion. 6 billion links use 0.17% | The chance that a new code is in use already equals the share in use | 1 write in ~590 tries a second code. 1 guess in ~590 finds a link |
| Cache | One month of links: 100M × ~180 B = 18 GB | 177 B per cached link | One Redis server holds a month of links |
| Bandwidth | 4,000 × 0.5 KB = 2 MB/s | A redirect: 349 B of headers, no body | 1.4 MB/s, 4.2 MB/s at peak: small |
| Clicks | 4,000 events/s | 14 B per event in the queue (only the code). ~776 events per batch | ~5 batches/s. Full events (~200 B: time, referrer, browser) need a log on disk, such as Kafka |

What the measurements changed:

- The app's CPU limits the reads, not Postgres. More reads need more app instances
  first.
- A link takes a third of the estimate. Shard because of the time to copy a
  database, not its size: at 200 MB/s, 1.1 TB takes about 1.5 hours.
- The share of codes in use is also the chance that a stranger guesses a link.
- The size of a cache depends on how the reads spread. The same 3 MB gave 8% or 91%
  hits.

How: `pg_total_relation_size` divided by the rows, Redis `used_memory` and
`MEMORY USAGE`, a scratch stream of 100,000 events, `curl -D -`, and
[scripts/insert-ceiling.sh](scripts/insert-ceiling.sh) for the inserts.

## Layout

```
url-shortener/
  CHECKLIST.md         progress, weekend by weekend
  journal/             one write-up per weekend: what was built, decided and broken
  CONTRACT.md          the API every implementation must match
  docker-compose.yml   shared Postgres + Redis, plus one service per app
  db/init/             schema and replication setup, applied the first time the database starts
  db/node/start.sh     starts db or db-replica as the primary or its standby (runtime/primary); the fence
  db/shards/           each shard's schema: links keyed by code, their click counts (DB_SHARDS)
  runtime/shard-layout the shard layout every app follows, read each second (SHARD_LAYOUT_FILE; git-ignored)
  runtime/primary      the leader record: which of db and db-replica is the primary (git-ignored)
  apps/                one folder per language, added step by step
    ruby/              Sinatra + Puma, 3 instances behind nginx (RUBY_REPLICAS)
    ruby/bin/click_worker  counts clicks from the queue into Postgres, in batches
  nginx/nginx.conf     load balancer config: upstream pool, keepalive, timing log
  edge/default.conf    the edge (in place of a CDN): cache, client IPs, TLS, write limit; runs on nginx/nginx.conf
  edge/rate-limit/     the edge's write limit, on or off (RATE_LIMIT_ENABLED picks the file)
  monitoring/          Prometheus scrape config, Grafana datasource and dashboard
  scripts/smoke.sh     checks any running app against CONTRACT.md
  scripts/seed.sh      bulk-loads links into db, copies them to the shards, writes load/codes.json (git-ignored)
  scripts/ceiling.sh   runs the load test at rising rates, one table row per step
  scripts/cpu-per-request.sh  CPU each container spends per request at a fixed rate
  scripts/click-batching.sh   how well the click worker batches: commits, rows, CPU
  scripts/edge-cache.sh   what the edge cache saves the apps, and the clicks it hides
  scripts/edge-purge.sh   removes codes from the edge cache (a takedown)
  scripts/client-ip.sh    which client IP the apps see, direct and through the edge
  scripts/edge-tls.sh     what a TLS handshake costs, with and without keep-alive
  scripts/tls_timing.rb   one request at a time to the edge, timed step by step (edge-tls.sh)
  scripts/experiment.sh  break-it experiments, one command each (EXPERIMENTS.md)
  scripts/code-generation.sh  compares the ways to make codes (CODE_STRATEGY)
  scripts/code_report.rb      what one strategy made: lengths, a scanner's hits (code-generation.sh)
  scripts/code_collisions.rb  random codes filling their space: tries per code against the math
  scripts/shard_moves.rb  from 3 shards to 4: the codes that move, modulo against a consistent-hash ring
  scripts/shard_backfill.rb  copies the links and click counts on db to the shards (before DB_SHARDS=3)
  scripts/sharding.sh  one database against three shards, under reads and writes
  scripts/shard_move.rb  moves links to a new shard layout: copy, clean, check
  scripts/switchover.sh  a planned switchover: the standby becomes the primary, no write lost
  scripts/watcher.sh     watches the primary; fences it and promotes the standby after 3 missed checks
  scripts/failover.sh    the primary changes under load (switchover, kill, pause): what clients see,
                         and which confirmed writes the new primary has (LAG, SYNC)
  scripts/add-shard.sh  adds a fourth shard under load, ring against modulo
  scripts/insert-ceiling.sh  single-row inserts per second on one Postgres (pgbench), and its disk's flush
  scripts/timeline.py  what users saw and what happened inside, in 5 s rows
  load/load.js         k6 load test: 100 reads per write at a fixed arrival rate
  load/abuse.js        k6 abuse test: normal reads plus one client flooding POST /shorten
  load/tls.js          k6 reads through the edge, HTTP or HTTPS, with or without keep-alive
  load/writes.js       k6 writes only, at a fixed rate (code-generation.sh; CONFIRMED=1 logs each 201 for failover.sh)
  load/warm.js         reads every code once, so experiments start from a warm cache
  EXPERIMENTS.md       every experiment: its question, how to rerun it, what we found
  panel/               the control panel: the architecture as a diagram you can click
```

## Run the shared infrastructure

```sh
docker compose up -d
docker compose ps -a                                     # each service with a health check: (healthy); edge-cert: Exited (0)
docker compose exec db psql -U app -d shortener -c '\d urls'
```

| Port | What | Use it for |
| --- | --- | --- |
| 8080 | nginx (origin) | Everything: the main entry point, and what `short_url` points at |
| 8081 | Edge (nginx, in place of a CDN) | The same API through the edge; `X-Cache` says whether the edge answered |
| 8443 | Edge over HTTPS | The same, over TLS. Self-signed: `curl -k`, `./scripts/smoke.sh https://localhost:8443` |
| 15432 | Postgres `db`: the primary, unless `runtime/primary` names `db-replica` | `psql`, or a GUI client |
| 15433 | Postgres `db-replica`: the standby (read replica) | Read-only queries; writes are refused |
| 15440-15443 | Postgres shards 0-3 | Used only with `DB_SHARDS`: 0-2 hold the links with `DB_SHARDS=3`; shard-3 is the one `add-shard.sh` adds |
| 16379 | Redis: cache | `redis-cli -p 16379` |
| 16380 | Redis: queue (clicks) | `redis-cli -p 16380 XLEN clicks` |
| 3000 | Grafana | The "URL shortener" dashboard opens as the home page, no login |
| 9090 | Prometheus | Raw metrics queries; Status → Targets shows what's being scraped |
| 8090 | Control panel | Only while `python3 panel/server.py` runs: click a box to break it |

The odd host ports for Postgres and Redis avoid clashing with anything already
running on your Mac.

### Local security defaults

All published ports bind to `127.0.0.1`, so you can use the lab from your own machine.
Containers communicate with each other through Docker's internal network. The Ruby
app runs as an unprivileged user (user and group ID 10001, not root). Its container
has:

- A read-only filesystem, with 64 MB of writable temporary storage at `/tmp`.
- No Linux capabilities.
- No setuid executables (programs that run as their owner, such as root).

Code and gems remain owned by root. Health checks and the seed script run as the same unprivileged user.

This is a local learning setup with disposable data: `app:app` is an example database
credential, and Grafana allows anonymous admin access on localhost. Before exposing
the lab remotely, configure authentication, secrets, TLS and abuse controls for that
deployment.

Check an implementation against the contract with `./scripts/smoke.sh`
(through nginx on localhost:8080). Watch traffic,
including which instance served each request, with `docker compose logs -f lb`.

To wipe the database and re-apply the schema: `docker compose down -v`, then `up -d` again.

## Seed data

```sh
./scripts/seed.sh            # 100,000 links; ./scripts/seed.sh 1000000 for a million
```

This loads links straight into Postgres with `COPY` (100k rows in about 0.35s on
an M-series Mac), not through `POST /shorten`, and writes their codes to
`load/codes.json` for the load test to pick from. It runs inside the Ruby container
so it uses the same base62 encoder as the app.

## Control panel

Before you start it: k6 installed, the stack up, and the links seeded (the three
steps in [EXPERIMENTS.md](EXPERIMENTS.md#before-the-first-run)).

```sh
python3 panel/server.py      # from url-shortener/; then open http://localhost:8090; Ctrl-C to stop
# From the repo root: python3 problems/url-shortener/panel/server.py
```

The panel draws the architecture, with what users see updating every second.

A first tour, about 3 minutes. It shows what happens when the cache dies:

1. Open http://localhost:8090 and click **Warm cache**. Every code is then in Redis.
2. Set **Reads per second** to 2000 and click **Start load**.
3. Under **Last 3 minutes**, find three charts: errors, cache hit rate, and Postgres
   transactions/s.
4. Click the **Redis** box, then **Stop Redis**.
5. Watch for 30 s. Errors stay at 0, and the hit rate falls to 0. The shards'
   transactions jump, because they now answer every read.
6. Click **Redis** again, then **Start Redis**. Redis comes back empty, so the hit
   rate climbs slowly.
7. Click **Stop load**. Then press Ctrl-C in the terminal. The panel puts normal
   settings and every service back.

The same fault on the Grafana dashboard: [Read the dashboard](EXPERIMENTS.md#read-the-dashboard).

What else the panel does:

- Click any box to break it: stop a shard, or kill an app instance.
- The **Design** switches change the setup: cache off, a smaller DB pool, a 3 MB
  cache. **Which codes** sends 90% of reads to 1% of the codes.
- **Links on** switches between 3 shards (the default) and one database with its
  standby. During `./scripts/add-shard.sh`, the diagram shows shard-3 too.
- **Codes** switches `CODE_STRATEGY`. Shards take only random codes, so the others
  need one database. There, click the Postgres primary for its newest codes and
  **Scan for links** ([code generation](#code-generation-four-ways-to-make-a-code)).
- The two Postgres boxes follow the leader record: the top one is the primary.
  Click it to kill it, switch over, or start the watcher, which then fails over by
  itself ([failover in the panel](#failover-in-the-experiments-the-panel-and-the-dashboard)).
- Redis turns amber when it is up but refuses writes (out of memory).
- Every action is marked on the Grafana dashboard.

It's a small local server (Python standard library only) that runs a fixed list of
Docker commands. It listens on 127.0.0.1 only, and it refuses requests from other
web pages: every action needs a custom header, and the `Host` header must be its own.

The panel is for exploring. For numbers you can compare, use
[scripts/experiment.sh](scripts/experiment.sh) ([EXPERIMENTS.md](EXPERIMENTS.md)): it
runs the same faults on a schedule, from the same warm start every time.

## Results

All runs: Apple M3 Pro (12 cores), Docker Desktop with 12 CPUs and 8 GB, k6 on the
same Mac through nginx on :8080. Mix: 100 reads per write. Pass = read p99 under
100 ms, write p99 under 200 ms, errors under 1%. Numbers compare one setup with
another; they aren't absolute capacity.

Each result starts with a short summary: its question, setup, result and lesson.
The details are folded below it.

Current load tests also require every response-status check to pass. Run
`./scripts/smoke.sh http://localhost:8080` first for the API contract checks.

Every experiment below can be rerun with one command, on today's code or on the code
from before a fix: see [EXPERIMENTS.md](EXPERIMENTS.md).

Run it yourself: `k6 run -e RATE=1000 load/load.js`, or `./scripts/ceiling.sh` for the stepped table.
k6 sends every request from one IP, so turn the rate limiter off first
(`RATE_LIMIT_ENABLED=false docker compose up -d --wait ruby`, then wait ~6 s for nginx to
find the new instances); `ceiling.sh` refuses to start while it's on.

### Baseline: 1 Ruby instance (1 vCPU), no cache

- **Question:** How many reads per second can one app instance serve?
- **Setup:** 1 Ruby instance with 1 vCPU, no cache, reads from 1,000 to 4,000 per second.
- **Result:** About 3,300 reads/s. At 3,500, p99 was 111 ms (a fail). Postgres never passed 24% CPU.
- **Lesson:** The app's single core is the limit. Past the ceiling, nothing errors: requests queue, and latency explodes.

<details>
<summary>The details: tables, method, and what went wrong</summary>

| Reads/s asked | Achieved req/s | p50 ms | p95 ms | p99 ms | Errors | Ruby CPU | Postgres CPU | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 | 1,010 | 0.6 | 0.8 | 1.5 | 0% | 31% | 7% | Pass |
| 2,000 | 2,020 | 0.5 | 0.7 | 2.6 | 0% | 45% | 9% | Pass |
| 3,000 | 3,030 | 0.5 | 5.7 | 26.8 | 0% | 82% | 18% | Pass |
| 3,250 | 3,283 | 0.6 | 16.0 | 44.9 | 0% | 90% | 18% | Pass |
| 3,500 | 3,531 | 1.2 | 53.0 | 111.2 | 0% | 99% | 21% | Fail |
| 4,000 | 3,840 | 353.2 | 624.4 | 867.2 | 0% | 100% | 24% | Fail |

**Ceiling: about 3,300 reads/s.** The Ruby app's single core is the bottleneck;
Postgres never passes 24% CPU. Past the ceiling, nothing errors: requests queue,
so latency explodes (p50 goes from 0.6 ms to 353 ms) and k6 drops 3,301 requests it
couldn't start on time.

</details>

### Scale out: 3 Ruby instances (1 vCPU each), no cache

- **Question:** Do 3 app instances serve 3 times the reads?
- **Setup:** 3 Ruby instances with 1 vCPU each, no cache, reads from 3,000 to 8,000 per second.
- **Result:** About 6,000 reads/s: 1.8 times one instance, not 3 times.
- **Lesson:** The instances share the laptop's cores, so each request costs more CPU. nginx first needed `worker_connections` raised from 1024 to 8,192.

<details>
<summary>The details: tables, method, and what went wrong</summary>

| Reads/s asked | Achieved req/s | p50 ms | p95 ms | p99 ms | Errors | Ruby CPU (each) | Postgres CPU | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3,000 | 3,030 | 0.7 | 1.7 | 9.7 | 0% | 42% | 21% | Pass |
| 4,000 | 4,040 | 0.7 | 1.8 | 6.4 | 0% | 53% | 27% | Pass |
| 5,000 | 5,050 | 0.9 | 5.6 | 30.0 | 0% | 83% | 56% | Pass |
| 6,000 | 6,058 | 1.9 | 49.2 | 92.8 | 0% | 95% | 59% | Pass |
| 8,000 | 6,399 | 1,108.1 | 1,539.6 | 1,655.6 | 0% | 104% | 77% | Fail |

**Ceiling: about 6,000 reads/s, 1.8x the single instance, not 3x.** All three
instances reach 100% CPU, and each request costs about twice the CPU it did with
one instance (2,000 req/s per instance: 45% alone, ~95% here). Measured cause: the
apps compete with everything else on this Mac for its cores; connection churn isn't
it ([Why 3 instances gave 1.8x](#why-3-instances-gave-18x-not-3x)). Postgres is now
at 59–77% CPU, so it's next in line.

What broke on the way:

- **nginx ran out of connections.** With the default `worker_connections 1024`, the
  first run collapsed above 6,000 req/s: 46.9% errors at 8,000, and only 1,500 req/s
  achieved at 10,000, less than one instance. nginx logged ~48,000
  `worker_connections are not enough` alerts and returned 1,228 500s without reaching
  the app. Slow responses made k6 open more connections, which made things slower.
  Raised to 8,192 in [nginx/nginx.conf](nginx/nginx.conf); the table above is after the fix.
- **Above ~8,000 req/s the test rig fails, not the system.** k6 gets
  `connect: connection refused` before requests reach Docker: macOS queues at most 128
  pending connections per listening socket (`kern.ipc.somaxconn`), and Docker
  Desktop's port forwarder overflows it. Running k6 inside the Docker network
  would avoid it, but no result here comes near 8,000 req/s, and k6 in the same VM
  would compete with the apps for CPU ([Why 3 instances gave 1.8x](#why-3-instances-gave-18x-not-3x)).
  Deferred until an implementation is fast enough to need it.

</details>

### Why 3 instances gave 1.8x, not 3x

- **Question:** Why did each request cost about twice the CPU with 3 instances?
- **Setup:** Fixed rates for 60 s, CPU per request from `scripts/cpu-per-request.sh`, with and without busy loops on other cores.
- **Result:** 4 busy loops took Ruby from 273 to 366 µs per request. `keepalive 256`, which ended the connection churn, changed nothing: 471 µs against 456-466.
- **Lesson:** The cause is competition for the Mac's cores, not connection churn. In the cloud this is a noisy neighbour. The ceilings here compare setups. They do not give capacity.

<details>
<summary>The details: tables, method, and what went wrong</summary>

With three instances each request cost about twice the CPU. Two suspects: nginx
opening and closing connections to the apps (churn), or the apps competing with
everything else for the Mac's cores. Each run below sends a fixed rate for 60 s and
measures 30 s of it with [scripts/cpu-per-request.sh](scripts/cpu-per-request.sh):
each container's CPU time divided by the requests nginx logged. Cache, replica and
rate limiter off, as above. Busy loops are `while :; do :; done` in a container of
their own: CPU load that touches nothing a request uses.

| Run | Instances | Req/s | Busy loops | Ruby CPU per request | nginx | Postgres | Docker VM busy (of 12 cores) | Connections closed per s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A | 1 | 2,000 | 0 | 273 µs | 63 µs | 57 µs | 1.5 | ~1 |
| C | 3 | 2,000 | 0 | 299 µs | 59 µs | 58 µs | 1.7 | ~7 |
| B | 3 | 6,000 | 0 | 456 µs (rerun: 466) | 104 µs | 101 µs | 5.7 | ~43 (rerun: ~91) |
| E: B with `keepalive 256` | 3 | 6,000 | 0 | 471 µs | 100 µs | 109 µs | 5.9 | 0 |
| D | 1 | 2,000 | 4 | 366 µs (rerun: 375) | 103 µs | 84 µs | 6.3 | 0 |
| D, 8 loops | 1 | 1,450 of 2,000 asked | 8 | 605 µs | 124 µs | 180 µs | 9.9 | 0 |
| A, repeated last | 1 | 2,000 | 0 | 273 µs | 54 µs | 57 µs | 1.6 | – |

Connections closed per s: those in TIME_WAIT on either side, over the last ~60 s.

- **Not the number of instances.** The same 2,000 req/s split over three instances
  (C) costs 10% more per request than on one (A).
- **Not connection churn.** At 6,000 req/s nginx closed 43–91 connections a second,
  so under 2% of requests opened a new one. `keepalive 256` (E) removed all of it
  and CPU per request didn't drop: 471 µs against 456 and 466. p99 at 6,000 varied
  from 105 to 240 ms between identical runs, so it can't separate them either.
  `keepalive` stays at 32.
- **Competition for CPU.** Busy loops that never touch a request made every request
  cost more: Ruby 273 → 366 → 605 µs with 0, 4 and 8 loops, nginx 63 → 103 → 124 µs.
  With 4 loops the VM was as busy as in B, and nginx cost what it did in B. With 8,
  one instance couldn't keep up with 2,000 req/s at all. The repeat of A at the end
  matched the first run, so the Mac didn't drift.
- **Likely mechanism, not measured.** Docker Desktop's 12 CPUs are threads that macOS
  runs on this M3 Pro's 6 performance and 6 efficiency cores. The busier the Mac, the
  more work lands on the slower cores, and every process shares the caches and memory
  bandwidth, so the same request takes more CPU time. Seeing which core ran what
  needs `powermetrics`, which needs root.
- **Not separated:** B still costs more than D (456–466 vs. 366–375 µs) at about the
  same VM load. In B each instance ran at ~93% of its core, and real neighbours
  (nginx, Postgres, Docker's networking) use caches and memory where a busy loop
  doesn't.

**So what:** three instances give three times the throughput only when each has
hardware of its own. Here they share one machine with the load generator, the load
balancer and the database, so each request costs more as the machine gets busier.
In the cloud the same thing is called a noisy neighbour: VMs sharing a host. The
ceilings in this README compare setups on this Mac; they aren't capacity.

</details>

### Cache-aside: 3 Ruby instances, cache off vs. on

- **Question:** What does a Redis cache in front of Postgres give?
- **Setup:** 3 instances, the cache off and then on, 3,000 to 5,000 reads/s, a hit rate of 99% or more.
- **Result:** Postgres CPU fell from 77% to 6% at 5,000 requests/s. The ceiling did not move.
- **Lesson:** The app's CPU is still the limit. The cache gives the database headroom: its load no longer grows with read traffic.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Both runs back to back in one session, each after a restart, a Redis flush and a
30 s warm-up at 3,000 req/s. Hit rate during the runs: 99%+ (100k seeded codes,
~16 MB in Redis). The host was busier than for the tables above, so the
ceiling here is lower; compare the two halves with each other, not with older tables.

| Reads/s asked | Cache | Achieved req/s | p50 ms | p95 ms | p99 ms | Errors | Ruby CPU (each) | Postgres CPU | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3,000 | off | 3,030 | 0.9 | 3.0 | 10.8 | 0% | 48% | 31% | Pass |
| 3,000 | on | 3,030 | 0.9 | 3.7 | 15.5 | 0% | 50% | 9% | Pass |
| 4,000 | off | 4,040 | 1.3 | 9.7 | 35.9 | 0% | 78% | 53% | Pass |
| 4,000 | on | 4,040 | 1.8 | 26.1 | 59.8 | 0% | 81% | 8% | Pass |
| 5,000 | off | 5,028 | 10.6 | 117.6 | 162.1 | 0% | 98% | 77% | Fail |
| 5,000 | on | 5,013 | 6.1 | 115.4 | 175.9 | 0% | 100% | 6% | Fail |

**The cache took Postgres from 77% to 6% CPU, and the ceiling didn't move.** The app's
CPU was the bottleneck before the cache and still is: a Redis `GET` costs Ruby about
as much CPU as the Postgres `SELECT` it replaces. What the cache bought is headroom
for the database, which no longer grows with read traffic. More app instances would
now scale reads without Postgres becoming the limit.

What broke on the way:

- **The first sweep looked like the cache halved the ceiling** (p95 94 ms at 3,000,
  37% errors at 6,000). It started with a 55% hit rate, where a miss costs three
  round trips (`GET`, `SELECT`, `SET`), on a busy host: a cache-off rerun right after
  also failed at 3,000. A fair A/B (same session, same warm-up) showed no difference.
  The errors were k6 hitting the macOS connection limit once latency exploded.

</details>

### Break it: stop Redis mid-test

- **Question:** What do users see when Redis stops?
- **Setup:** 2,000 reads/s for 90 s, with Redis stopped from 30 s to 60 s. One run had no fallback. The other fell back to Postgres behind a circuit breaker.
- **Result:** No fallback: 16.1% errors and p99 2,929 ms. With the fallback: 0% errors and p99 1.8 ms.
- **Lesson:** A cache must be optional. Without a fallback, a cache outage was a full outage, and 479 writes reported as failed were saved.

<details>
<summary>The details: tables, method, and what went wrong</summary>

2,000 reads/s for 90 s; `docker compose stop cache` at 30 s, `docker compose start cache`
at 60 s. Run twice: first with no fallback, then with a fallback to Postgres behind a
circuit breaker ([circuit_breaker.rb](apps/ruby/lib/circuit_breaker.rb)).
The same fault as an experiment's timeline, before and after the fix, with how to
read each column: [Read a timeline](EXPERIMENTS.md#read-a-timeline).

| | No fallback | Fallback + circuit breaker |
| --- | --- | --- |
| Reads while Redis was down | 100% 500s | 100% 302s, from Postgres |
| Throughput while down | ~770 req/s of the 2,000 asked | 2,000 req/s |
| Read p99 over the run | 2,929 ms | 1.8 ms |
| Errors over the run | 16.1%; k6 dropped 35,920 requests | 0% |
| Writes while down | 479 answered 500, **and all 479 were saved** | All 201 |
| Log lines | ~23,000 stack traces | 2 per instance: circuit open, circuit closed |
| Recovery after `start` | ~10 s, no app restart | ~10 s, no app restart |

Without a fallback, a cache outage was a full outage. It was also slow: each failed
request paid for a failed DNS lookup and a logged stack trace, so the instances fell
behind and latency rose for everyone. The worst part was the writes: clients were told
their link failed when it was saved, so a retry would create a duplicate.

With the fallback, Postgres served all 2,000 reads/s alone. That is safe only because
Postgres can take the whole read load (77% CPU at 5,000 req/s, measured above). When
Redis came back it was empty (no persistence), so misses peaked at ~1,800/s and fell as
the cache refilled.

**Cold cache** (the same run, from the moment Redis came back empty; app-side numbers
from Prometheus, 10 s windows):

| Seconds after Redis started | App read p99 ms | Cache hits/s | Cache misses/s |
| --- | --- | --- | --- |
| 5 | 0.9 | 0 | 0 |
| 10 | 0.8 | 17 | 625 |
| 15 | 0.9 | 157 | 1,809 |
| 20 | 1.0 | 323 | 1,677 |
| 30 | 0.9 | 630 | 1,368 |

At 2,000 req/s a cold cache cost nothing visible: Postgres took the misses and p99 stayed
under 1 ms. The cache refilled slowly (~32% hits after 30 s) because k6 picks codes
uniformly from 100,000, so each code is read about once every 50 s. Real traffic is
skewed toward a few popular links, so a real cache would refill much faster. Near the
ceiling a cold cache would hurt more: a miss costs three round trips (`GET`, `SELECT`,
`SET`) against one for a hit. Not measured yet.

</details>

### Read replica: 3 Ruby instances, cache off, replica off vs. on

- **Question:** What does a read replica give?
- **Setup:** 3 instances, the cache off, the replica off and then on, 3,000 to 6,000 reads/s.
- **Result:** Primary CPU fell from 64% to 2% at 6,000 requests/s. The replica did the same work itself (63%).
- **Lesson:** The ceiling stayed at ~6,000 requests/s, because the app is the limit. The replica gives reads room to grow, but its reads are a few milliseconds late.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Cache off, so every read reaches Postgres and the replica's effect is visible. Back to
back, each after a restart and a 30 s warm-up, on a quieter host than the cache runs.

| Reads/s asked | Replica | Achieved req/s | p99 ms | Ruby CPU (each) | Primary CPU | Replica CPU | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 3,000 | off | 3,030 | 3.5 | 34% | 22% | 0% | Pass |
| 3,000 | on | 3,030 | 2.8 | 30% | 1% | 19% | Pass |
| 4,000 | off | 4,040 | 5.6 | 45% | 29% | 1% | Pass |
| 4,000 | on | 4,040 | 6.1 | 44% | 1% | 27% | Pass* |
| 5,000 | off | 5,050 | 19.0 | 68% | 43% | 1% | Pass |
| 5,000 | on | 5,049 | 18.4 | 66% | 2% | 41% | Pass |
| 6,000 | off | 6,059 | 76.7 | 96% | 64% | 1% | Pass |
| 6,000 | on | 6,060 | 58.8 | 94% | 2% | 63% | Pass |

\* The first attempt failed (p99 228 ms, 4,483 dropped) at only 57% Ruby CPU, while
5,000 passed right after it. The rerun passed: host noise, not a limit.

**The replica took the read load off the primary (64% → 2% CPU at 6,000 req/s) and
did the same work itself (63%).** The primary now only handles writes. The ceiling is
the same either way, ~6,000 req/s with all three app cores at ~95%: the app is still
the bottleneck. With the cache on, the replica only sees cache misses (~1% of reads).

What the replica is for, then: room for reads to grow without touching the primary,
and a place for reads to go when the cache is cold or down. The cost is staleness:
the replica applies changes a few milliseconds late (`pg_stat_replication` showed
~24 ms of replay lag on an idle primary). A link read in that window would be missing,
so a "not found" from the replica is checked on the primary before the app answers
404 or caches it. `smoke.sh` proves this by pausing the replica's replay, creating a
link and reading it at once.

What broke on the way:

- **Recreating the database broke every write until the apps restarted.** Setting up
  replication needed `db` recreated. Afterwards `POST /shorten` returned 500 every
  time (`PG::ConnectionBad`): the apps' pooled connections pointed at the old Postgres
  process and nothing replaced them. `/healthz` still said 200, and reads looked fine
  because 99% came from Redis. This is the "restart Postgres" experiment, found early;
  measured and fixed in the next section.
- **Every deploy is a short outage.** `docker compose up --build` replaces all three app
  containers at once, so for ~5 s nginx found no upstream and returned 502s. A rolling
  deploy (one instance at a time) avoids that; it comes with Kubernetes in Weekend 4.

</details>

### Break it: restart Postgres mid-test

- **Question:** Do the apps recover by themselves when Postgres restarts?
- **Setup:** 2,000 reads/s and 20 writes/s. At 30 s, one Postgres server restarts or stops for 10 s.
- **Result:** Before the fix, ~1,200 writes failed until the apps restarted. After it, 3 writes failed (503), and writes worked 63 ms after Postgres was ready.
- **Lesson:** A connection pool must find dead connections and connect again. `/healthz` stays a liveness check, so a database outage does not mark every app unhealthy.

<details>
<summary>The details: tables, method, and what went wrong</summary>

2,000 reads/s plus 20 writes/s for 90 s, cache on unless noted. At 30 s, one Postgres
server is restarted (`docker compose restart`, back in under a second) or stopped for
10 s. "First success" is how long after `pg_isready` passed a request that needs that
server succeeded again. Failures are counted from the app logs.

| Server | Outage | Fix | Failed requests | First success after ready | `/healthz` |
| --- | --- | --- | --- | --- | --- |
| Primary | restart | before | ~1,200 writes (500), **until the apps restarted** | never | 200 |
| Primary | restart | after | 3 writes (503), during the restart | 63 ms | 200 |
| Primary | 10 s stop | after | 206 writes (503): 20/s × 10 s | 55 ms | 200 |
| Replica, cache off | restart | before | ~119,000 reads (500), **until the apps restarted** | never | 200 |
| Replica, cache off | restart | after | 0 of 181,802 | (reads went to the primary) | 200 |
| Replica, cache off | 10 s stop | after | 0 of 181,802 | (reads went to the primary) | 200 |

Reads never failed while the primary was down: Redis and the replica don't need it.

**Why it broke.** Postgres closes every connection when it restarts. The connection
pool didn't know: it kept handing out the dead connections, and each query failed with
`PG::ConnectionBad` (`PQsocket() can't get socket descriptor`), forever.

**The fix** ([pg_pool.rb](apps/ruby/lib/pg_pool.rb), rules in
[CONTRACT.md](CONTRACT.md#database-connections)):

- Before handing out a connection, check whether the server has closed it
  (`check_socket`: reads what the server already sent, no round trip, ~0.4 µs) and
  reconnect if so. After a clean restart, no request ever sees a dead connection.
- If a connection breaks mid-query, reads reconnect and retry once. Writes never
  retry: if the `INSERT` ran and only the reply was lost, a retry would save the link
  twice. They answer 503 with `Retry-After: 1` instead of 500.
- A replica that can't answer sends reads to the primary, behind the same circuit
  breaker as Redis. Primary transactions went from ~45/s to ~2,000/s while the replica
  was down and back to ~50/s after; each app logged one "unavailable" and one "back".

**`/healthz` stays a liveness check, on purpose.** It said 200 through every outage,
and that is right. With both databases stopped, a cached link still redirected (302)
while writes got 503. A health check that included the database would have marked all
three instances unhealthy at once: a write outage would become a full outage, and an
orchestrator would restart apps that a restart can't fix.

Found on the way:

- **A failed reconnect hid the real error.** When `reset` fails (database still down),
  `pg` marks the connection "finished", and then even `status` raises `connection is
  closed`. The first fix asked `status` and lost both the read retry and the real
  reason (`Connection refused`). Now it asks `finished?` first.
- **Prometheus missed the first 503s.** A counter series that first appears at 1 has no
  earlier sample, so `increase()` counted 0 of the 3 failed writes. The app now creates
  the expected `route`/`status` series at 0 when it starts.
- **k6 rounded 3 failures to "0.00%"** and still failed the run (the status-check
  threshold allows none). Its summary now prints counts too: `0.00% (3 of 181,802)`.

</details>

### Rate limiting: one client floods `POST /shorten`

- **Question:** Does one client that floods `POST /shorten` hurt other users?
- **Setup:** 2,000 reads/s from normal users and one client's flood for 60 s. The limiter off, then on: a burst of 30, then 30 a minute per IP.
- **Result:** At 3,000 writes/s with no limiter: readers' p99 1,394 ms and 170,644 junk links. With the limiter: p99 26 ms and 59 links.
- **Lesson:** A limit for each client protects everyone. But a 429 is not free: the refusals used 77% of the apps' CPU, so real systems also limit at the edge.

<details>
<summary>The details: tables, method, and what went wrong</summary>

2,000 reads/s from normal users plus a flood of writes from one client for 60 s
([load/abuse.js](load/abuse.js)), the rate limiter off, then on. The limit: a burst of
30, then 30 per minute per client IP, in Redis ([CONTRACT.md](CONTRACT.md#rate-limiting)).

| Flood | Limiter | Links stored | Readers' p99 | App CPU (each) | Primary CPU | Requests k6 couldn't start |
| --- | --- | --- | --- | --- | --- | --- |
| 1,000 writes/s | off | 60,001 | 2.9 ms | 35–47% | 18% | 0 |
| 1,000 writes/s | on | **59** | 2.0 ms | 35% | 0.1% | 0 |
| 3,000 writes/s | off | 170,644 | **1,394 ms** | **100%** | 68% | 15,553 |
| 3,000 writes/s | on | **59** | 26 ms | 77% | 1% | 0 |

**At 1,000 writes/s the flood hurt nobody; it filled the database with junk:** 60,000
links a minute. At 3,000 it took the site down for everyone: the apps hit 100% CPU and
readers waited 1.4 s. With the limiter, the flood stored 59 links both times (30 burst
+ 0.5/s × 60 s, as designed) and the primary didn't notice.

**A 429 isn't free.** Each refused request still costs the app a request and a Redis
call: 77% CPU at 3,000 refusals/s. A bigger flood would saturate the apps even with
every request refused, which is why real systems also limit at the edge (nginx, a CDN),
before the app. Weekend 3 measured it: [rate limiting at the edge](#rate-limiting-at-the-edge).

Checked on the way:

- **Exactly 30 of 200** concurrent `POST`s got through, spread over all three instances
  by nginx (~70 each). A naive "GET the count, then INCR" limiter let 22 to 50 of 50
  through a limit of 10, because every request read the count before any wrote it.
- **A forged `X-Forwarded-For` doesn't escape the limit.** Rack's `request.ip` would have
  returned the forged value: it skips private addresses as trusted proxies, and every
  real client here arrives from Docker's `172.18.0.1`. The app reads the last entry, the
  one nginx appended.
- **Redis stopped:** 40 of 40 writes succeeded (fail open), the metric counted 40
  `unavailable` checks, and each instance logged once when Redis went and once when it
  came back.
- **Every link costs 2 Postgres commits** (`nextval`, then the `INSERT`, each in its own
  transaction): 1,000 writes/s showed ~1,930 commits/s on the primary.

The flood's 290,866 junk links were deleted afterwards.

</details>

### Break it: kill one app instance

- **Question:** How many requests fail when an app instance dies?
- **Setup:** One of 3 instances killed at 30 s and started at 60 s, at 2,000, 5,000 and 6,000 reads/s.
- **Result:** 0 failed requests at every rate. At 6,000, the two survivors were overloaded: p99 1,331 ms.
- **Lesson:** nginx retries on another instance, so no request fails. But the survivors need room: to lose 1 of N, run each below (N−1)/N at peak.

<details>
<summary>The details: tables, method, and what went wrong</summary>

`./scripts/experiment.sh kill-app`: `docker kill` one of the three app instances at
30 s, `docker start` it at 60 s, with a fully warm cache. Request numbers are from
nginx's access log, so they include anything the apps never saw.

| Reads/s | CPU per instance before | Failed requests | Retried by nginx | p99 while one was down | Busiest survivor |
| --- | --- | --- | --- | --- | --- |
| 2,000 | 20% | 0 | 3 | ~1 ms (unchanged) | 28% |
| 5,000 | ~65% | 0 | 10 | ~42 ms (13–51 ms before) | ~95% |
| 6,000 | 87% | 0 | 26 | **1,331 ms** (29–55 ms before); k6 couldn't start 21,752 requests | 96–110% |

**No request failed, even when the survivors were overloaded.** nginx sent the few
requests that hit the dying instance to another one (`proxy_next_upstream error
timeout`), Docker's DNS dropped the dead container, and nginx picked that up within
5 s.

**Redundancy only helps if the survivors have room.** At 6,000 reads/s the three
instances ran at 87% each. Two of them would need ~130%, so requests queued: p99 went
from ~40 ms to 1.3 s and stayed there until the third instance came back. At 5,000
they ran at ~65%, and two needed ~98%: just enough. To survive losing one of N
instances, each must run below (N−1)/N at peak: 67% for three. This is N+1 capacity
planning.

**Compose doesn't bring a killed instance back.** Docker restart policies treat
`docker kill` like an operator's stop and leave the container stopped; they only
restart a process that crashes on its own. Bringing back instances that die for any
reason is an orchestrator's job (Kubernetes, Weekend 4). The started instance served
again within ~5–10 s.

**Rerunning an old experiment reproduces it.** `stop-redis` on the code from before the
fallback (`RUBY_SRC`, see [EXPERIMENTS.md](EXPERIMENTS.md#old-code-rerun-an-experiment-from-before-a-fix))
gave 14.5% errors, p99 3.1 s and 38,564 requests k6 couldn't start, against 16.1%,
2.9 s and 35,920 originally. On today's code: 0 errors, p99 1.6 ms.

</details>

### Break it: a database pool smaller than the thread count

- **Question:** What happens when an instance has fewer database connections than threads?
- **Setup:** 5 threads per instance, the cache off, `DB_POOL` of 5, 2 and 1, at 4,000 and 5,000 reads/s.
- **Result:** With 1 connection, p99 was 26 ms at 4,000 reads/s and 1,823 ms at 5,000.
- **Lesson:** The cliff is sharp. Size the pool with Little's law: connections ≥ queries/s × the time each query holds one, plus headroom.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Each instance runs 5 Puma threads, and `DB_POOL` sets how many of them can hold a
Postgres connection at once. The cache is off, so every read needs a replica
connection. The apps now report `db_pool_wait_seconds`: how long each request waited
for a free connection.
`DB_POOL=2 RATE=5000 DURATION=60 CACHE_ENABLED=false ./scripts/experiment.sh none`

| Connections per instance | Reads/s | p99, what users waited | Pool wait p99 | Busiest app CPU | Requests k6 couldn't start |
| --- | --- | --- | --- | --- | --- |
| 5 (the default) | 5,000 | 24 ms | 0.08 ms | ~70% | 0 |
| 2 | 5,000 | 54 ms | ~8 ms | ~72% | 0 |
| 1 | 4,000 | 26 ms | ~6–10 ms | ~51% | 0 |
| 1 | 5,000 | **1,823 ms** | ~47 ms | ~95% | 23,277 (4,561 req/s achieved) |

**A pool smaller than the thread count is fine until queries arrive faster than the
pool can serve them.** With one connection, the three instances topped out at 4,561
req/s: about 1,520 queries/s each, so each query held its connection for about
1/1,520 s = 0.66 ms. That's Little's law: connections busy = queries/s × time each one
holds a connection. At 4,000 reads/s each instance needed 1,333 queries/s, so its one
connection was busy about 88% of the time, and p99 stayed at 26 ms. At 5,000 it
needed 1,667/s, more than one connection can serve, and the queue grew until k6 ran
out of virtual users.

**The cliff is sharp.** 88% busy was fine; just over 100% made p99 70× worse. Waits in
a queue grow like ρ/(1−ρ) as utilization ρ approaches 1, and above 1 they never stop
growing. Two connections had room (about one busy on average) but still doubled p99,
because bursts queued.

**The queue moved where the app can't see it.** Users waited 1.8 s, but the pool wait
p99 was only ~47 ms. Once all 5 threads were waiting for the one connection, Puma
stopped accepting requests, and they waited in the socket queue in front of it. No
app metric sees that queue; nginx's log does.

**CPU went up although the threads were mostly waiting** (70% → 95%). A likely reason,
not measured: connection_pool 2.5.5 wakes every waiting thread each time a connection
comes back (`ConditionVariable#broadcast`). One thread gets it, the others go back to
sleep. At 4,000 reads/s, CPU per request was normal.

**Sizing rule:** connections per instance ≥ peak queries/s per instance × time a query
holds one, plus headroom. All the pools together must stay under Postgres's
`max_connections` (100 by default). Here that's 3 instances × 2 pools × 5 = 30. At 100
instances it would be 1,000, which is why large deployments put a pooler such as
PgBouncer between the apps and Postgres.

</details>

### Hot keys: 90% of reads to 1% of codes

- **Question:** How does the spread of reads change the cache hit rate?
- **Setup:** 2,000 reads/s and a 3 MB cache with room for ~8,500 of 100,000 codes. Reads even, then 90% of reads to 1% of codes.
- **Result:** 8% hits with even reads, 91% with hot keys. The replica's work fell from ~1,800 to ~190 transactions/s.
- **Lesson:** Size a cache from the working set, not the whole dataset. A hot key that expired caused about one extra query per expiry, not a stampede.

<details>
<summary>The details: tables, method, and what went wrong</summary>

`HOT_SHARE=90` sends 90% of reads to the first 1,000 codes (1%); the other 10% pick
from all 100,000.

**With room for every code in the cache, hot keys change nothing:** the hit rate is
~100% either way. The question gets interesting when the cache is too small for every
code. `CACHE_MAXMEMORY=3mb` starts Redis with room for about 8,500 of them, at 2,000
reads/s:

| Reads | Hit rate | Replica tx/s | Busiest app CPU | p99 |
| --- | --- | --- | --- | --- |
| Every code equally likely | 8% | ~1,800 | 28% | 1.8 ms |
| 90% to 1% of codes | 91% | ~190 | 21% | 1.3 ms |

**The hit rate is the share of traffic that lands on keys the cache can hold:** about
8.5% for uniform reads, and 90% + 10% × 8.5% ≈ 91% with hot keys. Same cache, same
traffic, a tenth of the database reads. Real traffic is skewed (a few links get most of
the clicks), which is why a cache much smaller than the data can absorb most reads.
Size a cache from the working set, not the whole dataset.

**One very hot key expiring:** `./scripts/experiment.sh expire-hot`. One code gets 50%
of reads (1,000/s), and the script deletes its key every 100 ms for 30 s: 300
expiries. They caused 317 misses, about **one Postgres query per expiry**; p99 stayed at
1.4 ms.

No stampede, because the extra queries per expiry ≈ requests/s on the key × time to
refill it. Refilling here is one replica query and one Redis `SET`, about 1 ms, so
1,000/s × 1 ms ≈ 1. A stampede needs a hot key *and* an expensive refill: 50,000
requests/s on a key whose query takes 200 ms is 10,000 identical queries at once. The
fixes, when it matters: request coalescing (one request refills, the others wait for
its answer), refreshing before expiry, or a short-lived copy in each app's memory. Not
built: nothing here needs them.

**Hot shard:** one Redis handles on the order of 100,000 operations/s; we sent 2,000.
In a Redis cluster each key lives on one node, so a viral key loads one node however
many you add. The fixes are the same in-memory copy, or several copies of the key
(`key#1` … `key#N`) read at random.

**What broke first: shrinking Redis mid-run refused every write.** The first version of
this experiment set Redis's memory limit to 10% of its data while it was running.
Redis counts its own bookkeeping against the limit (8.5 MB of the 17.7 MB in use with
100k keys), and that doesn't shrink as fast as keys are evicted. Redis evicted every
key, stayed over the limit, and refused 77,713 writes with "OOM" (out of memory) errors: a 0% hit rate,
hot keys or not. The app hid it. A failed cache write is ignored on purpose, and reads
kept working, so the circuit breaker never opened; the metrics just showed misses. A
Redis that *starts* at 3 MB sizes its bookkeeping for what fits: 0 refused writes.

**Now it's counted: `cache_writes_total`.** Each miss reports whether its answer got
into the cache: `stored`, `refused` (Redis answered with an error) or `unavailable`.
Rerun of the live shrink to 3 MB, at 1,000 reads/s for 20 s:

| What | Count |
| --- | --- |
| Cache writes refused (`cache_writes_total{result="refused"}`) | 19,982 |
| OOM replies, by Redis's own count (`INFO errorstats`) | 20,000 |
| The other OOM replies: the rate limiter's, its script being the only other write (its breaker soon stopped calling) | 18 |
| Writes the rate limiter let through without limiting | all 200 |
| Errors users saw / p99 | 0 / 1 ms |

Users saw nothing; from outside, only the replica's jump from ~0 to ~1,000 tx/s gave
it away. And **a full Redis switched the rate limiter off.** Its token-bucket script
writes, so Redis refused it too, and the limiter fails open by design (a Redis
problem mustn't block every write). Its own metric already showed that
(`rate_limit_checks_total{result="unavailable"}`); the cache's didn't, until now. The
timeline prints both totals when they aren't 0, the control panel turns Redis amber
("refusing writes") and shows its memory use against its limit, and Grafana has a
"Cache writes after a miss" panel.

</details>

### Click tracking: a queue, a worker, and batches that don't form by themselves

- **Question:** Does a queue take the click writes off Postgres?
- **Setup:** 3,000 redirects/s for 30 s, a Redis Stream and one worker, measured with `./scripts/click-batching.sh`.
- **Result:** With no wait: 52,230 commits for 90,001 clicks. With a 0.5 s wait after a part-full batch: 116 commits.
- **Lesson:** A queue makes batches only when the worker falls behind. Wait a moment after a part-full batch (`CLICK_LINGER`, like Kafka's `linger.ms`).

<details>
<summary>The details: tables, method, and what went wrong</summary>

Each redirect adds one event to a Redis Stream on its own Redis (`queue`), and the click
worker adds the events up into Postgres: one upsert per batch of up to 1,000. The
question: does the queue take the click writes off Postgres? 3,000 redirects/s for
30 s, measured with `./scripts/click-batching.sh`:

| | No wait (`CLICK_LINGER=0`) | Wait 0.5 s after a partial batch | The same, 90% of clicks on 10 links |
| --- | --- | --- | --- |
| Clicks queued / counted | 90,001 / 90,001 | 89,995 / 89,995 | 90,001 / 90,001 |
| Batches (one Postgres commit each) | 52,230 | 116 | 118 |
| Events per batch | 1.7 | 776 | 763 |
| Rows upserted | 90,001 | 89,623 | 10,231 |
| Worker CPU | 24% of a core, 112 µs per click | 2%, 10 µs | 2%, 9 µs |

**At first it didn't.** The redirect no longer waited on Postgres, but Postgres still
committed almost once per click: 52,230 times for 90,001 clicks. The worker is faster
than the clicks. Each read blocks until an event arrives and returns what came in
during the last half millisecond, about two events. A queue on its own only makes
batches when the consumer falls behind.

**The fix makes the batches form: wait a moment after a batch that isn't full**
(`CLICK_LINGER`, Kafka's `linger.ms`). A full batch means a backlog, so the worker
reads again right away. Commits fell from 52,230 to 116, and worker CPU fell 11×.
The cost is freshness: `GET /{code}/stats` trails the clicks by up to half a second,
and up to ~1,500 events (half a second of clicks) wait on the stream. That adds no
risk of losing them. They're in the queue Redis, which writes them to disk every
second either way.

**Batching also merges clicks on the same link.** With 100,000 links picked evenly, a
batch of 776 rarely has a link twice: 89,623 rows. When 90% of the clicks went to 10
links, 90,001 clicks became 10,231 row updates. Without the queue, each of those 10
rows would take ~270 updates a second, each waiting for the row lock held by the
last. With batches, each takes about 4, one per batch. One viral link
(`HOT_SHARE=90 HOT_KEYS=1`) is the same story: ~81,000 clicks on one link in 30 s
became 118 updates to its row, not 2,700 a second.

In the runs with the wait, Postgres committed about 2,165 times in all, and only 116
of those were the worker's. Most of the rest were k6's 900 new links, two commits each
(`nextval`, then `INSERT`).

</details>

### Break it: the click pipeline

- **Question:** Which clicks are lost or counted twice when part of the click pipeline crashes?
- **Setup:** 2,000 redirects/s for 90 s. One fault at 30 s: kill the worker, crash it in the middle of a batch, or kill the queue's Redis.
- **Result:** A crash between the commit and the acknowledgment counted 1,000 clicks twice. After the fix: 0. A killed queue Redis lost 0 queued clicks, but 30,052 clicks never got into the queue while it was down.
- **Lesson:** Save the worker's progress in the same transaction as the counts. Keep the queue on its own Redis with an AOF: the shared Redis lost 107 queued clicks.

<details>
<summary>The details: tables, method, and what went wrong</summary>

2,000 redirects/s for 90 s, one fault at 30 s. Every run compares the clicks the apps
queued with the clicks that reached Postgres, after the worker has emptied the stream.

| Experiment | Down for | Clicks dropped at the door | Queued | Counted | Result |
| --- | --- | --- | --- | --- | --- |
| `kill-worker`: SIGKILL the worker | 30 s | 0 | 179,940 | 179,940 | Exact. Caught up on 64,349 events in 0.94 s |
| `crash-mid-batch`: crash after a commit, before the ack | 10 s | 0 | 180,001 | 181,001 | **1,000 counted twice**: the batch it crashed on |
| `crash-mid-batch`, after the fix (progress saved with the counts) | 10 s | 0 | 180,001 | 180,001 | Exact: the 1,000 were acknowledged, not recounted |
| `crash-queue`: SIGKILL the queue Redis | 10 s | 30,052 | 149,949 | 149,949 | Exact: the AOF kept what was queued |
| `crash-queue`, one Redis (`CLICKS_REDIS_URL=redis://cache:6379`) | 10 s | 30,156 | 149,845 | 149,738 | **107 lost**: what was waiting on the stream |

Redirects never noticed: 0 errors in every run, and p99 at or under 10 ms in every 5 s
row but two, both in `kill-worker`: 97 ms in the row of the kill, 14 ms later on
(not investigated; the first `kill-worker` run had 23 ms in the row after its kill).

**Killing the worker first made its queue metrics vanish.** The worker reported its
own backlog, so the numbers stopped exactly when the backlog started growing. The
queue is now measured from outside, by `queue-exporter` (redis_exporter), as consumer
lag is in Kafka setups. With it, the second run showed the stream growing by 2,000
events/s to 53,065, the oldest event reaching 27 s, and the worker's idle time (seconds
since it last read) climbing alongside. That idle time is the one to alert on.

**Catching up took under a second.** The worker logged `caught up: 64349 events in 65
batches, 0.94 s (68202 events/s)`: 34 times the rate clicks arrive. Catch-up time is
backlog ÷ (drain rate − arrival rate) = 64,349 ÷ 66,202 ≈ 0.97 s. A worker with
1.2× headroom would take about 2.5 minutes to get over the same outage.

**At least once, measured, then fixed.** `crash-mid-batch` makes the worker exit right
after a commit (fault injection on `USR1`: a SIGKILL at a random moment almost always
lands in the half-second wait, not in the millisecond between commit and ack). The
restarted worker read its pending list first and counted that batch of 1,000 again.

The fix stores how far the worker has counted next to the counts, as Kafka consumers
that write to a database store their offsets in it. The statement that adds a batch
into `click_counts` also writes the ID of its last event into `click_progress`, so both
are committed or neither. A restarted worker loads that ID before reading its pending
list. Events at or below it are acknowledged without being counted again. The worker
logged `1000 events were counted before a crash but not acknowledged`, and the totals
matched. A batch now takes 8.3 ms instead of 7.9 (one run each, so within noise).

**A Redis crash loses what's on its way in, not what's queued.** While the queue
Redis was down, the apps dropped clicks: 30,052 over ~15 s, because each app's
circuit breaker waits 5 s between tries, so it kept dropping for a few seconds after
Redis was back. Of the ~650 events on the stream at the crash, none were lost. A
killed Redis process had already written them to the AOF file. `appendfsync everysec`
only decides when the file is flushed to disk, which matters if the whole machine
goes down, not just the process.

**One Redis lost the queue with the cache.** The cache's Redis keeps nothing on disk,
so a crash took the stream and its consumer group with it. Only 107 clicks were
waiting at that moment; with the worker 30 s behind (as in `kill-worker`) it would
have been ~53,000. The worker recreated the group without a word, so it now logs
that clicks were lost. The cache also came back empty: hit rate 0, back to 55% by the
end of the run.

</details>

### The edge: a second nginx in place of a CDN

- **Question:** What does a second nginx in place of a CDN give, and what does it cost?
- **Setup:** An edge on `:8081` in front of the load balancer. 3,000 reads/s for 30 s, with redirects cached for 60 s or not cached.
- **Result:** With 90% of reads on 1% of codes, the edge answered 89.5%, and the apps' CPU fell 85%. But 80,528 clicks were never counted.
- **Lesson:** Every redirect that the edge answers is a click nobody counts. The origin must believe `X-Forwarded-For` only from the edge, or all clients share one rate limit.

<details>
<summary>The details: tables, method, and what went wrong</summary>

The edge (`:8081`) passes requests to the origin's load balancer (`:8080`) and, when
the app allows it, keeps redirects. Everything stays on the laptop: it's nginx, the
same image as the load balancer.

**First, adding it broke the rate limiter.** The apps take the client from the last
`X-Forwarded-For` entry, which the load balancer writes from the address that
connected to it. Through the edge, that's the edge, for everyone. `./scripts/client-ip.sh`,
before and after the fix:

| | Before | After |
| --- | --- | --- |
| Client IP the apps see, through the edge | `172.30.250.10` (the edge) | `172.30.250.1` (the client, as the edge saw it) |
| The same with a forged `X-Forwarded-For: 6.6.6.6` | `172.30.250.10` | `172.30.250.1` |
| Client B's one write, after client A's 35 | **429** (A used up the shared bucket) | 201 |

The fix is in the load balancer: believe `X-Forwarded-For` only from the edge's fixed
address (`set_real_ip_from 172.30.250.10`, `real_ip_recursive on`). From anyone else,
the header could say anything. Behind a real CDN it's the same rule with the CDN's
published address ranges, and the origin should refuse connections from anywhere else.

**The hop costs as much CPU as the load balancer.** 3,000 req/s for 30 s, twice each
way: about 75 µs of nginx CPU per request at each hop, and at most 0.1 ms more at p50. p99
varied too much between runs (5 to 36 ms direct) to say more.

**Caching redirects at the edge.** With `EDGE_CACHE_SECONDS=60`, each 302 carries
`Cache-Control: public, max-age=0, s-maxage=60`: the edge may keep it for 60 s
(`s-maxage` is for shared caches only), and browsers still ask the edge every time.
`./scripts/edge-cache.sh`, 3,000 reads/s for 30 s through the edge, cache emptied first:

| | Edge cache off | 60 s, every code equally likely | 60 s, 90% of reads to 1% of codes |
| --- | --- | --- | --- |
| Answered by the edge | 0% | 24.9% | 89.5% |
| Redirects the apps served | 90,002 | 67,589 | 9,473 |
| Apps' CPU | 38.8 s | 31.8 s | 5.8 s |
| Edge CPU per redirect | 76 µs | 113 µs | 56 µs |
| Read p50 / p99 | 0.9 / 7.8 ms | 0.9 / 9.9 ms | 0.3 / 1.5 ms |
| **Clicks never counted** | 0 | **22,412** | **80,528** |

- **Every redirect the edge answers is a click nobody counts**: exactly the edge's hits
  in both runs. The more the edge helps, the less the analytics see. Real shorteners
  count at the edge instead: from its logs (Cloudflare Logpush, Fastly log streaming) or
  edge code that sends the event itself (Cloudflare Workers).
- **With skewed traffic it does most of the work:** the apps' CPU fell 85% and p99 from
  7.8 to 1.5 ms. With every code equally likely, only a quarter of reads hit, and the
  edge's CPU per redirect rose by half. It writes each miss to a cache file, and most
  are never read again. A cache with a low hit rate costs more than no cache.
- **The TTL is capped at the link's expiry.** A link with 15 s left got `s-maxage=13`,
  and the edge asked the origin again when it ran out: 404, as it should.
- **A takedown needs a purge.** A link expired in Postgres and deleted from Redis still
  redirected at the edge (`X-Cache: HIT`) while the origin said 404.
  `./scripts/edge-purge.sh CODE` deletes the entry's cache file (open-source nginx has no
  purge command), and the next request got the 404. The smoke test, run through a
  caching edge, fails on exactly these two: clicks counted and an expired link's 404.
- **The cache key is the path alone**, so `/abc?utm=x` hits the `/abc` entry. With the
  query string in the key, random query strings would skip the cache and send every
  request to the origin.
- **Request coalescing cost half a second.** With `proxy_cache_lock`, a request that
  arrives while another for the same code is at the origin waits for its answer. But
  nginx doesn't wake it when the answer comes: it checks again every 500 ms. 50 requests
  at once for one code: half took ~500 ms, though the origin answered in 1 ms and, with
  the edge cache off, there was nothing to wait for. `proxy_cache_lock_timeout 20ms`
  caps the wait: none over 100 ms, and with the cache on still 1 MISS and 49 HITs. Under
  load, the slowest read went from 502 to 65 ms. 20 ms fits an origin 1 ms away. Behind
  a real CDN, with the origin 100 ms away, waiters would give up before the answer came
  and all go to the origin: the stampede the lock is for.

</details>

#### Rate limiting at the edge

- **Question:** What does refusing a flood at the edge save the apps?
- **Setup:** 2,000 reads/s and one client's flood of writes for 60 s, to the origin, then through the edge (10 a second per IP, a burst of 50).
- **Result:** At 6,000 writes/s, readers' p99 was 1,797 ms at the origin and 11.8 ms through the edge. Only 650 flood requests got to the apps.
- **Lesson:** The apps' limiter stops the links, not the load. A refusal costs ~620 µs of CPU at the origin and ~60 µs at the edge.

<details>
<summary>The details: tables, method, and what went wrong</summary>

The edge refuses `POST /shorten` past 10 per second per client IP (a burst of 50), with
a 429 shaped like the app's ([edge/default.conf](edge/default.conf)). That's looser
than the apps' limit (a burst of 30, then 30 a minute) on purpose. The edge only caps
how hard one address can push the origin; the apps keep the exact rule. Each nginx
counts on its own, so with several edge nodes a client could get the edge's limit once
per node. The apps' count is in Redis, shared by every instance.
`RATE_LIMIT_ENABLED=false` turns both off, for load tests: k6 is one address, and past
~1,000 reads/s through the edge its writes (1 per 100 reads) passed 10/s and failed the
load test until the switch covered the edge too ([edge/rate-limit/](edge/rate-limit/)).

`write-flood`: 2,000 reads/s from normal users plus one client's flood of writes for
60 s, straight to the origin (the apps' limiter only) and through the edge (both):

| Flood | | Origin only | Through the edge |
| --- | --- | --- | --- |
| 3,000 writes/s | Flood requests that reached the apps | 179,926 | **650** |
| | Links stored | 60 | 59 |
| | Apps' CPU (busiest instance) | 2.64 cores (86–93%) | **1.15 cores** (35–44%) |
| | Load balancer / edge CPU | 0.53 / – cores | 0.22 / 0.31 cores |
| | Readers' p99 | 94 ms | **7.6 ms** |
| 6,000 writes/s | Flood requests that reached the apps | 248,848 (k6 couldn't start 147,637 more) | 650 |
| | Links stored | 60 | 59 |
| | Apps' CPU | 2.78 cores (~100% each) | 1.46 cores |
| | Readers' p99 | **1,797 ms**, ~1,400 reads/s of 2,000 | **11.8 ms** |

- **650 is the edge's limit to the request:** a burst of 50, then 10/s for 60 s. The
  apps stored 59 of them and refused 591, the same 59 links as without the edge.
- **The apps' limiter alone stops the links, not the load.** At 6,000 writes/s it still
  stored only 60, but refusing took every app to 100% CPU and readers waited 1.8 s: the
  flood took the site down while being refused. Through the edge, readers didn't notice.
- **A 429 costs ~620 µs of CPU at the origin, ~60 µs at the edge.** At the origin, ~510
  in the app and ~110 in the load balancer: the 3,000 writes/s runs differ by 179,276
  refusals, and by 92 s and 20 s of CPU. Each one goes through Ruby, Rack, a Redis round
  trip and the metrics. At the edge: 10.8 s more than the same reads with no flood
  (19.1 s against 8.3 s) for 179,351 refusals, a shared-memory lookup in C. That's an
  upper bound: in the flood run the apps and load balancer also used 25–43% more CPU
  for nearly the same work (next point).
- **The same requests cost more CPU at 6,000 writes/s:** the apps served the same 650
  flood requests and 120,000 reads, yet used 1.46 cores, not 1.15; the load balancer
  rose by a similar share. k6, the edge and the stack share one laptop, and k6 sending
  8,000 requests a second competes with them.
- Weekend 2 measured 26 ms and 77% CPU for the 3,000 writes/s flood at the origin.
  Since then every redirect also queues a click.

</details>

#### TLS at the edge

- **Question:** What does a TLS handshake cost, with and without keep-alive?
- **Setup:** 1,000 requests per case, one at a time, to the edge over HTTP and HTTPS, with an ECDSA key and an RSA key.
- **Result:** With keep-alive, TLS added 7 µs of edge CPU per request. A full handshake cost 399 µs with ECDSA and 819 µs with RSA.
- **Lesson:** The cost is the handshake, not the encryption. Keep connections open, and use ECDSA keys. Over a network, a new connection also costs round trips.

<details>
<summary>The details: tables, method, and what went wrong</summary>

The edge also serves HTTPS on `:8443`, HTTP/1.1 like `:8081`, so the two differ only by
TLS (1.2 or 1.3). Its certificate is self-signed, made by a one-shot `edge-cert` service
into a Docker volume before the edge starts: nothing in the repo or on the host.
`EDGE_TLS_KEY=rsa` makes an RSA 2048 key instead of the default ECDSA P-256 and
restarts the edge. RSA and ECDSA (Elliptic Curve Digital Signature Algorithm) are two
ways to sign the TLS handshake. P-256 is the curve that ECDSA uses here. In this lab,
an RSA 2048 handshake cost the edge 420 µs more CPU than an ECDSA P-256 one (the
results follow). The smoke test passes over it (`./scripts/smoke.sh https://localhost:8443`).

`./scripts/edge-tls.sh`: 1,000 requests per case, one at a time, from a container on
the edge's network. The edge cache was off, so every request also went to
the origin; only the connection differs:

| Each request | Client waited (median) | Edge CPU per request |
| --- | --- | --- |
| HTTP, keep-alive | 0.51 ms | 66 µs |
| HTTPS, keep-alive | 0.53 ms | 73 µs |
| HTTP, new connection | 0.53 ms | 83 µs |
| HTTPS, new connection, resumed session (either key) | 1.06 ms | 350–363 µs |
| HTTPS, new connection, full handshake, ECDSA | 1.17 ms | **399 µs** |
| HTTPS, new connection, full handshake, RSA | 1.57 ms | **819 µs** |

- **With keep-alive, TLS is nearly free:** 7 µs of edge CPU and 0.02 ms per request,
  encrypting a few hundred bytes. The cost is the handshake: ~316 µs of edge CPU with
  ECDSA, ~736 µs with RSA (over a new plain connection). One core does ~13,700 requests a
  second on open HTTPS connections, ~2,500 on new ones with ECDSA, ~1,200 with RSA.
- **RSA costs the server 420 µs more per handshake:** the server signs every full
  handshake with its private key, and an RSA 2048 signature is much slower than an
  ECDSA P-256 one. ECDSA is the default here for that reason.
- **Resuming a session saves 12% with ECDSA, 56% with RSA.** A resumed client skips the
  certificate and its signature (1,000 of 1,000 resumed, and the edge's log agreed:
  `resumed=r`). But TLS 1.3 still makes a fresh key exchange on every connection, so
  with a cheap signature there's little left to skip.
- **Under load the same holds.** k6 at 200 reads/s from the Mac: the edge used 0.028
  cores with keep-alive, 0.097 with a new connection per request (ECDSA), 0.184 (RSA).
  Clients waited 1.43, 3.04 and 3.55 ms at p50. k6 never resumes a session.
- **Here a handshake costs only computing time; over a network it costs round trips.**
  A new HTTPS connection waits 3 round trips for its first answer (TCP, TLS 1.3, the
  request; TLS 1.2 adds one), keep-alive 1. At 50 ms each, that's 150 ms against 50.
  That's why a CDN ends TLS close to the user, where round trips are short, and reuses
  warm connections back to the origin (the edge keeps 32 here). Not measured: it needs
  latency put on the network (CHECKLIST.md).
- **nginx ends a keep-alive connection after 1,000 requests** (`keepalive_requests`).
  Found when the timer's 1,001st request met a closed connection.
- The client runs in a container because from the Mac, Docker Desktop's port proxy adds
  its own connection setup, and the only Python here with modern TLS is x86_64, run
  translated by Rosetta.

</details>

### Break it: slow dependencies

- **Question:** What happens when a dependency is slow, not down?
- **Setup:** 2,000 reads/s and 20 writes/s for 90 s. Redis slowed for 30 s, or a table lock held for 30 s, each with the old and the new timeout.
- **Result:** Slow Redis with a 0.5 s timeout: 27% errors. With 50 ms: 0 errors, p99 2.7 ms. The lock with no statement timeout: 25% errors. With 200 ms: 0.33%.
- **Lesson:** Slow is worse than dead: no call fails, so the breaker never opens. Set each timeout from the dependency's normal latency.

<details>
<summary>The details: tables, method, and what went wrong</summary>

A dead dependency fails fast: a stopped Redis refuses connections at once, the breaker
opens after 3 failures, and users saw 0 errors ([above](#break-it-stop-redis-mid-test)).
A slow one doesn't fail at all. It holds the thread that called it. Two experiments,
each run with the old setting and then the new one:

- `slow-redis`: the cache's Redis runs an 80 ms Lua script over and over for 30 s, so
  each call from the apps waits up to 80 ms for the script ahead of it.
  `REDIS_TIMEOUT=0.5 ./scripts/experiment.sh slow-redis` (the old timeout), then
  `./scripts/experiment.sh slow-redis` (50 ms, the new default).
- `lock-writes`: a transaction holds `LOCK TABLE urls IN SHARE MODE` for 30 s, as a
  migration or a forgotten transaction would. Inserts wait; reads don't.
  `DB_STATEMENT_TIMEOUT=0 ./scripts/experiment.sh lock-writes` (no limit, as before),
  then `./scripts/experiment.sh lock-writes` (200 ms, the new default).

2,000 reads/s and 20 writes/s for 90 s; the fault from 30 s to about 60 s:

| | Slow Redis, 0.5 s timeout | Slow Redis, 50 ms timeout | Write lock, no statement timeout | Write lock, 200 ms statement timeout |
| --- | --- | --- | --- | --- |
| Errors | 27% (43,265) | **0** | 25% (41,328) | 0.33%: the 597 writes during the lock got 503 |
| Requests k6 couldn't start | 21,648 | 0 | 17,651 | 0 |
| Read p99 over the run | 10,000 ms | **2.7 ms** | 10,000 ms | **1.9 ms** |
| Successful reads/s during the fault | 426, 181, 92, then 0 for 15 s | 2,000 | 0 for 25 s | 2,000 |
| Writes saved after their client got an error | 26 | 0 | 15 | 0 |
| What the apps logged | Nothing | Breaker opened, then closed: once per instance | Nothing | 597 × "canceling statement due to statement timeout" |

- **Slow is worse than dead.** With the same circuit breaker that made a stopped Redis
  cost nothing, a slow Redis took down every read. No call failed, so the breaker never
  opened. A breaker counts failures, and a slow call becomes a failure only when a
  timeout says so.
- **Little's law says how fast it goes wrong.** Threads busy = requests/s × seconds
  each one holds a thread. Normally 2,000 reads/s × ~1 ms is about 2 of the 15 threads
  (3 instances × 5). With each Redis call waiting ~40 ms on average, 2,000 × 0.04 = 80
  threads; with 15, the apps could serve ~375 reads/s, and the rest queued. In the lock
  run each stuck insert held its thread for the whole 30 s: at 20 writes/s all 15 were
  taken in under a second, and the reads behind them waited too, although every one
  was in the cache.
- **Then the load balancer made it an outage.** Requests queued until nginx gave up on
  them (`proxy_read_timeout 10s`) and retried 2,000 of the reads on another instance,
  just as stuck. After one failure nginx takes an instance out for 10 s (`max_fails=1`,
  `fail_timeout=10s`, its defaults). All three were slow for the same reason, so all three
  went out, and nginx answered 43,219 requests with an instant 502, "no live upstreams".
  Removing a sick instance helps when one is sick. When a shared dependency makes them
  all sick, it removes the whole service. (Envoy caps the share it removes,
  `max_ejection_percent`, for this reason.)
- **The monitoring went blind at the same moment.** With every thread busy, Prometheus
  couldn't scrape the apps ("apps up" in the timeline went from 3 to 1, then blank), so their panels went
  empty when they mattered most. nginx's log still saw every request.
- **The fix: set each timeout from the dependency's normal latency.** Redis answers in
  well under 1 ms, so 0.5 s was 500 times normal: nothing ever failed. At 50 ms, calls
  that waited longer failed, each instance's breaker opened within about 5 s, and the
  replica served the reads (~1,900 tx/s, hit rate 0%). The trial calls every 5 s failed
  and quietly re-opened it; the first one after Redis recovered closed it, and reads
  were back on the cache 5–10 s after the slowdown ended. Read p99 during the fault was
  18–29 ms (the replica, and one core busy running Redis's scripts); the worst read took
  105 ms.
- **A statement timeout turns a stuck write into a fast 503.** Postgres cancelled each
  insert after 200 ms. It's set on the session (`statement_timeout`), so the server
  cancels the statement and the connection stays usable; a timer in the app would leave
  the statement running. 20 writes/s × 0.2 s is 4 threads busy on average, not all 15,
  and reads didn't notice. The writes still failed, as they must while the table is
  locked, but in 200 ms, with `Retry-After: 1`.
- **Without the timeouts, writes were saved after their client was told they failed:**
  26 with slow Redis, 15 with the lock. 15 is the number of threads: each held one
  stuck insert, which went through when the lock was released, long after nginx had
  answered with an error. A client that retried would get a second link. An idempotency
  key (the client names each request, and the server stores the name with the link)
  would make that retry safe; not built here.
- **How to pick a timeout:** well above the dependency's slowest normal calls, so
  healthy calls never fail, and well below what you can afford to hold a thread for:
  threads busy = requests/s × timeout. Here: Redis 50 ms, Postgres 200 ms, against ~1 ms
  normal for both.
- **Not built: a bulkhead.** With the timeout, writes still held about 4 threads during
  the lock. More writes, or a longer timeout, could still crowd out reads. A cap on
  concurrent writes per instance (a semaphore, or separate thread pools) protects reads
  whatever the timeout.

</details>

### Code generation: four ways to make a code

- **Question:** How do four ways to make a code compare?
- **Setup:** 500 writes/s for 30 s per strategy: sequence, ranges, Snowflake and random. A scanner tries the next 5 numbers after each of 200 known codes.
- **Result:** All four wrote in ~1 ms at p50. The scanner found a link with 1,000 of 1,000 guesses for sequence and ranges, and 0 for random.
- **Lesson:** What differs is coordination, not speed. Random 7-character codes need no shared counter, and nobody can walk from one to the next.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Every code so far was base62 of one Postgres sequence. That's fine on one
database, but every write asks that one primary for its id, which becomes the
problem once links are sharded across databases. And anyone with one code can walk
to the next. `CODE_STRATEGY` switches between four ways
([CONTRACT.md](CONTRACT.md#code-generation)):

`./scripts/code-generation.sh`: 500 writes/s for 30 s per strategy, through the
load balancer, 3 instances:

| `CODE_STRATEGY` | Round trips to a shared counter | Code length | Write p50 / p99 | Scanner's guesses that found a link | Ids lost |
| --- | --- | --- | --- | --- | --- |
| `sequence` | 15,000: one per link | 6 | 0.9 / 2.6 ms | 1,000 of 1,000 | 0 |
| `ranges` | **15**: one per 1,000 | 6 | 1.0 / 2.2 ms | 1,000 of 1,000 | 5 |
| `snowflake` | **3**: one per process | **10** | 0.9 / 2.2 ms | 0 of 1,000; **400 of 3,000** knowing the layout | 0 |
| `random` | **0** | 7 | 1.0 / 2.0 ms | 0 of 1,000 | 0 |

The scanner knows 200 real codes and tries the next 5 numbers after each.

- **What differs is coordination, not speed.** Writes took ~1 ms at p50 with every
  strategy; the sequence's extra round trip (~0.1 ms) disappears in that. What
  differs is how often a write must ask one shared counter: for every link, every
  1,000, once per process, or never. On one database that costs nothing. With links
  sharded across databases, the counter is the one thing every shard still shares:
  a single point of failure, and the hot spot for every write.
- **Consecutive codes can be walked.** With 200 known codes, every one of the
  scanner's 1,000 guesses found a link, with `sequence` and with `ranges`: a block
  is consecutive too. Anyone can list every link, including ones meant to be
  unlisted.
- **Snowflake ids give away more than they seem to.** The simple scan found nothing,
  but each id says when and on which worker it was made. A scanner that tries the
  next 5 ms for each of the 3 workers it has seen, counter 0, found a link with 400
  of 3,000 guesses (13%). The math agrees: each worker made 500 / 3 / 1,000 = 0.17
  ids per ms, so a given worker and millisecond was used with probability
  1 − e^−0.17 = 15%. The busier the service, the better the guesses. And the codes
  are 10 characters, long for a short link. Snowflake is for ids that must sort by
  time (posts, orders), not for codes people type.
- **Ranges trade gaps for fewer calls:** 15 calls for 15,000 links. An instance that
  stops loses what's left of its block: 5 ids here, where the blocks happened to be
  nearly used up, and up to 999 per instance per stop. Ids are cheap, so that costs
  nothing that matters. Codes from different instances are out of order.
- **Random codes need no counter, only the unique index.** Each INSERT checks it
  (`ON CONFLICT DO NOTHING`): 0 collisions in 15,000 7-character codes, as expected
  with 15,000 of 3.5 trillion taken. In a database sharded by code, that check runs
  on the shard that holds the code, so nothing is shared at all.

**Try it in the [control panel](#control-panel).** Start the load (it writes 1 link
per 100 reads), set "Codes", and Apply. The Postgres primary shows the calls to the
shared id counter per second, with a chart under it. Click the primary for its
newest codes, then "Scan for links": it tries the next 5 numbers after each of the
20 newest. At 2,000 reads/s:

| "Codes" | Counter calls/s | Newest codes | Scan |
| --- | --- | --- | --- |
| `sequence` | 19.8 | `102VeM 102VeL 102VeK` | 100 of 100 |
| `ranges` | 0 (one call per 1,000) | `aUL5BJ aUL5BI aUL5BH` | 100 of 100 |
| `snowflake` | 0 | `97NMFdK90s 97NMEZgAj6 97NMELmdRS` | 0 of 100; 0 of 300 knowing the layout |
| `random` | 0 | `90zXvls JJ43teh 39ZYPoY` | 0 of 100 |

The layout-aware scan found nothing here because the panel writes only 20 links/s:
each worker used ~0.7% of its milliseconds, against 15% at 500 writes/s. The
busier the service, the better the guesses. The switch is a setting: links keep
the codes they were made with, and every kind still redirects after a switch back.

**Collisions follow 1 / (1 − fill).** `scripts/code_collisions.rb` fills a scratch
table with 3-character random codes (238,328 possible) to 90%:

| Fill | Tries per code, measured | Math: 1 / (1 − fill), averaged |
| --- | --- | --- |
| 0–10% | 1.05 | 1.05 |
| 20–30% | 1.34 | 1.34 |
| 40–50% | 1.83 | 1.82 |
| 60–70% | 2.87 | 2.88 |
| 70–80% | 4.04 | 4.05 |
| 80–90% | 7.01 | 6.93 |

214,495 codes took 550,075 tries. For real lengths, a try collides with probability
links stored / 62^length:

| Length | Codes possible | At 1 billion links | At 10 billion | Links before even odds of a first collision |
| --- | --- | --- | --- | --- |
| 6 | 5.7 × 10^10 | 1.8% | 18% | 280,610 |
| 7 | 3.5 × 10^12 | 0.03% | 0.28% | 2,209,524 |
| 8 | 2.2 × 10^14 | 0.0005% | 0.005% | 17,397,806 |

The first collision comes early (the birthday problem): two of 2.2 million
7-character codes are likely to match. So codes cut from a hash of the URL, with no
uniqueness check, will collide well before the space is full. A collision that
costs one retry is harmless.

**What I'd choose: random 7-character codes.** No shared counter, nothing to walk,
and 0.03% of writes retry at a billion links. Ranges if codes must be as short as
possible and being walkable is acceptable; Snowflake if ids must sort by time and
length doesn't matter.

</details>

### Sharding: which shard holds a code

- **Question:** How many codes move when 3 shards become 4?
- **Setup:** `scripts/shard_moves.rb` routes 380,001 codes to 3 shards, then to 4, with modulo and with a hash ring. It moves nothing.
- **Result:** Modulo moved 75.0% of the codes. A ring with 1,000 points per shard moved 25.1%, all to the new shard.
- **Lesson:** Use a consistent-hash ring with many points per shard. With 1 point per shard, one shard of 3 held 45.1% of the codes.

<details>
<summary>The details: tables, method, and what went wrong</summary>

One Postgres primary holds every link and takes every write. Sharding splits the
links across several databases by code, so each holds a part and takes a part of
the writes. Every app instance then needs the same rule for which shard holds a
code. [apps/ruby/lib/shard_router.rb](apps/ruby/lib/shard_router.rb) has two. Both
start from one hash: the first 4 bytes of the code's MD5. It spreads neighbouring
codes (`aUL5BH`, `aUL5BI`) far apart, and every language computes the same number.

- **Modulo:** shard = hash mod N.
- **A consistent-hash ring:** each shard takes points on a circle of 2^32
  positions, at the hash of its name and a number (`shard-0#17`). A code belongs to
  the first point at or after its own hash, wrapping round past the top.

`scripts/shard_moves.rb` routes the 380,001 codes in Postgres to 3 shards, then to
4, and counts the codes whose shard changes. It moves nothing; it computes:

| Router | % of codes on each of 3 shards | % on each of 4 | Codes that move | ...between shards that were already there | Lookup |
| --- | --- | --- | --- | --- | --- |
| Modulo | 33.3 / 33.3 / 33.4 | 25.0 / 25.1 / 25.0 / 25.0 | **284,928 (75.0%)** | **190,102 (50.0%)** | 0.5 µs |
| Ring, 1 point per shard | 22.3 / **45.1** / 32.6 | 22.3 / 45.1 / 27.5 / **5.0** | 19,083 (5.0%) | 0 | 0.6 µs |
| Ring, 10 points | 43.3 / 26.8 / 30.0 | 22.5 / 21.4 / 28.0 / 28.0 | 106,411 (28.0%) | 0 | 0.6 µs |
| Ring, 100 points | 34.5 / 34.6 / 31.0 | 21.9 / 24.5 / 22.4 / 31.3 | 118,827 (31.3%) | 0 | 0.7 µs |
| Ring, 1,000 points | 33.3 / 33.2 / 33.4 | 25.0 / 25.0 / 25.0 / 25.1 | **95,329 (25.1%)** | 0 | 0.9 µs |

Where the moving codes go (from the shard in each row, to the shard in each column):

| | Modulo: to shard-0 | shard-1 | shard-2 | shard-3 | Ring, 1,000 points: to shard-3 |
| --- | --- | --- | --- | --- | --- |
| From shard-0 | - | 31,641 | 31,568 | 31,483 | 31,800 |
| From shard-1 | 31,526 | - | 31,762 | 31,670 | 31,349 |
| From shard-2 | 31,597 | 32,008 | - | 31,673 | 32,180 |

- **Modulo moves 3 codes in 4.** N is in the formula, so most answers change when
  N does. Two thirds of the moves are between shards that were already there: every
  old shard sends codes to every other. Each move is a row to copy, then delete,
  while the service keeps answering for it.
- **The ring moves only what the new shard takes**, all of it to the new shard:
  95,329 codes (25.1%) with 1,000 points per shard, about a third from each old
  shard. Old shards never trade codes.
- **Points per shard decide how even it is.** A few points cut the circle into a
  few arcs of random length. With 1 point, one shard of 3 held 45.1%, and a fourth
  took only 5.0%. With 100, the fourth took 31.3%. With 1,000, every shard held
  25.0-25.1%. More points cost a longer table to search: 0.9 µs a lookup, against
  0.5 µs for modulo, where a request takes about 1 ms.

</details>

#### Three shard databases

- **Question:** Does splitting the links over three Postgres databases change what clients wait?
- **Setup:** 2,000 reads/s with the cache off and 320 writes/s for 30 s. One database, then three shards.
- **Result:** The read p50 stayed at 0.8 ms. Each shard ran ~780 transactions/s, where one replica ran 2,010.
- **Lesson:** Sharding moved the work, not the latency. On one laptop the shards share the CPUs. Capacity comes from one machine per shard.

<details>
<summary>The details: tables, method, and what went wrong</summary>

`DB_SHARDS=3`, the default, puts the links on `shard-0`, `shard-1` and `shard-2`,
three more Postgres containers, routed by the ring above
([CONTRACT.md](CONTRACT.md#sharding)). Each shard's `urls` table has the code as its
key, with no id and no sequence: codes are random, so a shard needs nothing from any
other database to store a link. A code's click counts live on its shard, and the
click worker writes one upsert per shard, each with its own "counted up to here"
row. That keeps counting exactly once without a transaction across databases.

`db` and its replica stay, for the one-database setting (`DB_SHARDS=0`) and the
experiments that need it. `./scripts/seed.sh` writes its links to `db`, then copies
them to the shards, so the load test finds its codes with either setting. Links
made through the API afterwards are only on the side that made them.

```sh
./scripts/seed.sh                                              # db, then the shards
docker compose exec -T ruby ruby - < scripts/shard_backfill.rb # only the copy: db's links the shards don't have
DB_SHARDS=0 docker compose up -d ruby click-worker             # one database again, until the next `up`
```

The backfill copies what is on the one database to the shards:

```
urls            380,001 read,   380,001 copied (shard-0 126,626, shard-1 126,269, shard-2 127,106) in 2.7 s, 143,264 rows/s
click_counts    100,237 read,   100,237 copied (shard-0 33,281, shard-1 33,173, shard-2 33,783) in 0.5 s, 187,679 rows/s
```

`./scripts/sharding.sh`: 2,000 reads/s with the cache off (so every lookup reaches
Postgres) and 320 writes/s, for 30 s, through the load balancer:

| | Reads p50 / p99 | Writes p50 / p99 | Errors | Transactions/s on each database |
| --- | --- | --- | --- | --- |
| One database, sequence codes | 0.8 / 5.2-40.4 ms | 1.1 / 6.6-41.2 ms | 0 | primary 653, replica 2,010 |
| One database, random codes | 0.8 / 6.7 ms | 1.0 / 6.7 ms | 0 | primary 332, replica 2,010 |
| Three shards | 0.8 / 5.1-6.7 ms | 1.0 / 5.9-7.4 ms | 0 | 773, 771, 790 |

p99 ranges are over five runs of each (one run for random codes on one database).

- **Sharding moved the work, not the latency.** Each shard ran a third of the reads
  and a third of the writes, about 780 transactions/s, where one replica ran 2,010
  and the primary every write. p50 didn't change. On one laptop the shards share the
  same CPUs and disk, so there is no capacity to gain: that comes from putting each
  shard on its own machine.
- **The long tails went away with random codes on one database too.** With
  sequence codes, one database's p99 ranged from 5.2 ms to 40.4 ms between runs;
  with random codes it was 6.7 ms, inside the shards' range. So they came with the
  codes, not with having one database (one run: a hint, not proof). A sequence
  write is two transactions, `nextval` then the `INSERT` (653/s on the primary for
  320 writes/s); a random one is one (332/s).
- **Count what the database counts.** Postgres reports each connection's
  transactions at most once a second, and an idle one only after 10 s, so the
  script waits 11 s before reading the totals. Without the wait they came up 3-4% short.

</details>

#### One shard down

- **Question:** What fails when one shard of 3 stops?
- **Setup:** 2,000 reads/s and 20 writes/s, a warm cache, shard-1 stopped from 30 s to 60 s.
- **Result:** 0 read errors, because the cache answered. 199 writes got 503, about 1 in 3. Click counting stopped on every shard.
- **Lesson:** One shard down costs a third of the writes, not all of them. Progress saved on each shard made the restart safe: no click was counted twice.

<details>
<summary>The details: tables, method, and what went wrong</summary>

`./scripts/experiment.sh stop-shard`: 2,000 reads/s and 20 writes/s, the cache warm,
shard-1 stopped from 30 s to 60 s:

| | While shard-1 was down | The whole run |
| --- | --- | --- |
| Reads | 0 errors: the cache answered every one (hit rate 100%), shard-1's codes too | 0 of 180,000 failed |
| Writes | 199 got 503, about 1 in 3: the new codes that landed on shard-1 | 1,602 stored; p99 12.9 ms |
| Clicks | Counting stopped on every shard; 63,189 waited in the stream | 180,001 queued, 180,001 counted |

- **One shard down costs a third of the writes, not all of them.** With one
  database, every write fails while the primary is down (`stop-primary`).
- **The cache hides a dead shard from readers**, as it hid a dead primary. With the
  cache off, the reads of shard-1's codes would fail too.
- **Writes didn't have to fail.** The code picks the shard, so a write whose shard
  is down could draw another code, for a shard that's up. Not built yet.
- **One stream stops counting everywhere, and per-shard progress makes the restart
  safe.** The batch in flight when shard-1 stopped had already committed on shard-0
  and shard-2. On the retry, their progress rows skipped those 341 events, so
  nothing was counted twice. With shard-1 back, the worker counted the 63,189
  waiting clicks in 1.3 s. A stream per shard would have kept the other two counting.

</details>

#### Adding a fourth shard while serving

- **Question:** Can links move from 3 shards to 4 under load, with no errors and no lost click?
- **Setup:** 1,000 reads/s with the cache off and 110 writes/s for 60 s. The layout changes in steps: move, copy, switch, clean. Three runs per router.
- **Result:** Ring: 25% of the links moved in 6 s, with 0 errors and all 60,001 clicks counted. Modulo: 75% moved in 8 s.
- **Lesson:** Change the layout in steps while the apps run. New links get codes that do not move, and the click worker pauses during the copy.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Changing `DB_SHARDS` and restarting is not enough. Requests fail while the app
instances start again, and in a rolling restart some instances use 3 shards while
others use 4. And until a link is copied to its new shard, that shard doesn't have it. So the layout changes
while the apps run, in steps (CONTRACT.md,
[Adding a shard while serving](CONTRACT.md#adding-a-shard-while-serving)):

1. **The layout file.** Every app reads `runtime/shard-layout` again every second, and
   the click worker before each batch. It stands in for the config service (etcd,
   ZooKeeper) that tells every server the same shard map. Empty, it means the
   settings.
2. **Moving** (`DB_SHARDS=4`, `DB_SHARDS_FROM=3` in the file):
   - A read asks the code's new shard, then its old one.
   - A new link gets only a code that both layouts put on the same shard, so it
     never needs to move. With the ring that's 3 codes in 4, with modulo 1 in 4.
     Codes are drawn in memory, so a refused one costs nothing.
   - The click worker pauses, and the clicks wait in the stream. Click counts are the
     only rows that change after they're written, so nothing changes under the copy.
3. **Copy** ([scripts/shard_move.rb](scripts/shard_move.rb) `copy`): every click count
   and link whose shard changes, to its new shard. Counts go first, so a link that
   shows up on its new shard has its counts there already.
4. **Switch** (`DB_SHARDS=4` alone): the apps read only the new layout, and the
   worker counts the clicks that waited.
5. **Clean** (`shard_move.rb clean`): delete the moved rows from their old shards.

Nothing is deleted before step 5, and every step is safe to run again: the copy
skips links a shard already has. Before the switch, emptying the file undoes the
move, since no new link has a code that moves. After it, the way back is the
reverse move (below).

```sh
./scripts/add-shard.sh            # ring, then modulo, each under load; ~4 minutes
./scripts/add-shard.sh modulo
```

Each run starts from `db`'s links, so the script first saves each shard's tables
(as `saved_*` tables on the same shard) and puts them back at the end, with the
layout file: links made on the shards survive it.

Each router: 3 shards filled from db (383,688-383,740 links), then 60 s of 1,000
reads/s with the cache off (each redirect is a click) and 110 writes/s. The move
starts 10 s in. Three runs each:

| Router | Links moved | Copy | Clean | Whole move | Errors | Reads p99 | Clicks queued / counted | During the move |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ring | 96,551-96,577 (25%) | 1.5-1.6 s | 0.9 s | 6 s | 0 of ~66,600 | 3.2 ms | 60,001 / 60,001 | 3-5 of ~6,660 requests over 20 ms; slowest 30-42 ms |
| Modulo | 288,502-288,530 (75%) | 3.0-3.1 s | 1.4-1.5 s | 8 s | 0 of ~66,600 | 3.0-3.3 ms | 60,001 / 60,001 | 4-9 of 8,879-9,990 over 20 ms; slowest 26-35 ms |

Afterwards: 383,688 links plus every one written during the run (6,601 or 6,602),
97,229 to 97,915 on each shard, none on the wrong shard and none on two.

- **Nothing was lost, and nobody saw an error.** Every link written during the move
  is on its shard, and every one of the 60,001 clicks was counted once. The worker
  paused within a second of the layout change, with about 1,000 clicks waiting.
- **Modulo moved 3 times the rows and took twice as long.** It also reads its own
  work. Its moves go between the old shards too, so when the copy reaches a shard,
  that shard already holds the rows copied into it. It read 481,328 rows to copy
  288,516 links. The ring sends everything to the empty new shard.
- **Clients barely noticed.** During the move, 3 to 9 requests in 6,660-9,990 took
  20-42 ms, and p99 stayed where it was. Each run's slowest request (up to 72 ms)
  came in its first second, from freshly started apps, not from the move. So the
  script also reports the move's own window, from the load balancer's log.
- **Removing a shard is the same move, reversed.** `DB_SHARDS=3`, `DB_SHARDS_FROM=4`:
  shard-3's links went back to the shards they came from, the same 127,868 /
  127,485 / 128,335 as before.
- **At 100x this takes minutes, and that changes what to pause.** At this rate, 38
  million links take about 2.5 minutes to copy with the ring. The clicks wait in
  the stream for that long, and the counts fall that far behind. Links never
  change, so their writes never have to stop. A table whose rows change would need
  what Vitess and Citus do: copy while writes continue, then replay the changes
  made during the copy, and stop writes only for the final switch.

</details>

### Failover: either node can be the primary

- **Question:** How can either of the two nodes be the primary?
- **Setup:** One database (`DB_SHARDS=0`): `db` and `db-replica`, a leader record, and one start script for both nodes.
- **Result:** The apps follow a new primary with no restart. A new connection costs about 5 ms more when the first node it tries has the wrong role.
- **Lesson:** The start script is the fence. An old primary runs `pg_rewind` and follows the new one, so two primaries never take writes (split brain).

<details>
<summary>The details: tables, method, and what went wrong</summary>

On one database (`DB_SHARDS=0`) the links are on `db`, and `db-replica` streams its
changes and answers reads. Until now `db-replica` could only follow: when `db` was
down, writes failed until it came back. Now either node can be the primary:

- **The leader record.** `runtime/primary` names the primary (`db` when the file is
  missing). It stands in for the leader key that Patroni keeps in etcd, like the
  shard layout file stands in for a config service. Only the failover scripts
  write it.
- **One start script for both nodes, and it is the fence.**
  [db/node/start.sh](db/node/start.sh) runs before Postgres at every start. The node
  the record names starts as the primary. The other starts as its standby. If that
  node was a primary before (it has no `standby.signal`), it first runs `pg_rewind`,
  which undoes what it wrote that the new primary never got. So a primary that
  comes back after a failover can never take writes next to the new one (split
  brain). If `pg_rewind` fails, the node copies the primary again, but only if the
  primary is the same database.
- **Clients find the primary themselves.** The apps' connection strings list both
  nodes. When an app opens a new connection, libpq (the Postgres client library)
  keeps the first node with the role asked for:
  `target_session_attrs=read-write` for writes, `prefer-standby` for reads. Every
  reconnect asks again, so the apps follow a failover with no restart, no setting
  changed and no proxy. A reconnect costs about 5 ms more when the first node it
  tries has the wrong role.
- **The healthchecks only ask "does it answer queries?"**, in either role.
- **`wal_log_hints=on`** on both nodes, on the command line: `pg_rewind` needs it to
  find every page a primary changed. Turning it on took one restart of `db`. Before
  a rewind, the start script also writes it in `postgresql.auto.conf`: the Postgres
  that `pg_rewind` runs for crash recovery reads only the files (see the
  unplanned failover below).

</details>

#### A planned switchover

- **Question:** How long are writes down when the standby becomes the primary on purpose?
- **Setup:** 500 reads/s with the cache off and 205 writes/s for 45 s. Two switches per run, three runs.
- **Result:** No primary for 0.78-0.93 s. Writes down 627-810 ms, 39-140 writes failed, 0 reads failed, and no write was lost.
- **Lesson:** The safety check is the biggest part of the outage (0.3-0.4 s). After a switch, the reads must move back to the new standby.

<details>
<summary>The details: tables, method, and what went wrong</summary>

[scripts/switchover.sh](scripts/switchover.sh) swaps the roles with no write lost:

1. Check that the standby streams from the primary.
2. `CHECKPOINT` on the primary, while writes still work, so that its shutdown has
   little left to write. Then stop it. A clean shutdown sends the standby all the
   WAL up to its last checkpoint before it exits. Writes fail from here.
3. Check that the standby got that checkpoint: read the stopped node's control file
   (`pg_controldata`, in a throwaway container) and compare. If the standby is
   short, start the old primary again and stop.
4. Write the leader record, then promote the standby (`pg_promote()`). Writes work
   again as soon as the apps reconnect.
5. Start the old primary. Its start script runs `pg_rewind` and follows the new
   primary.

```sh
./scripts/switchover.sh             # swap the roles
./scripts/switchover.sh db          # make db the primary again; nothing to do if it is
./scripts/failover.sh switchover    # there and back under load; ~80 s
```

`failover.sh switchover`: 500 reads/s with the cache off (every read reaches
Postgres, and each redirect is a click) and 205 writes/s for 45 s. It switches to
`db-replica` 10 s in and back to `db` about 20 s later. Three runs, six switches:

| Each switch | Measured |
| --- | --- |
| No primary (`switchover.sh`'s clock) | 0.78-0.93 s: stop 0.21-0.24 s, check 0.32-0.44 s, promote 0.20-0.25 s |
| Writes down (longest gap between two 201s, load balancer log) | 627-810 ms |
| Writes that failed (503) | 39-140 |
| Reads that failed | 0 of 1,812-2,501 |
| Slowest request | 1.03-1.11 s |
| Old primary streams again | 0.33-0.39 s after it starts |
| Clicks queued / counted, whole run | 22,313-22,487, equal in every run |

Three earlier runs, the same apart from the read fix below, gave 0.96-1.20 s with
no primary, 817-1,054 ms of writes down and 92-155 failed writes. The host varies
that much from run to run.

- **No write was lost.** The stop is clean, so the standby has every committed
  write, and the script checks that before it promotes. `pg_rewind` said "no
  rewind required" every time: the old primary had nothing the new one lacked.
- **The safety check is the biggest part of the outage.** Reading the stopped
  node's control file and asking the standby takes 0.3-0.4 s of the 0.8-0.9 s. The
  first version took 0.66 s, with `docker compose run` and two queries. Patroni
  reads the control file on the node's own host, in milliseconds.
- **Reads didn't notice.** The read pool's connections were on the standby, and a
  promotion keeps them open: they just became connections to the primary.
- **But then they stayed there.** After a switch, the new primary took every read
  (322 transactions/s) and the new standby about 5: the read pool reconnects only
  when a connection breaks. Postgres 14 and later tell every open connection when
  its server is promoted (`in_hot_standby` turns `off`). So the read pool now checks
  that before it hands out a connection and reconnects, which finds the standby
  ([pg_pool.rb](apps/ruby/lib/pg_pool.rb)). A connection that finds no standby (it
  reconnected before the old primary was back) looks again 5 s later. Measured at
  300 reads/s: 6-12 s after each switch, the standby took 308-313 transactions/s
  and the primary 14-17, as before the switch.
- **Some requests waited for the connect timeout.** In the earlier runs, 2 to 5
  writes per switch waited 2.0 s, and some of them then failed. A connection
  attempt to a node that had just stopped waited for the apps' 2 s connect timeout,
  and libpq tries each node only once per attempt. The failover took under 1 s; the
  clients' timeouts set how long a request could hang.
- **Every click was counted once.** The worker writes its counts to the primary,
  and in every run the clicks counted equaled the clicks queued.

</details>

#### An unplanned failover: the watcher

- **Question:** How long until the watcher promotes the standby, and what do clients see?
- **Setup:** The same load. The primary killed, or hung for 2 s or 10 s. The watcher fails over after 3 missed checks, or after 1.
- **Result:** Killed, with 3 misses: no primary for 3.25-3.27 s, 2.87-2.88 s of it waiting for the misses. 272-503 writes failed, 0 reads.
- **Lesson:** Noticing is most of the outage. But with 1 miss, a primary that is only slow gets killed. A hung primary is worse than a dead one.

<details>
<summary>The details: tables, method, and what went wrong</summary>

[scripts/watcher.sh](scripts/watcher.sh) watches the primary and promotes the
standby when the primary stops answering. Once a second it sends the primary one
query from this machine, and it waits 1 s for the answer. When 3 checks in a row
get no answer, it:

1. Checks that the standby answers and is a standby. If not, there is nothing to
   promote, and it keeps watching.
2. Fences the old primary: `docker kill`. The primary may be only slow, not dead.
   If it wakes up after the promotion, two nodes take writes (split brain): the
   apps connect to the first node in their list that takes writes. If the kill
   fails, the watcher promotes nothing.
3. Writes the leader record.
4. Promotes the standby, and waits until it takes writes.

The old primary stays down until someone starts it. Its start script then rewinds
it and makes it the standby.

```sh
./scripts/watcher.sh                 # watch until Ctrl-C
MISSES=1 ./scripts/watcher.sh        # fail over after 1 missed check
./scripts/failover.sh kill           # the primary dies under load, then rejoins; ~90 s
./scripts/failover.sh pause          # the primary hangs for 10 s (PAUSE=2: 2 s)
```

`switchover.sh` refuses to run while the watcher runs: both would act on the same
primary. The watcher checks through each node's published port, so its `psql`
waits at least 2 s to connect (libpq counts `connect_timeout=1` as 2). A perl
`alarm` ends each check after 1 s instead.

The same load as the switchover (500 reads/s with the cache off, 205 writes/s).
`kill` is `docker kill`: the processes die and their connections close. `pause` is
`docker pause`: the processes freeze, and their connections stay open, like a
server that hangs.

| | Kill, 3 misses (3 runs) | Kill, 1 miss | Hang 10 s, 3 misses (4 runs) | Hang 2 s, 3 misses | Hang 2 s, 1 miss |
| --- | --- | --- | --- | --- | --- |
| No primary (failure to promotion) | 3.25-3.27 s | 1.20 s | 4.42-4.51 s | no failover | 2.32 s |
| The last missed check | 2.87-2.88 s | 0.84 s | 3.94-4.00 s | 1 missed only | 1.80 s |
| Fence and promote | 0.36-0.38 s | 0.34 s | 0.46-0.48 s | - | 0.50 s |
| Writes down (longest gap between two 201s) | 3.1 s | 1.0 s | 4.1-6.1 s | 2.1 s | 4.0 s |
| Writes that failed (503) | 272-503 | 103 | 36-42 | 2 | 34 |
| Reads that failed | 0 | 0 | 0 | 0 | 0 |
| Requests over 1 s | 2-690 | 225 | 844-858 | 393 | 802 |
| Slowest request | 2.1-2.3 s | 2.1 s | 6.0 s | 2.1 s | 4.0 s |
| Old primary streams again, after it starts | 1.41-1.99 s | 1.44 s | 1.37-1.65 s | - | 1.52 s |

- **Noticing is most of the outage.** Of the 3.26 s with no primary, 2.87 s was
  the wait for 3 missed checks. Fencing and promoting took 0.36 s. With 1 miss,
  the outage was 1.20 s. The planned switchover needs no noticing: 0.8-0.9 s.
- **But with 1 miss, a primary that is only slow gets killed.** A 2 s hang with 3
  misses: the watcher missed one check and waited. Writes were down 2.1 s, and 2
  failed. The same hang with 1 miss: the watcher killed a primary that was 0.2 s
  from waking up. Writes were down 4.0 s, 34 failed, and the old primary had to
  rewind and rejoin. A failover has a cost, so it must not happen for a pause the
  primary comes back from. Choose the misses from the longest normal pause (a
  checkpoint, a lock, a host that swaps) and the seconds of writes you can lose.
  Patroni's defaults are slower still: a 30 s leader lease, renewed every 10 s.
- **A hung primary is worse than a dead one.** When the primary dies, its
  connections close and writes fail at once with 503. When it hangs, its
  connections stay open and queries wait. Each app instance has 5 threads, and
  within a fraction of a second all of them waited on writes. Reads waited behind
  them, even though reads go to the standby. In one run, 101 reads finished in the
  5 s after the hang began, where 2,500 is normal. None failed: they finished in
  one burst about 2 s after the fence closed the connections. `statement_timeout`
  can't help, because the frozen server enforces it. The fixes are a timeout in
  the client, or separate thread pools for reads and writes (bulkheads). Not done
  here.
- **A connection to a node that just died can wait for the connect timeout.** In 2
  of 4 kill runs, 225-690 requests waited about 2 s. For a moment after the kill,
  Docker's DNS still gave `db`'s address. Nothing answers at that address, so a
  connection waits for the apps' 2 s connect timeout. In the other runs the
  connections were refused at once.
- **`pg_rewind` failed after a crash, in two ways, before it worked.** In step 1
  every stop was clean. A killed node needs crash recovery first, and `pg_rewind`
  runs a Postgres of its own for that. First, the killed node's `postmaster.pid`
  names PID 1, which in the new container is the start script, alive: "another
  postmaster (PID 1) running". Postgres ignores the PID in `PG_GRANDPARENT_PID`,
  and the start script now sets it. Second, that Postgres reads only the config
  files, not the command line. So it ran with `wal_log_hints` off and wrote that in
  the control file, and then `pg_rewind` refused. The start script now writes the
  setting in `postgresql.auto.conf` first. Both times the script fell back to a new
  copy of the primary: 0.5 s for this database, hours for a big one. With both
  fixes, "servers diverged ..., rewinding from last common checkpoint ..., Done!"
  in 1.4-2.0 s.
- **Every time, the old primary had WAL that the standby never got.** `pg_rewind`
  found the histories split exactly where the standby's WAL ended. The crash
  recovery always writes past that point, so this alone doesn't show lost writes.
  When the standby kept up, none of it was a confirmed write: see
  [Confirmed writes a failover loses](#confirmed-writes-a-failover-loses).
- **The worker counted each click once, but the apps dropped some.** The clicks
  counted were never fewer than the clicks queued. They were equal, or 1-9 more:
  clicks that the apps reported as `unavailable` (their Redis write timed out) but
  that Redis had in fact stored. Around a failover, some of the apps' Redis writes
  took longer than their 50 ms timeout. In two runs of the same load without a
  failover, none did. In 2 of 7 runs, 3 timeouts in a row opened the circuit
  breaker, and the apps dropped clicks for 5 s: 1,693 and 2,555 (8% and 13% of the
  run). The likely cause is the burst of requests that finish at once after the
  promotion: the timeout also counts the time a thread waits for the Ruby process.
  Not fixed here.
- **One watcher is a single point of failure, and it sees from one place.** It
  checks from this machine, through Docker's port forwarding, not over the apps'
  network. If it loses a primary that the apps still reach, it kills a healthy
  primary. That is why the fence comes before the promotion. Real setups run 3 or
  more watchers (or let the nodes watch each other through etcd, as Patroni does)
  and fail over only when a majority agrees.

</details>

#### Confirmed writes a failover loses

- **Question:** How many writes that got a 201 does a failover lose?
- **Setup:** The same load, and the primary killed. The standby keeps up, or is 5 s behind, or replication is synchronous. Each 201 is looked up afterwards.
- **Result:** Keeping up: 0 of 34,072 lost. 5 s behind: 15 lost, and 1,052-1,056 codes given to new links. Sync: 0 lost, but writes down 21.4-26.0 s.
- **Lesson:** Async replication can lose the last writes and, with a sequence, give their codes out again. Sync with one standby stops every write when that standby is gone.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Replication here is asynchronous. The primary commits a write to its own disk,
the app answers 201, and the standby gets the WAL a moment later. If the primary
dies in that moment, the standby is promoted without the write. The client was
told "saved", and the link is not there. How many writes is that?

[scripts/failover.sh](scripts/failover.sh) counts them. With `CONFIRMED=1`,
[load/writes.js](load/writes.js) logs each link it got a 201 for. After the load,
the script looks up each one on the primary of the time:

- **Lost:** the link isn't there.
- **Moved:** the code is there, but for a different long URL.

Settings make the standby fall behind before the failure, or make replication
synchronous:

```sh
./scripts/failover.sh kill                       # the standby keeps up
LAG=5 ./scripts/failover.sh kill                 # it stops receiving WAL 5 s before the kill
LAG=5 LAG_BY=replay ./scripts/failover.sh kill   # it receives the WAL, but stops applying it
SYNC=on ./scripts/failover.sh kill               # synchronous replication
SYNC=on LAG=5 ./scripts/failover.sh kill
```

`LAG_BY=receive` (the default) empties the standby's `primary_conninfo`, like a
broken network between the nodes. `LAG_BY=replay` runs `pg_wal_replay_pause()`,
like a standby that holds back replay for a long query. `SYNC=on` sets
`synchronous_standby_names = '*'` on both nodes: a commit returns only after a
standby has its WAL on disk.

The same load as before (500 reads/s with the cache off, 205 writes/s), and the
primary killed:

| | Async, the standby keeps up (4 runs) | Async, it stopped receiving 5 s before (2 runs) | Async, it stopped applying 5 s before | Sync, it keeps up | Sync, it stopped receiving 5 s before |
| --- | --- | --- | --- | --- | --- |
| Standby behind at the kill | 0 kB | 1,127-1,298 kB | 0 kB; 746 kB not applied | 0 kB | 33 kB, none of it confirmed |
| Confirmed writes (201) | 8,493-8,578 | 8,604-8,626 | 8,352 | 2,844 | 3,002 |
| **Lost** | **0** | **15** | 0 | 0 | 0 |
| **Moved** (the code now names another link) | 0 | **1,052-1,056** | 0 | 0 | 0 |
| Clicks lost (fewer counted than queued) | 0 | 2,767-2,774 (12%) | 0 | 0 | 0 |
| No primary | 2.83-2.94 s | 2.65-2.67 s | 3.93 s | 2.86 s | 2.65 s |
| Writes down (the longest gap between two 201s) | 2.7-2.8 s | 2.5 s | 3.7 s | **21.4 s** | **26.0 s** |
| Reads that failed | 0 | 0 | 0 | **9,605 (54%)** | **6,563 (43%)** |

- **When the standby kept up, a kill lost no confirmed write.** All 34,072
  confirmed writes of 4 runs were there. Async loses only the writes that are on
  the primary's disk and not yet sent. Here the primary sends each one within a
  fraction of a millisecond, so that window is very short. A slower network or a
  busy standby makes it longer.
- **When the standby had stopped receiving, the failover lost every write of
  those 5 s, and gave their codes out again.** 1,067 and 1,071 writes were
  confirmed after the standby stopped. Only 15 were gone. The new primary's
  sequence was 5 s behind too, so it gave the same ids, and so the same codes, to
  new links. For example, writes.js got a 201 for code `1046zZ` and
  `.../codes/5-109-...`. 7.8 s later, another client got a 201 for `1046zZ` and
  `.../codes/24-1-...`. A short link that someone already shared now sends people
  to someone else's URL. That is worse than a 404. The 15 were ids that the new
  primary skipped: Postgres logs a sequence 32 values ahead, so the standby's
  sequence started up to 32 past the last id it saw. With random codes (the
  default with shards), a lost link is only lost: a new random code almost never
  matches an old one. With the sequence, a failover must also move the sequence
  far ahead (`setval`) before the new primary takes writes. Not done here.
- **The clicks of those 5 s were lost too: 2,767-2,774, 12% of the run.** The
  worker committed their counts to the old primary, then deleted the events from
  the Redis stream. Its exactly-once design needs Postgres to keep what it
  committed.
- **The watcher promoted a standby 1.1-1.3 MB behind, and said nothing.** The
  primary is gone, so it can't tell how far behind the standby is. Patroni keeps
  the primary's last WAL position, and refuses to promote a standby more than
  `maximum_lag_on_failover` (1 MB by default) behind it. Then writes stay down
  until a person decides: the choice is between availability and durability. Not
  done here.
- **A standby that had stopped applying lost nothing.** It had received all the
  WAL, and a promotion applies everything received before it takes writes: here
  753 kB in under 4 ms. A standby that is behind on applying gives stale reads, not
  lost writes.
- **But the first time, the promotion took 30 s: `pg_promote()` held itself up.**
  `pg_promote()` waits inside a query until the promotion is done. That query's
  snapshot can still need row versions that a record in the backlog removes. A
  standby waits for such a query, up to `max_standby_streaming_delay` (30 s), and
  then cancels it. So the standby waited 30 s for the query that asked it to
  promote, and writes were down for 33 s. Both scripts now call
  `pg_promote(false)`, which returns at once, and then ask `pg_is_in_recovery()`
  until it says `f`. With the fix: promoted 1.39 s after the last miss, against
  0.31-0.39 s when replay is not paused. The paused standby logged the request
  1.0 s after it was sent.
- **Synchronous replication lost nothing, and took the whole site down for about
  20 s.** Before the kill, the wait for the standby cost nothing measurable on one
  machine: writes p50 0.9-1.0 ms, against 0.9-1.1 ms with async. Across zones,
  each commit would wait for a network round trip. After the promotion, the new
  primary had no standby, so every commit waited until the old primary rejoined,
  21 s after the kill. The waiting writes held every app thread. After 10 s, nginx
  timed them out (504) and marked each app instance as failed, so it refused reads
  too (502). All 4,602 reads in the 17 s after the promotion failed. When the
  standby stopped before the kill, the primary stopped confirming writes at once:
  in those 5 s, 97 writes and 282 reads finished, where 1,000 and 2,500 is normal.
  Nothing confirmed was lost, because nothing was confirmed.
- **A statement timeout doesn't end a commit's wait for the standby.** I expected
  the apps' 200 ms `statement_timeout` to end it. But Postgres stops the statement
  timer before the commit. A test on one session, with a standby name that matches
  no node: `psql` waited all of the 3 s I gave it. When the client gave up, the
  wait didn't end: the backend kept waiting, and other sessions didn't see the row.
  A cancel (`pg_cancel_backend`) ended it with "canceling wait for synchronous
  replication ... The transaction has already committed locally, but might not
  have been replicated to the standby", and the row was there. In another test,
  turning sync off released the wait, and the row appeared after its client had
  given up. So a timeout or a 504 doesn't mean that the write failed. That is one
  more reason never to repeat a write without an idempotency key.
- **Sync needs more than one standby, or something that turns it off.** With one
  standby, sync makes "the standby is gone" stop every write, just as "the primary
  is gone" does. Real setups wait for any one of two or more standbys
  (`synchronous_standby_names = 'ANY 1 (a, b)'`), so one can go. Or a manager turns
  sync off when no standby is left, as Patroni's `synchronous_mode` does, and takes
  the async risk until one is back. Client timeouts, or separate pools for reads
  and writes, keep a waiting commit from taking the reads with it. Not done here.
- **The apps' Redis breaker opened again** in 2 of these 11 runs, around the
  failover, and dropped 817 and 829 clicks, as in step 2.

</details>

#### Failover in the experiments, the panel and the dashboard

- **Question:** Do the earlier tools still work when either node can be the primary?
- **Setup:** `./scripts/experiment.sh failover`: 2,000 reads/s with the cache on and 20 writes/s, the primary killed with the watcher running. Two runs.
- **Result:** Writes down 2.37 s, 46 of 1,800 writes failed, and 0 of 180,001 reads failed. No standby for 30 s afterwards.
- **Lesson:** Label each node, and read its role from the node. After a failover, the cluster has one copy of the data until a new standby exists.

<details>
<summary>The details: tables, method, and what went wrong</summary>

Step 4 of 4: the tools from earlier weekends now know that either node can be the
primary.

- **`./scripts/experiment.sh failover`** starts the watcher before the load. At
  `FAULT_AT` it kills the primary, and it marks the watcher's promotion on the
  timeline and the dashboard. After `FAULT_FOR` it starts the old primary, which
  rejoins as the standby. At the end, the restore switches back
  (`switchover.sh`), so the next run starts from `db` again. It refuses to run
  while another watcher runs.
- **The other database experiments follow the record.** `restart-primary`,
  `stop-primary`, `stop-replica` and `lock-writes` act on the node that
  `runtime/primary` names, and on the other node as its standby. Before, they
  always broke `db`, which after a failover is the standby.
- **The dashboard shows each node and its role.** Prometheus gives each
  postgres-exporter a fixed `node` label (`db`, `db-replica`). The role comes
  from the node itself: `pg_replication_is_replica` is 0 on the primary and 1 on
  the standby. Before, the label said `role="primary"` for `db`, which a failover
  made wrong. Now the transactions panel shows `db (primary)` until the failover,
  then `db-replica (primary)`. The lag panel shows whichever node is the standby.
  A new panel, "Postgres roles", draws a row for each node: primary, standby or
  down.
- **`timeline.py` follows the roles too.** "primary tx/s" and "replica tx/s" are
  the transactions of whichever node had that role at the time.
- **The panel draws the roles.** The top Postgres box is the primary that the
  leader record names, whichever node that is. Its actions add Kill the primary,
  Switch over, and Start or Stop the watcher. The watcher's output goes to
  `runtime/watcher.log`, and clicking the
  primary shows its last line. Switch over is refused while the watcher runs, as
  `switchover.sh` refuses. Ctrl-C stops a watcher that the panel started, and
  leaves the roles as they are.

```sh
./scripts/experiment.sh failover                 # ~3 minutes
FAULT_FOR=10 ./scripts/experiment.sh failover    # the old primary rejoins after 10 s
```

The experiment's default load: 2,000 reads/s with the cache on, 20 writes/s, 90 s.
Two runs:

| | Run 1 | Run 2 |
| --- | --- | --- |
| The watcher: first miss, then promoted | 2.36 s later (0.33 s after the 3rd miss) | 2.34 s later (0.30 s after the 3rd miss) |
| Writes down (the gap between two 201s) | 2.37 s | 2.37 s |
| Writes that failed | 46 of 1,800 | 46 of 1,800 |
| Writes saved / clients got a 201 | 1,754 / 1,754 | 1,754 / 1,754 |
| Slowest write | 2,024 ms | 233 ms |
| Reads that failed | 0 of 180,001 | 0 of 180,001 |
| Reads p99 / slowest | 6.4 / 82 ms | 6.3 / 93 ms |
| Clicks dropped by the apps | 6,782 (3.8%) | 116 (0.06%) |
| Clicks counted - queued | +14 | +12 |

What it showed:

- **With the cache on, reads didn't notice.** Every read was a cache hit, so no
  read needed Postgres. `failover.sh` turns the cache off to make reads reach the
  database. There too, no read failed.
- **The outage was shorter than with `failover.sh` (2.4 s, against 2.8-3.3 s),
  but only by chance.** In both runs a check was in progress when the kill came,
  so the first miss was at the kill. The 3 misses then took 2 s. A kill just
  after a check adds up to 1 s.
- **There was no standby for 30 s.** From the promotion until the old primary
  rejoined, the timeline's "replica tx/s" is empty, and the roles panel shows
  `db` as down. Reads that miss the cache then go to the primary
  (`prefer-standby` falls back to it). In a real failover, a node that died
  doesn't come back by itself. A new standby must be made, or the cluster runs
  with one copy of the data.
- **One write in run 1 took 2.0 s**, most likely the apps' 2 s connect timeout,
  as in step 2.
- **The apps' Redis breaker opened again in run 1**, around the failover: 6,782
  clicks dropped. That is close to what two of the three apps drop in their
  breaker's 5 s open. In run 2, only 116 Redis writes timed out. The counts came
  out 12-14 above the clicks queued: clicks that the apps reported as
  `unavailable` but that Redis had stored. The experiment's summary now says so,
  where before it said "counted twice". The worker's `click_progress` rules out
  double counts.

</details>
