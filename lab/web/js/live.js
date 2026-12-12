// The link between the page and the real system. The conductor (lab/conductor)
// runs your design in Docker and measures it; this file asks it what is happening
// once a second, and sends it your design whenever you change the board.
//
// It keeps the names the page has always used (Lab.step, Lab.act, ...), so the
// page draws a real system exactly as it would draw anything else.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // What runs for real so far. Other blocks and choices appear as missions reach them.
  Lab.REAL = ['client', 'lb', 'app', 'cache', 'db', 'replica', 'queue', 'worker', 'watcher'];
  Lab.REAL_SETTINGS = ['client.reads', 'client.flood', 'app.n', 'app.fallback', 'app.limiter', 'db.shards'];
  Lab.CAL = { codes: 100000 };
  // This computer's numbers, measured by the conductor the first time the lab starts.
  Lab.K = { one: null, max: null, cpus: null, serverCpus: null };

  const live = (Lab.live = { state: null, reachable: null, lastSeen: 0, asked: {} });
  const downAt = {};   // when the lab first reported a block switched off

  async function poll() {
    try {
      const r = await fetch('/api/state', { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      live.state = await r.json();
      live.reachable = true;
      live.lastSeen = Date.now();
      const m = live.state.machine || {};
      if (m.one) Object.assign(Lab.K, { one: m.one, max: m.max, cpus: m.cpus, serverCpus: m.serverCpus });
    } catch (e) {
      if (Date.now() - live.lastSeen > 4000) live.reachable = false;
    }
    setTimeout(poll, 1000);
  }
  poll();

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lab': '1' },
      body: JSON.stringify(body),
    }).catch(() => null);
  }
  Lab.retry = () => post('/api/retry', {});

  // --- Sending the design ---------------------------------------------------------------
  let timer = 0, sent = '';
  Lab.settle = function (S, D, opts) {
    const reset = !!(opts && opts.reset);
    // Until the lab has said how much this computer can handle, the board's numbers are
    // placeholders. Sending them would start the wrong number of visitors for a moment.
    if (!Lab.K.one) return;
    const top = Lab.K.max || 100000;
    const body = {
      blocks: Lab.REAL.filter((t) => S.nodes[t]),
      servers: S.cfg.app.n,
      rate: Math.max(1, Math.min(top, Math.round(S.cfg.client.reads))),
      on: !!S.run,
      // The choices that are switches on the real app servers (SETTINGS in lab.blocks.py),
      // and the spammer: how many fake links a second, or 0 for none (SENDERS there).
      cfg: {
        fallback: !!S.cfg.app.fallback, limiter: !!S.cfg.app.limiter,
        flood: S.cfg.client.flood ? Math.max(1, Math.min(top, Math.round(Lab.SCENARIO.flood(Lab.K)))) : 0,
        // One database, or three smaller ones that each hold a share of the links (GROUPS there).
        shards: S.cfg.db.shards > 1 ? 3 : 1,
      },
      reset,
    };
    const text = JSON.stringify(Object.assign({}, body, { reset: false }));
    if (text === sent && !reset) return;
    if (reset) live.resetAt = Date.now();   // what the lab reported before this is about the board before it
    clearTimeout(timer);
    // A short pause, so dragging the slider sends one change, not fifty.
    timer = setTimeout(() => { sent = text; post('/api/design', body); }, reset ? 0 : 300);
  };
  Lab.warm = function () {};

  // --- What is running, in the shape the page draws -----------------------------------
  Lab.fresh = function () {
    return {
      t: 0, up: { edge: true, lb: true, cache: true, db: true, replica: true, queue: true, worker: true, watcher: true },
      readyAt: { db: 0, replica: 0 }, appUp: [true, true, true, true, true, true], shardUp: [true, true, true, true],
      appState: [], appBusy: [], lbState: 'off', dbState: 'off',
      primary: 'db', fenced: null, noPrimaryUntil: 0, lag: false, cacheSlow: false, breaker: false, backlog: 0,
      leaderLostAt: null, leaderGap: null,   // the last stretch with no database in charge: when it began, how long it was
      tot: { links: 0, junk: 0, lost: 0, counted: 0, uncounted: 0, hidden: 0, dropped: 0, readErr: 0, writeErr: 0 },
      out: [], flags: {},
    };
  };

  function blank() {
    return {
      on: false, reads: 0, writes: 0, flood: 0, readOk: 0, writeOk: 0, readErr: 0, writeErr: 0, waiting: 0,
      edgeAnswered: 0, refusedEdge: 0, refusedApp: 0, floodStored: 0, floodAtApp: 0, floodStopped: false,
      limiterLive: false, hit: null, keys: 0,
      cacheState: 'none', misses: 0, n: 1, alive: 0, usable: 0, viaLb: false, share: [], cpu: 0, uApp: 0, uPool: 0,
      p99: null, p50: null, tx: { db: 0, replica: 0, shards: [] }, pgFull: { db: 0, replica: 0, shards: [] },
      counter: 'db', primary: 'db', standby: null, primaryOk: true, repl: false, inSync: false, syncHang: false,
      sharded: false, k: 1, moving: false, watching: false, redirects: 0, queued: 0, counted: 0, commits: 0,
      dropped: 0, backlog: 0, counting: false, queueState: 'none', workerState: 'none', workerDownFor: 0,
      dbDownFor: 0, copyState: 'none', copyBooting: false, following: false,
      shardState: 'none', shardBooting: false, shardFilling: false, shardDownFor: 0,
      noLeader: false, leaderGap: null, takingOver: false, dbFollows: false,
      watchState: 'none', misses: 0, mostMisses: 3, failover: null,
      notes: [], flows: {}, live: true,
    };
  }

  Lab.step = function (S, D) {
    const st = live.state, M = blank();
    if (!st || !st.ready) return M;
    const has = (t) => !!S.nodes[t], n = S.cfg.app.n;
    D.t = st.t;
    D.appState = st.servers.map((s) => s.state);
    D.appBusy = st.servers.map((s) => s.busy);
    D.appUp = st.servers.map((s) => s.state !== 'crashed');
    D.lbState = st.lb.state;
    D.up.lb = st.lb.state !== 'down';

    const up = (i) => D.appState[i] === 'up';
    const viaLb = has('lb') && st.lb.state === 'up' && st.door === 'lb:80';
    const reached = [];   // the servers visitors can reach: all of them behind a load balancer, else only the first
    for (let i = 0; i < n; i++) if (up(i) && (viaLb || i === 0)) reached.push(i);
    const tr = st.traffic || {};
    M.on = !!S.run && st.visitors.on && st.visitors.rate > 0;
    M.reads = M.on ? st.visitors.rate : 0;
    M.writes = M.on ? Math.max(1, Math.round(st.visitors.rate / 100)) : 0;
    M.readOk = tr.readOk || 0; M.readErr = tr.readErr || 0;
    M.writeOk = tr.writeOk || 0; M.writeErr = tr.writeErr || 0;
    M.p99 = M.on && tr.reads ? tr.p99 : null;
    M.p50 = M.on && tr.reads ? tr.p50 : null;
    M.waiting = Math.max(0, M.reads - (tr.reads || 0));
    M.n = n;
    M.alive = D.appState.slice(0, n).filter((s) => s === 'up' || s === 'starting').length;
    M.usable = reached.length;
    M.viaLb = viaLb;
    const busy = reached.map((i) => D.appBusy[i] || 0);
    M.cpu = busy.length ? busy.reduce((a, b) => a + b, 0) / busy.length : 0;
    M.share = D.appState.map((s, i) => (reached.includes(i) ? 1 / Math.max(1, reached.length) : 0));
    M.tx.db = st.db.perSecond || 0;

    // The cache: Redis's own count of lookups it answered (hits) and could not (misses).
    // It is in use once every app server has restarted with the cache switched on;
    // the first servers to restart start filling it before that.
    // A block you can switch off. A press of "Switch it off" shows at once, and stays until
    // the lab confirms it. The lab may be busy first (a rolling restart, say). If it has
    // nothing left to do and the block still is not as asked, the step failed, and the
    // board shows the truth again.
    const block = (name, from) => {
      const b = Object.assign({}, from || (st.blocks || {})[name]);
      const really = b.state, asked = live.asked[name];
      if (asked) {
        const waited = Date.now() - asked.at;
        const confirmed = asked.state === 'down' ? really === 'down' : really !== 'down';
        if (confirmed || (!st.actions && waited > 2500) || waited > 60000) live.asked[name] = null;
        else b.state = asked.state;
      }
      // How long the lab itself has reported it off. Claims about an outage wait for that.
      if (really !== 'down') downAt[name] = null; else if (!downAt[name]) downAt[name] = st.t;
      b.downFor = downAt[name] ? st.t - downAt[name] : 0;
      return b;
    };
    // The database, which you can crash, and its copy. The copy is in use once every app
    // server has restarted to ask it first. One of the two is in charge and takes the
    // writes; the other follows it while the two are connected. Postgres on each says
    // which it is. The copy is in charge only after a watchdog promoted it.
    const db = block('db', st.db), copy = block('replica'), dog = block('watcher');
    // Three shards in place of the one database. The lab keeps no copy of each shard, so
    // the copy and the watchdog rest while the links are on shards (rests, in lab.blocks.py).
    const split = S.cfg.db.shards > 1, sh = block('shards');
    const hasCopy = has('replica') && !split, hasDog = has('watcher') && !split;
    const copyLeads = hasCopy && copy.state === 'up' && copy.standby === false;
    D.dbState = db.state;
    D.up.db = db.state !== 'down';
    D.readyAt.db = db.state === 'starting' ? st.t + 5 : 0;
    D.up.replica = true;
    D.primary = copyLeads ? 'replica' : 'db';
    M.dbDownFor = db.downFor;
    M.repl = hasCopy;
    M.copyState = !hasCopy ? 'none' : copy.state === 'up' && copy.inUse ? 'up' : 'starting';
    M.copyBooting = hasCopy && copy.state !== 'up';   // the copy itself is starting, not the servers
    M.dbFollows = copyLeads && db.state === 'up' && db.standby === true;   // the database came back as the one that follows
    M.following = copyLeads ? M.dbFollows && db.following === true : hasCopy && copy.state === 'up' && copy.following === true;
    M.tx.replica = hasCopy && copy.state === 'up' ? copy.perSecond || 0 : 0;
    // The record names the copy, and it does not take writes yet: it is being promoted.
    M.takingOver = hasCopy && st.leader === 'replica' && !copyLeads;
    // Nobody in charge: the database is down, or it follows a copy that does not lead.
    // How long that lasted is counted here, to the second. The watchdog's own times are
    // finer: from the moment Docker saw the database stop to the moment the copy took writes.
    M.noLeader = !split && !copyLeads && (db.state === 'down' || db.standby === true);
    const last = hasDog ? dog.last : null;
    // A fresh start first puts the database back in charge. Until the lab has done that,
    // its reports are about the board before, and a gap in them is not this board's.
    const stale = st.fresh || st.t * 1000 < (live.resetAt || 0) + 500;
    if (stale) { D.leaderLostAt = null; D.leaderGap = null; D.leaderBack = false; M.noLeader = false; }
    else if (M.noLeader) {
      if (D.leaderLostAt == null || D.leaderBack) { D.leaderLostAt = st.t; D.leaderBack = false; }
      D.leaderGap = st.t - D.leaderLostAt;
    } else if (D.leaderLostAt != null) {
      D.leaderBack = true;
      // The watchdog's report of this switch can arrive a second after the copy says it leads.
      if (last && last.died && Math.abs(last.died - D.leaderLostAt) < 10) D.leaderGap = last.promoted - last.died;
    }
    M.leaderGap = D.leaderGap;
    // The watchdog. It rests with no copy on the board: there is nothing to switch to.
    M.watchState = !has('watcher') ? 'none' : !hasCopy ? 'idle' : dog.state === 'up' && dog.watching ? 'up' : 'starting';
    M.watching = M.watchState === 'up';
    M.watchTarget = M.watching ? dog.watching : null;
    M.misses = M.watching ? dog.misses || 0 : 0;
    M.mostMisses = dog.most || 3;
    M.failover = M.watching && last && last.promoted ? last : null;

    // The shards. In use once the lab has copied every link to the shard it belongs on, and
    // every app server has restarted to look there. Each shard is asked for its own numbers.
    const each = split && sh.each ? sh.each : [];
    const shardsLive = split && sh.inUse === true;
    M.sharded = shardsLive;
    M.k = split ? 3 : 1;
    M.shardState = !split ? 'none' : !shardsLive ? 'starting' : sh.state === 'down' ? 'down' : sh.state === 'up' ? 'up' : 'starting';
    M.shardBooting = split && !shardsLive && sh.state !== 'up';   // the shards themselves are starting
    M.shardFilling = split && !shardsLive && sh.state === 'up' && /^Copying/.test(st.busy || '');
    M.shardDownFor = shardsLive ? sh.downFor : 0;
    // A press of "Switch one shard off" shows at once, on the last one: that is the one the lab stops.
    D.shardUp = [0, 1, 2, 3].map((i) => (sh.state !== 'down' ? true : each.includes('down') ? each[i] !== 'down' : i !== each.length - 1));
    D.shardsLive = shardsLive;
    M.tx.shards = each.map((e, i) => (e === 'up' && sh.perSecond ? sh.perSecond[i] || 0 : 0));
    M.pgFull.shards = each.map((e, i) => (e === 'up' && sh.cpu ? Math.min(1, sh.cpu[i] || 0) : 0));
    // "Database lookups a second" is the three together. The one database is asked nothing.
    // While the move is under way, the one database still does its part.
    const onShards = M.tx.shards.reduce((a, b) => a + b, 0);
    if (split) M.tx.db = shardsLive ? onShards : M.tx.db + onShards;

    const cache = block('cache');
    D.up.cache = cache.state !== 'down';
    // Whether every app server has the "ask the database instead" choice yet.
    M.cacheDownFor = cache.downFor;
    M.fallbackLive = (st.settings || {}).fallback === true;
    M.cacheState = !has('cache') ? 'none' : cache.state === 'down' ? 'down' : cache.state === 'up' && cache.inUse ? 'up' : 'starting';
    M.cacheBooting = has('cache') && cache.state === 'starting';   // the cache itself is starting, not the servers
    M.hit = has('cache') && cache.state === 'up' && M.on && cache.hit != null ? cache.hit : null;
    M.keys = has('cache') && cache.state === 'up' ? cache.keys || 0 : 0;

    // The click queue and the click counter. The queue is in use once every app server has
    // restarted with click notes switched on. Redis says how many notes wait and how many
    // arrive; Postgres says how many clicks the counter has saved.
    const queue = block('queue'), worker = block('worker');
    D.up.worker = worker.state !== 'down';
    M.queueState = !has('queue') ? 'none' : queue.state === 'up' && queue.inUse ? 'up' : 'starting';
    M.queueBooting = has('queue') && queue.state !== 'up';   // the queue itself is starting, not the servers
    M.workerState = !has('worker') ? 'none' : worker.state === 'down' ? 'down' : !has('queue') ? 'idle' : worker.state === 'up' ? 'up' : 'starting';
    M.workerDownFor = has('worker') ? worker.downFor : 0;
    M.backlog = has('queue') && queue.state === 'up' ? queue.waiting || 0 : 0;
    M.queued = has('queue') && queue.state === 'up' ? queue.added || 0 : 0;
    M.counting = M.workerState === 'up' && queue.state === 'up';
    // The counter saves each count where the link is: in the database, or on the link's shard.
    const counts = shardsLive ? sh : worker, where = shardsLive ? 'shards' : 'db';
    M.counted = M.counting ? counts.counted || 0 : 0;
    // Clicks counted since this board was set up: each rise of the total, added up. When the
    // counts move (to the shards, or back), the total starts from another number, and the
    // sum carries on from there. With a shard off there is no total, and nothing is counted.
    if (counts.total != null) {
      if (D.countedIn !== where || D.countedLast == null) { D.countedIn = where; D.countedLast = counts.total; }
      D.tot.counted += Math.max(0, counts.total - D.countedLast);
      D.countedLast = counts.total;
    }

    // The spammer: what the front door saw of it, apart from the visitors. flood is how many
    // fake links a second it tries to create; the rest is what your system did with them.
    const spam = (st.senders || {}).flood || {};
    M.flood = M.on && spam.on ? spam.rate || 0 : 0;
    M.floodAtApp = spam.seen || 0;
    M.floodStored = spam.saved || 0;
    M.refusedApp = spam.refused || 0;
    M.floodStopped = !!spam.stopped;   // the lab stopped it, before the fake links fill the disk
    // Whether every app server has the limit switched on yet.
    M.limiterLive = (st.settings || {}).limiter === true;
    // Fake links that were saved and are still in the database. The lab keeps this count:
    // it starts again at zero whenever the lab clears the links out (a fresh start does).
    if (spam.total != null) D.tot.junk = Math.max(0, spam.total);

    // The dots on the lines: how many requests really went each way.
    const errs = M.readErr + M.writeErr, front = has('lb') ? 'lb' : 'app';
    if (M.on) {
      M.flows['client>' + front] = { r: tr.reads || 0, w: (tr.writes || 0) + M.floodAtApp, x: 0, bad: errs > 0.5 && (front === 'app' ? !up(0) : st.lb.state !== 'up') };
      // With the cache off, the errors are the app servers' own answers: those visitors did reach a server.
      const atApp = M.cacheState === 'down' && reached.length > 0;
      if (has('lb')) M.flows['lb>app'] = { r: atApp ? tr.reads || 0 : M.readOk, w: (atApp ? tr.writes || 0 : M.writeOk) + M.floodAtApp, x: 0, bad: errs > 0.5 && !reached.length };
      // Only the fake links that were saved go on to the database. The ones turned away stop at the app servers.
      // New links go to the one in charge. Lookups go to each as Postgres itself counted them.
      const saves = M.writeOk + M.floodStored;
      if (shardsLive) M.flows['app>db'] = { r: Math.max(0, M.tx.db - saves), w: saves, x: 0, bad: M.shardState === 'down' };
      else if (!copyLeads) M.flows['app>db'] = { r: Math.max(0, M.tx.db - saves), w: saves, x: 0, bad: db.state !== 'up' };
      else if (db.state === 'up') M.flows['app>db'] = { r: M.tx.db, w: 0, x: 0, bad: false };
      if (hasCopy && copy.state === 'up') M.flows['app>replica'] = copyLeads ? { r: Math.max(0, M.tx.replica - saves), w: saves, x: 0, bad: false } : { r: M.tx.replica, w: 0, x: 0, bad: false };
      if (has('cache') && cache.state === 'up') M.flows['app>cache'] = { r: cache.lookups || 0, w: 0, x: 0, bad: false };
      // Switched off with no other plan: the lookups that fail are the ones that went looking for it.
      else if (M.cacheState === 'down' && M.readErr > 0.5) M.flows['app>cache'] = { r: M.readErr, w: 0, x: 0, bad: true };
    }
    // Background work, in clicks a second: notes into the queue, then out of it and into the
    // database. The counter can still be catching up after the visitors have paused.
    if (M.queued > 0) M.flows['app>queue'] = { r: 0, w: 0, x: M.queued, bad: false };
    if (M.counted > 0) {
      M.flows['queue>worker'] = { r: 0, w: 0, x: M.counted, bad: false };
      // The counts are saved by the one in charge. The board has no line from the counter to the copy.
      if (!copyLeads) M.flows['worker>db'] = { r: 0, w: 0, x: M.counted, bad: false };
    }

    // Every change the one in charge makes goes on to the other, new links among them.
    // rev: with the copy in charge, they travel the other way along the same line.
    if (M.following) M.flows['db>replica'] = { r: 0, w: M.writeOk + M.floodStored, x: 0, bad: false, rev: copyLeads };
    // The watchdog's question, once a second, while it watches the database.
    if (M.watching && M.watchTarget === 'db') M.flows['watcher>db'] = { r: 0, w: 0, x: 1, bad: M.misses > 0 };

    // Plain words about what is going on, when something is worth a note.
    if (st.rolling) M.notes.push(`App server ${st.rolling} is restarting to pick up your change. ${viaLb && reached.length ? 'The load balancer sends its visitors to the other servers meanwhile.' : 'Until it is back, nobody else can answer its visitors.'}`);
    if (M.on && n > 1 && !has('lb')) M.notes.push(`Only app server 1 is getting visitors. Visitors know a single address, so they all arrive at the same server. A load balancer shares them out.`);
    if (M.on && !has('lb') && D.appState[0] === 'crashed') M.notes.push('Visitors only know the address of the first server, and it has crashed. A load balancer would send them to another one.');
    if (M.on && has('lb') && n && !reached.length && D.appState.slice(0, n).every((s) => s === 'crashed')) M.notes.push('Every app server has crashed, so nobody gets an answer.');
    // Only what the lab has confirmed: the cache really is off, and for long enough that the
    // numbers are about the outage and not about the moment before it.
    if (M.on && M.cacheDownFor > 0) {
      const live = (st.settings || {}).fallback;   // true, false, or null while servers are restarting
      if (S.cfg.app.fallback && live !== true) M.notes.push('The cache is off. Each app server starts asking the database instead as it restarts with your choice, so the errors stop one server at a time.');
      else if (live === true && M.cacheDownFor > 5 && errs <= 0.05 * M.reads) M.notes.push('The cache is off. The app servers ask the database for every link instead.');
      else if (live === false && !S.cfg.app.fallback) M.notes.push('The cache is off, and the app servers have no other plan. Visitors get an error, though every link is still safe in the database.');
    }
    // Only once the lab has reported the database down for a few seconds, like the cache.
    if (copyLeads && db.state === 'down') M.notes.push('The watchdog put the copy in charge, and new links are saved there now. The old database is still down, so nothing follows the copy. You are back to one database with no spare.');
    else if (M.dbFollows) M.notes.push('The old database is back, as the copy. It could not just take charge again: the other one has links it never saw. So it undid what only it had, and follows.');
    else if (M.takingOver) M.notes.push('The watchdog has made sure the old database is off. The copy is taking over.');
    else if (M.watching && M.misses > 0) M.notes.push(`The database has stopped answering. The watchdog has asked ${M.misses} time${M.misses === 1 ? '' : 's'} and got no answer. After ${M.mostMisses} it steps in.`);
    else if (M.on && M.dbDownFor > 3 && !copyLeads) {
      if (M.copyState === 'up') M.notes.push('The database has crashed. Its copy answers the lookups the cache can\'t. But nobody can save a new link: the copy only copies, and nothing has put it in charge.');
      else if (has('cache') && M.readOk > 0.5 * M.reads) M.notes.push('The database has crashed. The cache still answers the links it remembers. Every other click gets an error, and nobody can save a new link.');
      else M.notes.push('The database has crashed. Nobody can save a new link, and clicks get an error.');
    }
    if (M.shardBooting) M.notes.push(D.up.db ? 'Three small databases are starting, empty. Then the lab copies every link to the shard it belongs on.' : 'The shards get their links from the database, and the database is down. They wait.');
    else if (M.shardFilling) M.notes.push('The lab is copying every link to the shard that its code picks. Until that is done, the app servers keep using the one database.');
    else if (M.shardState === 'starting' && !M.sharded) M.notes.push('Every link is on its shard. The app servers are restarting one at a time to look there.');
    else if (M.on && M.shardState === 'down' && M.shardDownFor > 2) {
      M.notes.push(`One shard is off. A link whose code picks that shard can't be saved, and can't be looked up${has('cache') ? ' unless the cache remembers it' : ''}. Links on the other two work as before.`);
      if (M.counting) M.notes.push('The click counter waits too. It counts the clicks in order, and it will not skip the ones that belong on the missing shard.');
    }
    if (M.copyBooting) M.notes.push(D.up.db ? 'The database copy starts by copying everything the database has.' : 'The database copy starts by copying the database, and the database is down. It waits.');
    else if (M.copyState === 'starting') M.notes.push('The copy has everything. The app servers are restarting one at a time to ask it first.');
    // The limit keeps its counts in the cache. With no cache to keep them in, the app servers let everyone through.
    if (S.cfg.app.limiter && !has('cache')) M.notes.push('The limit on new links keeps its counts in the cache, and there is no cache on the board. So nothing is limited.');
    else if (M.limiterLive && M.cacheDownFor > 0 && M.flood > 0) M.notes.push('The limit on new links keeps its counts in the cache, and the cache is off. The app servers let everyone through instead of turning everyone away.');
    if (M.on && M.queueState === 'up' && M.workerState === 'none') M.notes.push('Every click now leaves a note in the queue. Nothing takes the notes out yet, so they pile up.');
    if (M.on && has('queue') && M.workerDownFor > 0) M.notes.push('The click counter is off. Visitors notice nothing: their clicks wait in the queue until it is back.');
    // Right after a restart a short queue is normal, so the note must not blame the design for it.
    if (st.rolling) Lab.rolledAt = st.t;
    const settling = st.rolling || (Lab.rolledAt && st.t - Lab.rolledAt < 10);
    // New visitors take a few seconds to arrive in full. That gap is not a queue, so say nothing about it.
    const sending = st.visitors.on ? st.visitors.rate : 0;
    if (sending !== Lab.rateSeen) { Lab.rateSeen = sending; Lab.rateAt = st.t; }
    const arriving = st.t - (Lab.rateAt || 0) < 5;
    if (M.on && !arriving && M.waiting > 0.08 * M.reads && M.reads > 0) M.notes.push(`About ${Math.round(M.waiting).toLocaleString('en-US')} visitors a second are still waiting for an answer. ${settling ? 'The servers are catching up after the restart. This should clear in a few seconds.' : "The servers can't keep up."}`);
    return M;
  };

  // --- Things you can do to a block -----------------------------------------------------
  const SWITCHES = ['cache', 'worker'];   // blocks you can switch off and back on
  Lab.actions = function (S, D, type) {
    if (type === 'worker' && !S.nodes.queue) return [];   // with no queue it rests: there is nothing to switch
    if (SWITCHES.includes(type)) {
      return D.up[type] ? [{ id: 'stop', label: 'Switch it off', tone: 'break' }] : [{ id: 'start', label: 'Switch it back on', tone: 'fix' }];
    }
    // With the links on shards, the Database block is the three of them, and you switch one off.
    if (type === 'db' && S.cfg.db.shards > 1) {
      const out = D.shardUp.slice(0, 3).every(Boolean) ? [{ id: 'shardoff', label: 'Switch one shard off', tone: 'break', off: !D.shardsLive }]
        : [{ id: 'shardon', label: 'Switch it back on', tone: 'fix' }];
      // The shards get their links from the one database. Crashed, it has to start first.
      if (!D.up.db) out.push({ id: 'start', label: 'Start it again', tone: 'fix' });
      return out;
    }
    if (type === 'db') return D.up.db ? [{ id: 'kill', label: 'Crash it', tone: 'break' }] : [{ id: 'start', label: 'Start it again', tone: 'fix' }];
    if (type !== 'app') return [];
    const n = S.cfg.app.n, states = D.appState.slice(0, n);
    const out = [{ id: 'kill', label: 'Crash one server', tone: 'break', off: !states.some((s) => s === 'up') }];
    if (states.some((s) => s === 'crashed')) out.push({ id: 'start', label: 'Start them again', tone: 'fix' });
    return out;
  };
  Lab.act = function (S, D, type, id) {
    if (SWITCHES.includes(type) && ['stop', 'start'].includes(id)) {
      post('/api/action', { block: type, action: id });
      live.asked[type] = { state: id === 'stop' ? 'down' : 'starting', at: Date.now() };
      D.up[type] = id !== 'stop';
      return true;
    }
    if (type === 'db' && ['shardoff', 'shardon'].includes(id)) {
      post('/api/action', { block: 'shards', action: id === 'shardoff' ? 'stop' : 'start' });
      live.asked.shards = { state: id === 'shardoff' ? 'down' : 'starting', at: Date.now() };
      D.shardUp = [true, true, id !== 'shardoff', true];
      return true;
    }
    if (type === 'db' && ['kill', 'start'].includes(id)) {
      post('/api/action', { block: 'db', action: id });
      live.asked.db = { state: id === 'kill' ? 'down' : 'starting', at: Date.now() };
      D.up.db = id !== 'kill';
      D.dbState = live.asked.db.state;
      return true;
    }
    if (type !== 'app' || !['kill', 'start'].includes(id)) return false;
    post('/api/action', { block: type, action: id });
    // Show it at once; the next report from the conductor confirms it.
    const n = S.cfg.app.n;
    if (id === 'kill') {
      for (let i = n - 1; i >= 0; i--) if (D.appState[i] === 'up') { D.appState[i] = 'crashed'; D.appUp[i] = false; break; }
    } else {
      for (let i = 0; i < n; i++) if (D.appState[i] === 'crashed') { D.appState[i] = 'starting'; D.appUp[i] = true; }
    }
    return true;
  };

  // --- Where each block runs ------------------------------------------------------------
  Lab.runningAs = function (type, S) {
    const st = live.state;
    if (!st) return '';
    const cores = (c) => (c >= 1 ? `${c} core${c > 1 ? 's' : ''}` : c === 0.5 ? 'half a core' : c === 0.25 ? 'a quarter of a core' : `${c} of a core`);
    switch (type) {
      case 'client': return S.cfg.client.flood ? 'k6, in the container lab-visitors. The spammer is a second k6, in lab-spammer' : 'k6, in the container lab-visitors';
      case 'lb': return 'nginx, in the container lab-lb';
      case 'db': return S.cfg.db.shards > 1 ? 'Postgres 17, three of them, in the containers lab-shard-0 to lab-shard-2. The one database (lab-db) keeps running, and nothing asks it'
        : 'Postgres 17, in the container lab-db';
      case 'replica': return 'Postgres 17, in the container lab-db-copy';
      case 'watcher': return 'a small script with psql and docker, in the container lab-watchdog';
      case 'cache': return 'Redis 8, in the container lab-cache';
      case 'queue': return 'Redis 8, in the container lab-queue';
      case 'worker': return 'Ruby, in the container lab-worker';
      case 'app': {
        const n = S.cfg.app.n;
        return `Ruby (Sinatra on Puma), in ${n === 1 ? 'the container lab-app-1' : `lab-app-1 to lab-app-${n}`}, ${cores(st.machine.serverCpus)} each`;
      }
    }
    return '';
  };
})();
