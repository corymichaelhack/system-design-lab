// The link between the page and the real system. The conductor (lab/conductor)
// runs your design in Docker and measures it; this file asks it what is happening
// once a second, and sends it your design whenever you change the board.
//
// It keeps the names the page has always used (Lab.step, Lab.act, ...), so the
// page draws a real system exactly as it would draw anything else.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // What runs for real so far. Other blocks and choices appear as missions reach them.
  Lab.REAL = ['client', 'lb', 'app', 'cache', 'db'];
  Lab.REAL_SETTINGS = ['client.reads', 'app.n', 'app.fallback'];
  Lab.CAL = { codes: 100000 };
  // This computer's numbers, measured by the conductor the first time the lab starts.
  Lab.K = { one: null, max: null, cpus: null, serverCpus: null };

  const live = (Lab.live = { state: null, reachable: null, lastSeen: 0, asked: {} });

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
      // The choices that are switches on the real app servers (SETTINGS in lab.blocks.py).
      cfg: { fallback: !!S.cfg.app.fallback },
      reset,
    };
    const text = JSON.stringify(Object.assign({}, body, { reset: false }));
    if (text === sent && !reset) return;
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
      tot: { links: 0, junk: 0, lost: 0, counted: 0, uncounted: 0, hidden: 0, dropped: 0, readErr: 0, writeErr: 0 },
      out: [], flags: {},
    };
  };

  function blank() {
    return {
      on: false, reads: 0, writes: 0, flood: 0, readOk: 0, writeOk: 0, readErr: 0, writeErr: 0, waiting: 0,
      edgeAnswered: 0, refusedEdge: 0, refusedApp: 0, floodStored: 0, floodAtApp: 0, hit: null, keys: 0,
      cacheState: 'none', misses: 0, n: 1, alive: 0, usable: 0, viaLb: false, share: [], cpu: 0, uApp: 0, uPool: 0,
      p99: null, p50: null, tx: { db: 0, replica: 0, shards: [] }, pgFull: { db: 0, replica: 0, shards: [] },
      counter: 'db', primary: 'db', standby: null, primaryOk: true, repl: false, inSync: false, syncHang: false,
      sharded: false, k: 1, moving: false, watching: false, redirects: 0, queued: 0, counted: 0, commits: 0,
      dropped: 0, backlog: 0, counting: false, notes: [], flows: {}, live: true,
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
    D.dbState = st.db.state;
    D.up.lb = st.lb.state !== 'down';
    D.up.db = st.db.state !== 'down';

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
    const cache = Object.assign({}, (st.blocks || {}).cache);
    // A press of "Switch it off" shows at once, and stays until the lab confirms it. The
    // lab may be busy first (a rolling restart, say). If it has nothing left to do and
    // the cache still is not as asked, the step failed, and the board shows the truth again.
    const really = cache.state, asked = live.asked.cache;
    if (asked) {
      const waited = Date.now() - asked.at;
      const confirmed = asked.state === 'down' ? really === 'down' : really !== 'down';
      if (confirmed || (!st.actions && waited > 2500) || waited > 60000) live.asked.cache = null;
      else cache.state = asked.state;
    }
    D.up.cache = cache.state !== 'down';
    // How long the lab itself has reported the cache off, and whether every app server
    // has the "ask the database instead" choice yet. Claims about an outage wait for both.
    if (really !== 'down') Lab.downAt = null; else if (!Lab.downAt) Lab.downAt = st.t;
    M.cacheDownFor = Lab.downAt ? st.t - Lab.downAt : 0;
    M.fallbackLive = (st.settings || {}).fallback === true;
    M.cacheState = !has('cache') ? 'none' : cache.state === 'down' ? 'down' : cache.state === 'up' && cache.inUse ? 'up' : 'starting';
    M.cacheBooting = has('cache') && cache.state === 'starting';   // the cache itself is starting, not the servers
    M.hit = has('cache') && cache.state === 'up' && M.on && cache.hit != null ? cache.hit : null;
    M.keys = has('cache') && cache.state === 'up' ? cache.keys || 0 : 0;

    // The dots on the lines: how many requests really went each way.
    const errs = M.readErr + M.writeErr, front = has('lb') ? 'lb' : 'app';
    if (M.on) {
      M.flows['client>' + front] = { r: tr.reads || 0, w: tr.writes || 0, x: 0, bad: errs > 0.5 && (front === 'app' ? !up(0) : st.lb.state !== 'up') };
      // With the cache off, the errors are the app servers' own answers: those visitors did reach a server.
      const atApp = M.cacheState === 'down' && reached.length > 0;
      if (has('lb')) M.flows['lb>app'] = { r: atApp ? tr.reads || 0 : M.readOk, w: atApp ? tr.writes || 0 : M.writeOk, x: 0, bad: errs > 0.5 && !reached.length };
      M.flows['app>db'] = { r: Math.max(0, M.tx.db - M.writeOk), w: M.writeOk, x: 0, bad: st.db.state !== 'up' };
      if (has('cache') && cache.state === 'up') M.flows['app>cache'] = { r: cache.lookups || 0, w: 0, x: 0, bad: false };
      // Switched off with no other plan: the lookups that fail are the ones that went looking for it.
      else if (M.cacheState === 'down' && M.readErr > 0.5) M.flows['app>cache'] = { r: M.readErr, w: 0, x: 0, bad: true };
    }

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
  Lab.actions = function (S, D, type) {
    if (type === 'cache') {
      return D.up.cache ? [{ id: 'stop', label: 'Switch it off', tone: 'break' }] : [{ id: 'start', label: 'Switch it back on', tone: 'fix' }];
    }
    if (type !== 'app') return [];
    const n = S.cfg.app.n, states = D.appState.slice(0, n);
    const out = [{ id: 'kill', label: 'Crash one server', tone: 'break', off: !states.some((s) => s === 'up') }];
    if (states.some((s) => s === 'crashed')) out.push({ id: 'start', label: 'Start them again', tone: 'fix' });
    return out;
  };
  Lab.act = function (S, D, type, id) {
    if (type === 'cache' && ['stop', 'start'].includes(id)) {
      post('/api/action', { block: type, action: id });
      live.asked.cache = { state: id === 'stop' ? 'down' : 'starting', at: Date.now() };
      D.up.cache = id !== 'stop';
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
      case 'client': return 'k6, in the container lab-visitors';
      case 'lb': return 'nginx, in the container lab-lb';
      case 'db': return 'Postgres 17, in the container lab-db';
      case 'cache': return 'Redis 8, in the container lab-cache';
      case 'app': {
        const n = S.cfg.app.n;
        return `Ruby (Sinatra on Puma), in ${n === 1 ? 'the container lab-app-1' : `lab-app-1 to lab-app-${n}`}, ${cores(st.machine.serverCpus)} each`;
      }
    }
    return '';
  };
})();
