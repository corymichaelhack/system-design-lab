// The building blocks of a design: what each one is, where it sits on the board,
// which blocks connect, and the choices each one carries. The words are written
// for someone meeting these ideas for the first time. Nothing here is about one
// problem: a course (js/url-shortener.js) adds the missions.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // Which blocks talk to each other, and in which direction.
  Lab.PAIRS = [
    ['client', 'edge'], ['client', 'lb'], ['client', 'app'],
    ['edge', 'lb'], ['edge', 'app'],
    ['lb', 'app'],
    ['app', 'cache'], ['app', 'db'], ['app', 'replica'], ['app', 'queue'],
    ['db', 'replica'],
    ['queue', 'worker'], ['worker', 'db'],
    ['watcher', 'db'],
  ];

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
  Lab.icon = (type, size) =>
    `<svg class="glyph" viewBox="0 0 16 16" width="${size || 16}" height="${size || 16}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[type] || ''}</svg>`;

  // group: the kind of job a block does. It picks the block's colour on the board.
  // slot: the block's place on the board (1100 by 500). tech: what the real lab uses.
  // settings: the choices a block carries. adv marks a choice kept for free build.
  // env names the Docker lab's switch for the same choice.
  Lab.BLOCKS = {
    client: {
      name: 'Visitors', group: 'people', fixed: true, slot: [12, 196], tech: '',
      what: 'Everyone who uses your link shortener. Most of them click a short link and expect to land on the right page. About 1 in 100 creates a new link.',
      defaults: { reads: 1000, hot: false, flood: 0 },
      settings: [
        { key: 'reads', label: 'Visitors a second', type: 'range', min: 500, max: 14000, step: 500, env: 'RATE', hidden: true },
        // How many it creates a second is sized to your computer by the course (flood in course.js).
        { key: 'flood', label: 'A spammer creating fake links', type: 'choice',
          options: [[0, 'None'], [1, 'Start one']] },
        { key: 'hot', label: 'Which links people click', type: 'choice', env: 'HOT_SHARE', adv: true,
          options: [[false, 'All links equally'], [true, 'Mostly a few popular ones']] },
      ],
    },
    edge: {
      name: 'Edge', tray: 'Edge (CDN)', group: 'traffic', slot: [196, 196], tech: 'a CDN',
      what: 'Servers that sit close to your visitors, all around the world. They can turn a spammer away, and even answer popular links themselves, before anything reaches your own servers.',
      defaults: { limit: true, cache: false },
      settings: [
        { key: 'limit', label: 'Turn spammers away here', type: 'choice', env: 'RATE_LIMIT_ENABLED', options: [[true, 'On'], [false, 'Off']] },
        { key: 'cache', label: 'Answer popular links here', type: 'choice', env: 'EDGE_CACHE_SECONDS', options: [[false, 'No'], [true, 'Yes']] },
      ],
    },
    lb: {
      name: 'Load balancer', group: 'traffic', slot: [384, 196], tech: 'nginx',
      what: 'The front door. Every visitor arrives here, and it hands each one to a server that is free. If a server stops answering, it quietly sends people to the others.',
      defaults: {}, settings: [],
    },
    app: {
      name: 'App servers', one: 'App server', tray: 'App server', group: 'compute', fixed: true, slot: [568, 184], tech: 'Ruby',
      what: 'The program that does the work. It takes a short link, looks up where it leads, and sends the visitor there. One server can only do so much at once.',
      defaults: { n: 1, hardware: 'shared', fallback: false, redisTimeout: 500, limiter: false, pool: 5, codes: 'sequence' },
      settings: [
        { key: 'n', label: 'How many servers', type: 'stepper', min: 1, max: 6, env: 'RUBY_REPLICAS' },   // the lab has six: app-1 to app-6 in lab.compose.yaml
        { key: 'fallback', label: 'If the cache stops answering', type: 'choice',
          options: [[false, 'Show an error'], [true, 'Ask the database instead']] },
        { key: 'limiter', label: 'Limit how fast one person can create links', type: 'choice', env: 'RATE_LIMIT_ENABLED',
          options: [[false, 'Off'], [true, 'On']] },
        { key: 'codes', label: 'How short codes are made', type: 'choice', env: 'CODE_STRATEGY', adv: true,
          options: [['sequence', 'Counting up'], ['ranges', 'Counting, 1,000 at a time'], ['snowflake', 'From the clock'], ['random', 'Random letters']] },
        { key: 'hardware', label: 'Each server runs on', type: 'choice', adv: true,
          options: [['shared', 'One shared laptop, like the lab'], ['own', 'Its own machine']] },
        { key: 'redisTimeout', label: 'How long to wait for the cache', type: 'choice', env: 'REDIS_TIMEOUT', adv: true,
          options: [[500, 'Half a second'], [50, 'A twentieth of a second']] },
        { key: 'pool', label: 'Database connections per server', type: 'choice', env: 'DB_POOL', adv: true,
          options: [[5, '5'], [2, '2'], [1, '1']] },
      ],
    },
    cache: {
      name: 'Cache', group: 'memory', slot: [756, 8], tech: 'Redis',
      what: 'A fast memory for answers. The app checks here first. If the answer is here, the database never gets asked.',
      defaults: { on: true, size: 'big' },
      settings: [
        { key: 'size', label: 'How much it can remember', type: 'choice', env: 'CACHE_MAXMEMORY', adv: true,
          options: [['big', 'Every link'], ['small', 'About 1 link in 12']] },
        { key: 'on', label: 'Use the cache', type: 'choice', env: 'CACHE_ENABLED', adv: true, options: [[true, 'On'], [false, 'Off']] },
      ],
    },
    db: {
      name: 'Database', group: 'storage', fixed: true, slot: [756, 240], tech: 'Postgres',
      what: 'Where every link is stored for good. New links are saved here. When the cache does not have an answer, the app asks here.',
      defaults: { shards: 1, router: 'ring' },
      settings: [
        { key: 'shards', label: 'Store the links in', type: 'choice', env: 'DB_SHARDS',
          options: [[1, 'One database'], [3, '3 smaller ones (shards)'], [4, '4 shards', true]] },
        { key: 'router', label: 'How a link picks its shard', type: 'choice', adv: true,
          options: [['ring', 'A hash ring'], ['modulo', 'A remainder (modulo)']] },
      ],
    },
    replica: {
      name: 'Database copy', group: 'storage', slot: [756, 124], tech: 'a Postgres standby',
      what: 'A second database that copies every change from the first, a moment after it happens. It can answer lookups, and it can take over if the main database dies.',
      defaults: { reads: true, mode: 'async' },
      settings: [
        { key: 'mode', label: 'A new link counts as saved', type: 'choice', env: 'SYNC', adv: true,
          options: [['async', 'When the main database has it'], ['sync', 'When the copy has it too']] },
        { key: 'reads', label: 'Let the copy answer lookups', type: 'choice', env: 'READ_REPLICA_ENABLED', adv: true, options: [[true, 'Yes'], [false, 'No']] },
      ],
    },
    queue: {
      name: 'Click queue', group: 'memory', slot: [756, 364], tech: 'a Redis stream',
      what: 'A waiting line for small jobs. Each click drops a note here that says "count me". The visitor is sent on their way without waiting for the counting.',
      defaults: {}, settings: [],
    },
    worker: {
      name: 'Click counter', group: 'compute', slot: [940, 364], tech: 'a background worker',
      what: 'Picks up the notes from the queue and adds the clicks to the database, many at a time.',
      defaults: { linger: true },
      settings: [
        { key: 'linger', label: 'When a batch is only part full', type: 'choice', env: 'CLICK_LINGER', adv: true,
          options: [[true, 'Wait half a second for more'], [false, 'Save it right away']] },
      ],
    },
    watcher: {
      name: 'Watchdog', group: 'compute', slot: [940, 240], tech: 'a failover script',
      what: 'Checks the main database every second. If it stops answering, the watchdog makes sure it is really off, then puts the copy in charge.',
      defaults: { misses: 3 },
      settings: [
        { key: 'misses', label: 'Step in after', type: 'choice', env: 'MISSES', adv: true,
          options: [[3, '3 missed checks'], [1, '1 missed check']] },
      ],
    },
  };

  // What changes after a choice, in a sentence. Keyed by block.setting, then by the new value.
  Lab.SETTING_NOTES = {
    'client.flood': { 1: 'One spammer is now creating fake links, far faster than any person could.', 0: 'The spam has stopped. The fake links that were saved are still in the database.' },
    'client.hot': { true: 'Most clicks now go to a few popular links, as on the real internet.', false: 'Every link is equally popular again. That is the hardest case for a cache.' },
    'edge.cache': { true: 'Popular links are now answered at the edge. Those clicks never reach your servers, so nobody counts them.' },
    'edge.limit': { false: 'The edge lets spam through to your servers now.' },
    'app.hardware': { own: 'Each server now has a machine to itself, so each one can do more. The lab only measured this for one server.', shared: 'The servers share one laptop again, as in the lab.' },
    'app.fallback': { true: 'If the cache stops answering, the app now asks the database, and gives the cache a rest for a while.', false: 'If the cache stops answering, visitors now get an error.' },
    'app.redisTimeout': { 50: 'The app now gives up on a slow cache after a twentieth of a second.', 500: 'The app now waits up to half a second for the cache.' },
    'app.limiter': { true: 'Each person may now create 30 links at once, then one more every two seconds. Anything more is turned away.', false: 'Anyone can create as many links as they like again.' },
    'app.pool': { 2: 'Each server now has 2 connections to the database, so some requests wait their turn.', 1: 'Each server now has a single connection to the database. Past about 1,500 lookups a second, a line forms.' },
    'app.codes': { sequence: 'Codes now count up one by one, so anyone can guess the next link.', ranges: 'Each server takes 1,000 numbers at a time. Codes still count up.',
      snowflake: 'Codes are now built from the clock and the server. No shared counter, but the codes are longer.', random: 'Codes are now 7 random letters. Nobody can guess the next link.' },
    'cache.on': { false: 'The app skips the cache now. Every lookup goes to the database.' },
    'cache.size': { small: 'The cache can now remember about 1 link in 12. It forgets the ones nobody asked for lately.', big: 'The cache can remember every link again.' },
    'db.shards': { 3: 'The links are now spread over 3 smaller databases. Each link lives on exactly one of them.', 4: 'The links are now spread over 4 smaller databases.', 1: 'All the links are in one database again.' },
    'db.router': { modulo: 'A link\'s shard is now a remainder. Change the number of shards and most links have to move.', ring: 'A hash ring: a new shard takes only its own share of the links.' },
    'replica.mode': { sync: 'A new link now counts as saved only when the copy has it too. Nothing can be lost, but saving waits for the copy.', async: 'A new link counts as saved at once. If the main database dies, the last moment of links may be missing from the copy.' },
    'replica.reads': { false: 'The copy only copies now. Lookups go to the main database.' },
    'worker.linger': { false: 'The counter saves each small batch right away, so it saves far more often.', true: 'The counter waits half a second for a batch to fill up.' },
    'watcher.misses': { 1: 'The watchdog now steps in after one missed check. Faster, but a short hiccup can set it off too.' },
  };

  Lab.ORDER = ['client', 'edge', 'lb', 'app', 'cache', 'db', 'replica', 'queue', 'worker', 'watcher'];

  // The connections a set of blocks gets. Blocks connect by themselves: each kind has one place in a design.
  Lab.wires = function (nodes) {
    const has = (t) => !!nodes[t], out = [];
    const front = ['client', 'edge', 'lb', 'app'].filter(has);
    for (let i = 0; i + 1 < front.length; i++) out.push(front[i] + '>' + front[i + 1]);
    for (const [a, b] of Lab.PAIRS.slice(6)) {
      if (has(a) && has(b) && (b !== 'replica' || has('db'))) out.push(a + '>' + b);
    }
    return out;
  };

  // A design: which blocks are on the board, where, and the choices made on each.
  Lab.design = function (spec) {
    const cfg = {};
    for (const t of Lab.ORDER) cfg[t] = Object.assign({}, Lab.BLOCKS[t].defaults, spec.cfg && spec.cfg[t]);
    const nodes = {};
    for (const t of spec.nodes) {
      const [x, y] = (spec.at && spec.at[t]) || Lab.BLOCKS[t].slot;
      nodes[t] = { x, y };
    }
    return { v: 1, nodes, edges: Lab.wires(nodes), cfg, run: spec.run !== false };
  };
})();
