// The page: the lesson, the board you build on, the numbers under it and the panel
// for the block you picked. Your design runs for real: live.js sends it to the
// conductor, which runs it in Docker, and reports back what happened. The page
// draws that five times a second and keeps your place in the course in this
// browser. It knows nothing about link shorteners: that is the course file.
(function () {
  'use strict';
  const Lab = window.Lab, SC = Lab.SCENARIO, BL = Lab.BLOCKS, MS = SC.missions;
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  // For the course's own sentences, which carry <b> for the words to notice.
  const rich = (tag, cls, markup) => { const e = el(tag, cls); e.innerHTML = markup; return e; };
  const svg = (tag, attrs, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };
  const button = (cls, text, fn) => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (fn) b.addEventListener('click', fn);
    return b;
  };
  const fmt = (v, d) => (v == null || !isFinite(v) ? '–' : Number(v).toLocaleString('en-US', { maximumFractionDigits: d || 0 }));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const snap = (v) => Math.round(v / 4) * 4;
  const setText = (e, text) => { if (e.textContent !== text) e.textContent = text; };
  // Course text can be a function of this computer's numbers (K) and what you measured (R).
  const T = (v) => (typeof v === 'function' ? v(Lab.K, R) : v);
  const list = (names) => (names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]);

  const KEY = 'design-lab.v3';
  const STAGE_W = 1100, STAGE_H = 470, NODE_W = 140, DT = 0.2, KEEP = 60;
  const reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  let P = { v: 3, mode: 'guided', at: MS[0].id, done: {}, free: null }; // your place in the course
  let R = {};              // what you measured in this mission, for the "What you measured" line
  let wasReady = false;    // whether the lab had finished getting ready at the last tick
  let S = null;            // the design on the board
  let D = Lab.fresh();     // what is running, and what is broken
  let M = null;            // what happened in the last slice of time
  let sel = null;          // the block you picked
  let ticks = [], held = [];
  let ui = { seen: {}, hint: false, more: false };
  let unlocked = new Set();
  const H = [];            // one sample a second, for the small charts
  const shown = {};        // where each block is drawn right now (blocks glide to their place)
  const nodeEls = {}, wires = {}, GEO = {};
  const dirty = { nodes: true, wires: true, tray: true, panel: true, lesson: true, gauges: true };
  let scale = 1, stageW = STAGE_W;

  const has = (t) => !!(S && S.nodes[t]);
  const wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;
  const ctx = () => ({ S, D, M, c: S.cfg, has, wired, ui });
  const guided = () => P.mode === 'guided';
  const mi = () => Math.max(0, MS.findIndex((m) => m.id === P.at));
  const mission = () => MS[mi()];
  const nameOf = (t) => (t === 'app' && S.cfg.app.n === 1 ? BL.app.one : BL[t].name);

  // --- Saving your place -------------------------------------------------------------
  function tidy(s) {
    if (!s || !s.nodes || !s.cfg) return null;
    const out = { v: 1, nodes: {}, cfg: {}, run: s.run !== false };
    for (const t of Lab.ORDER) {
      out.cfg[t] = Object.assign({}, BL[t].defaults, s.cfg[t]);
      // A design saved when a stepper went further (ten servers, once) comes back inside today's limits.
      for (const k of BL[t].settings) if (k.type === 'stepper') out.cfg[t][k.key] = clamp(+out.cfg[t][k.key] || k.min, k.min, k.max);
      const n = s.nodes[t];
      if (n && isFinite(n.x) && isFinite(n.y)) out.nodes[t] = { x: +n.x, y: +n.y };
      else if (BL[t].fixed) out.nodes[t] = { x: BL[t].slot[0], y: BL[t].slot[1] };
    }
    out.edges = Lab.wires(out.nodes);
    return out;
  }
  function restore(data) {
    if (!data || !data.P || data.P.v !== 3) return false;
    const p = data.P;
    P = { v: 3, mode: p.mode === 'free' ? 'free' : 'guided', at: MS.some((m) => m.id === p.at) ? p.at : MS[0].id, done: Object.assign({}, p.done), free: tidy(p.free) };
    return true;
  }
  function save() {
    if (!guided()) P.free = S;
    try { localStorage.setItem(KEY, JSON.stringify({ P })); } catch (e) { /* private mode: the page still works */ }
  }

  // --- Small messages on the board -----------------------------------------------------
  let toastTimer = 0;
  function toast(title, text, ms) {
    const box = $('toast');
    box.replaceChildren();
    const span = el('span');
    if (title) span.append(el('b', null, title + (text ? ' ' : '')));
    if (text) span.append(text);
    box.append(span);
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, ms || 5200);
  }
  function hush() { clearTimeout(toastTimer); $('toast').hidden = true; }
  // The lesson scrolls on its own beside the board on wide screens, and with the page on narrow ones.
  function showInLesson(node) {
    const box = $('lesson'), how = reduced ? 'auto' : 'smooth';
    if (box.scrollHeight > box.clientHeight + 2) box.scrollTo({ top: node.offsetTop - 16, behavior: how });
    else node.scrollIntoView({ block: 'nearest', behavior: how });
  }

  // --- Changing the design ---------------------------------------------------------------
  function changed() {
    S.edges = Lab.wires(S.nodes);
    Lab.settle(S, D);
    dirty.nodes = dirty.wires = dirty.tray = dirty.panel = true;
    save();
    render();
  }
  function setBoard(design, warm) {
    hush();
    S = tidy(design);
    D = Lab.fresh();
    Lab.settle(S, D, { reset: true });   // a fresh start: crashed servers come back too
    if (warm) Lab.warm(S, D);
    sel = null;
    H.length = 0;
    M = Lab.step(S, D, DT);
    for (const k in dirty) dirty[k] = true;
    syncTraffic();
  }
  function enter(id, quiet) { // start a mission from its own beginning
    P.mode = 'guided';
    P.at = id;
    const m = mission();
    ticks = m.tasks.map(() => false);
    unlock();
    held = [];
    R = {};
    ui = { seen: {}, hint: false, more: false };
    setBoard(m.start(Lab.K), m.warm);
    save();
    syncHeader();
    render();
    $('lesson').scrollTop = 0;
    if (!quiet && $('lesson').getBoundingClientRect().top < 0) $('lesson').scrollIntoView({ block: 'start' });
  }
  function goFree() {
    if (!guided()) return;
    const keep = P.free || S;
    P.mode = 'free';
    ui = { seen: {}, hint: false, more: false };
    setBoard(keep, true);
    $('lesson').scrollTop = 0;
    save();
    syncHeader();
    render();
  }
  // What the course has opened so far: everything from earlier missions, this mission's
  // own list, and what its tasks open, up to the task you are on. A choice that would
  // spoil a step stays closed until that step.
  function unlock() {
    const at = mi(), now = ticks.indexOf(false);
    unlocked = new Set();
    MS.slice(0, at + 1).forEach((x, j) => {
      for (const k of x.unlock || []) unlocked.add(k);
      x.tasks.forEach((t, i) => { if (j < at || now < 0 || i <= now) for (const k of t.unlock || []) unlocked.add(k); });
    });
  }
  // The buttons and choices the course opens at some point. A button that fixes something
  // is always there, unless the course opens it at a step of its own.
  const gated = new Set();
  for (const x of MS) { for (const k of x.unlock || []) gated.add(k); for (const t of x.tasks) for (const k of t.unlock || []) gated.add(k); }
  function addBlock(type) {
    if (has(type)) return;
    const [x, y] = BL[type].slot;
    const hit = (n) => Math.abs(n.x - x) < NODE_W + 8 && Math.abs(n.y - y) < 100;
    if (Object.values(S.nodes).some(hit)) for (const t in S.nodes) S.nodes[t] = { x: BL[t].slot[0], y: BL[t].slot[1] }; // make room
    S.nodes[type] = { x, y };
    sel = type;
    ui.seen[type] = true;
    changed();
    const friends = S.edges.filter((e) => e.split('>').includes(type)).map((e) => e.split('>').find((t) => t !== type)).map((t) => nameOf(t).toLowerCase());
    toast(`${BL[type].name} added.`, friends.length ? `It connected itself to the ${list([...new Set(friends)])}.` : 'It has nothing to connect to yet.');
  }
  function removeBlock(type) {
    if (!has(type) || BL[type].fixed) return;
    delete S.nodes[type];
    S.cfg[type] = Object.assign({}, BL[type].defaults);
    sel = null;
    changed();
    toast(`${BL[type].name} removed.`);
  }
  function setCfg(type, key, value, quiet) {
    const before = S.cfg[type][key];
    if (before === value) return;
    S.cfg[type][key] = value;
    if (type === 'app' && key === 'n') for (let i = before; i < value; i++) D.appUp[i] = true;
    if (type === 'db' && key === 'shards') { D.shardUp = [true, true, true, true]; D.moveUntil = 0; }
    if (type === 'client') syncTraffic();
    changed();
    const notes = Lab.SETTING_NOTES[type + '.' + key];
    if (!quiet && notes && notes[value]) toast(null, notes[value]);
  }
  // The friendly words for something you can do to a block.
  function wordsFor(type, a) {
    const t = type === 'replica' ? 'db' : type, base = a.id.split(':')[0], i = a.id.split(':')[1];
    const w = SC.actions[i != null ? `${t}:${base}:` : `${t}:${base}`] || [a.label, a.watch];
    return { label: i != null ? `${w[0]} ${+i + 1}` : w[0], watch: w[1] || a.watch, key: `${t}:${base}` };
  }
  function act(type, a) {
    const w = wordsFor(type, a);
    if (!Lab.act(S, D, type, a.id)) return;
    // "Before" is the usual slowest reply over the last few seconds, not one noisy moment.
    if (a.tone === 'break') { R.before = middle(R.recent || []) ?? M.p99; R.worst = M.p99; R.broke = true; R.errors = 0; }
    dirty.panel = true;
    render();
    toast(null, w.watch, 6500);
  }

  // --- Where things are on the board ------------------------------------------------------
  function rectOf(t) {
    const p = shown[t] || S.nodes[t];
    return { x: p.x, y: p.y, w: NODE_W, h: nodeEls[t] ? nodeEls[t].offsetHeight || 92 : 92 };
  }
  function sides(a, b) {
    const dx = b.x + b.w / 2 - (a.x + a.w / 2), dy = b.y + b.h / 2 - (a.y + a.h / 2);
    const flat = Math.abs(dx) >= Math.abs(dy) * 0.8;
    return { flat, from: flat ? (dx >= 0 ? 'r' : 'l') : (dy >= 0 ? 'b' : 't'), to: flat ? (dx >= 0 ? 'l' : 'r') : (dy >= 0 ? 't' : 'b') };
  }
  // A curve from one block's edge to another's. offA and offB spread the lines that share an edge.
  function curve(a, b, offA, offB) {
    const sd = sides(a, b);
    if (sd.flat) {
      const s = sd.from === 'r' ? 1 : -1;
      const x0 = s > 0 ? a.x + a.w : a.x, x3 = s > 0 ? b.x : b.x + b.w;
      const y0 = a.y + a.h / 2 + offA, y3 = b.y + b.h / 2 + offB;
      const k = Math.max(22, Math.abs(x3 - x0) * 0.45) * s;
      return [{ x: x0, y: y0 }, { x: x0 + k, y: y0 }, { x: x3 - k, y: y3 }, { x: x3, y: y3 }];
    }
    const s = sd.from === 'b' ? 1 : -1;
    const y0 = s > 0 ? a.y + a.h : a.y, y3 = s > 0 ? b.y : b.y + b.h;
    const x0 = a.x + a.w / 2 + offA, x3 = b.x + b.w / 2 + offB;
    const k = Math.max(16, Math.abs(y3 - y0) * 0.45) * s;
    return [{ x: x0, y: y0 }, { x: x0, y: y0 + k }, { x: x3, y: y3 - k }, { x: x3, y: y3 }];
  }
  function bez(g, t) {
    const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return { x: a * g[0].x + b * g[1].x + c * g[2].x + d * g[3].x, y: a * g[0].y + b * g[1].y + c * g[2].y + d * g[3].y };
  }
  function fit() {
    const wrap = $('stagewrap'), stage = $('stage'), avail = wrap.clientWidth || STAGE_W;
    scale = Math.min(1, Math.max(0.6, avail / STAGE_W));
    stageW = Math.max(STAGE_W, Math.floor(avail / scale));
    stage.style.width = stageW + 'px';
    stage.style.height = STAGE_H + 'px';
    stage.style.transform = scale === 1 ? '' : `scale(${scale})`;
    wrap.style.height = Math.ceil(STAGE_H * scale) + 'px';
    const cv = $('pulses'), dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(stageW * dpr); cv.height = Math.round(STAGE_H * dpr);
    cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    $('wires').setAttribute('viewBox', `0 0 ${stageW} ${STAGE_H}`);
    dirty.wires = true;
  }

  // --- The blocks ----------------------------------------------------------------------
  // How a block is doing: a tone, a word, one line about what it is doing, and sometimes a scribble.
  function view(t) {
    const c = S.cfg, v = (cls, st, line, more) => Object.assign({ cls, st, line }, more);
    const isPrimary = D.primary === t, sharded = c.db.shards > 1;
    switch (t) {
      case 'client':
        if (!S.run) return v('off', 'paused', 'Nobody is visiting right now');
        if (!M.on) return v('warn', 'on the way', `${fmt(c.client.reads)} visitors a second are on their way`);
        return v('up', 'visiting', M.flood ? `${fmt(M.reads)} visitors a second, and one spammer` : `${fmt(M.reads)} visitors a second`, M.flood ? { scribble: ['bad', 'a spammer!'] } : null);
      case 'edge':
        if (!D.up.edge) return v('down', 'switched off', 'Nobody can get in', { scribble: ['bad', 'off!'] });
        return v('up', 'working', c.edge.cache ? `Answers ${fmt(100 * (M.reads ? M.edgeAnswered / M.reads : 0))}% of clicks itself` : c.edge.limit ? 'Turning spammers away' : 'Letting everyone through');
      case 'lb':
        if (D.lbState === 'down') return v('down', 'switched off', 'Nobody can get in', { scribble: ['bad', 'off!'] });
        if (D.lbState !== 'up' || !M.viaLb) return v('warn', 'starting', 'Getting ready to share out visitors');
        return v('up', 'working', `Sharing visitors between ${M.usable} server${M.usable === 1 ? '' : 's'}`);
      case 'app': {
        const n = c.app.n, sts = D.appState.slice(0, n);
        const count = (x) => sts.filter((st) => st === x).length, up = count('up'), starting = n - up - count('crashed');
        const meters = sts.map((st, i) => ({ dead: st === 'crashed', v: st === 'up' && M.share[i] ? (D.appBusy[i] || 0) / 100 : 0 }));
        const line = n === 1 ? `1 server, ${fmt(M.cpu)}% busy` : M.viaLb ? `${n} servers, each ${fmt(M.cpu)}% busy` : `${n} servers; only server 1 gets visitors`;
        if (!up && !starting) return v('down', 'all down', 'No server is running', { meters, scribble: ['bad', 'all crashed!'] });
        if (count('crashed')) return v('warn', `${up} of ${n} running`, line, { meters, scribble: ['bad', count('crashed') === 1 ? 'one crashed!' : `${count('crashed')} crashed!`] });
        if (starting) return v('warn', 'starting', `${starting === 1 ? 'A server is' : `${starting} servers are`} starting up…`, { meters });
        if (M.cpu >= 95) return v('warn', 'overloaded', line, { meters, scribble: ['bad', 'too busy!'] });
        return v('up', 'working', line, { meters, scribble: M.limiterLive && M.refusedApp >= 1 ? ['', 'turning spam away'] : null });
      }
      case 'cache': {
        const fill = Math.min(1, M.keys / Lab.CAL.codes);
        if (!D.up.cache) return v('down', 'switched off', 'Remembers nothing right now', { fill: 0, scribble: ['bad', 'off!'] });
        if (M.cacheState === 'starting') return v('warn', 'starting', M.cacheBooting ? 'Starting up, with nothing in it' : 'The app servers are restarting to use it', { fill });
        if (!c.cache.on) return v('off', 'not used', 'The app is skipping it', { fill });
        if (D.cacheSlow) return v('warn', 'slow', D.breaker ? 'The app has stopped waiting for it' : 'Every answer takes too long', { fill, scribble: ['bad', 'slow…'] });
        return v('up', 'working', M.hit == null ? 'Waiting for visitors' : `Answers ${fmt(M.hit * 100)}% from memory`, { fill, scribble: M.hit != null && M.hit < 0.9 && M.on ? ['', 'filling up…'] : null });
      }
      case 'db': case 'replica': {
        if (t === 'db' && !sharded && !S.nodes.replica) {
          if (D.dbState === 'down') return v('down', 'crashed', 'Nobody can save a new link', { scribble: ['bad', 'crashed!'] });
          if (D.dbState !== 'up') return v('warn', 'starting', 'Waking up…');
          return v('up', 'working', `${fmt(M.tx.db)} lookups and saves a second`);
        }
        if (t === 'db' && sharded) {
          const k = c.db.shards, up = D.shardUp.slice(0, k).filter(Boolean).length;
          const meters = D.shardUp.slice(0, k).map((ok, i) => ({ dead: !ok, v: ok ? M.pgFull.shards[i] || 0 : 0 }));
          if (M.moving) return v('warn', 'moving links', `${k} shards, making room for a new one`, { meters });
          if (M.shardState === 'starting') return v('warn', 'starting', M.shardBooting ? (D.up.db ? `Starting ${k} small databases` : 'Waiting for the database, which is down') : M.shardFilling ? 'Copying each link to its shard' : M.sharded ? 'One shard is starting again' : 'The servers are restarting to use them', { meters });
          return up === k ? v('up', 'working', `${k} shards, ${fmt(M.tx.db)} lookups and saves a second`, { meters })
            : v(up ? 'warn' : 'down', `${up} of ${k} running`, "One shard's links are out of reach", { meters, scribble: ['bad', 'one is off!'] });
        }
        if (t === 'replica' && sharded) return v('off', 'resting', 'Not used while the links are on shards');
        const pair = M.repl, role = pair ? (isPrimary ? 'in charge' : 'the copy') : null;
        // (Short lines: the copy sits just above the Database, and must not grow into it.)
        if (!D.up[t]) return v('down', 'crashed', isPrimary ? 'Nobody can save a new link' : t === 'db' ? 'Its copy has taken over' : 'Not copying right now', { scribble: ['bad', 'crashed!'] });
        if (D.t < D.readyAt[t]) return v('warn', 'starting', isPrimary ? 'Waking up…' : 'Coming back as the copy', { role });
        if (t === 'replica' && M.copyState === 'starting') return v('warn', 'starting', M.copyBooting ? (D.up.db ? 'Copying all the links' : 'Waiting for the database') : 'The servers are restarting to use it', { role });
        if (t === 'replica' && M.takingOver) return v('warn', 'taking over', 'Getting ready to be in charge', { role });
        // The database is down, and nothing has put the copy in charge: it has nothing to
        // follow, and still answers lookups.
        if (t === 'replica' && !isPrimary && !D.up.db) return v('up', 'working', `Answering ${fmt(M.tx.replica)} lookups a second`, { role, scribble: ['', 'on its own now'] });
        if (isPrimary) return v(M.syncHang ? 'warn' : 'up', M.syncHang ? 'waiting' : 'working', M.syncHang ? 'Saves are waiting for a copy that is gone' : `${fmt(M.tx[t])} lookups and saves a second`,
          { role, scribble: t === 'replica' ? ['', 'in charge now!'] : null });
        if (!pair) return v('off', 'not connected', 'Has nothing to copy');
        return v(D.lag ? 'warn' : 'up', D.lag ? 'behind' : 'working', D.lag ? '5 seconds behind the main database' : M.tx[t] > 1 ? `Answering ${fmt(M.tx[t])} lookups a second` : 'Copying every change', { role });
      }
      case 'queue':
        if (!D.up.queue) return v('down', 'crashed', 'Clicks made now are not counted', { scribble: ['bad', 'crashed!'] });
        if (M.queueState === 'starting') return v('warn', 'starting', M.queueBooting ? 'Starting up' : 'The app servers are restarting to use it');
        return v('up', 'working', `${fmt(M.backlog)} clicks waiting`, M.backlog > Math.max(3000, 3 * M.reads) ? { scribble: ['', 'piling up…'] } : null);
      case 'worker':
        if (!D.up.worker) return v('down', 'switched off', 'Nobody is counting', { scribble: ['bad', 'off!'] });
        if (!wired('queue', 'worker')) return v('off', 'not connected', 'Needs a click queue to read from');
        if (M.workerState === 'starting') return v('warn', 'starting', 'Starting up');
        if (M.shardState === 'down') return v('warn', 'waiting', 'Waits for the shard that is off');
        // Running, with a pile of notes, and the database's total does not move: it is stuck.
        if (!(M.counted > 0) && M.backlog > Math.max(3000, 3 * M.reads)) return v('warn', 'not counting', 'Running, but no clicks reach the database');
        return v('up', 'working', `Counting ${fmt(M.counted)} clicks a second`);
      case 'watcher':
        if (sharded) return v('off', 'resting', 'Not used while the links are on shards');
        if (!M.repl) return v('warn', 'no copy', 'Has no copy to switch to');
        if (!M.watching) return v('warn', 'starting', 'Starting up');
        // Its own report runs up to a second behind what the databases say themselves.
        if (M.takingOver) return v('warn', 'switching', 'Putting the copy in charge');
        if (M.misses > 0 && D.primary === 'db') return v('warn', 'alarmed', `${M.misses} of ${M.mostMisses} checks got no answer`, { scribble: ['bad', 'no answer!'] });
        return v('up', 'watching', D.primary === 'replica' ? 'Checks the copy, which is in charge' : 'Checks the database every second',
          { scribble: D.primary === 'replica' ? ['', 'switched!'] : null });
    }
    return v('up', 'working', '');
  }
  function makeNode(t) {
    const n = el('div', 'node g-' + BL[t].group);
    n.dataset.id = t;
    n.tabIndex = 0;
    n.setAttribute('role', 'button');
    const head = el('div', 'node-head');
    head.innerHTML = Lab.icon(t);
    head.append(el('span', 'nm'));
    const body = el('div', 'node-body');
    const state = el('div', 'state');
    state.append(el('span', 'dot'), el('span', 'st'));
    body.append(el('div', 'line'), el('div', 'viz'), state);
    n.append(head, body, el('span', 'scribble'));
    n.addEventListener('pointerdown', (e) => dragNode(e, t));
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(t); } });
    return n;
  }
  function place(t) {
    nodeEls[t].style.left = shown[t].x + 'px';
    nodeEls[t].style.top = shown[t].y + 'px';
  }
  function syncNodes() {
    for (const t of Object.keys(nodeEls)) if (!has(t)) { nodeEls[t].remove(); delete nodeEls[t]; delete shown[t]; }
    for (const t of Lab.ORDER) {
      if (!has(t)) continue;
      if (!nodeEls[t]) {
        $('nodes').appendChild((nodeEls[t] = makeNode(t)));
        shown[t] = { x: S.nodes[t].x, y: S.nodes[t].y };
        place(t);
      }
    }
    const ghosts = $('ghosts');
    ghosts.replaceChildren();
    if (guided()) for (const t of mission().adds || []) {
      if (has(t)) continue;
      const g = el('div', 'ghost', `${BL[t].name} goes here`);
      g.style.left = BL[t].slot[0] + 'px'; g.style.top = BL[t].slot[1] + 'px';
      ghosts.append(g);
    }
  }
  function updateNodes() {
    const task = currentTask();
    for (const t of Object.keys(nodeEls)) {
      const n = nodeEls[t], v = view(t);
      const nudge = task && task.target === t && !(sel === t && task.ctl);
      const cls = `node g-${BL[t].group} is-${v.cls}${sel === t ? ' is-selected' : ''}${n.classList.contains('is-dragging') ? ' is-dragging' : ''}${nudge ? ' nudge' : ''}`;
      if (n.className !== cls) n.className = cls;
      setText(n.querySelector('.nm'), nameOf(t));
      setText(n.querySelector('.line'), v.line);
      const st = v.role ? `${v.st}, ${v.role}` : v.st;
      setText(n.querySelector('.st'), st);
      n.setAttribute('aria-label', `${nameOf(t)}: ${st}. ${v.line}.`);
      const sc = n.querySelector('.scribble');
      setText(sc, v.scribble ? v.scribble[1] : '');
      // A note sits above its block. A block at the top of the board has no room there, so its note goes beside it.
      const beside = S.nodes[t] && S.nodes[t].y < 26;
      sc.className = 'scribble' + (v.scribble && v.scribble[0] ? ' is-' + v.scribble[0] : '') + (beside ? ' is-beside' : '');
      const viz = n.querySelector('.viz');
      const kind = v.meters ? 'm' + v.meters.length : v.fill != null ? 'fill' : '';
      if (viz.dataset.kind !== kind) {
        viz.dataset.kind = kind;
        viz.className = 'viz' + (v.meters ? ' meters' : v.fill != null ? ' fill' : '');
        viz.replaceChildren();
        if (v.meters) v.meters.forEach(() => viz.appendChild(el('span', 'meter')).appendChild(el('i')));
        else if (v.fill != null) viz.appendChild(el('i'));
        dirty.wires = true;
      }
      if (v.meters) v.meters.forEach((m, i) => {
        const cell = viz.children[i];
        cell.className = 'meter' + (m.dead ? ' is-dead' : m.v >= 0.97 ? ' is-full' : '');
        cell.firstChild.style.height = Math.round(clamp(m.v, 0, 1) * 100) + '%';
      });
      else if (v.fill != null) viz.firstChild.style.width = Math.round(v.fill * 100) + '%';
    }
  }

  // --- The lines between blocks -----------------------------------------------------------
  function layoutWires() {
    const g = $('wire-g');
    g.replaceChildren();
    for (const k of Object.keys(GEO)) delete GEO[k];
    for (const k of Object.keys(wires)) delete wires[k];
    const live = S.edges.filter((key) => key.split('>').every((t) => nodeEls[t]));
    const groups = {}, off = {};
    for (const key of live) {
      const [a, b] = key.split('>'), ra = rectOf(a), rb = rectOf(b), sd = sides(ra, rb);
      (groups[a + sd.from] = groups[a + sd.from] || []).push({ id: key + 0, at: sd.flat ? rb.y + rb.h / 2 : rb.x + rb.w / 2 });
      (groups[b + sd.to] = groups[b + sd.to] || []).push({ id: key + 1, at: sd.flat ? ra.y + ra.h / 2 : ra.x + ra.w / 2 });
    }
    for (const grp of Object.values(groups)) {
      grp.sort((p, q) => p.at - q.at);
      const gap = Math.min(16, 56 / grp.length);
      grp.forEach((p, i) => { off[p.id] = (i - (grp.length - 1) / 2) * gap; });
    }
    for (const key of live) {
      const [a, b] = key.split('>');
      const geo = (GEO[key] = curve(rectOf(a), rectOf(b), off[key + 0], off[key + 1]));
      const path = svg('path', { d: `M${geo[0].x},${geo[0].y} C${geo[1].x},${geo[1].y} ${geo[2].x},${geo[2].y} ${geo[3].x},${geo[3].y}`, class: 'wire' }, g);
      const ang = Math.atan2(geo[3].y - geo[2].y, geo[3].x - geo[2].x), tip = geo[3], r = 7;
      const pt = (d, back) => `${(tip.x - Math.cos(ang) * back + Math.cos(ang + Math.PI / 2) * d).toFixed(1)},${(tip.y - Math.sin(ang) * back + Math.sin(ang + Math.PI / 2) * d).toFixed(1)}`;
      const arrow = svg('polygon', { points: `${pt(0, 0)} ${pt(4.5, r)} ${pt(-4.5, r)}`, class: 'arrow' }, g);
      wires[key] = { path, arrow };
    }
  }
  function updateWires() {
    for (const key of Object.keys(wires)) {
      const f = M.flows[key], w = wires[key];
      const total = f ? f.r + f.w + f.x : 0, bad = !!(f && f.bad);
      const cls = 'wire' + (bad ? ' is-bad' : total > 0 ? ' is-live' : '');
      if (w.path.getAttribute('class') !== cls) { w.path.setAttribute('class', cls); w.arrow.setAttribute('class', 'arrow' + (bad ? ' is-bad' : '')); }
      w.path.style.strokeWidth = (2 + 2.5 * Math.min(1, Math.log10(1 + total) / 4.08)).toFixed(2);
    }
  }

  // Dots on the lines: a click is a blue dot, a new link an orange diamond, background work a green ring.
  const pulses = [], owed = {};
  let colors = null, lastFrame = 0;
  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    colors = { r: cs.getPropertyValue('--read').trim(), w: cs.getPropertyValue('--write').trim(), x: cs.getPropertyValue('--event').trim(), bad: cs.getPropertyValue('--critical').trim() };
  }
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastFrame) / 1000 || 0);
    lastFrame = now;
    if (!M || document.hidden) return;
    let moved = false; // blocks glide to their places
    for (const t of Object.keys(nodeEls)) {
      const to = S.nodes[t], at = shown[t];
      if (!to || (at.x === to.x && at.y === to.y)) continue;
      const k = reduced || nodeEls[t].classList.contains('is-dragging') ? 1 : Math.min(1, dt * 9);
      at.x = Math.abs(to.x - at.x) < 0.6 ? to.x : at.x + (to.x - at.x) * k;
      at.y = Math.abs(to.y - at.y) < 0.6 ? to.y : at.y + (to.y - at.y) * k;
      place(t);
      moved = true;
    }
    if (moved) { layoutWires(); updateWires(); }
    const g = $('pulses').getContext('2d');
    g.clearRect(0, 0, stageW, STAGE_H);
    if (reduced) return;
    for (const key in M.flows) {
      if (!GEO[key]) continue;
      const f = M.flows[key];
      for (const kind of ['r', 'w', 'x']) {
        if (!(f[kind] > 0)) continue;
        const id = key + kind;
        owed[id] = (owed[id] == null ? Math.random() : owed[id]) + Math.min(12, 0.28 * Math.sqrt(f[kind])) * dt;
        while (owed[id] >= 1) {
          owed[id] -= 1;
          if (pulses.length < 600) pulses.push({ key, t: f.rev ? 1 : 0, dir: f.rev ? -1 : 1, kind, bad: f.bad });
        }
      }
    }
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i], geo = GEO[p.key];
      p.t += (dt / 0.9) * p.dir;
      const done = p.dir > 0 ? p.t >= (p.bad ? 0.8 : 1) : p.t <= 0;
      if (!geo || done) { pulses.splice(i, 1); continue; }
      const at = bez(geo, p.t);
      g.fillStyle = g.strokeStyle = p.bad ? colors.bad : colors[p.kind];
      g.globalAlpha = p.bad ? Math.max(0.15, 1 - p.t) : 1;
      if (p.kind === 'r') { g.beginPath(); g.arc(at.x, at.y, 3, 0, 6.3); g.fill(); }
      else if (p.kind === 'w') { g.save(); g.translate(at.x, at.y); g.rotate(0.785); g.fillRect(-3.2, -3.2, 6.4, 6.4); g.restore(); }
      else { g.lineWidth = 2; g.beginPath(); g.arc(at.x, at.y, 3, 0, 6.3); g.stroke(); }
    }
    g.globalAlpha = 1;
  }

  // --- Picking and dragging ---------------------------------------------------------------
  function pick(t, fromUser) {
    sel = t;
    if (t) ui.seen[t] = true;
    dirty.panel = true;
    render();
    if (t && fromUser !== false) {
      const r = $('panel').getBoundingClientRect();
      if (r.bottom > window.innerHeight || r.top < 0) $('panel').scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
    }
  }
  function dragNode(e, t) {
    if (e.button !== 0) return;
    const n = nodeEls[t], sx = e.clientX, sy = e.clientY, nx = S.nodes[t].x, ny = S.nodes[t].y;
    let moved = false;
    try { n.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    const move = (ev) => {
      const dx = (ev.clientX - sx) / scale, dy = (ev.clientY - sy) / scale;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      n.classList.add('is-dragging');
      S.nodes[t].x = clamp(snap(nx + dx), 0, stageW - NODE_W - 8);
      S.nodes[t].y = clamp(snap(ny + dy), 0, STAGE_H - n.offsetHeight - 2);
      shown[t] = { x: S.nodes[t].x, y: S.nodes[t].y };
      place(t);
      layoutWires(); updateWires();
    };
    const up = () => {
      n.removeEventListener('pointermove', move);
      n.removeEventListener('pointerup', up);
      n.removeEventListener('pointercancel', up);
      n.classList.remove('is-dragging');
      if (moved) save();
      pick(t);
    };
    n.addEventListener('pointermove', move);
    n.addEventListener('pointerup', up);
    n.addEventListener('pointercancel', up);
  }
  function dragTile(e, t, b) {
    if (e.button !== 0) return;
    const sx = e.clientX, sy = e.clientY;
    let ghost = null;
    try { b.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    const move = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      if (!ghost) {
        ghost = b.cloneNode(true);
        ghost.classList.add('dragging');
        ghost.classList.remove('nudge');
        document.body.appendChild(ghost);
      }
      ghost.style.left = ev.clientX + 'px';
      ghost.style.top = ev.clientY + 'px';
    };
    const up = (ev) => {
      b.removeEventListener('pointermove', move);
      b.removeEventListener('pointerup', up);
      b.removeEventListener('pointercancel', up);
      if (!ghost) return; // a click: the click handler adds the block
      ghost.remove();
      b.dataset.dragged = '1';
      setTimeout(() => { delete b.dataset.dragged; }, 0);
      const w = $('stagewrap').getBoundingClientRect();
      if (ev.type === 'pointerup' && ev.clientX >= w.left && ev.clientX <= w.right && ev.clientY >= w.top && ev.clientY <= w.bottom) addBlock(t);
    };
    b.addEventListener('pointermove', move);
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
  }
  function trayTypes() {
    if (!guided()) return Lab.ORDER.filter((t) => Lab.REAL.includes(t) && !BL[t].fixed && !has(t));
    const out = [];
    for (const m of MS.slice(0, mi() + 1)) for (const t of m.adds || []) if (!has(t) && !out.includes(t)) out.push(t);
    return out;
  }
  function renderTray() {
    const tray = $('tray'), types = trayTypes(), task = currentTask();
    tray.querySelectorAll('.tile').forEach((b) => b.remove());
    tray.hidden = !types.length;
    for (const t of types) {
      const b = button(`tile g-${BL[t].group}${task && task.target === 'tray:' + t ? ' nudge' : ''}`);
      const chip = el('span', 'chip');
      chip.innerHTML = Lab.icon(t);
      b.append(chip, el('span', null, BL[t].tray || BL[t].name));
      b.title = 'Drag onto the board, or click to add it';
      b.addEventListener('pointerdown', (e) => dragTile(e, t, b));
      b.addEventListener('click', () => { if (!b.dataset.dragged) addBlock(t); });
      tray.appendChild(b);
    }
  }

  // --- The panel for the block you picked ---------------------------------------------------
  function control(t, s, nudge) {
    const c = S.cfg[t], wrap = el('div', 'set');
    wrap.append(el('span', null, s.label));
    if (s.type === 'stepper') {
      const box = el('div', 'stepper' + (nudge ? ' nudge' : ''));
      const minus = button(null, '−', () => setCfg(t, s.key, Math.max(s.min, c[s.key] - 1), true));
      const plus = button(null, '+', () => setCfg(t, s.key, Math.min(s.max, c[s.key] + 1), true));
      minus.setAttribute('aria-label', `One fewer: ${s.label}`); minus.dataset.fk = `${t}.${s.key}.minus`; minus.disabled = c[s.key] <= s.min;
      plus.setAttribute('aria-label', `One more: ${s.label}`); plus.dataset.fk = `${t}.${s.key}.plus`; plus.disabled = c[s.key] >= s.max;
      box.append(minus, el('b', null, String(c[s.key])), plus);
      wrap.append(box);
      return wrap;
    }
    const seg = el('div', 'seg' + (nudge ? ' nudge' : ''));
    for (const [value, text, adv] of s.options) {
      if (adv && guided()) continue;
      const b = button(null, text, () => setCfg(t, s.key, value));
      b.setAttribute('aria-pressed', String(c[s.key] === value));
      b.dataset.fk = `${t}.${s.key}.${value}`;
      if (t === 'app' && s.key === 'codes' && S.cfg.db.shards > 1 && value !== 'random') { b.disabled = true; b.title = 'Shards only work with random codes'; }
      seg.append(b);
    }
    wrap.append(seg);
    return wrap;
  }
  function renderPanel() {
    const box = $('panel');
    const keep = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
    box.replaceChildren();
    if (!sel || !has(sel)) {
      sel = null;
      box.append(el('h2', null, 'Pick a block'), el('p', 'empty', 'Click any block on the board to see what it does, change how it works, or break it on purpose.'));
      return;
    }
    const t = sel, b = BL[t], task = currentTask(), want = task && task.target === t ? task.ctl : null;
    const h = el('h2', 'g-' + b.group);
    const chip = el('span', 'chip');
    chip.innerHTML = Lab.icon(t);
    h.append(chip, el('span', null, nameOf(t)));
    box.append(h, el('p', 'what', b.what));
    const where = Lab.runningAs(t, S);
    if (where) box.append(el('p', 'tech', `Running on your computer: ${where}`));

    const real = (s) => Lab.REAL_SETTINGS.includes(`${t}.${s.key}`);
    const open = (s) => !s.hidden && real(s) && (guided() ? !s.adv && unlocked.has(`${t}.${s.key}`) : true);
    const main = b.settings.filter((s) => open(s) && !s.adv), extra = b.settings.filter((s) => open(s) && s.adv);
    if (main.length) box.append(el('h3', null, 'Your choices'));
    for (const s of main) box.append(control(t, s, want === 'set.' + s.key));

    const every = Lab.actions(S, D, t).map((a) => Object.assign({ w: wordsFor(t, a) }, a));
    const actions = every.filter((a) => !guided() || unlocked.has(a.w.key) || (a.tone === 'fix' && !gated.has(a.w.key)));
    if (actions.length) box.append(el('h3', null, guided() ? 'Try it' : 'Break it on purpose'));
    let row = null, rowWatch = null;
    for (const a of actions) {
      const hot = want === 'act.' + a.id.split(':')[0];
      const bt = button(`btn small ${a.tone === 'fix' ? 'fix' : a.tone === 'break' ? 'break' : ''}${hot ? ' nudge' : ''}`, a.w.label, () => act(t, a));
      bt.dataset.fk = `${t}.act.${a.id}`;
      bt.disabled = !!a.off;
      if (row && a.w.watch === rowWatch) { row.append(bt); continue; }
      const wrap = el('div', 'act');
      row = el('div', 'row'); rowWatch = a.w.watch;
      row.append(bt);
      wrap.append(row, el('p', null, a.w.watch));
      box.append(wrap);
    }
    if (extra.length) {
      const more = el('details');
      more.append(el('summary', null, 'More choices'));
      for (const s of extra) more.append(control(t, s, false));
      box.append(more);
    }
    // Something this mission opens at another step, or nothing until a later mission.
    const here = guided() ? new Set((mission().unlock || []).concat(...mission().tasks.map((k) => k.unlock || []))) : null;
    if (!main.length && !actions.length && !extra.length) box.append(el('p', 'note', !guided() ? 'Nothing to change on this one. It is in the design, or it is not.'
      : every.some((a) => here.has(a.w.key)) ? 'Nothing to do here at this step. "Your turn" says what comes next.' : 'Nothing to change here yet. Later missions add choices.'));
    if (!guided() && !b.fixed) box.append(button('link', `Take the ${b.name.toLowerCase()} off the board`, () => removeBlock(t)));
    if (keep) { const f = box.querySelector(`[data-fk="${keep}"]`); if (f && !f.disabled) f.focus(); }
  }

  // --- The lesson ------------------------------------------------------------------------
  function currentTask() {
    if (!guided()) return null;
    const i = ticks.indexOf(false);
    return i < 0 ? null : mission().tasks[i];
  }
  function runTasks() {
    if (!guided()) return;
    const m = mission(), i = ticks.indexOf(false);
    if (i < 0) return;
    const t = m.tasks[i];
    let ok = false;
    try { ok = !!t.test(ctx()); } catch (e) { ok = false; }
    held[i] = ok ? (held[i] || 0) + DT : 0;
    if (!ok || held[i] < (t.hold || 0.4)) return;
    ticks[i] = true;
    unlock();
    ui.hint = false;
    dirty.lesson = dirty.panel = dirty.tray = true;
    if (!ticks.every(Boolean)) return;
    P.done[m.id] = true;
    save();
    syncHeader();
    render();
    const card = $('lesson').querySelector('.done');
    if (card) showInLesson(card);
  }
  function doneCard(m, i) {
    const d = m.done, card = el('section', 'done');
    const h = el('h2');
    h.append(el('span', 'tick', '✓'), el('span', null, d.title || 'Nice work!'));
    card.append(h);
    for (const p of T(d.learned)) card.append(rich('p', 'prose', p));
    if (d.yours) {
      const yours = el('div', 'yours');
      yours.append(el('h3', null, 'What you measured'), rich('p', null, T(d.yours)));
      card.append(yours);
    }
    card.append(el('h3', null, 'Words you now know'));
    const dl = el('dl', 'words');
    for (const [term, means] of d.words) { const row = el('div'); row.append(el('dt', null, term), el('dd', null, means)); dl.append(row); }
    card.append(dl, el('h3', null, 'In an interview, you could say'), el('p', 'say', `“${d.say}”`));
    if (i < MS.length - 1) card.append(button('btn primary', 'Next mission →', () => enter(MS[i + 1].id)));
    else {
      if (SC.soon && SC.soon.length) card.append(el('p', 'note', `That's every mission that runs for real so far. ${SC.soon.length === 1 ? `The last one, "${SC.soon[0].title}", is` : `The next ${SC.soon.length}, starting with "${SC.soon[0].title}", are`} being rebuilt on the real system. Until then, try your own designs in Free build.`));
      card.append(button('btn primary', 'Open Free build', goFree));
    }
    return card;
  }
  function renderLesson() {
    const box = $('lesson'), y = box.scrollTop;
    box.replaceChildren();
    if (!guided()) { renderFree(box); box.scrollTop = y; return; }
    const m = mission(), i = mi(), done = ticks.every(Boolean), now = ticks.indexOf(false);
    const head = el('div', 'lesson-head');
    head.append(el('span', 'level', `Level ${m.level + 1}: ${SC.levels[m.level]}`), el('span', null, `Mission ${i + 1} of ${MS.length}`));
    box.append(head, el('h1', null, m.title));
    for (const p of T(m.intro)) box.append(rich('p', 'prose', p));

    const tasks = el('section', 'tasks' + (done ? ' is-done' : ''));
    tasks.append(el('h2', null, done ? 'All done!' : 'Your turn'));
    const ol = el('ol');
    m.tasks.forEach((t, j) => {
      const li = el('li', 'task ' + (ticks[j] ? 'is-done' : j === now ? 'is-now' : 'is-later'));
      const hold = el('div', 'hold');
      hold.append(el('i'));
      li.append(el('span', 'mark', ticks[j] ? '✓' : String(j + 1)), rich('span', 'what', T(t.text)), hold);
      if (j === now && ui.hint && t.hint) li.append(el('p', 'hint', T(t.hint)));
      ol.append(li);
    });
    tasks.append(ol);
    if (!done && m.tasks[now].hint) tasks.append(button('link', ui.hint ? 'Hide the hint' : 'Stuck? Show a hint', () => { ui.hint = !ui.hint; dirty.lesson = true; render(); }));
    box.append(tasks);
    if (done) box.append(doneCard(m, i));

    const nav = el('div', 'lesson-nav');
    if (i > 0) nav.append(button('link', '← Previous mission', () => enter(MS[i - 1].id)));
    if (!done && i < MS.length - 1) nav.append(button('link', P.done[m.id] ? 'Next mission →' : 'Skip this one →', () => enter(MS[i + 1].id)));
    if (nav.childElementCount) box.append(nav);
    box.scrollTop = y;
  }
  let promiseEls = [];
  function renderFree(box) {
    const f = SC.free, wrap = el('div', 'freebox');
    const head = el('div', 'lesson-head');
    head.append(el('span', 'level', 'Free build'), el('span', null, `${MS.filter((m) => P.done[m.id]).length} of ${MS.length} missions done`));
    wrap.append(head, el('h1', null, 'Build it your way'), el('p', 'prose', f.intro));
    const tasks = el('section', 'tasks is-done');
    tasks.append(el('h2', null, 'What a good design promises'));
    const ul = el('ul', 'promises');
    promiseEls = f.promises.map((p) => { const li = el('li'); li.append(el('span', 'lamp', '–'), el('span', null, p.text)); ul.append(li); return li; });
    tasks.append(ul);
    wrap.append(tasks);
    const field = el('label', 'field');
    const choose = el('select');
    choose.id = 'preset';
    choose.add(new Option('Choose a design…', ''));
    f.presets.forEach(([name], i) => choose.add(new Option(name, String(i))));
    choose.addEventListener('change', () => {
      const p = f.presets[+choose.value];
      if (choose.value === '' || !p) return;
      setBoard(p[1](Lab.K), true);
      save(); render();
      toast(null, `The board now shows: ${p[0].toLowerCase()}.`);
    });
    field.append(el('span', null, 'Start from'), choose);
    wrap.append(field);
    const ideas = el('details');
    ideas.open = true;
    ideas.append(el('summary', null, 'Things to try'));
    const il = el('ul', 'ideas');
    for (const [title, how] of f.ideas) { const li = el('li'); li.append(el('b', null, title), el('span', null, how)); il.append(li); }
    ideas.append(il);
    wrap.append(ideas);
    box.append(wrap);
  }
  function updateLesson() {
    if (guided()) {
      const i = ticks.indexOf(false);
      const bar = $('lesson').querySelector('.task.is-now .hold i');
      if (bar && i >= 0) bar.style.width = Math.round(clamp((held[i] || 0) / (mission().tasks[i].hold || 0.4), 0, 1) * 100) + '%';
      return;
    }
    const x = ctx();
    SC.free.promises.forEach((p, i) => {
      let st = 'idle';
      try { st = p.test(x); } catch (e) { st = 'idle'; }
      const li = promiseEls[i], cls = 'is-' + st;
      if (li && li.className !== cls) { li.className = cls; li.firstChild.textContent = st === 'ok' ? '✓' : st === 'bad' ? '✕' : '–'; }
    });
  }

  // --- The numbers under the board ----------------------------------------------------------
  const hover = {};
  const gaugeIds = () => (ui.more ? Object.keys(SC.gauges) : guided() ? mission().gauges : SC.freeGauges);
  function renderGauges() {
    const box = $('gauges');
    box.replaceChildren();
    for (const id of gaugeIds()) {
      const def = SC.gauges[id], g = el('div', 'gauge');
      g.dataset.id = id;
      const top = el('div', 'g-top');
      const help = button('g-help', '?');
      help.setAttribute('aria-label', `What does "${def.label}" mean?`);
      help.setAttribute('aria-expanded', 'false');
      const tip = el('p', 'g-tip', def.help);
      tip.hidden = true;
      help.addEventListener('click', () => { tip.hidden = !tip.hidden; help.setAttribute('aria-expanded', String(!tip.hidden)); });
      top.append(el('span', 'g-label', def.label), help);
      const verdict = el('div', 'g-verdict');
      verdict.append(el('span', 'dot'), el('span', 'word'));
      const sp = svg('svg', { class: 'spark', preserveAspectRatio: 'none', role: 'img' });
      sp.addEventListener('pointermove', (e) => {
        const r = sp.getBoundingClientRect();
        hover[id] = clamp(Math.round((1 - (e.clientX - r.left) / r.width) * (span() - 1)), 0, span() - 1);
        drawSpark(g, id);
      });
      sp.addEventListener('pointerleave', () => { delete hover[id]; drawSpark(g, id); });
      g.append(top, el('div', 'g-value', '–'), verdict, sp, tip);
      box.append(g);
    }
    $('more').setAttribute('aria-pressed', String(ui.more));
    $('more').textContent = ui.more ? 'Fewer numbers' : 'More numbers';
    updateGauges(true);
  }
  function updateGauges(charts) {
    const x = ctx();
    for (const g of $('gauges').children) {
      const id = g.dataset.id, def = SC.gauges[id];
      let v = null, verdict = ['', ''];
      try { v = def.value(x); verdict = def.verdict(v, x); } catch (e) { /* keep the dash */ }
      setText(g.children[1], v == null ? '–' : def.show(v));
      const cls = 'gauge' + (verdict[0] ? ' is-' + verdict[0] : '');
      if (g.className !== cls) g.className = cls;
      setText(g.querySelector('.word'), verdict[1]);
      g.querySelector('.dot').style.visibility = verdict[1] ? 'visible' : 'hidden';
      if (charts) drawSpark(g, id);
    }
  }
  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
  }
  const span = () => clamp(H.length, 15, KEEP); // seconds across a chart
  function drawSpark(g, id) {
    const def = SC.gauges[id], sp = g.querySelector('.spark');
    const W = sp.clientWidth || 180, Hh = 40, pad = 4;
    sp.setAttribute('viewBox', `0 0 ${W} ${Hh}`);
    sp.replaceChildren();
    const vals = H.map((s) => s.v[id]);
    const top = def.max || niceMax(Math.max(1, def.goal ? def.goal * 1.25 : 0, ...vals.filter((v) => v != null)));
    const xAt = (ago) => W - pad - (ago / (span() - 1)) * (W - 2 * pad);
    const y = (v) => Hh - pad - (Math.min(v, top) / top) * (Hh - 2 * pad);
    if (def.goal && def.goal <= top) {
      svg('line', { x1: pad, x2: W - pad, y1: y(def.goal), y2: y(def.goal), class: 'goal' }, sp);
      svg('text', { x: pad, y: y(def.goal) - 3, class: 'goal-text' }, sp).textContent = `goal: under ${def.show(def.goal)}`;
    }
    let d = '', run = [], last = null;
    const flush = () => {
      if (run.length > 1) svg('path', { class: 'area', d: `M${run[0][0]},${Hh - pad} ` + run.map((p) => `L${p[0]},${p[1]}`).join(' ') + ` L${run[run.length - 1][0]},${Hh - pad} Z` }, sp);
      run = [];
    };
    vals.forEach((v, i) => {
      if (v == null) { flush(); return; }
      const px = +xAt(vals.length - 1 - i).toFixed(1), py = +y(v).toFixed(1);
      d += `${run.length ? 'L' : 'M'}${px},${py}`;
      run.push([px, py]);
      last = [px, py];
    });
    flush();
    svg('path', { class: 'ln', d }, sp);
    if (last && vals[vals.length - 1] != null) svg('circle', { class: 'end', cx: last[0], cy: last[1], r: 4 }, sp);
    const now = vals.length && vals[vals.length - 1] != null ? def.show(vals[vals.length - 1]) : 'nothing yet';
    sp.setAttribute('aria-label', `${def.label} over the last minute. Now: ${now}.`);
    let tip = g.querySelector('.spark-tip');
    const ago = hover[id];
    if (ago == null || ago > vals.length - 1) { if (tip) tip.remove(); return; }
    const v = vals[vals.length - 1 - ago];
    svg('line', { class: 'cross', x1: xAt(ago), x2: xAt(ago), y1: pad, y2: Hh - pad }, sp);
    if (!tip) g.append((tip = el('div', 'spark-tip')));
    tip.textContent = `${ago ? ago + ' s ago' : 'now'}: ${v == null ? 'nothing' : def.show(v)}`;
    const box = sp.getBoundingClientRect(), px = (xAt(ago) / W) * box.width + box.left - g.getBoundingClientRect().left;
    tip.style.left = clamp(px - tip.offsetWidth / 2, 4, g.clientWidth - tip.offsetWidth - 4) + 'px';
  }
  let sinceSample = 0;
  function sample() {
    sinceSample += DT;
    if (sinceSample < 1 - 1e-6) return false;
    sinceSample = 0;
    const x = ctx(), v = {};
    for (const id in SC.gauges) { try { v[id] = SC.gauges[id].value(x); } catch (e) { v[id] = null; } }
    H.push({ v });
    if (H.length > KEEP) H.shift();
    return true;
  }

  // --- The top bar, the traffic controls, the list of missions ---------------------------------
  function syncHeader() {
    $('course').textContent = SC.name;
    const bar = $('bar'), i = mi();
    bar.replaceChildren();
    MS.forEach((m, j) => {
      const seg = el('i', (P.done[m.id] ? 'is-done' : '') + (guided() && j === i ? ' is-at' : '') + (j && m.level !== MS[j - 1].level ? ' gap' : ''));
      bar.append(seg);
    });
    (SC.soon || []).forEach((m, j, all) => bar.append(el('i', 'is-soon' + ((j ? all[j - 1].level : MS[MS.length - 1].level) !== m.level ? ' gap' : ''))));
    const n = MS.filter((m) => P.done[m.id]).length;
    $('progress-text').textContent = guided() ? `Mission ${i + 1} of ${MS.length}` : `${n} of ${MS.length} done`;
    $('mode-guided').setAttribute('aria-pressed', String(guided()));
    $('mode-free').setAttribute('aria-pressed', String(!guided()));
    $('reset').hidden = !guided();
  }
  function syncTraffic() {
    $('run').textContent = S.run ? 'Pause' : 'Send visitors';
    $('run').classList.toggle('primary', !S.run);
    $('rate').value = S.cfg.client.reads;
    $('rate-out').textContent = fmt(S.cfg.client.reads);
  }
  function updateNudges() {
    const task = currentTask(), target = task ? task.target : null;
    $('run').classList.toggle('nudge', target === 'run');
    $('rate-box').classList.toggle('nudge', target === 'rate');
  }
  function openMap() {
    const box = $('map-list');
    box.replaceChildren();
    let level = -1;
    MS.forEach((m, j) => {
      if (m.level !== level) { level = m.level; box.append(el('h3', null, `Level ${level + 1}: ${SC.levels[level]}`)); }
      const b = button((P.done[m.id] ? 'is-done ' : '') + (guided() && m.id === P.at ? 'is-at' : ''), null, () => { $('map').close(); enter(m.id); });
      b.append(el('span', 'mark', P.done[m.id] ? '✓' : String(j + 1)), el('b', null, m.short), el('small', null, m.title));
      box.append(b);
    });
    (SC.soon || []).forEach((m, j) => {
      if (m.level !== level) { level = m.level; box.append(el('h3', null, `Level ${level + 1}: ${SC.levels[level]}`)); }
      const b = button('is-soon');
      b.disabled = true;
      b.append(el('span', 'mark', String(MS.length + j + 1)), el('b', null, m.short), el('small', null, `${m.title} Coming soon to the real lab.`));
      box.append(b);
    });
    const d = $('map');
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
  }
  let noticeText = null;
  function updateNotices() {
    const notes = Array.from(new Set(M.notes)).slice(0, 2);
    const text = notes.join('\n');
    if (text === noticeText) return;
    noticeText = text;
    const box = $('notices');
    box.replaceChildren();
    for (const n of notes) box.append(el('li', null, n));
  }
  function buildOnce() {
    const w = $('wires');
    svg('g', { id: 'wire-g' }, w);
  }

  // --- Getting ready, and what is running under the hood -----------------------------------
  function updateSetup() {
    const st = Lab.live.state, box = $('setup');
    const lost = Lab.live.reachable === false, ready = !!(st && st.ready);
    box.hidden = ready && !lost;
    if (box.hidden) return;
    const sig = lost ? 'lost' : JSON.stringify([st && st.setup, st && st.failed]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.replaceChildren();
    const card = el('div', 'setup-card');
    if (lost || !st) {
      card.append(el('h2', null, lost ? "Can't reach the lab" : 'Connecting to the lab…'));
      if (lost) card.append(el('p', null, 'The page is open, but the lab behind it is not answering. If you stopped it, start it again from the repo folder with ./start, then come back to this page.'));
      box.append(card);
      return;
    }
    card.append(el('h2', null, st.failed ? 'The lab hit a problem' : 'Getting your lab ready'),
      el('p', null, st.failed ? 'One step did not work. The message below says why.' : 'Everything on the board will be real, so the lab needs a moment to set it up. The first time takes a few minutes; after that, seconds.'));
    const ol = el('ol', 'steps');
    for (const step of st.setup) {
      const li = el('li', 'is-' + step.state);
      li.append(el('span', 'mark', step.state === 'done' ? '✓' : step.state === 'failed' ? '✕' : ''), el('span', null, step.label));
      if (step.detail) li.append(el('small', null, step.detail));
      ol.append(li);
    }
    card.append(ol);
    if (st.failed) {
      card.append(el('pre', 'why', st.failed));
      card.append(button('btn primary', 'Try again', () => { Lab.retry(); box.dataset.sig = ''; }));
    }
    box.append(card);
  }
  let hoodAt = 0;
  function updateHood() {
    const st = Lab.live.state, box = $('hood-body');
    if (!st || !$('hood').open || Date.now() - hoodAt < 1500) return;
    hoodAt = Date.now();
    const what = { 'lab-visitors': 'Visitors (k6)', 'lab-spammer': 'The spammer (k6)', 'lab-door': 'Front door: where the lab measures what visitors see', 'lab-lb': 'Load balancer (nginx)', 'lab-db': 'Database (Postgres)', 'lab-db-copy': 'Database copy (Postgres)', 'lab-watchdog': 'Watchdog (a script)', 'lab-shard-0': 'Shard 0 (Postgres)', 'lab-shard-1': 'Shard 1 (Postgres)', 'lab-shard-2': 'Shard 2 (Postgres)', 'lab-cache': 'Cache (Redis)',
      'lab-queue': 'Click queue (Redis)', 'lab-worker': 'Click counter (Ruby)' };
    const table = el('table', 'hood');
    const head = table.createTHead().insertRow();
    for (const h of ['Container', 'What it is', 'State', 'CPU']) head.appendChild(el('th', null, h));
    const body = table.createTBody();
    for (const c of st.hood) {
      if (c.state !== 'running' && !/^lab-app-/.test(c.name)) continue;
      const tr = body.insertRow();
      const label = what[c.name] || (c.name.startsWith('lab-app-') ? `App server ${c.name.slice(8)} (Ruby)` : c.image);
      tr.append(el('td', 'mono', c.name), el('td', null, label), el('td', null, c.state === 'running' ? 'running' : c.state === 'exited' ? 'stopped' : c.state),
        el('td', 'n', c.cpu == null ? '–' : `${fmt(c.cpu)}%`));
    }
    const log = el('ul', 'hood-log');
    for (const e of st.events.slice(0, 8)) {
      const li = el('li');
      li.append(el('span', 'when', new Date(e.t * 1000).toLocaleTimeString()), el('span', null, e.text));
      if (e.command) li.append(el('code', null, e.command));
      log.append(li);
    }
    const m = st.machine || {};
    box.replaceChildren(
      rich('p', null, `Your computer has ${m.cpus} cores. Each app server gets ${m.serverCpus === 1 ? 'one core' : m.serverCpus === 0.5 ? 'half a core' : m.serverCpus + ' of a core'}, so it behaves like one small cloud server, and adding servers really adds room. Measured when the lab first started: one server handles about <b>${fmt(m.one)}</b> visitors a second, and your computer can send up to <b>${fmt(m.max)}</b>.`),
      el('div', 'tablewrap'), el('h3', null, 'What the lab did just now'), log);
    box.children[1].append(table);
  }

  // --- The loop --------------------------------------------------------------------------
  function render() {
    if (!M) return;
    if (dirty.nodes) { syncNodes(); dirty.nodes = false; dirty.wires = true; }
    updateNodes();
    if (dirty.wires) { layoutWires(); dirty.wires = false; }
    updateWires();
    if (dirty.tray) { renderTray(); dirty.tray = false; }
    if (dirty.panel) { renderPanel(); dirty.panel = false; }
    if (dirty.lesson) { renderLesson(); dirty.lesson = false; }
    updateLesson();
    if (dirty.gauges) { renderGauges(); dirty.gauges = false; }
    updateNudges();
    updateNotices();
  }
  function middle(xs) {
    if (!xs.length) return null;
    const s = xs.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }
  function remember() {
    if (!M.on) return;
    R.rate = M.reads; R.busy = M.cpu; R.n = S.cfg.app.n;
    if (M.p99 != null) { R.p99 = M.p99; R.recent = (R.recent || []).concat(M.p99).slice(-10); }
    R.errors = (R.errors || 0) + (M.readErr + M.writeErr) * DT;
    if (R.broke && M.p99 != null) R.worst = Math.max(R.worst || 0, M.p99);
    // One server's limit as you found it: the most visitors it kept fast for 3 seconds.
    R.fastFor = M.usable === 1 && M.p99 != null && M.p99 < 100 && M.waiting < 0.05 * M.reads ? (R.fastFor || 0) + DT : 0;
    if (R.fastFor >= 3) R.bestOne = Math.max(R.bestOne || 0, M.reads);
    if (guided() && mission().remember) mission().remember(R, ctx());   // a mission's own measurements
  }
  let appSig = '';
  function tick() {
    const st = Lab.live.state, ready = !!(st && st.ready);
    if (ready && !wasReady) {   // the lab just finished getting ready: size the mission to this computer
      wasReady = true;
      setRange();
      if (guided()) enter(P.at, true); else setBoard(S, true);
    }
    wasReady = ready;
    updateSetup();
    M = Lab.step(S, D, DT);
    const sig = D.appState.join() + '|' + M.cacheState + '|' + M.workerState + '|' + D.up.db;   // what a panel's buttons depend on
    // The lab stopped the spammer by itself and cleared out its fake links. Show the choice as it now is.
    if (M.floodStopped && S.cfg.client.flood) {
      setCfg('client', 'flood', 0, true);
      toast('The lab stopped the spammer.', 'It had saved a million fake links, and more would start to fill your disk. The lab is clearing them out. You can start a spammer again.', 12000);
    }
    if (sig !== appSig) { appSig = sig; dirty.panel = true; }
    if (ready) remember();
    updateHood();
    while (D.out.length) {
      const o = D.out.shift();
      toast(o.label + '.', o.watch || '', 8000);
      dirty.panel = true;
    }
    runTasks();
    const charts = sample();
    render();
    updateGauges(charts);
  }

  function setRange() {
    const top = Lab.K.max, r = $('rate');
    if (!top) return;
    r.min = 50; r.step = 50; r.max = top;   // every mission's rate is a multiple of 50, so it sits on a stop
    $('rate-top').textContent = fmt(top);
    syncTraffic();
  }
  function start(snapshot) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY)); } catch (e) { saved = null; }
    restore(snapshot) || restore(saved);
    buildOnce();
    readColors();
    if (guided()) enter(P.at, true);
    else { const keep = P.free || MS[0].start(Lab.K); P.mode = 'guided'; P.free = keep; goFree(); }
    fit();
    render();

    $('run').addEventListener('click', () => { S.run = !S.run; syncTraffic(); Lab.settle(S, D); save(); });
    $('hood').addEventListener('toggle', () => { hoodAt = 0; updateHood(); });
    const rate = (e) => { $('rate-out').textContent = fmt(+e.target.value); setCfg('client', 'reads', +e.target.value, true); };
    $('rate').addEventListener('input', rate);
    $('rate').addEventListener('change', rate);
    $('reset').addEventListener('click', () => { enter(P.at); toast(null, 'This mission is back at its start.'); });
    $('more').addEventListener('click', () => { ui.more = !ui.more; dirty.gauges = true; render(); });
    $('progress').addEventListener('click', openMap);
    $('map-close').addEventListener('click', () => $('map').close());
    $('mode-guided').addEventListener('click', () => { if (!guided()) { P.free = S; enter(P.at); } });
    $('mode-free').addEventListener('click', goFree);
    $('stagewrap').addEventListener('pointerdown', (e) => { if (!e.target.closest('.node') && sel) pick(null); });
    document.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (e.key === 'Escape' && sel) pick(null);
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !guided() && !e.target.closest('#panel')) { e.preventDefault(); removeBlock(sel); }
    });
    if (window.ResizeObserver) new ResizeObserver(() => { fit(); render(); updateGauges(true); }).observe($('stagewrap'));
    else window.addEventListener('resize', () => { fit(); render(); });
    if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);
    new MutationObserver(readColors).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    setInterval(tick, DT * 1000);
    requestAnimationFrame(frame);
  }

  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => ({ P }));
  if (hot && hot.ready) hot.ready(start);
  else start(hot && hot.data);
})();
