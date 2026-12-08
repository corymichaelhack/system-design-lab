// The building blocks of the bench: what each one is for, what it may be wired
// to, and the design decisions it carries. The role texts follow the control
// panel's (url-shortener/panel/index.html). Nothing here is about one problem:
// a scenario (js/url-shortener.js) adds the goals, the missions and the numbers.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // A wire has one direction per pair of blocks: the way a request, an event or a
  // copy of the data travels. Dragging either way makes the same wire.
  Lab.PAIRS = [
    ['client', 'edge'], ['client', 'lb'], ['client', 'app'],
    ['edge', 'lb'], ['edge', 'app'],
    ['lb', 'app'],
    ['app', 'cache'], ['app', 'db'], ['app', 'replica'], ['app', 'queue'],
    ['db', 'replica'],
    ['queue', 'worker'], ['worker', 'db'],
    ['watcher', 'db'],
  ];

  // What travels on each wire.
  Lab.WIRES = {
    'client>edge': 'every request',
    'client>lb': 'every request',
    'client>app': 'every request, to one address',
    'edge>lb': 'what the edge does not answer',
    'edge>app': 'what the edge does not answer',
    'lb>app': 'each request, to one instance',
    'app>cache': 'look up the code here first',
    'app>db': 'every write, and reads after a cache miss',
    'app>replica': 'reads after a cache miss',
    'app>queue': 'one event per redirect',
    'db>replica': 'replication: every change, streamed',
    'queue>worker': 'click events, in batches',
    'worker>db': 'the click counts',
    'watcher>db': 'a check every second',
  };

  // A block that calls one address can have one wire out of this group.
  Lab.ONE_OUT = { client: ['edge', 'lb', 'app'], edge: ['lb', 'app'] };

  const ICON = {
    client: '<rect x="3" y="3.5" width="10" height="7" rx="1"/><path d="M1.5 12.5h13"/>',
    edge: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2.2 2.2 2.2 8.8 0 11M8 2.5c-2.2 2.2-2.2 8.8 0 11"/>',
    lb: '<path d="M1.5 8h4M5.5 8c3.5 0 3-4.5 7-4.5M5.5 8c3.5 0 3 4.5 7 4.5M5.5 8h7"/><path d="M11 2l1.5 1.5L11 5M11 6.5L12.5 8 11 9.5M11 11l1.5 1.5L11 14"/>',
    app: '<rect x="4" y="4" width="8" height="8" rx="1"/><path d="M6.5 1.5V4M9.5 1.5V4M6.5 12v2.5M9.5 12v2.5M1.5 6.5H4M1.5 9.5H4M12 6.5h2.5M12 9.5h2.5"/>',
    cache: '<path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z"/>',
    db: '<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',
    replica: '<ellipse cx="6.5" cy="4.5" rx="4" ry="1.6"/><path d="M2.5 4.5v7c0 .9 1.8 1.6 4 1.6s4-.7 4-1.6v-7"/><path d="M12.5 4c1.3 1 1.8 2.5 1.8 4s-.5 3-1.8 4M12.5 12h2M12.5 12v-2"/>',
    queue: '<rect x="1.5" y="5" width="13" height="6" rx="1"/><path d="M5 5v6M8 5v6M11 5v6"/>',
    worker: '<circle cx="8" cy="8" r="2.5"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
    watcher: '<path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  };
  Lab.icon = (type) =>
    `<svg class="glyph" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[type] || ''}</svg>`;

  // slot: where a block lands when it is added with a click (the bench is 1100 by 500).
  // settings: the design decisions, shown in the inspector. env names the Docker lab's switch.
  Lab.BLOCKS = {
    client: {
      name: 'Client', palette: 'Client', fixed: true, slot: [12, 196],
      role: 'The load: k6 on the lab\'s Mac, or browsers. It sends reads, and 1 write per 100 reads, at a fixed rate whether or not answers come back, like real users.',
      defaults: { reads: 1000, hot: false, flood: 0 },
      settings: [
        { key: 'reads', label: 'Reads per second', type: 'range', min: 500, max: 14000, step: 500, env: 'RATE' },
        { key: 'hot', label: 'Which codes', type: 'choice', env: 'HOT_SHARE',
          options: [[false, 'every code equally likely'], [true, 'hot keys: 90% of reads to 1% of codes']] },
        { key: 'flood', label: 'One client floods writes', type: 'choice', env: 'ABUSE_RATE',
          options: [[0, 'no'], [3000, '3,000/s'], [6000, '6,000/s']] },
      ],
    },
    edge: {
      name: 'Edge', palette: 'Edge (CDN)', slot: [196, 196],
      role: 'A second nginx in place of a CDN: servers close to the users. It can refuse a flood and answer redirects before they reach your servers.',
      defaults: { limit: true, cache: false },
      settings: [
        { key: 'limit', label: 'Limit writes per client', type: 'choice', env: 'RATE_LIMIT_ENABLED', options: [[true, 'on'], [false, 'off']] },
        { key: 'cache', label: 'Cache redirects', type: 'choice', env: 'EDGE_CACHE_SECONDS', options: [[false, 'no'], [true, 'yes']] },
      ],
    },
    lb: {
      name: 'Load balancer', palette: 'Load balancer', slot: [384, 196],
      role: 'nginx: the single entry point. It spreads requests over the app instances, and retries a request on another instance if one does not answer.',
      defaults: {}, settings: [],
    },
    app: {
      name: 'App servers', palette: 'App server', slot: [568, 184],
      role: 'Sinatra on Puma: 5 threads and 1 vCPU each. The apps keep no state, so any instance can answer any request.',
      defaults: { n: 1, hardware: 'shared', fallback: false, redisTimeout: 500, limiter: false, pool: 5, codes: 'sequence' },
      settings: [
        { key: 'n', label: 'Instances', type: 'stepper', min: 1, max: 10, env: 'RUBY_REPLICAS' },
        { key: 'hardware', label: 'They run on', type: 'choice',
          options: [['shared', 'one laptop (as measured)'], ['own', 'a machine each']] },
        { key: 'fallback', label: 'If Redis does not answer', type: 'choice',
          options: [[false, 'return an error'], [true, 'read Postgres']] },
        { key: 'redisTimeout', label: 'Wait for Redis at most', type: 'choice', env: 'REDIS_TIMEOUT',
          options: [[500, '0.5 s'], [50, '50 ms']] },
        { key: 'limiter', label: 'Rate limit writes per client', type: 'choice', env: 'RATE_LIMIT_ENABLED',
          options: [[false, 'off'], [true, 'on (30 a minute)']] },
        { key: 'pool', label: 'DB connections per instance', type: 'choice', env: 'DB_POOL',
          options: [[5, '5'], [2, '2'], [1, '1']] },
        { key: 'codes', label: 'Codes come from', type: 'choice', env: 'CODE_STRATEGY',
          options: [['sequence', 'a sequence'], ['ranges', 'ranges of ids'], ['snowflake', 'Snowflake ids'], ['random', 'random']] },
      ],
    },
    cache: {
      name: 'Redis cache', palette: 'Redis cache', slot: [756, 8],
      role: 'Cache-aside: a read tries Redis first. A miss reads Postgres and stores the answer for about an hour.',
      defaults: { on: true, size: 'big' },
      settings: [
        { key: 'on', label: 'Used by the apps', type: 'choice', env: 'CACHE_ENABLED', options: [[true, 'on'], [false, 'off']] },
        { key: 'size', label: 'Size', type: 'choice', env: 'CACHE_MAXMEMORY',
          options: [['big', '256 MB (every code)'], ['small', '3 MB (~9% of codes)']] },
      ],
    },
    db: {
      name: 'Postgres', palette: 'Postgres', slot: [756, 240],
      role: 'Where the links live. Every write comes here, and so does a read after a cache miss, unless a standby takes it.',
      defaults: { shards: 1, router: 'ring' },
      settings: [
        { key: 'shards', label: 'Links on', type: 'choice', env: 'DB_SHARDS',
          options: [[1, 'one database'], [3, '3 shards'], [4, '4 shards']] },
        { key: 'router', label: 'A code\'s shard comes from', type: 'choice',
          options: [['ring', 'a hash ring'], ['modulo', 'modulo']] },
      ],
    },
    replica: {
      name: 'Standby', palette: 'Standby', slot: [756, 124],
      role: 'A second Postgres that copies every change from the primary. It can answer reads, and take over if the primary dies.',
      defaults: { reads: true, mode: 'async' },
      settings: [
        { key: 'reads', label: 'Answers reads', type: 'choice', env: 'READ_REPLICA_ENABLED', options: [[true, 'yes'], [false, 'no']] },
        { key: 'mode', label: 'The primary confirms a write', type: 'choice', env: 'SYNC',
          options: [['async', 'at once (async)'], ['sync', 'after the standby has it (sync)']] },
      ],
    },
    queue: {
      name: 'Click queue', palette: 'Click queue', slot: [756, 364],
      role: 'A Redis Stream of its own. Each redirect adds one event, so a redirect never waits for a database write.',
      defaults: {}, settings: [],
    },
    worker: {
      name: 'Click worker', palette: 'Click worker', slot: [940, 364],
      role: 'Reads click events from the queue and adds the counts to Postgres, a batch at a time.',
      defaults: { linger: true },
      settings: [
        { key: 'linger', label: 'After a part-full batch', type: 'choice', env: 'CLICK_LINGER',
          options: [[true, 'wait 0.5 s for more'], [false, 'write at once']] },
      ],
    },
    watcher: {
      name: 'Watcher', palette: 'Watcher', slot: [940, 240],
      role: 'Checks the primary every second. After enough missed checks it stops the old primary for certain (fencing), then promotes the standby.',
      defaults: { misses: 3 },
      settings: [
        { key: 'misses', label: 'Fail over after', type: 'choice', env: 'MISSES',
          options: [[3, '3 missed checks'], [1, '1 missed check']] },
      ],
    },
  };
  // What to watch for after a design decision. Keyed by block.setting, then by the new value.
  Lab.SETTING_NOTES = {
    'client.flood': { 3000: 'One client now sends 3,000 POST /shorten a second from one address, on top of the normal load.', 6000: 'One client now sends 6,000 POST /shorten a second from one address.' },
    'client.hot': { true: '90% of the reads now go to 1% of the codes. Real traffic looks like this.', false: 'Every code is equally likely again: the worst case for a cache.' },
    'edge.cache': { true: 'Redirects the edge answers never reach the apps. So nobody counts those clicks.' },
    'edge.limit': { false: 'A flood of writes now passes the edge and lands on the apps.' },
    'app.hardware': { own: 'Each instance gets a core to itself: about 3,300 reads/s each. The lab measured that for one instance only.', shared: 'The instances share one laptop again, as measured: about 2,000 reads/s each once there are three.' },
    'app.fallback': { true: 'On a cache error the app now reads Postgres, and a circuit breaker stops it asking Redis for a while.', false: 'This is the app before the fix: a cache error is an error for the user.' },
    'app.redisTimeout': { 50: 'A Redis call that takes longer than 50 ms now counts as a failure, so a breaker can see a slow Redis.', 500: 'The old timeout: a call may take half a second and still count as fine.' },
    'app.limiter': { true: 'A token bucket per client address: 30 writes at once, then 30 a minute. The buckets live in Redis.' },
    'app.pool': { 2: 'Each instance has 5 threads and now 2 connections: threads wait for one.', 1: 'One connection per instance serves about 1,520 queries a second. Past that, the queue grows without limit.' },
    'app.codes': { sequence: 'Every new link asks one shared counter, and codes come in order.', ranges: 'Each instance takes 1,000 ids at a time: 1 counter call per 1,000 links. Codes still come in order.',
      snowflake: 'A time, a machine id and a counter: no shared counter, but codes are 10 characters.', random: '7 random base62 characters. No counter. A taken code means one more try: 0.17% of writes at 6 billion links.' },
    'cache.on': { false: 'The apps skip Redis: every read goes to Postgres.' },
    'cache.size': { small: 'It now holds about 8,500 of the 100,000 codes, and drops the keys used longest ago.' },
    'db.shards': { 3: 'Each code belongs to one of 3 databases. Shards take only random codes, and the lab\'s shards have no standby yet.', 1: 'All the links are on one database again.' },
    'db.router': { modulo: 'The shard is the hash modulo the number of shards. Change the number, and most links move.', ring: 'A consistent-hash ring: a new shard takes only its own share of the links.' },
    'replica.mode': { sync: 'No confirmed write can be lost now. But every commit waits for the standby.', async: 'The primary confirms at once. A failover can lose what the standby did not have yet.' },
    'replica.reads': { false: 'Cache misses go to the primary. The standby only copies.' },
    'worker.linger': { false: 'Batches stop forming: about one commit for every 2 clicks.', true: 'It waits 0.5 s after a part-full batch, so batches fill up.' },
    'watcher.misses': { 1: 'Faster: about 1.2 s with no primary. But it also kills a primary that only paused for 2 s.' },
  };

  Lab.ORDER = ['client', 'edge', 'lb', 'app', 'cache', 'db', 'replica', 'queue', 'worker', 'watcher'];

  // A design: which blocks are on the bench, where, how they are wired, and their settings.
  Lab.design = function (spec) {
    const cfg = {};
    for (const t of Lab.ORDER) cfg[t] = Object.assign({}, Lab.BLOCKS[t].defaults, spec.cfg && spec.cfg[t]);
    const nodes = {};
    for (const t of spec.nodes) {
      const [x, y] = (spec.at && spec.at[t]) || Lab.BLOCKS[t].slot;
      nodes[t] = { x, y };
    }
    return { v: 1, nodes, edges: spec.edges.slice(), cfg, run: spec.run !== false };
  };

  Lab.pair = function (a, b) {
    for (const [x, y] of Lab.PAIRS) {
      if (x === a && y === b) return [a, b];
      if (x === b && y === a) return [b, a];
    }
    return null;
  };

  // Why two blocks cannot be wired, in a sentence.
  Lab.whyNot = function (a, b) {
    const set = new Set([a, b]);
    const data = ['cache', 'db', 'replica', 'queue'];
    if (set.has('client') && data.some((d) => set.has(d))) return 'A client never talks to a database or a cache. An app sits between them.';
    if ((set.has('lb') || set.has('edge')) && data.some((d) => set.has(d))) return 'nginx only passes requests on to apps. The apps talk to the data.';
    if (set.has('worker') && set.has('app')) return 'The app does not call the worker. It leaves events in the queue, and the worker takes them.';
    if (set.has('worker') && set.has('cache')) return 'The worker reads the click queue, not the cache.';
    if (set.has('watcher')) return 'The watcher checks Postgres. Wire it to the Postgres block.';
    if (set.has('queue') && set.has('db')) return 'A queue stores events. A worker moves them into Postgres.';
    return `${Lab.BLOCKS[a].name} and ${Lab.BLOCKS[b].name} do not talk to each other on this bench.`;
  };
})();
