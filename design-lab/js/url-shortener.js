// The URL shortener, as a scenario for the bench: its goals, what the lab measured
// about each block, and the missions. A mission is one of the lab's questions:
// build it, load it, break it, then compare with the real result. Every number
// and every command comes from url-shortener/README.md and EXPERIMENTS.md.
//
// Another design problem is another file like this one (see ../README.md).
(function () {
  const Lab = (window.Lab = window.Lab || {});
  const D0 = Lab.design;

  // --- Starting benches, one per stretch of the story -------------------------------
  const oneBox = (reads) => D0({ nodes: ['client', 'app', 'db'], edges: ['client>app', 'app>db'], cfg: { client: { reads: reads || 1000 } } });
  const scaled = (reads, more) => D0(Object.assign({
    nodes: ['client', 'lb', 'app', 'db'], edges: ['client>lb', 'lb>app', 'app>db'],
    cfg: { client: { reads }, app: { n: 3 } },
  }, more));
  const cached = (reads, app, more) => D0(Object.assign({
    nodes: ['client', 'lb', 'app', 'db', 'cache'], edges: ['client>lb', 'lb>app', 'app>db', 'app>cache'],
    cfg: { client: { reads }, app: Object.assign({ n: 3 }, app) },
  }, more));
  const FIXED = { n: 3, fallback: true, redisTimeout: 50 };
  const counted = (reads, app, db) => D0({
    nodes: ['client', 'lb', 'app', 'db', 'cache', 'queue', 'worker'],
    edges: ['client>lb', 'lb>app', 'app>db', 'app>cache', 'app>queue', 'queue>worker', 'worker>db'],
    cfg: { client: { reads }, app: Object.assign({}, FIXED, { limiter: true }, app), db: db || {} },
  });
  const withStandby = (reads) => D0({
    nodes: ['client', 'lb', 'app', 'db', 'cache', 'replica', 'queue', 'worker'],
    edges: ['client>lb', 'lb>app', 'app>db', 'app>cache', 'db>replica', 'app>replica', 'app>queue', 'queue>worker', 'worker>db'],
    cfg: { client: { reads }, app: Object.assign({}, FIXED, { limiter: true }) },
  });
  const full = () => D0({
    nodes: ['client', 'edge', 'lb', 'app', 'db', 'cache', 'queue', 'worker'],
    edges: ['client>edge', 'edge>lb', 'lb>app', 'app>db', 'app>cache', 'app>queue', 'queue>worker', 'worker>db'],
    cfg: { client: { reads: 2000 }, app: Object.assign({}, FIXED, { limiter: true, codes: 'random' }), db: { shards: 3 } },
  });

  const path = (x) => (x.wired('client', 'edge') && x.has('edge') ? ['edge'] : []).concat(x.M.viaLb ? ['lb'] : []);
  const dead = (x) => x.D.appUp.slice(0, x.c.app.n).some((u) => !u);
  const standbyTx = (x) => x.M.tx[x.M.standby], primaryTx = (x) => x.M.tx[x.M.primary];

  Lab.SCENARIO = {
    id: 'url-shortener',
    name: 'URL shortener',
    brief: 'A Bitly-style link shortener: POST /shorten makes a short link, GET /{code} redirects, and every click is counted.',
    numbers: [
      ['4,000', 'reads a second'], ['12,000', 'at peak'], ['40', 'writes a second'], ['100 ms', 'p99 goal'],
    ],
    start: () => oneBox(1000),
    presets: [
      ['One box', 'A client, one app, one Postgres: where the lab began.', () => oneBox(1000)],
      ['Scaled out, with a cache', 'A load balancer, 3 apps, Redis and Postgres.', () => cached(2000, FIXED)],
      ['The lab as it runs now', 'The edge, 3 apps, Redis, 3 shards, and the click pipeline.', full],
    ],

    // The requirements, as lights that follow the bench.
    goals: [
      { id: 'p99', text: 'p99 under 100 ms', test: (x) => (!x.M.on || x.M.p99 == null ? (x.M.on && x.M.readErr > 0 ? 'bad' : 'idle') : x.M.p99 < 100 ? 'ok' : 'bad') },
      { id: 'errors', text: 'Errors under 1%', test: (x) => (!x.M.on ? 'idle' : (x.M.readErr + x.M.writeErr) / (x.M.reads + x.M.writes) < 0.01 ? 'ok' : 'bad') },
      { id: 'clicks', text: 'Every click counted', test: (x) => (!x.M.on ? 'idle' : x.M.counting && x.M.edgeAnswered < 1 && x.M.dropped < 1 ? 'ok' : 'bad') },
      { id: 'codes', text: 'Codes a stranger cannot walk', test: (x) => (x.c.app.codes === 'random' ? 'ok' : 'bad') },
      { id: 'failover', text: 'A dead database does not stop writes', test: (x) => (!x.M.sharded && x.M.watching && x.M.repl && x.M.inSync ? 'ok' : 'bad') },
    ],

    // What the lab measured about each block.
    facts: {
      client: 'The mix is 100 reads per write. The estimate: 4,000 reads and 40 writes a second on average, 3 times that at peak.',
      edge: 'About 75 µs of CPU per request. With hot traffic and its cache on, it answered 89.5% of the redirects, and hid as many clicks.',
      lb: 'About 0.1 ms of CPU per request. With one app instance killed at 2,000 to 6,000 req/s, 0 requests failed: nginx retried them.',
      app: 'One instance took about 3,300 reads/s. Three took about 6,000, not 9,900: they share the laptop\'s cores.',
      cache: 'At 5,000 req/s it took Postgres from 77% to 6% CPU. A cached link takes 177 bytes.',
      db: 'One Postgres took 9,300 single-row inserts a second on one connection, and 65,000 on 32. The estimate needs 40.',
      replica: 'Cache off, 6,000 req/s: it took the primary from 64% to 2% CPU. While it kept up, a failover lost 0 of 34,072 confirmed writes.',
      queue: 'A click event is 14 bytes. Killed for 10 s: 30,052 clicks were dropped at the door, and 0 of the queued ones were lost.',
      worker: 'About 90,000 clicks took 116 commits when it waited 0.5 s for fuller batches, and 52,230 when it did not.',
      watcher: '3 missed checks: no primary for 3.25 s. 1 missed check: 1.2 s, but it also killed a primary that only hung for 2 s.',
    },

    // Gaps in a design, said plainly. Shown when nothing is selected.
    lint: function (x) {
      const { c, has, wired } = x, out = [];
      const cacheUsed = has('cache') && wired('app', 'cache') && c.cache.on;
      if (!cacheUsed) out.push('No cache: every read goes to Postgres.');
      if (c.app.n === 1) out.push('One app instance: when it dies, everything stops.');
      if (cacheUsed && !c.app.fallback) out.push('The app has no fallback: when Redis stops, every read fails.');
      if (cacheUsed && c.app.redisTimeout === 500) out.push('The app waits up to 0.5 s for Redis: a slow Redis will hold every thread.');
      if (!c.app.limiter && !(has('edge') && wired('client', 'edge') && c.edge.limit)) out.push('No rate limit: one client can flood POST /shorten.');
      if (!(has('queue') && has('worker') && wired('app', 'queue') && wired('queue', 'worker') && wired('worker', 'db'))) out.push('Nothing counts the clicks. The requirements ask for a count per link.');
      if (has('edge') && wired('client', 'edge') && c.edge.cache) out.push('The edge caches redirects: a cached redirect hides its click.');
      if (c.app.codes !== 'random') out.push(c.app.codes === 'snowflake' ? 'Snowflake ids: 10 characters, and guessable by someone who knows the layout.' : 'Codes come in order: a stranger can walk from one link to the next.');
      if (has('db') && c.db.shards > 1) out.push('The lab\'s shards have no standby yet: a dead shard takes its codes\' writes with it.');
      else if (has('db') && !(has('replica') && wired('db', 'replica'))) out.push('One Postgres and no standby: when it dies, writes stop until someone starts it.');
      else if (has('replica') && !(has('watcher') && wired('watcher', 'db'))) out.push('A standby but no watcher: a failover needs a person.');
      if (has('replica') && wired('db', 'replica') && !wired('app', 'replica')) out.push('The app is not wired to the standby: it cannot read from it, or find it after a failover.');
      if (has('replica') && !wired('db', 'replica')) out.push('The standby follows nobody. Wire Postgres to it, so it copies the links.');
      return out;
    },

    chapters: ['Weekends 1 and 2: scale it, measure it, break it', 'Weekend 3: clicks and the edge', 'Weekend 4: scale the data', 'Past the laptop'],

    missions: [
      {
        id: 'one-box', chapter: 0, title: 'One box',
        question: 'How many reads per second can one app instance serve?',
        steps: ['The simplest design that works is on the bench: a client, one app, one Postgres.',
          'Raise Reads per second, a step at a time.',
          'The ceiling is where p99 passes 100 ms. Look at the errors when you get there.'],
        checks: [
          { text: '1,000 reads/s or more, p99 under 100 ms', hold: 3, test: (x) => x.M.readOk >= 990 && x.M.p99 < 100 },
          { text: 'Find the ceiling: one instance, p99 over 100 ms', hold: 2, test: (x) => x.M.usable === 1 && x.M.p99 > 100 && x.M.readErr === 0 },
        ],
        measured: 'About 3,300 reads/s. At 3,500, p99 was 111 ms. Postgres never passed 24% CPU: the app\'s one core is the limit. Past the ceiling nothing errors. Requests queue, and latency explodes.',
        say: 'The app\'s CPU limits the reads, not the database. More reads need more app instances first.',
        rerun: 'RUBY_REPLICAS=1 CACHE_ENABLED=false docker compose up -d   # then: ./scripts/ceiling.sh',
        section: 'Baseline: 1 Ruby instance (1 vCPU), no cache',
        setup: () => oneBox(1000),
      },
      {
        id: 'scale-out', chapter: 0, title: 'Scale out',
        question: 'Do 3 app instances serve 3 times the reads?',
        steps: ['Set the app to 3 instances: select it, or drop two more App servers on it.',
          'Look at the three meters. Only one moves: a client calls one address.',
          'Drop a Load balancer on the wire between the client and the app.',
          'Raise the reads until p99 passes 100 ms again.'],
        checks: [
          { text: '3 instances behind a load balancer', test: (x) => x.c.app.n >= 3 && x.M.viaLb },
          { text: '5,000 reads/s answered, p99 under 100 ms', hold: 3, test: (x) => x.M.viaLb && x.M.readOk >= 4950 && x.M.p99 < 100 },
          { text: 'Find the new ceiling with 3 instances', hold: 2, test: (x) => x.M.viaLb && x.M.usable === 3 && x.M.p99 > 100 },
        ],
        measured: 'About 6,000 reads/s: 1.8 times one instance, not 3 times. The instances share the laptop\'s cores, so each request cost more CPU: 273 µs alone, about 460 µs with three. In the cloud this is a noisy neighbour.',
        say: 'Stateless apps scale out behind a load balancer. Measure the gain: it is rarely the full multiple.',
        rerun: './scripts/ceiling.sh   # and ./scripts/cpu-per-request.sh',
        section: 'Scale out: 3 Ruby instances (1 vCPU each), no cache',
        setup: () => oneBox(2000),
      },
      {
        id: 'kill-app', chapter: 0, title: 'Kill an instance',
        question: 'How many requests fail when an app instance dies?',
        steps: ['With 2,000 reads/s running, select the app and kill one instance.',
          'Watch the errors. nginx retries a failed request on another instance.',
          'Start it again. Then raise the load to 6,000 and kill one again.'],
        checks: [
          { text: 'One instance dead at 2,000 reads/s or more: 0 errors', hold: 4, test: (x) => x.M.viaLb && dead(x) && x.M.reads >= 2000 && x.M.readErr === 0 && x.M.usable > 0 },
          { text: 'See the survivors overload: one dead, p99 over 100 ms', hold: 2, test: (x) => x.M.viaLb && dead(x) && x.M.usable > 0 && x.M.p99 > 100 },
        ],
        measured: '0 requests failed at 2,000, 5,000 or 6,000 req/s. At 6,000 the two survivors overloaded (87% CPU each before): p99 was 1.3 s until the third came back.',
        say: 'Plan for N+1. Each of 3 instances must stay under about 67% at peak, so that two can carry the load.',
        rerun: './scripts/experiment.sh kill-app   # then: RATE=6000 ./scripts/experiment.sh kill-app',
        section: 'Break it: kill one app instance',
        setup: () => scaled(2000),
      },
      {
        id: 'cache', chapter: 0, title: 'Add a cache',
        question: 'What does Redis buy us?',
        steps: ['Drag a Redis cache onto the bench, then wire the app to it: drag from the dot on the app\'s right edge.',
          'Watch Postgres transactions fall while the cache fills.',
          'Warm cache reads every code once, if you do not want to wait.'],
        checks: [
          { text: 'The app looks in Redis first', test: (x) => x.M.cacheState === 'up' },
          { text: 'Hit rate over 90% at 5,000 reads/s', hold: 3, test: (x) => x.M.hit > 0.9 && x.M.reads >= 5000 },
          { text: 'Postgres answers under 600 reads a second', hold: 2, test: (x) => x.M.hit > 0.5 && x.M.reads >= 5000 && x.M.misses < 600 },
        ],
        measured: 'At 5,000 req/s the cache took Postgres from 77% to 6% CPU. The ceiling did not move: the app is still the limit.',
        say: 'Cache-aside: read Redis first, and fill it from Postgres after a miss. It protects the database. It does not make the app faster.',
        rerun: 'RATE=5000 READ_REPLICA_ENABLED=false CACHE_ENABLED=false ./scripts/experiment.sh none   # then with the cache on',
        section: 'Cache-aside: 3 Ruby instances, cache off vs. on',
        setup: () => scaled(5000),
      },
      {
        id: 'stop-redis', chapter: 0, title: 'Stop Redis',
        question: 'Redis stops. Does the app fall back to Postgres, or fall over?',
        steps: ['With the load running, select Redis and stop it. Watch the errors.',
          'Start Redis. Then select the app, and set If Redis does not answer to read Postgres.',
          'Stop Redis again.',
          'Start it once more: it comes back empty.'],
        checks: [
          { text: 'See it fall over: Redis down, reads failing', hold: 1, test: (x) => x.M.cacheState === 'down' && x.M.readErr > 100 },
          { text: 'Fix it: Redis down for 5 s, 0 errors', hold: 5, test: (x) => x.M.cacheState === 'down' && x.c.app.fallback && x.M.reads >= 1000 && x.M.readErr === 0 },
          { text: 'Redis is back, and the hit rate climbs from 0', hold: 1, test: (x) => x.D.flags.cacheRestarted && x.c.app.fallback && x.M.cacheState === 'up' && x.M.hit > 0.01 },
        ],
        measured: 'Before the fix every read failed, and p99 was 3 s. After it: 0 errors, and Postgres took about 2,000 reads a second while Redis was down. Redis came back empty: 0.94% hits 10 s later.',
        say: 'A cache must be optional. On a cache error, read the database, and stop asking the cache for a while (a circuit breaker).',
        rerun: 'DB_SHARDS=0 ./scripts/experiment.sh stop-redis',
        section: 'Break it: stop Redis mid-test',
        setup: () => cached(2000, { n: 3 }),
        warm: true,
      },
      {
        id: 'hot-keys', chapter: 0, title: 'A cache too small',
        question: 'The cache holds 9% of the codes. What is the hit rate?',
        steps: ['Select Redis and set its size to 3 MB: about 8,500 of the 100,000 codes.',
          'Let the hit rate settle.',
          'On the load bar, set Which codes to hot keys.'],
        checks: [
          { text: '3 MB, every code equally likely: hit rate under 15%', hold: 3, test: (x) => x.c.cache.size === 'small' && !x.c.client.hot && x.M.cacheState === 'up' && x.M.reads >= 1000 && x.M.hit < 0.15 },
          { text: '3 MB, hot keys: hit rate over 85%', hold: 3, test: (x) => x.c.cache.size === 'small' && x.c.client.hot && x.M.hit > 0.85 },
        ],
        measured: '8% hits with even reads. 91% when 90% of the reads went to 1% of the codes. With room for every code: about 100% both ways.',
        say: 'What a cache gives depends on how the reads spread. Real traffic is skewed, which is why a small cache works.',
        rerun: 'CACHE_MAXMEMORY=3mb ./scripts/experiment.sh none   # then: CACHE_MAXMEMORY=3mb HOT_SHARE=90 ./scripts/experiment.sh none',
        section: 'Hot keys: 90% of reads to 1% of codes',
        setup: () => cached(2000, FIXED),
        warm: true,
      },
      {
        id: 'replica', chapter: 0, title: 'A read replica',
        question: 'What does a second Postgres buy us?',
        steps: ['Drag a Standby onto the bench. Wire Postgres to it (replication), and the app to it (reads).',
          'Take the cache out of the picture: select Redis and switch Used by the apps to off.',
          'Compare the two Postgres boxes.',
          'Stop the standby. Where do the reads go?'],
        checks: [
          { text: 'The standby copies the primary, and the app can read it', test: (x) => x.M.repl && x.wired('app', 'replica') },
          { text: 'The standby answers the reads: the primary runs under 200 tx/s', hold: 3, test: (x) => x.M.repl && x.M.reads >= 3000 && standbyTx(x) > 2500 && primaryTx(x) < 200 },
          { text: 'Stop the standby: the reads move to the primary, 0 errors', hold: 3, test: (x) => x.M.repl && !x.D.up[x.M.standby] && x.M.reads >= 3000 && x.M.readErr === 0 && primaryTx(x) > 2500 },
        ],
        measured: 'Cache off, 6,000 req/s: the primary went from 64% to 2% CPU, and the replica took 63%. With the replica stopped, 0 of 181,802 reads failed.',
        say: 'A replica takes reads off the primary. A link that is not on the replica yet must be looked up on the primary (read your own writes).',
        rerun: 'RATE=6000 CACHE_ENABLED=false ./scripts/experiment.sh none   # and: ./scripts/experiment.sh stop-replica',
        section: 'Read replica: 3 Ruby instances, cache off, replica off vs. on',
        setup: () => cached(5000, FIXED),
        warm: true,
      },
      {
        id: 'flood', chapter: 0, title: 'A flood of writes',
        question: 'One client floods POST /shorten. Do the readers notice?',
        steps: ['Select the client and set One client floods writes to 3,000/s.',
          'Watch the readers\' p99, and the junk links.',
          'Select the app and turn on Rate limit writes per client. Its buckets live in Redis.',
          'Then drop an Edge on the wire in front of the load balancer, and compare the app\'s CPU.'],
        checks: [
          { text: 'See the flood hurt: junk links stored, readers\' p99 over 100 ms', hold: 2, test: (x) => x.M.flood > 0 && x.M.floodStored > 1000 && x.M.p99 > 100 },
          { text: 'Limit it in the app: under 5 flood writes a second stored', hold: 3, test: (x) => x.M.flood > 0 && x.M.floodAtApp > 1000 && x.M.refusedApp > 1000 && x.M.floodStored < 5 },
          { text: 'Refuse it at the edge: under 50 flood writes a second reach the apps', hold: 3, test: (x) => x.M.flood > 0 && x.M.refusedEdge > 1000 && x.M.floodAtApp < 50 },
        ],
        measured: 'No limiter, 3,000 writes/s: readers\' p99 was 1.4 s, and 170,644 junk links were stored. With the limiter: 59 links, p99 26 ms. Through the edge, 650 of 180,000 writes reached the apps, and their CPU fell from 2.64 to 1.15 cores. A refusal cost about 60 µs at the edge, and 620 µs in the app.',
        say: 'A token bucket per client. And refuse as early as you can: a refusal at the edge costs a tenth of one in the app.',
        rerun: './scripts/experiment.sh write-flood   # also with RATE_LIMIT_ENABLED=false, and with BASE=http://localhost:8081',
        section: 'Rate limiting: one client floods POST /shorten',
        setup: () => cached(2000, FIXED),
        warm: true,
      },
      {
        id: 'clicks', chapter: 1, title: 'Count the clicks',
        question: 'How do you count every click, when a redirect must not wait for a database write?',
        steps: ['Drag a Click queue and a Click worker onto the bench.',
          'Wire app → queue → worker → Postgres.',
          'Kill the worker for 10 s. Watch the queue, and the redirects.',
          'Start it again.'],
        checks: [
          { text: 'Clicks are counted: app → queue → worker → Postgres', hold: 2, test: (x) => x.M.counting && x.M.reads > 0 && x.M.counted > 0.8 * x.M.redirects },
          { text: 'Worker dead: 5,000 clicks wait, redirects have 0 errors', test: (x) => !x.D.up.worker && x.M.backlog > 5000 && x.M.readErr === 0 },
          { text: 'Worker back: the queue is empty again', hold: 1, test: (x) => x.D.up.worker && x.M.counting && x.M.backlog < 3000 && x.D.tot.counted > 5000 },
        ],
        measured: 'Worker killed for 30 s: no redirect noticed. 53,065 clicks waited, 27 s behind. Started again, it caught up in 0.94 s. Batches only formed when the worker waited 0.5 s after a part-full one: 116 commits for 90,000 clicks, not 52,230.',
        say: 'A redirect adds one event to a queue. A worker counts the events in batches, like a shop that counts its till once an hour.',
        rerun: './scripts/experiment.sh kill-worker   # and: ./scripts/click-batching.sh',
        section: 'Click tracking: a queue, a worker, and batches that don\'t form by themselves',
        setup: () => cached(2000, Object.assign({}, FIXED, { limiter: true })),
        warm: true,
      },
      {
        id: 'edge', chapter: 1, title: 'Cache at the edge',
        question: 'What does caching redirects at the edge save, and what does it cost?',
        steps: ['Drop an Edge on the wire between the client and the load balancer.',
          'Set Which codes to hot keys.',
          'Select the edge and set Cache redirects to yes. Compare the app\'s CPU.',
          'Now look for the clicks the edge answered.'],
        checks: [
          { text: 'The edge answers over 80% of the reads', hold: 3, test: (x) => x.M.reads > 0 && x.M.edgeAnswered / x.M.reads > 0.8 },
          { text: 'Find the cost: 5,000 clicks that nobody counted', test: (x) => x.D.tot.hidden > 5000 },
        ],
        measured: 'Hot traffic: the edge answered 89.5% of the reads. The apps\' CPU fell 85%, and p99 went from 7.8 to 1.5 ms. And 80,528 clicks were never counted: exactly the hits. With even reads it answered 24.9%.',
        say: 'A CDN answers most redirects near the user. But a cached redirect hides its click, so the counts must come from the CDN\'s logs.',
        rerun: 'EDGE_CACHE_SECONDS=0 ./scripts/edge-cache.sh   # then: HOT_SHARE=90 ./scripts/edge-cache.sh',
        section: 'The edge: a second nginx in place of a CDN',
        setup: () => counted(2000),
        warm: true,
      },
      {
        id: 'codes', chapter: 2, title: 'Short codes',
        question: 'Four ways to make a code. Which ones can a stranger walk?',
        steps: ['Select the app. Codes come from a sequence: every new link asks one shared counter.',
          'Press Scan for links. A scanner guesses the 1,000 codes next to a known one.',
          'Set Codes come from to random, and scan again.'],
        checks: [
          { text: 'Scan counter codes: every guess is a link', test: (x) => x.D.flags.scanWalk },
          { text: 'Scan random codes: none found', test: (x) => x.D.flags.scanRandom },
        ],
        measured: 'Each method wrote a link in about 1 ms. Calls to the shared counter for 15,000 links: 15,000 with a sequence, 15 with ranges, 3 with Snowflake ids, 0 with random codes. The scanner found a link with every guess for sequence and ranges, 13% for Snowflake, and none for random.',
        say: '7 random base62 characters: 3.5 trillion codes, no counter, and nothing to count from. A code is still not a password.',
        rerun: './scripts/code-generation.sh',
        section: 'Code generation: four ways to make a code',
        setup: () => counted(2000, { codes: 'sequence' }),
        warm: true,
      },
      {
        id: 'shards', chapter: 2, title: 'Three shards',
        question: 'The links are split over 3 databases. One stops: what fails?',
        steps: ['Select Postgres and set Links on to 3 shards. Shards take only random codes.',
          'Stop shard-1. Watch the writes, then the reads, then the click queue.',
          'Start it. Then add a fourth shard while the load runs.'],
        checks: [
          { text: '3 shards share the work', hold: 2, test: (x) => x.M.sharded && x.M.k >= 3 && x.M.on && x.M.writeErr === 0 && x.M.writeOk > 0 },
          { text: 'One shard down: about 1 write in 3 fails', hold: 2, test: (x) => x.M.sharded && x.M.writes > 0 && x.M.writeErr / x.M.writes > 0.2 && x.M.writeErr / x.M.writes < 0.5 },
          { text: 'Add a fourth shard while serving', test: (x) => x.D.flags.addedShard },
        ],
        measured: 'One shard of 3 down for 30 s: reads had 0 errors (the warm cache answered), and 199 writes got 503, about 1 in 3. Click counting stopped on every shard: one stream for all. From 3 shards to 4, the hash ring moved 25% of the links in 6 s with 0 errors. Modulo moved 75%.',
        say: 'Shard by a hash of the code on a consistent-hash ring, so a new shard takes only its share. Shard because of the time to copy a database, not because of its writes.',
        rerun: './scripts/experiment.sh stop-shard   # and: ./scripts/add-shard.sh',
        section: 'Sharding: which shard holds a code',
        setup: () => counted(2000, { codes: 'random' }),
        warm: true,
      },
      {
        id: 'failover', chapter: 2, title: 'Failover',
        question: 'The primary dies. How long are writes down, and are confirmed links lost?',
        steps: ['The bench has one database and its standby. Drag a Watcher on, and wire it to Postgres.',
          'Kill the primary. The log times the gap in writes.',
          'Start the old primary: it comes back as the standby.',
          'Hold the standby 5 s behind, and kill the primary again.',
          'Last, set the standby to sync and stop it.'],
        checks: [
          { text: 'The watcher promotes the standby: writes come back by themselves', test: (x) => x.D.flags.autoFailover },
          { text: 'Fail over with the standby 5 s behind: confirmed links are lost', test: (x) => x.D.flags.lostWrites },
          { text: 'Sync replication with no standby: every write waits', hold: 1, test: (x) => x.c.replica.mode === 'sync' && x.M.syncHang && x.M.writes > 0 },
        ],
        measured: 'The watcher noticed after 3 missed checks, 1 s apart: no primary for 3.25 s, writes down 3.1 s, 0 reads failed. While the standby kept up, 0 of 34,072 confirmed writes were lost. With it 5 s behind, about 1,070 went wrong, and 1,052 of their codes went to new links (the counter was behind too). Sync replication lost none, but with no standby left every write waited: down 21 to 26 s.',
        say: 'Async replication can lose the last writes. Sync loses none, but with one standby the loss of either node stops every write. And fence the old primary before you promote, so two never take writes at once.',
        rerun: './scripts/experiment.sh failover   # and: LAG=5 ./scripts/failover.sh kill, SYNC=on ./scripts/failover.sh kill',
        section: 'Failover: either node can be the primary',
        setup: () => withStandby(2000),
        warm: true,
      },
      {
        id: 'peak', chapter: 3, title: 'The peak',
        question: 'Can your design take 12,000 reads a second, and lose any one part?',
        steps: ['Set 12,000 reads/s: the estimate\'s peak, twice what the lab\'s laptop can serve.',
          'Hold p99 under 100 ms with no errors.',
          'Then kill an app instance. Then stop Redis. The reads must not notice.'],
        checks: [
          { text: '12,000 reads/s answered, p99 under 100 ms', hold: 5, test: (x) => x.M.readOk >= 11900 && x.M.p99 < 100 },
          { text: 'The same with one app instance dead', hold: 5, test: (x) => dead(x) && x.M.readOk >= 11900 && x.M.p99 < 100 },
          { text: 'The same with Redis stopped', hold: 5, test: (x) => x.M.cacheState === 'down' && x.M.readOk >= 11900 && x.M.p99 < 100 },
        ],
        measured: 'The lab never ran this one: its laptop tops out near 6,000 reads/s. Its estimate is 12,000 ÷ 2,000 per instance = 6 app instances, plus 1 spare. The bench only extends the laptop\'s numbers, so treat what you see here as a guess to check.',
        say: 'Size for the peak with one part missing. Then say which part fails next, and how you would measure it.',
        rerun: 'RATE=6000 ./scripts/experiment.sh kill-app   # the nearest the laptop gets',
        section: 'Back-of-envelope numbers',
        setup: () => full(),
        warm: true,
      },
    ],

    // What the bench could cover next: the problems in CHECKLIST.md, "Beyond the URL shortener".
    problems: [
      { name: 'URL shortener', state: 'On the bench', note: 'Read-heavy lookups by key. 14 missions, every number measured in the lab.' },
      { name: 'News feed', state: 'Not built yet', note: 'Fan-out on write or on read. Reuses the load balancer, apps, cache, queue and worker. New blocks: a fan-out worker, a timeline cache per user.' },
      { name: 'Chat', state: 'Not built yet', note: 'Connections, delivery, ordering. New blocks: a connection gateway that holds WebSockets, a message log, presence.' },
      { name: 'Typeahead', state: 'Not built yet', note: 'A prefix index and a cache. New blocks: a trie or prefix index, an aggregator that rebuilds it from the query log.' },
      { name: 'Web crawler', state: 'Not built yet', note: 'A frontier, politeness, dedup. New blocks: a URL frontier, fetchers, a seen-set, a per-host scheduler.' },
    ],
  };
  Lab.SCENARIO.path = path;
})();
