// The model behind the bench. It is not the lab: it is arithmetic that follows
// requests through whatever is wired up, with constants taken from what the lab
// measured (url-shortener/README.md, "Results"). It answers "what would happen,
// roughly", so you know what to look for when you run the real experiment.
//
// No DOM in this file: step() takes the design and the running state, and returns
// what users saw and what happened inside during one slice of time.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // Every constant, with the measurement it comes from.
  const CAL = (Lab.CAL = {
    codes: 100000,        // links seeded by scripts/seed.sh
    hotCodes: 1000,       // "hot keys": 1% of the codes...
    hotShare: 0.9,        // ...get 90% of the reads
    appAlone: 3750,       // reads/s where one instance is full: p99 111 ms at 3,500
    appTwo: 2800,         // each of 2 on the laptop: p99 1.3 s at 6,000 with one of 3 killed
    appShared: 2200,      // each of 3 or more: p99 93 ms at 6,000, 1.7 s at 8,000
    writeCost: 1.8,       // an accepted write, in reads: 3,000 unlimited writes/s took readers' p99 to 1.4 s
    refuseCost: 1.36,     // a 429 from the app, in reads: ~620 µs of CPU against ~456 µs
    pgNode: 9000,         // lookups/s where one Postgres is full: 64% CPU at 6,000
    pgWriteCost: 2,       // an insert, in lookups
    poolQuery: 1520,      // queries/s through one pooled connection: each is held ~0.66 ms
    threads: 5,           // Puma threads per instance
    smallCacheKeys: 8500, // what a 3 MB Redis holds
    edgeHitHot: 0.895,    // the edge's share of redirects, hot keys
    edgeHitEven: 0.249,   // and with every code equally likely
    edgeFloodPass: 650 / 180000, // flood writes that got past the edge's limit
    bucketBurst: 30,      // the app's token bucket: 30 at once...
    bucketRefill: 0.5,    // ...then 30 a minute
    drain: 56000,         // click events/s the worker counts when catching up: 53,065 in 0.94 s
    batch: 776,           // events per batch when the worker waits 0.5 s
    eagerCommits: 0.58,   // commits per click when it does not: 52,230 for 90,001
    slowRedis: 0.08,      // slow-redis: each call waits up to 80 ms
    breakerAfter: 5,      // seconds until each app's breaker opened, with a 50 ms timeout
    watcherCheck: 0.97,   // seconds per missed check...
    promote: 0.34,        // ...plus fence and promote: no primary for 3.25 s with 3 misses, 1.2 s with 1
    switchover: 0.85,     // a planned switchover: no primary for 0.78-0.93 s
    restart: 1.0,         // docker compose restart db
    rewind: 1.7,          // the old primary rewinds and streams again: 1.41-1.99 s
    ringMove: [0.25, 6],  // 3 shards to 4 on the ring: share of links moved, seconds
    moduloMove: [0.75, 8],
  });

  // The same, for the page: what, the value, and the README section it comes from.
  Lab.CAL_TABLE = [
    ['One app instance is full at', '3,750 reads/s', 'Baseline: p99 was 111 ms at 3,500'],
    ['Each of 2 instances on the laptop', '2,800 reads/s', 'Kill one app instance: p99 1.3 s at 6,000 with 2 left'],
    ['Each of 3 or more', '2,200 reads/s', 'Scale out: p99 93 ms at 6,000, and 1.7 s at 8,000'],
    ['An accepted write costs the app', '1.8 reads', 'Rate limiting: 3,000 unlimited writes/s took readers\' p99 to 1.4 s'],
    ['A 429 from the app costs', '1.36 reads', 'The edge: about 620 µs of CPU per refusal at the origin'],
    ['One Postgres is full at', '9,000 lookups/s', 'Read replica: 64% CPU at 6,000 req/s'],
    ['One pooled connection serves', '1,520 queries/s', 'Pool smaller than the thread count: each query holds it 0.66 ms'],
    ['A 3 MB cache holds', '8,500 codes', 'Hot keys: 8% hits with even reads, 91% with hot keys'],
    ['The edge\'s cache answers', '89.5% hot, 24.9% even', 'The edge: a second nginx in place of a CDN'],
    ['The edge\'s limit lets through', '650 of 180,000', 'Rate limiting at the edge'],
    ['The app\'s token bucket', '30, then 30 a minute', 'Rate limiting: 59 links stored in a flood'],
    ['The worker catches up at', '56,000 events/s', 'The click pipeline: 53,065 clicks in 0.94 s'],
    ['A batch, when the worker waits', '776 events', 'Click tracking: 116 commits for 90,000 clicks'],
    ['A slow Redis call waits', '80 ms', 'Slow dependencies: slow-redis'],
    ['Breakers open after', '5 s', 'Slow dependencies: with a 50 ms timeout'],
    ['No primary, watcher at 3 misses', '3.25 s', 'An unplanned failover: the watcher'],
    ['No primary in a switchover', '0.85 s', 'A planned switchover: 0.78 to 0.93 s'],
    ['The old primary rejoins after', '1.7 s', 'An unplanned failover: rewind, then stream'],
    ['3 shards to 4', 'ring 25%, modulo 75%', 'Adding a fourth shard while serving'],
  ];

  // p99 added by queueing, in ms, for a part that is u full. Fitted to the two
  // ceiling tables: 27-30 ms at 80%, ~95 ms at 93%, 0.9 s at 105%, 1.7 s at 125%.
  Lab.queueMs = (u) => (u <= 1 ? 176 * Math.pow(Math.max(0, u), 7.8) : 178 + 1500 * (1 - Math.exp(-(u - 1) / 0.07)));

  const other = (node) => (node === 'db' ? 'replica' : 'db');
  Lab.nodeName = (node) => (node === 'db' ? 'db' : 'db-replica');
  const fmt = (v) => Math.round(v).toLocaleString('en-US');

  Lab.fresh = function () {
    return {
      t: 0, seed: 7,
      up: { edge: true, lb: true, cache: true, db: true, replica: true, queue: true, worker: true, watcher: true },
      readyAt: { db: 0, replica: 0 },
      appUp: Array(10).fill(true),
      shardUp: [true, true, true, true],
      primary: 'db', fenced: null, noPrimaryUntil: 0, missFor: 0, lag: false,
      cacheSlow: false, slowFor: 0, breaker: false,
      kHot: 0, kCold: 0, edgeHit: 0, tokens: CAL.bucketBurst,
      backlog: 0, moveUntil: 0, lastWrites: 0,
      tot: { links: CAL.codes, junk: 0, lost: 0, counted: 0, uncounted: 0, hidden: 0, dropped: 0, readErr: 0, writeErr: 0 },
      sm: { p99: 0, cpu: 0 },
      down: { w: null, r: null },
      out: [],    // things the system did by itself, for the log
      flags: {},  // things that happened, for the missions
    };
  };

  function noise(D) { // a small steady wobble, the same every run
    D.seed = (D.seed * 1103515245 + 12345) % 2147483648;
    return D.seed / 2147483648 - 0.5;
  }

  Lab.warm = function (S, D) {
    const cap = S.cfg.cache.size === 'small' ? CAL.smallCacheKeys : CAL.codes;
    const cold = CAL.codes - CAL.hotCodes;
    if (S.cfg.client.hot) { D.kHot = Math.min(CAL.hotCodes, cap); D.kCold = Math.min(cold, Math.max(0, cap - D.kHot)); }
    else { D.kHot = CAL.hotCodes * Math.min(1, cap / CAL.codes); D.kCold = cold * Math.min(1, cap / CAL.codes); }
  };

  Lab.step = function (S, D, dt) {
    const c = S.cfg;
    const has = (t) => !!S.nodes[t];
    const wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;
    const F = {};
    const flow = (a, b, r, w, x) => {
      const key = a + '>' + b;
      const f = F[key] || (F[key] = { r: 0, w: 0, x: 0, bad: false });
      f.r += r || 0; f.w += w || 0; f.x += x || 0;
      return f;
    };
    const notes = [];
    D.t += dt;
    const t = D.t;
    const on = !!S.run;
    let r = on ? c.client.reads : 0;
    let w = r / 100;
    let f = on ? c.client.flood : 0;

    const sharded = has('db') && c.db.shards > 1;
    const k = sharded ? c.db.shards : 1;
    const repl = has('db') && has('replica') && wired('db', 'replica');
    const ready = (node) => has(node) && D.up[node] && t >= D.readyAt[node];
    const watching = !sharded && has('watcher') && D.up.watcher && wired('watcher', 'db');

    // The watcher: after its missed checks it fences the old primary, then promotes the standby.
    if (watching && !ready(D.primary)) {
      D.missFor += dt;
      const B0 = other(D.primary);
      if (D.missFor >= c.watcher.misses * CAL.watcherCheck + CAL.promote && repl && ready(B0)) {
        const old = D.primary;
        const lost = D.lag && c.replica.mode !== 'sync' ? Math.round(5 * D.lastWrites) : 0;
        D.tot.lost += lost;
        D.up[old] = false; D.fenced = old; D.primary = B0; D.lag = false; D.missFor = 0;
        D.flags.autoFailover = true;
        if (lost) D.flags.lostWrites = true;
        D.out.push({
          label: 'The watchdog put the copy in charge',
          watch: lost
            ? `${fmt(lost)} links that people were told were saved existed only on the old database: the copy was 5 seconds behind.` +
              (c.app.codes === 'sequence' ? ' Its counter was behind too, so those codes now go to new links.' : '')
            : 'The copy had every saved link, so nothing was lost. Start the old database again and it becomes the new copy.',
        });
      }
    } else D.missFor = 0;
    if (D.moveUntil && t >= D.moveUntil) {
      D.moveUntil = 0;
      const [share, secs] = c.db.router === 'ring' ? CAL.ringMove : CAL.moduloMove;
      D.flags.addedShard = true;
      D.out.push({ label: `The fourth shard has joined: ${share * 100}% of the links moved in ${secs} seconds`,
        watch: c.db.router === 'ring' ? 'Only the links that belong on the new shard moved. Nobody saw an error.'
          : 'Three times as many links moved as a hash ring would move, half of them between the old shards.' });
    }
    const moving = t < D.moveUntil;

    const P = D.primary, B = other(P);
    const hasData = (node) => node === 'db' || repl || D.primary === 'replica';
    const canUse = (node) => ready(node) && wired('app', node) && hasData(node);
    const inSync = repl && ready('db') && ready('replica') && !D.lag;
    const syncHang = !sharded && repl && c.replica.mode === 'sync' && !inSync;
    const primaryOk = !sharded && canUse(P) && t >= D.noPrimaryUntil;
    const readNode = sharded ? null : repl && c.replica.reads && canUse(B) ? B : canUse(P) ? P : null;
    const dbWired = has('db') && wired('app', 'db');
    const shardsUp = sharded ? D.shardUp.slice(0, k).filter(Boolean).length : 0;
    const readFrac = sharded ? (dbWired ? shardsUp / k : 0) : readNode ? 1 : 0;
    const writeFrac = sharded ? (dbWired ? shardsUp / k : 0) : primaryOk && !syncHang ? 1 : 0;

    const M = {
      t, on, reads: r, writes: w, flood: f,
      readOk: 0, writeOk: 0, readErr: 0, writeErr: 0, waiting: 0,
      edgeAnswered: 0, refusedEdge: 0, refusedApp: 0, floodStored: 0, floodAtApp: 0,
      hit: null, keys: D.kHot + D.kCold, cacheState: 'none', misses: 0,
      n: c.app.n, alive: 0, usable: 0, viaLb: false, share: [], cpu: 0, uApp: 0, uPool: 0,
      p99: null, tx: { db: 0, replica: 0, shards: [] }, pgFull: { db: 0, replica: 0, shards: [] }, counter: 0,
      primary: P, standby: B, primaryOk, repl, inSync, syncHang, sharded, k, moving, watching,
      redirects: 0, queued: 0, counted: 0, commits: 0, dropped: 0, backlog: 0,
      notes, flows: F,
    };

    const failAll = (why) => {
      M.readErr += r; M.writeErr += w; r = w = f = 0;
      if (on && why) notes.push(why);
    };

    // --- From the client to an app ---------------------------------------------
    let cur = 'client', viaEdge = false;
    const pick = (from, list) => list.find((x) => has(x) && wired(from, x));
    let nxt = pick('client', ['edge', 'lb', 'app']);
    if (!nxt) failAll('Visitors have nowhere to go, so every request fails.');
    if (nxt === 'edge') {
      const fl = flow('client', 'edge', r, w + f);
      viaEdge = true;
      if (!D.up.edge) { fl.bad = true; failAll('The edge is switched off, and it is the only way in. Nobody can reach your servers.'); }
      else {
        if (c.edge.limit && f > 0) { const pass = f * CAL.edgeFloodPass; M.refusedEdge = f - pass; f = pass; }
        const target = c.edge.cache ? (c.client.hot ? CAL.edgeHitHot : CAL.edgeHitEven) : 0;
        D.edgeHit += (target - D.edgeHit) * (1 - Math.exp(-dt / 3));
        if (D.edgeHit < 0.001) D.edgeHit = 0;
        M.edgeAnswered = r * D.edgeHit;
        r -= M.edgeAnswered; M.readOk += M.edgeAnswered;
        D.tot.hidden += M.edgeAnswered * dt;
      }
      cur = 'edge'; nxt = pick('edge', ['lb', 'app']);
      if (!nxt && D.up.edge) failAll('The edge has nowhere to send the visitors it cannot answer itself.');
    }
    if (nxt === 'lb') {
      const fl = flow(cur, 'lb', r, w + f);
      if (!D.up.lb) { fl.bad = true; failAll('The load balancer is switched off, and every visitor comes through it. Nobody can get in.'); }
      cur = 'lb'; nxt = pick('lb', ['app']);
      if (!nxt && D.up.lb) failAll('The load balancer has no app server to send visitors to.');
    }

    // --- The apps ----------------------------------------------------------------
    let pTarget = null;
    if (nxt === 'app') {
      const n = c.app.n;
      const ups = D.appUp.slice(0, n);
      const alive = ups.filter(Boolean).length;
      const viaLb = cur === 'lb';
      const usable = viaLb ? alive : ups[0] ? 1 : 0;
      M.alive = alive; M.usable = usable; M.viaLb = viaLb;
      M.share = ups.map((u, i) => (viaLb ? (u ? 1 / alive : 0) : i === 0 && u ? 1 : 0));
      const inFlow = flow(cur, 'app', r, w + f);
      if (!usable) {
        inFlow.bad = true;
        failAll(viaLb ? 'Every app server has crashed, so nobody gets an answer.' : 'Visitors only know the address of the first server, and it has crashed. A load balancer would send them to another one.');
      } else {
        if (!viaLb && n > 1) notes.push(`Only 1 of your ${n} servers is getting visitors. Visitors know a single address, so they all arrive at the same server. A load balancer shares them out.`);

        // The cache: does a lookup answer, fail, or hold a thread?
        const cacheWired = has('cache') && wired('app', 'cache');
        const cacheUsed = cacheWired && c.cache.on;
        let cs = !cacheUsed ? 'none' : !D.up.cache ? 'down' : D.cacheSlow ? 'slow' : 'up';
        const timeout = c.app.redisTimeout / 1000;
        let hold = 0, cacheAnswers = false, cacheErr = false;
        if (cs === 'up') cacheAnswers = true;
        else if (cs === 'down') {
          if (!c.app.fallback) { cacheErr = true; if (on) notes.push('The cache is off and the app has no plan B. Every visitor waits for the cache, then gets an error.'); }
        } else if (cs === 'slow') {
          if (CAL.slowRedis <= timeout) {
            cacheAnswers = true; hold = CAL.slowRedis;
            if (on) notes.push('The cache is slow but still answering. The app waits up to half a second for it, so it never gives up, and every visitor waits too.');
          } else if (!c.app.fallback) { cacheErr = true; hold = timeout; }
          else if (D.breaker) cs = 'skipped';
          else {
            hold = timeout;
            if (r > 0) {
              D.slowFor += dt;
              if (D.slowFor >= CAL.breakerAfter) {
                D.breaker = true; D.flags.breakerOpened = true;
                D.out.push({ label: 'The servers gave up on the slow cache for now', watch: 'They ask the database directly until the cache is fast again. Engineers call this a circuit breaker.' });
              }
            }
          }
        }
        if (!D.cacheSlow) { D.slowFor = 0; D.breaker = false; }
        M.cacheState = cs;

        const HOT = CAL.hotCodes, COLD = CAL.codes - HOT;
        const sh = c.client.hot ? CAL.hotShare : HOT / CAL.codes;
        const hit = cacheAnswers ? sh * (D.kHot / HOT) + (1 - sh) * (D.kCold / COLD) : 0;
        if (cacheUsed) M.hit = cacheAnswers ? hit : 0;

        // The app's own rate limiter: a token bucket per client, kept in Redis. It fails open.
        M.floodAtApp = f;
        let fAcc = f, fRef = 0;
        if (c.app.limiter) {
          if (cacheWired && D.up.cache && !D.cacheSlow) {
            D.tokens = Math.min(CAL.bucketBurst, D.tokens + CAL.bucketRefill * dt);
            const take = Math.min(f * dt, D.tokens);
            D.tokens -= take; fAcc = take / dt; fRef = f - fAcc;
          } else if (f > 0) notes.push('The spam limit keeps its counts in the cache. With the cache off it cannot count, so it lets everything through.');
        }
        M.refusedApp = fRef;

        // How full is each thing a request needs?
        const per = c.app.hardware === 'own' || usable === 1 ? CAL.appAlone : usable === 2 ? CAL.appTwo : CAL.appShared;
        const uCpu = (r + (w + fAcc) * CAL.writeCost + fRef * CAL.refuseCost) / (usable * per);
        const missShare = cacheErr ? 0 : 1 - hit;
        const perWrite = c.app.codes === 'sequence' && !sharded ? 2 : 1; // the counter is a round trip of its own
        const uPool = (r * missShare * readFrac + (w + fAcc) * writeFrac * perWrite) / (usable * c.app.pool * CAL.poolQuery);
        const uThread = hold ? r / ((usable * CAL.threads) / hold) : 0;
        const u = Math.max(uCpu, uPool, uThread);
        const phi = u > 1 ? 1 / u : 1;
        M.uApp = uCpu; M.uPool = uPool;

        let hits = 0, missOk = 0, uPg = 0;
        const ws = w * phi, fs = fAcc * phi;
        M.waiting += w - ws;
        const load = { db: 0, replica: 0 };
        if (cacheErr) M.readErr += r;
        else {
          const rs = r * phi;
          // Threads all held by a slow call: nginx gives up on the instances and answers 502 at once.
          const gaveUp = uThread > 1 ? (r - rs) * 0.3 : 0;
          M.readErr += gaveUp;
          M.waiting += r - rs - gaveUp;
          hits = rs * hit;
          const misses = rs - hits;
          M.misses = misses;
          missOk = misses * readFrac;
          M.readErr += misses - missOk;
          if (misses > 0 && readFrac < 1 && on) {
            notes.push(sharded ? (dbWired ? 'One shard is off. Clicks on its links fail unless the cache still remembers them.' : 'The app cannot reach the database, so it cannot look up a link the cache has forgotten.')
              : 'No database is running. Clicks only work for links the cache still remembers.');
          }
          // Postgres: is the node that answers the misses full?
          if (sharded) {
            const each = shardsUp ? (misses / k + ((ws + fs) / k) * CAL.pgWriteCost) / CAL.pgNode : 0;
            uPg = each;
          } else {
            if (readNode) load[readNode] += missOk;
            if (writeFrac) load[P] += (ws + fs) * CAL.pgWriteCost;
            uPg = readNode ? load[readNode] / CAL.pgNode : 0;
          }
          if (uPg > 1) { const served = missOk / uPg; M.waiting += missOk - served; missOk = served; }
          // Refill the cache from what Postgres answered.
          if (cacheAnswers) {
            D.kHot += (HOT - D.kHot) * (1 - Math.exp((-rs * sh * readFrac * dt) / HOT));
            D.kCold += (COLD - D.kCold) * (1 - Math.exp((-rs * (1 - sh) * readFrac * dt) / COLD));
          }
        }
        const cap = c.cache.size === 'small' ? CAL.smallCacheKeys : Infinity;
        if (D.kHot + D.kCold > cap) { // Redis drops the keys used longest ago
          if (c.client.hot) { D.kHot = Math.min(D.kHot, cap); D.kCold = Math.max(0, cap - D.kHot); }
          else { const s = cap / (D.kHot + D.kCold); D.kHot *= s; D.kCold *= s; }
        }
        M.keys = D.kHot + D.kCold;

        // Writes.
        let wOk = ws * writeFrac;
        M.writeErr += ws - wOk;
        M.floodStored = fs * writeFrac;
        if (ws > 0 && writeFrac < 1 && on) {
          notes.push(sharded ? (dbWired ? `${k - shardsUp} of your ${k} shards ${k - shardsUp === 1 ? 'is' : 'are'} off. New links that belong there cannot be saved.` : 'The app cannot reach the database, so new links have nowhere to go.')
            : syncHang ? 'Every save waits for the copy to confirm it, and the copy is not answering. New links are stuck.'
            : !has('db') ? 'There is no database, so new links have nowhere to go.'
            : t < D.noPrimaryUntil ? 'The copy is taking over. For a moment no database is in charge, so new links wait.'
            : !canUse(P) && ready(P) ? 'The app cannot reach the database that is in charge, so new links have nowhere to go.'
            : 'No database is in charge right now, so new links cannot be saved.');
        }

        // Stuck commits hold their threads, so reads starve too.
        let hang = false;
        if (syncHang && w + fAcc > 0) {
          hang = true; D.flags.syncHang = true;
          const lostReads = (hits + missOk) * 0.5;
          hits *= 0.5; missOk *= 0.5; M.readErr += lostReads;
          if (on) notes.push('New links are stuck waiting for the copy. They tie up the servers, so about half the visitors fail too.');
        }
        M.readOk += hits + missOk;
        M.writeOk += wOk;
        M.redirects = hits + missOk;
        if (wOk > 0) D.lastWrites = wOk; // the rate before an outage: what a lagging standby misses

        // What users waited.
        let p = 0.8 + (viaEdge ? 0.3 : 0) + (1 - hit) + hold * 1000;
        p += Math.max(Lab.queueMs(uCpu), uPool > 1 ? Lab.queueMs(uPool) : 0, Lab.queueMs(uThread), Lab.queueMs(uPg));
        if (c.app.pool < CAL.threads) p += 25 * Math.min(1, uPool) ** 2; // threads wait for a connection
        if (cacheErr || (hold && uThread > 1)) p = Math.max(p, 3000);
        if (hang) p = 5000;
        pTarget = p;
        M.cpu = Math.min(104, uCpu * 107);

        // Wires out of the apps.
        if (cacheUsed && cs !== 'skipped') { const fc = flow('app', 'cache', r * phi, 0, 0); if (cs === 'down') fc.bad = true; }
        const counter = c.app.codes === 'sequence' ? 1 : c.app.codes === 'ranges' ? 1 / 1000 : c.app.codes === 'snowflake' ? 1 / 5000 : 0;
        M.counter = sharded ? 0 : (wOk + M.floodStored) * counter;
        if (sharded) {
          if (dbWired) { const fd = flow('app', 'db', M.misses, ws + fs, 0); if (shardsUp < k) fd.bad = shardsUp === 0; }
          for (let i = 0; i < k; i++) {
            const upI = D.shardUp[i];
            M.tx.shards[i] = upI ? M.misses / k + (ws + fs) / k : 0;
            M.pgFull.shards[i] = upI ? Math.min(1.1, uPg) : 0;
          }
        } else {
          const toP = (readNode === P ? missOk : 0), toB = (readNode === B ? missOk : 0);
          const wr = ws + fs;
          const send = (node, reads, writes) => {
            if (!has(node) || !wired('app', node)) return;
            if (reads + writes <= 0) return;
            const fd = flow('app', node, reads, writes, 0);
            if (!ready(node)) fd.bad = true;
          };
          send(P, readNode === P || !readNode ? M.misses : 0, wr);
          send(B, readNode === B ? M.misses : 0, 0);
          M.tx[P] += toP + (writeFrac ? wr + M.counter : 0);
          M.tx[B] += toB;
          M.pgFull[P] = load[P] / CAL.pgNode; M.pgFull[B] = load[B] / CAL.pgNode;
        }

        // One event per redirect.
        if (has('queue') && wired('app', 'queue')) {
          const fq = flow('app', 'queue', 0, 0, M.redirects);
          if (D.up.queue) { D.backlog += M.redirects * dt; M.queued = M.redirects; }
          else { fq.bad = true; M.dropped = M.redirects; D.tot.dropped += M.redirects * dt; }
        } else D.tot.uncounted += M.redirects * dt;
        D.tot.links += (wOk + M.floodStored) * dt;
        D.tot.junk += M.floodStored * dt;
      }
    }

    // --- Behind the apps: replication, the click worker, the watcher ---------------
    if (repl && !sharded && inSync) {
      const rep = flow('db', 'replica', 0, 0, Math.max(M.writeOk + M.floodStored, 0));
      rep.rev = P === 'replica';
    }
    const storeUp = sharded ? shardsUp === k : ready(P) && t >= D.noPrimaryUntil && !syncHang;
    const pipeline = has('worker') && has('queue') && has('db') && wired('queue', 'worker') && wired('worker', 'db');
    M.counting = pipeline && D.up.worker && D.up.queue && storeUp && !moving;
    if (M.counting && D.backlog > 0) {
      const drained = Math.min(D.backlog, CAL.drain * dt);
      D.backlog -= drained; D.tot.counted += drained;
      M.counted = drained / dt;
      M.commits = c.worker.linger ? Math.min(M.counted / CAL.batch, 60) : M.counted * CAL.eagerCommits;
      flow('queue', 'worker', 0, 0, M.counted);
      flow('worker', 'db', 0, 0, M.commits);
      if (sharded) for (let i = 0; i < k; i++) M.tx.shards[i] += M.commits / k;
      else M.tx[P] += M.commits;
    } else if (pipeline && D.up.worker && D.up.queue && D.backlog > 0 && on) {
      notes.push(moving ? 'Click counting is paused while links move to the new shard.'
        : sharded ? 'One shard is off, so click counting has stopped everywhere. All clicks wait in one queue, and the counter will not skip ahead.'
        : 'The click counter cannot reach the database, so clicks wait safely in the queue.');
    }
    M.backlog = D.backlog;
    if (watching) { const fw = flow('watcher', 'db', 0, 0, 1); if (!ready(P)) fw.bad = true; }

    // --- Smoothing, totals, stopwatches ----------------------------------------------
    if (pTarget == null || M.reads === 0) D.sm.p99 = 0;
    else {
      const tau = pTarget > D.sm.p99 ? 0.7 : 1.4;
      D.sm.p99 = D.sm.p99 ? D.sm.p99 + (pTarget - D.sm.p99) * (1 - Math.exp(-dt / tau)) : pTarget;
      M.p99 = Math.max(0.5, D.sm.p99 * (1 + 0.06 * noise(D)));
    }
    D.sm.cpu += (M.cpu - D.sm.cpu) * (1 - Math.exp(-dt / 0.8));
    M.cpu = D.sm.cpu;
    D.tot.readErr += M.readErr * dt; D.tot.writeErr += M.writeErr * dt;

    const watchOutage = (key, total, failed, word) => {
      const bad = on && total > 0 && failed > 0.5 * total;
      const st = D.down[key];
      if (bad && !st) D.down[key] = { since: t, failed: 0 };
      else if (bad) st.failed += failed * dt;
      else if (st) {
        const secs = t - st.since;
        if (on && secs >= 0.6) D.out.push({ label: `${word} failed for ${secs.toFixed(1)} seconds (${fmt(st.failed)} of them), then recovered`, quiet: true });
        D.down[key] = null;
      }
    };
    watchOutage('w', M.writes, M.writeErr, 'New links');
    watchOutage('r', M.reads, M.readErr, 'Clicks');
    return M;
  };

  // --- Breaking things -------------------------------------------------------------
  const EXP = (name, env) => `${env ? env + ' ' : ''}./scripts/experiment.sh ${name}`;

  // The actions a block offers right now: [{ id, label, watch, rerun, tone, off }]
  Lab.actions = function (S, D, type) {
    const c = S.cfg, A = [];
    const has = (t) => !!S.nodes[t];
    const wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;
    const add = (id, label, watch, rerun, tone, off) => A.push({ id, label, watch, rerun, tone: tone || 'break', off });
    const sharded = c.db.shards > 1;
    if (type === 'edge' || type === 'lb') {
      const what = type === 'edge' ? 'the edge' : 'the load balancer';
      if (D.up[type]) add('stop', `Stop ${what}`, type === 'edge' ? 'Every request fails: the edge is the only way in.'
        : 'Every request fails. One nginx is a single point of failure: at 100 times the traffic there are many, behind DNS.');
      else add('start', `Start ${what}`, 'Requests flow again at once.', null, 'fix');
    }
    if (type === 'app') {
      const ups = D.appUp.slice(0, c.app.n), alive = ups.filter(Boolean).length;
      if (alive > 0) add('kill', 'Kill one instance', 'Behind a load balancer, nginx retries on another instance: 0 errors. Then watch the survivors\' CPU.', EXP('kill-app'));
      if (alive < c.app.n) add('start', alive < c.app.n - 1 ? 'Start the killed instances' : 'Start the killed instance', 'nginx finds it again within a few seconds.', null, 'fix');
      add('scan', 'Scan for links', 'A scanner guesses the 1,000 codes next to a known one. How many are real links depends on where codes come from.', './scripts/code-generation.sh', 'run');
    }
    if (type === 'cache') {
      if (!D.up.cache) add('start', 'Start Redis', 'It comes back empty: the hit rate climbs as reads refill it.', null, 'fix');
      else {
        add('stop', 'Stop Redis', 'With a fallback: 0 errors, and Postgres answers every read. Without one: every read fails.', EXP('stop-redis', 'DB_SHARDS=0'));
        if (D.cacheSlow) add('unslow', 'Make it fast again', 'The breakers close, and lookups go back to Redis.', null, 'fix');
        else add('slow', 'Make it slow', 'Each call waits 80 ms and never fails. With a 0.5 s timeout no breaker opens, and reads stall. With 50 ms it opens in about 5 s.', EXP('slow-redis', 'REDIS_TIMEOUT=0.5'));
        add('flush', 'Empty it', 'p99 barely moves: Postgres absorbs every miss while the cache refills.', EXP('flush-redis'));
        add('warm', 'Warm it', 'Reads every code once, so the cache starts as full as it can be.', null, 'run');
      }
    }
    if (type === 'db' && sharded) {
      for (let i = 0; i < c.db.shards; i++) {
        if (D.shardUp[i]) add('stop:' + i, `Stop shard-${i}`, 'New links whose code lands here get 503: about 1 write in 3. Reads of its codes carry on from the cache. Click counting stops on every shard.', EXP('stop-shard'));
        else add('start:' + i, `Start shard-${i}`, 'Writes succeed at once. The worker counts what waited: 63,000 clicks in 1.3 s after 30 s down.', null, 'fix');
      }
      if (c.db.shards === 3) add('addshard', 'Add a fourth shard', c.db.router === 'ring'
        ? 'The ring moves 25% of the links, all to the new shard, while the lab serves traffic.'
        : 'Modulo moves 75% of the links, half of them between the old shards.', './scripts/add-shard.sh', 'run', D.t < D.moveUntil);
    }
    if ((type === 'db' && !sharded) || type === 'replica') {
      const node = type, name = Lab.nodeName(node);
      const repl = has('db') && has('replica') && wired('db', 'replica');
      const isPrimary = D.primary === node;
      if (type === 'replica' && sharded) return A;
      if (!D.up[node]) {
        add('start', `Start ${name}`, D.fenced === node ? 'Its start script sees that it is no longer the primary. It rewinds, then follows the new primary as its standby.'
          : isPrimary ? 'Writes succeed again about 60 ms after Postgres is ready. The apps reconnect by themselves.'
          : 'It catches up, and takes the reads back.', null, 'fix');
      } else if (isPrimary) {
        const watcherOn = has('watcher') && D.up.watcher && wired('watcher', 'db');
        add('kill', 'Kill the primary', watcherOn
          ? `The watcher fences it after ${c.watcher.misses} missed check${c.watcher.misses > 1 ? 's' : ''} and promotes the standby: about ${c.watcher.misses === 3 ? 3 : 1} s with no primary.`
          : 'No watcher: writes get 503 until you start it again. Reads the cache or a standby can answer carry on.',
          watcherOn ? EXP('failover') : EXP('stop-primary'));
        add('restart', 'Restart it', 'About 1 s with no primary: a few writes get 503, then the apps reconnect by themselves.', EXP('restart-primary'));
        if (repl && D.up[other(node)]) add('switchover', 'Switch over', 'A planned switchover: the standby becomes the primary, writes are down for under 1 s, nothing is lost. Refused while the watcher runs.', './scripts/failover.sh switchover', 'run', watcherOn);
      } else if (repl) {
        add('stop', 'Stop the standby', 'Reads move to the primary: 0 errors. With sync replication, every write waits for a standby that is gone.', EXP('stop-replica'));
        if (D.lag) add('unlag', 'Let it catch up', 'Replication streams again.', null, 'fix');
        else add('lag', 'Hold it 5 s behind', 'Users notice nothing. Now kill the primary: its last 5 s of confirmed writes are on no other node.', 'LAG=5 ./scripts/failover.sh kill');
      }
    }
    if (type === 'queue') {
      if (D.up.queue) add('stop', 'Crash the queue', 'Redirects carry on. Clicks made now are dropped at the door: a redirect never waits for the queue.', EXP('crash-queue', 'FAULT_FOR=10'));
      else add('start', 'Start the queue', 'It kept what was queued before the crash (it logs to disk every second).', null, 'fix');
    }
    if (type === 'worker') {
      if (D.up.worker) add('stop', 'Kill the worker', 'Redirects do not notice. The queue grows by one event per redirect.', EXP('kill-worker'));
      else add('start', 'Start the worker', 'It counts what waited, at about 56,000 events a second.', null, 'fix');
    }
    if (type === 'watcher') {
      if (D.up.watcher) add('stop', 'Stop the watcher', 'No automatic failover: a dead primary stays dead until someone starts it.');
      else add('start', 'Start the watcher', 'It checks the primary every second again.', null, 'fix');
    }
    return A;
  };

  // Do one. Returns what to write in the log: { label, watch, rerun }.
  Lab.act = function (S, D, type, id) {
    const c = S.cfg;
    const a = Lab.actions(S, D, type).find((x) => x.id === id);
    if (!a || a.off) return null;
    const [verb, arg] = id.split(':');
    const t = D.t;
    let label = a.label, watch = a.watch;
    if (type === 'edge' || type === 'lb' || type === 'queue' || type === 'worker' || type === 'watcher') D.up[type] = verb === 'start';
    if (type === 'app') {
      const n = c.app.n;
      if (verb === 'kill') { let i = n - 1; while (i >= 0 && !D.appUp[i]) i--; if (i >= 0) { D.appUp[i] = false; label = `Kill app instance ${i + 1}`; D.flags.killedApp = true; } }
      if (verb === 'start') for (let i = 0; i < n; i++) D.appUp[i] = true;
      if (verb === 'scan') {
        const how = c.app.codes;
        const found = how === 'sequence' || how === 'ranges' ? 1000 : how === 'snowflake' ? 130 : 0;
        if (found === 1000) D.flags.scanWalk = true;
        if (found === 0) D.flags.scanRandom = true;
        label = `Scan 1,000 codes next to a known one: ${found.toLocaleString('en-US')} are links`;
        watch = how === 'random' ? 'Random codes give a scanner nothing to count from. They still are not passwords: at 6 billion links, 1 random guess in about 590 finds some link.'
          : how === 'snowflake' ? 'A Snowflake id is a time, a machine and a counter. Knowing that layout, 13% of guesses hit.'
          : 'Codes in order are house numbers on a street: a stranger walks from one link to the next.';
      }
    }
    if (type === 'cache') {
      if (verb === 'stop') { D.up.cache = false; D.kHot = D.kCold = 0; D.flags.cacheStopped = true; }
      if (verb === 'start') { D.up.cache = true; D.kHot = D.kCold = 0; D.cacheSlow = false; D.flags.cacheRestarted = true; }
      if (verb === 'flush') D.kHot = D.kCold = 0;
      if (verb === 'warm') Lab.warm(S, D);
      if (verb === 'slow') { D.cacheSlow = true; D.slowFor = 0; D.breaker = false; }
      if (verb === 'unslow') D.cacheSlow = false;
    }
    if (type === 'db' && c.db.shards > 1) {
      if (verb === 'stop') { D.shardUp[+arg] = false; D.flags.shardStopped = true; }
      if (verb === 'start') D.shardUp[+arg] = true;
      if (verb === 'addshard') {
        const [, secs] = c.db.router === 'ring' ? CAL.ringMove : CAL.moduloMove;
        c.db.shards = 4; D.shardUp[3] = true; D.moveUntil = t + secs;
      }
    } else if (type === 'db' || type === 'replica') {
      const node = type, name = Lab.nodeName(node);
      if (verb === 'kill') { D.up[node] = false; label = `Kill the primary (${name})`; }
      if (verb === 'restart') { D.readyAt[node] = t + CAL.restart; label = `Restart the primary (${name})`; }
      if (verb === 'stop') { D.up[node] = false; label = `Stop the standby (${name})`; }
      if (verb === 'start') {
        D.up[node] = true;
        D.readyAt[node] = t + (D.fenced === node ? CAL.rewind : 0.4);
        if (D.fenced === node) D.fenced = null;
      }
      if (verb === 'switchover') {
        const to = other(node);
        D.primary = to; D.noPrimaryUntil = t + CAL.switchover; D.readyAt[node] = t + CAL.switchover + 0.36;
        D.flags.switchedOver = true;
        label = `Switch over: ${Lab.nodeName(to)} becomes the primary`;
      }
      if (verb === 'lag') D.lag = true;
      if (verb === 'unlag') D.lag = false;
    }
    return { label, watch, rerun: a.rerun };
  };

  // Keep the running state sane after the design changes.
  Lab.settle = function (S, D) {
    const c = S.cfg;
    if (c.db.shards > 1 && c.app.codes !== 'random') c.app.codes = 'random'; // shards take only random codes
    if (c.db.shards === 1) D.moveUntil = 0;
    const pairGone = !S.nodes.db || !S.nodes.replica;
    if (pairGone || c.db.shards > 1) {
      D.primary = 'db'; D.fenced = null; D.lag = false; D.noPrimaryUntil = 0;
      if (pairGone) { D.up.db = true; D.up.replica = true; D.readyAt.db = D.readyAt.replica = 0; }
    }
    for (const t of ['edge', 'lb', 'cache', 'queue', 'worker', 'watcher']) if (!S.nodes[t]) D.up[t] = true;
    if (!S.nodes.cache) { D.kHot = D.kCold = 0; D.cacheSlow = false; }
    if (!S.nodes.queue) D.backlog = 0;
    if (!S.nodes.edge) D.edgeHit = 0;
  };

  // The Docker lab's command for this design: settings that differ from its defaults.
  Lab.command = function (S, experiment) {
    const c = S.cfg, has = (t) => !!S.nodes[t], wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;
    const env = [], cannot = [];
    const sharded = has('db') && c.db.shards > 1;
    env.push(`RATE=${c.client.reads}`);
    if (c.client.hot) env.push('HOT_SHARE=90');
    if (!sharded) env.push('DB_SHARDS=0');
    else if (c.db.shards === 4) cannot.push('4 shards from the start: the lab starts with 3 and adds the fourth with ./scripts/add-shard.sh.');
    if (c.app.n !== 3) env.push(`RUBY_REPLICAS=${c.app.n}`);
    const cacheUsed = has('cache') && wired('app', 'cache') && c.cache.on;
    if (!cacheUsed) env.push('CACHE_ENABLED=false');
    else if (c.cache.size === 'small') env.push('CACHE_MAXMEMORY=3mb');
    if (!sharded && !(has('replica') && wired('db', 'replica') && wired('app', 'replica') && c.replica.reads)) env.push('READ_REPLICA_ENABLED=false');
    if (c.app.pool !== 5) env.push(`DB_POOL=${c.app.pool}`);
    if (c.app.redisTimeout === 500) env.push('REDIS_TIMEOUT=0.5');
    if (!sharded && c.app.codes !== 'sequence') env.push(`CODE_STRATEGY=${c.app.codes}`);
    if (c.app.limiter && c.client.flood) env.push('RATE_LIMIT_ENABLED=true');
    if (has('edge') && wired('client', 'edge')) env.push('BASE=http://localhost:8081');
    if (!has('lb') || !wired('lb', 'app')) cannot.push('No load balancer: the lab always has nginx in front of the apps.');
    if (c.app.hardware === 'own') cannot.push('A machine per instance: the lab runs everything on one laptop.');
    if (cacheUsed && !c.app.fallback) cannot.push('An app with no Redis fallback: that is the app before commit 483718d. Build it with RUBY_SRC (EXPERIMENTS.md, "Old code").');
    if (!has('queue') || !has('worker')) cannot.push('No click pipeline: the lab always runs the queue and the worker.');
    if (c.replica.mode === 'sync' && has('replica')) cannot.push('Sync replication is a setting of ./scripts/failover.sh (SYNC=on), not of experiment.sh.');
    return { text: `${env.join(' ')} ./scripts/experiment.sh ${experiment || 'none'}`, cannot };
  };
})();
