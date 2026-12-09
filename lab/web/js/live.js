// The link between the page and the real system. The conductor (lab/conductor)
// runs your design in Docker and measures it; this file asks it what is happening
// once a second, and sends it your design whenever you change the board.
//
// It keeps the names the page has always used (Lab.step, Lab.act, ...), so the
// page draws a real system exactly as it would draw anything else.
(function () {
  const Lab = (window.Lab = window.Lab || {});

  // What runs for real so far. Other blocks and choices appear as missions reach them.
  Lab.REAL = ['client', 'lb', 'app', 'db'];
  Lab.REAL_SETTINGS = ['client.reads', 'app.n'];
  Lab.CAL = { codes: 100000 };
  // This computer's numbers, measured by the conductor the first time the lab starts.
  Lab.K = { one: null, max: null, cpus: null, serverCpus: null };

  const live = (Lab.live = { state: null, reachable: null, lastSeen: 0 });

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
    const top = Lab.K.max || 100000;
    const body = {
      blocks: Lab.REAL.filter((t) => S.nodes[t]),
      servers: S.cfg.app.n,
      rate: Math.max(1, Math.min(top, Math.round(S.cfg.client.reads))),
      on: !!S.run,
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

    // The dots on the lines: how many requests really went each way.
    const errs = M.readErr + M.writeErr, front = has('lb') ? 'lb' : 'app';
    if (M.on) {
      M.flows['client>' + front] = { r: tr.reads || 0, w: tr.writes || 0, x: 0, bad: errs > 0.5 && (front === 'app' ? !up(0) : st.lb.state !== 'up') };
      if (has('lb')) M.flows['lb>app'] = { r: M.readOk, w: M.writeOk, x: 0, bad: errs > 0.5 && !reached.length };
      M.flows['app>db'] = { r: Math.max(0, M.tx.db - M.writeOk), w: M.writeOk, x: 0, bad: st.db.state !== 'up' };
    }

    // Plain words about what is going on, when something is worth a note.
    if (M.on && n > 1 && !has('lb')) M.notes.push(`Only app server 1 is getting visitors. Visitors know a single address, so they all arrive at the same server. A load balancer shares them out.`);
    if (M.on && !has('lb') && D.appState[0] === 'crashed') M.notes.push('Visitors only know the address of the first server, and it has crashed. A load balancer would send them to another one.');
    if (M.on && has('lb') && n && !reached.length && D.appState.slice(0, n).every((s) => s === 'crashed')) M.notes.push('Every app server has crashed, so nobody gets an answer.');
    if (M.on && M.waiting > 0.08 * M.reads && M.reads > 0) M.notes.push(`About ${Math.round(M.waiting).toLocaleString('en-US')} visitors a second are still waiting for an answer. The servers can't keep up.`);
    return M;
  };

  // --- Things you can do to a block -----------------------------------------------------
  Lab.actions = function (S, D, type) {
    if (type !== 'app') return [];
    const n = S.cfg.app.n, states = D.appState.slice(0, n);
    const out = [{ id: 'kill', label: 'Crash one server', tone: 'break', off: !states.some((s) => s === 'up') }];
    if (states.some((s) => s === 'crashed')) out.push({ id: 'start', label: 'Start them again', tone: 'fix' });
    return out;
  };
  Lab.act = function (S, D, type, id) {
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
      case 'app': {
        const n = S.cfg.app.n;
        return `Ruby (Sinatra on Puma), in ${n === 1 ? 'the container lab-app-1' : `lab-app-1 to lab-app-${n}`}, ${cores(st.machine.serverCpus)} each`;
      }
    }
    return '';
  };
})();
