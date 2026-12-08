// The page: the bench you drag blocks around on, the inspector, the missions and
// the dashboard. It owns the design (saved in this browser) and calls the model
// five times a second. It knows nothing about URL shorteners: that is the scenario.
(function () {
  'use strict';
  const Lab = window.Lab, SC = Lab.SCENARIO, BL = Lab.BLOCKS;
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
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
  const pct = (v) => (v == null ? '–' : fmt(v * 100, v > 0.995 || v < 0.1 ? 1 : 0) + '%');
  const clock = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const snap = (v) => Math.round(v / 4) * 4;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  // A rate, short enough for the gap between two blocks.
  const perSecond = (v) => (v >= 9950 ? `${fmt(v / 1000)}K/s` : v >= 1000 ? `${(v / 1000).toFixed(1)}K/s` : v >= 10 ? `${fmt(v)}/s` : v > 0.05 ? `${fmt(v, 1)}/s` : '');

  const KEY = 'testing-design-lab.v1';
  const STAGE_W = 1100, STAGE_H = 500, NODE_W = 140, DT = 0.2, KEEP = 180;
  const reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  let S = null;            // the design: blocks, wires, settings, mission progress
  let D = Lab.fresh();     // the running state
  let M = null;            // what happened in the last slice
  let sel = null;          // { kind: 'node' | 'wire', id }
  let scale = 1, stageW = STAGE_W;
  const H = [], LOG = [];  // one sample a second; what you did
  let bucket = null, undo = null;
  const dirty = { nodes: true, wires: true, inspector: true, mission: true, tray: true, cmd: true };
  const nodeEls = {}, wireEls = {}, GEO = {};
  const shown = {};        // missions whose answer is open
  const held = {};         // seconds each mission check has been true

  const has = (t) => !!S.nodes[t];
  const wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;
  const ctx = () => ({ S, D, M, c: S.cfg, has, wired });

  // --- The design, saved in this browser ---------------------------------------------
  function normalize(s) {
    if (!s || s.v !== 1 || !s.nodes || !s.nodes.client) return null;
    const out = { v: 1, nodes: {}, edges: [], cfg: {}, run: s.run !== false, mission: { at: SC.missions[0].id, done: {}, ticks: {} } };
    for (const t of Lab.ORDER) {
      out.cfg[t] = Object.assign({}, BL[t].defaults, s.cfg && s.cfg[t]);
      const n = s.nodes[t];
      if (n && isFinite(n.x) && isFinite(n.y)) out.nodes[t] = { x: +n.x, y: +n.y };
    }
    for (const e of s.edges || []) {
      const [a, b] = String(e).split('>');
      const p = Lab.pair(a, b);
      if (p && p[0] === a && out.nodes[a] && out.nodes[b] && !out.edges.includes(e)) out.edges.push(e);
    }
    const m = s.mission;
    if (m && SC.missions.some((x) => x.id === m.at)) out.mission = { at: m.at, done: Object.assign({}, m.done), ticks: Object.assign({}, m.ticks) };
    return out;
  }
  function load() {
    try { return normalize(JSON.parse(localStorage.getItem(KEY))); } catch (e) { return null; }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* private mode: the bench still works */ }
  }

  function log(label, watch, rerun, kind) {
    LOG.unshift({ t: D.t, label, watch, rerun, kind });
    if (LOG.length > 60) LOG.pop();
    renderLog();
  }
  let toastTimer = 0;
  function toast(text, action, fn) {
    const box = $('toast');
    box.replaceChildren(el('span', null, text));
    if (action) box.append(button(null, action, () => { box.hidden = true; fn(); }));
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, action ? 9000 : 3400);
  }
  function flash(t) {
    const n = nodeEls[t];
    if (!n) return;
    n.classList.remove('flash');
    void n.offsetWidth;
    n.classList.add('flash');
  }

  function changed() { // after any change to the design
    Lab.settle(S, D);
    dirty.nodes = dirty.wires = dirty.inspector = dirty.tray = dirty.cmd = true;
    save();
    render();
  }
  function select(x) {
    sel = x;
    dirty.inspector = true;
    render();
  }

  function addBlock(type, at) {
    if (has(type)) {
      if (type === 'app' && S.cfg.app.n < 10) { setCfg('app', 'n', S.cfg.app.n + 1); flash('app'); toast(`${S.cfg.app.n} app instances.`); }
      else { select({ kind: 'node', id: type }); flash(type); toast(`${BL[type].name} is on the bench already.`); }
      return;
    }
    const [x, y] = at || BL[type].slot;
    S.nodes[type] = { x: clamp(snap(x), 4, stageW - NODE_W - 20), y: clamp(snap(y), 4, STAGE_H - 124) };
    sel = { kind: 'node', id: type };
    changed();
    const spliced = splice(type);
    if (!spliced) log(`Add ${BL[type].name}`, 'It is not wired yet. Drag from the dot on a block\'s right edge to another block, or use Wires below.');
  }
  function removeBlock(type) {
    if (!has(type) || BL[type].fixed) return;
    const ins = S.edges.filter((e) => e.endsWith('>' + type)).map((e) => e.split('>')[0]);
    const outs = S.edges.filter((e) => e.startsWith(type + '>')).map((e) => e.split('>')[1]);
    S.edges = S.edges.filter((e) => !e.split('>').includes(type));
    delete S.nodes[type];
    S.cfg[type] = Object.assign({}, BL[type].defaults);
    if (ins.length === 1 && outs.length === 1) { // close the gap it leaves in the path
      const p = Lab.pair(ins[0], outs[0]);
      if (p && p[0] === ins[0] && !wired(p[0], p[1])) S.edges.push(p.join('>'));
    }
    if (type === 'app') D.appUp.fill(true);
    sel = null;
    changed();
    log(`Remove ${BL[type].name}`);
  }
  function connect(a, b) {
    const p = Lab.pair(a, b);
    if (!p) { toast(Lab.whyNot(a, b)); return false; }
    const key = p.join('>');
    if (S.edges.includes(key)) { toast('Those two are wired already.'); return false; }
    const group = Lab.ONE_OUT[p[0]];
    if (group && group.includes(p[1])) {
      S.edges = S.edges.filter((e) => { const [x, y] = e.split('>'); return !(x === p[0] && group.includes(y)); });
    }
    S.edges.push(key);
    changed();
    log(`Wire ${BL[p[0]].name} → ${BL[p[1]].name}`, cap(Lab.WIRES[key]) + '.');
    return true;
  }
  function cut(key) {
    if (!S.edges.includes(key)) return;
    S.edges = S.edges.filter((e) => e !== key);
    if (sel && sel.kind === 'wire' && sel.id === key) sel = null;
    changed();
    const [a, b] = key.split('>');
    log(`Cut the wire ${BL[a].name} → ${BL[b].name}`);
  }
  // A block with no wires, dropped on a wire it can sit in: put it in that wire.
  function splice(type) {
    if (!has(type) || S.edges.some((e) => e.split('>').includes(type))) return false;
    const r = rectOf(type);
    for (const e of S.edges.slice()) {
      const [a, b] = e.split('>');
      const p1 = Lab.pair(a, type), p2 = Lab.pair(type, b);
      if (!p1 || !p2 || p1[0] !== a || p2[0] !== type || !GEO[e]) continue;
      let over = false;
      for (let i = 1; i < 24 && !over; i++) {
        const p = bez(GEO[e], i / 24);
        over = p.x > r.x - 8 && p.x < r.x + r.w + 8 && p.y > r.y - 8 && p.y < r.y + r.h + 8;
      }
      if (!over) continue;
      S.edges = S.edges.filter((x) => x !== e);
      S.edges.push(a + '>' + type, type + '>' + b);
      changed();
      log(`Put ${BL[type].name} between ${BL[a].name} and ${BL[b].name}`, cap(Lab.WIRES[type + '>' + b]) + '.');
      toast(`${BL[type].name} now sits between ${BL[a].name} and ${BL[b].name}.`);
      return true;
    }
    return false;
  }
  function labelOf(setting, value) {
    if (setting.type !== 'choice') return fmt(value);
    const o = setting.options.find((x) => x[0] === value);
    return o ? o[1] : String(value);
  }
  function setCfg(type, key, value, quiet) {
    const before = S.cfg[type][key];
    if (before === value) return;
    S.cfg[type][key] = value;
    if (type === 'app' && key === 'n') for (let i = before; i < value; i++) D.appUp[i] = true;
    if (type === 'db' && key === 'shards') { D.shardUp = [true, true, true, true]; D.moveUntil = 0; }
    if (type === 'client') syncLoadbar();
    changed();
    if (quiet) return;
    const s = BL[type].settings.find((x) => x.key === key);
    const notes = Lab.SETTING_NOTES[type + '.' + key];
    log(`${BL[type].name}: ${s.label.toLowerCase()} → ${labelOf(s, value)}`, notes && notes[value]);
  }
  function applyDesign(design, label, warm) {
    undo = JSON.stringify(S);
    const mission = S.mission, t = D.t;
    S = normalize(design);
    S.mission = mission;
    D = Lab.fresh(); D.t = t;
    if (warm) Lab.warm(S, D);
    sel = null;
    syncLoadbar();
    changed();
    log(label, 'The bench was replaced, and its counters start again.');
    toast('The bench was replaced.', 'Undo', () => {
      const back = normalize(JSON.parse(undo));
      if (!back) return;
      back.mission = S.mission; S = back; D = Lab.fresh(); D.t = t;
      Lab.warm(S, D); sel = null; syncLoadbar(); changed();
      log('Undo: your bench is back');
    });
  }
  function act(type, id) {
    const res = Lab.act(S, D, type, id);
    if (!res) return;
    log(res.label, res.watch, res.rerun);
    dirty.inspector = dirty.cmd = true;
    save();
    render();
  }

  // --- Geometry --------------------------------------------------------------------------
  function rectOf(t) {
    const n = S.nodes[t];
    return { x: n.x, y: n.y, w: NODE_W, h: nodeEls[t] ? nodeEls[t].offsetHeight || 92 : 92 };
  }
  // Which sides of two blocks a wire joins: left and right when they sit side by side, else top and bottom.
  function sides(a, b) {
    const dx = b.x + b.w / 2 - (a.x + a.w / 2), dy = b.y + b.h / 2 - (a.y + a.h / 2);
    const flat = Math.abs(dx) >= Math.abs(dy) * 0.8;
    return { flat, from: flat ? (dx >= 0 ? 'r' : 'l') : (dy >= 0 ? 'b' : 't'), to: flat ? (dx >= 0 ? 'l' : 'r') : (dy >= 0 ? 't' : 'b') };
  }
  // offA and offB move the two ends along their edges, so wires on one edge do not share a point.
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
  const pathOf = (g) => `M${g[0].x},${g[0].y} C${g[1].x},${g[1].y} ${g[2].x},${g[2].y} ${g[3].x},${g[3].y}`;
  function stagePoint(ev) {
    const b = $('stage').getBoundingClientRect();
    return { x: (ev.clientX - b.left) / scale, y: (ev.clientY - b.top) / scale };
  }
  function fit() {
    const wrap = $('stagewrap'), stage = $('stage'), avail = wrap.clientWidth || STAGE_W;
    scale = Math.min(1, Math.max(0.62, avail / STAGE_W));
    stageW = Math.max(STAGE_W, Math.floor(avail / scale));
    stage.style.width = stageW + 'px';
    stage.style.height = STAGE_H + 'px';
    stage.style.transform = scale === 1 ? '' : `scale(${scale})`;
    wrap.style.height = Math.ceil(STAGE_H * scale) + 'px';
    const cv = $('pulses'), dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.round(stageW * dpr); cv.height = Math.round(STAGE_H * dpr);
    cv.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = $('wires');
    w.setAttribute('viewBox', `0 0 ${stageW} ${STAGE_H}`);
    dirty.wires = true;
  }

  // --- Blocks on the bench ---------------------------------------------------------------
  function statusOf(t) {
    const c = S.cfg, st = (cls, text) => ({ cls, text });
    switch (t) {
      case 'client': return M.on ? st('up', c.client.flood ? 'sending, and a flood' : 'sending') : st('off', 'stopped');
      case 'edge': case 'lb': {
        const into = t === 'edge' ? wired('client', 'edge') : wired('client', 'lb') || (wired('edge', 'lb') && wired('client', 'edge'));
        if (!into) return st('off', 'not wired in');
        return D.up[t] ? st('up', 'up') : st('down', 'down');
      }
      case 'app': {
        if (!wired('client', 'app') && !wired('lb', 'app') && !wired('edge', 'app')) return st('off', 'not wired in');
        const alive = D.appUp.slice(0, c.app.n).filter(Boolean).length;
        if (!alive) return st('down', 'all down');
        if (alive < c.app.n) return st('warn', `${alive} of ${c.app.n} up`);
        return M.cpu >= 97 ? st('warn', 'full') : st('up', 'up');
      }
      case 'cache':
        if (!wired('app', 'cache')) return st('off', 'not wired in');
        if (!D.up.cache) return st('down', 'down');
        if (!c.cache.on) return st('off', 'not used');
        if (D.cacheSlow) return st('warn', D.breaker ? 'slow: skipped' : 'slow');
        return st('up', 'up');
      case 'db': case 'replica': {
        if (t === 'db' && c.db.shards > 1) {
          if (!wired('app', 'db')) return st('off', 'not wired in');
          const up = D.shardUp.slice(0, c.db.shards).filter(Boolean).length;
          if (M.moving) return st('warn', 'links moving');
          return up === c.db.shards ? st('up', 'up') : st(up ? 'warn' : 'down', `${up} of ${c.db.shards} up`);
        }
        if (t === 'replica' && c.db.shards > 1) return st('off', 'not used with shards');
        const role = D.primary === t ? 'primary' : 'standby';
        if (t === 'replica' && !M.repl && D.primary !== 'replica') return st('off', 'follows nobody');
        if (!D.up[t]) return st('down', D.fenced === t ? 'fenced' : 'down');
        if (D.t < D.readyAt[t]) return st('warn', 'starting');
        if (role === 'primary' && D.t < D.noPrimaryUntil) return st('warn', 'being promoted');
        if (role === 'standby' && D.lag) return st('warn', '5 s behind');
        if (role === 'primary' && M.syncHang) return st('warn', 'commits waiting');
        return st('up', 'up');
      }
      case 'queue':
        if (!wired('app', 'queue')) return st('off', 'not wired in');
        return D.up.queue ? st('up', 'up') : st('down', 'down');
      case 'worker':
        if (!(wired('queue', 'worker') && wired('worker', 'db'))) return st('off', wired('queue', 'worker') ? 'nowhere to write' : 'not wired in');
        if (!D.up.worker) return st('down', 'dead');
        return M.counting || M.backlog < 1 ? st('up', 'up') : st('warn', 'waiting');
      case 'watcher':
        if (!wired('watcher', 'db')) return st('off', 'not wired in');
        if (c.db.shards > 1) return st('off', 'not used with shards');
        if (!D.up.watcher) return st('off', 'stopped');
        return M.repl ? st('up', 'watching') : st('warn', 'no standby');
    }
    return st('up', 'up');
  }
  function nodeView(t) {
    const c = S.cfg;
    const role = (node) => (D.primary === node ? 'Primary' : 'Standby') + ': ' + Lab.nodeName(node);
    switch (t) {
      case 'client': return { a: `${fmt(M.reads)} reads/s`, b: `${fmt(M.writes)} writes/s` + (M.flood ? ` + ${fmt(M.flood)}` : '') };
      case 'edge': return {
        a: c.edge.cache ? `answers ${pct(M.reads ? M.edgeAnswered / M.reads : 0)}` : 'cache off',
        b: c.edge.limit ? (M.refusedEdge > 1 ? `refuses ${fmt(M.refusedEdge)}/s` : 'write limit on') : 'write limit off' };
      case 'lb': {
        const f = M.flows['lb>app'];
        return { a: `${fmt(f ? f.r + f.w : 0)} req/s`, b: M.viaLb ? `to ${M.usable} instance${M.usable === 1 ? '' : 's'}` : 'no app behind it' };
      }
      case 'app': return {
        a: `Ruby × ${c.app.n}`, b: `CPU ${fmt(M.cpu)}%`,
        meters: D.appUp.slice(0, c.app.n).map((up, i) => ({ dead: !up, v: up && M.share[i] ? M.cpu / 100 : 0 })) };
      case 'cache': return {
        a: M.hit == null ? 'hit rate –' : `hit rate ${pct(M.hit)}`, b: `${fmt(M.keys)} keys`,
        bar: Math.min(1, M.keys / Lab.CAL.codes) };
      case 'db':
        if (c.db.shards > 1) {
          return { a: `${c.db.shards} shards`, b: `${fmt(Math.max(0, ...M.tx.shards))} tx/s each`,
            meters: D.shardUp.slice(0, c.db.shards).map((up, i) => ({ dead: !up, v: up ? M.pgFull.shards[i] || 0 : 0 })) };
        }
        return { a: role('db'), b: `${fmt(M.tx.db)} tx/s` };
      case 'replica': return { a: role('replica'), b: `${fmt(M.tx.replica)} tx/s` };
      case 'queue': return { a: `${fmt(M.backlog)} waiting`, b: M.dropped > 0 ? `drops ${fmt(M.dropped)}/s` : `${fmt(M.queued)}/s in` };
      case 'worker': return { a: `counts ${fmt(M.counted)}/s`, b: `${fmt(M.commits, M.commits < 10 ? 1 : 0)} commits/s` };
      case 'watcher': return { a: `after ${c.watcher.misses} missed`, b: M.watching ? `checks ${Lab.nodeName(M.primary)}` : 'checks nothing' };
    }
    return { a: '', b: '' };
  }
  function makeNode(t) {
    const n = el('div', 'node');
    n.dataset.id = t;
    n.tabIndex = 0;
    n.setAttribute('role', 'button');
    const head = el('div', 'node-head');
    head.innerHTML = Lab.icon(t);
    head.append(el('span', null, BL[t].name));
    const body = el('div', 'node-body');
    const state = el('div', 'state');
    state.append(el('span', 'dot'), el('span', 'st'));
    body.append(el('div', 'a'), el('div', 'viz'), el('div', 'b'), state);
    const jack = button('jack');
    jack.tabIndex = -1;
    jack.title = 'Drag to another block to wire them';
    jack.setAttribute('aria-label', `Wire ${BL[t].name} to another block`);
    n.append(head, body, jack);
    n.addEventListener('pointerdown', (e) => dragNode(e, t));
    jack.addEventListener('pointerdown', (e) => dragWire(e, t));
    n.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select({ kind: 'node', id: t }); }
    });
    return n;
  }
  function syncNodes() {
    const box = $('nodes');
    for (const t of Object.keys(nodeEls)) if (!has(t)) { nodeEls[t].remove(); delete nodeEls[t]; }
    for (const t of Lab.ORDER) {
      if (!has(t)) continue;
      if (!nodeEls[t]) box.appendChild((nodeEls[t] = makeNode(t)));
      nodeEls[t].style.left = S.nodes[t].x + 'px';
      nodeEls[t].style.top = S.nodes[t].y + 'px';
    }
  }
  const setText = (e, text) => { if (e.textContent !== text) e.textContent = text; };
  function updateNodes() {
    for (const t of Object.keys(nodeEls)) {
      const n = nodeEls[t], v = nodeView(t), st = statusOf(t);
      const keep = (n.classList.contains('is-dragging') ? ' is-dragging' : '') + (n.classList.contains('flash') ? ' flash' : '') +
        (n.classList.contains('can-wire') ? ' can-wire' : '') + (n.classList.contains('cant-wire') ? ' cant-wire' : '');
      const cls = `node is-${st.cls}${sel && sel.kind === 'node' && sel.id === t ? ' is-selected' : ''}${keep}`;
      if (n.className !== cls) n.className = cls;
      setText(n.querySelector('.a'), v.a);
      setText(n.querySelector('.b'), v.b);
      setText(n.querySelector('.st'), st.text);
      n.setAttribute('aria-label', `${BL[t].name}: ${st.text}. ${v.a}, ${v.b}.`);
      const viz = n.querySelector('.viz');
      const kind = v.meters ? 'm' + v.meters.length : v.bar != null ? 'bar' : '';
      if (viz.dataset.kind !== kind) {
        viz.dataset.kind = kind;
        viz.className = 'viz' + (v.meters ? ' meters' : v.bar != null ? ' bar' : '');
        viz.replaceChildren();
        if (v.meters) v.meters.forEach(() => viz.appendChild(el('span', 'meter')).appendChild(el('i')));
        else if (v.bar != null) viz.appendChild(el('i'));
        dirty.wires = true;
      }
      if (v.meters) {
        v.meters.forEach((m, i) => {
          const cell = viz.children[i];
          cell.className = 'meter' + (m.dead ? ' is-dead' : m.v >= 0.97 ? ' is-full' : '');
          cell.firstChild.style.height = Math.round(clamp(m.v, 0, 1) * 100) + '%';
        });
      } else if (v.bar != null) viz.firstChild.style.width = Math.round(v.bar * 100) + '%';
    }
  }

  // --- Wires -----------------------------------------------------------------------------
  function layoutWires() {
    const g = $('wire-g');
    g.replaceChildren();
    for (const k of Object.keys(GEO)) delete GEO[k];
    for (const k of Object.keys(wireEls)) delete wireEls[k];
    const live = S.edges.filter((key) => key.split('>').every(has));
    const groups = {}, off = {}; // the wires on each edge of each block, in the order of their far ends
    for (const key of live) {
      const [a, b] = key.split('>'), ra = rectOf(a), rb = rectOf(b), sd = sides(ra, rb);
      (groups[a + sd.from] = groups[a + sd.from] || []).push({ id: key + 0, at: sd.flat ? rb.y + rb.h / 2 : rb.x + rb.w / 2 });
      (groups[b + sd.to] = groups[b + sd.to] || []).push({ id: key + 1, at: sd.flat ? ra.y + ra.h / 2 : ra.x + ra.w / 2 });
    }
    for (const g of Object.values(groups)) {
      g.sort((p, q) => p.at - q.at);
      const gap = Math.min(16, 56 / g.length);
      g.forEach((p, i) => { off[p.id] = (i - (g.length - 1) / 2) * gap; });
    }
    for (const key of live) {
      const [a, b] = key.split('>');
      const geo = (GEO[key] = curve(rectOf(a), rectOf(b), off[key + 0], off[key + 1]));
      const d = pathOf(geo);
      const path = svg('path', { d, class: 'wire' }, g);
      const hit = svg('path', { d, class: 'wire-hit' }, g);
      hit.addEventListener('pointerdown', (e) => { e.stopPropagation(); select({ kind: 'wire', id: key }); });
      const mid = bez(geo, 0.5);
      const label = svg('text', { x: mid.x + (Math.abs(geo[3].x - geo[0].x) < 60 ? 3 : 0), y: mid.y - 6, class: 'wire-label', 'text-anchor': 'middle' }, g);
      wireEls[key] = { path, label };
    }
  }
  function updateWires() {
    for (const key of Object.keys(wireEls)) {
      const f = M.flows[key], w = wireEls[key];
      const total = f ? f.r + f.w + f.x : 0;
      const picked = sel && sel.kind === 'wire' && sel.id === key;
      const cls = 'wire' + (f && f.bad ? ' is-bad' : total > 0 ? ' is-live' : '') + (picked ? ' is-sel' : '');
      if (w.path.getAttribute('class') !== cls) w.path.setAttribute('class', cls);
      w.path.style.strokeWidth = picked ? '' : (1.5 + 3 * Math.min(1, Math.log10(1 + total) / 4.08)).toFixed(2);
      const text = key === 'watcher>db' ? (total ? 'checks' : '') : perSecond(total);
      setText(w.label, text);
    }
  }

  // Pulses on the wires: dots are reads, diamonds are writes, rings are events and copies.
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
    const cv = $('pulses'), g = cv.getContext('2d');
    g.clearRect(0, 0, stageW, STAGE_H);
    for (const key in M.flows) {
      if (!GEO[key]) continue;
      const f = M.flows[key];
      for (const kind of ['r', 'w', 'x']) {
        if (!(f[kind] > 0)) continue;
        const id = key + kind;
        owed[id] = (owed[id] == null ? Math.random() : owed[id]) + Math.min(13, 0.3 * Math.sqrt(f[kind])) * dt;
        while (owed[id] >= 1) {
          owed[id] -= 1;
          if (pulses.length < 700) pulses.push({ key, t: f.rev ? 1 : 0, dir: f.rev ? -1 : 1, kind, bad: f.bad });
        }
      }
    }
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i], geo = GEO[p.key];
      p.t += (dt / 0.85) * p.dir;
      const done = p.dir > 0 ? p.t >= (p.bad ? 0.8 : 1) : p.t <= 0;
      if (!geo || done) { pulses.splice(i, 1); continue; }
      const at = bez(geo, p.t);
      g.fillStyle = g.strokeStyle = p.bad ? colors.bad : colors[p.kind];
      g.globalAlpha = p.bad ? Math.max(0.15, 1 - p.t) : 1;
      if (p.kind === 'r') { g.beginPath(); g.arc(at.x, at.y, 2.7, 0, 6.3); g.fill(); }
      else if (p.kind === 'w') { g.save(); g.translate(at.x, at.y); g.rotate(0.785); g.fillRect(-3, -3, 6, 6); g.restore(); }
      else { g.lineWidth = 1.8; g.beginPath(); g.arc(at.x, at.y, 3, 0, 6.3); g.stroke(); }
    }
    g.globalAlpha = 1;
  }

  // --- Dragging --------------------------------------------------------------------------
  function dragNode(e, t) {
    if (e.button !== 0 || e.target.closest('.jack')) return;
    const n = nodeEls[t], sx = e.clientX, sy = e.clientY, nx = S.nodes[t].x, ny = S.nodes[t].y;
    let moved = false;
    try { n.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    const move = (ev) => {
      const dx = (ev.clientX - sx) / scale, dy = (ev.clientY - sy) / scale;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      n.classList.add('is-dragging');
      S.nodes[t].x = clamp(snap(nx + dx), 0, stageW - NODE_W - 20);
      S.nodes[t].y = clamp(snap(ny + dy), 0, STAGE_H - n.offsetHeight - 2);
      n.style.left = S.nodes[t].x + 'px';
      n.style.top = S.nodes[t].y + 'px';
      layoutWires(); updateWires();
    };
    const up = () => {
      n.removeEventListener('pointermove', move);
      n.removeEventListener('pointerup', up);
      n.removeEventListener('pointercancel', up);
      n.classList.remove('is-dragging');
      if (moved) { splice(t); save(); }
      select({ kind: 'node', id: t });
    };
    n.addEventListener('pointermove', move);
    n.addEventListener('pointerup', up);
    n.addEventListener('pointercancel', up);
  }
  function dragWire(e, t) {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const jack = e.currentTarget, r = rectOf(t), from = { x: r.x + r.w, y: r.y + r.h / 2 };
    try { jack.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    jack.classList.add('is-on');
    const temp = svg('path', { class: 'wire is-temp' }, $('temp-g'));
    for (const o of Object.keys(nodeEls)) {
      if (o === t) continue;
      const p = Lab.pair(t, o);
      nodeEls[o].classList.add(p && !S.edges.includes(p.join('>')) ? 'can-wire' : 'cant-wire');
    }
    const move = (ev) => {
      const p = stagePoint(ev), k = Math.max(30, Math.abs(p.x - from.x) * 0.45);
      temp.setAttribute('d', `M${from.x},${from.y} C${from.x + k},${from.y} ${p.x - k},${p.y} ${p.x},${p.y}`);
    };
    const up = (ev) => {
      jack.removeEventListener('pointermove', move);
      jack.removeEventListener('pointerup', up);
      jack.removeEventListener('pointercancel', up);
      jack.classList.remove('is-on');
      temp.remove();
      for (const o of Object.keys(nodeEls)) nodeEls[o].classList.remove('can-wire', 'cant-wire');
      const under = ev.type === 'pointerup' ? document.elementFromPoint(ev.clientX, ev.clientY) : null;
      const node = under && under.closest('.node');
      if (node && node.dataset.id !== t) connect(t, node.dataset.id);
      else select({ kind: 'node', id: t });
    };
    jack.addEventListener('pointermove', move);
    jack.addEventListener('pointerup', up);
    jack.addEventListener('pointercancel', up);
  }
  function dragFromTray(e, t, b) {
    if (e.button !== 0) return;
    const sx = e.clientX, sy = e.clientY;
    let ghost = null;
    try { b.setPointerCapture(e.pointerId); } catch (err) { /* a synthetic event */ }
    const move = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      if (!ghost) {
        ghost = b.cloneNode(true);
        ghost.classList.add('ghost');
        ghost.classList.remove('is-placed');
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
      if (ev.type !== 'pointerup') return;
      const w = $('stagewrap').getBoundingClientRect();
      if (ev.clientX < w.left || ev.clientX > w.right || ev.clientY < w.top || ev.clientY > w.bottom) return;
      const p = stagePoint(ev);
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      const onNode = under && under.closest('.node');
      if (has(t) || !onNode) addBlock(t, [p.x - NODE_W / 2, p.y - 44]);
      else { // dropped on a block: land in its own place, and wire the two if they can talk
        addBlock(t);
        if (Lab.pair(t, onNode.dataset.id)) connect(t, onNode.dataset.id);
      }
    };
    b.addEventListener('pointermove', move);
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
  }
  function renderTray() {
    const tray = $('tray');
    tray.querySelectorAll('.tile-btn').forEach((b) => b.remove());
    for (const t of Lab.ORDER) {
      if (BL[t].fixed) continue;
      const placed = has(t);
      const b = button('tile-btn' + (placed ? ' is-placed' : ''));
      b.dataset.type = t;
      b.innerHTML = Lab.icon(t);
      b.append(el('span', null, BL[t].palette));
      if (t === 'app' && placed) b.append(el('span', 'more', '+1'));
      b.title = placed ? (t === 'app' ? 'Add one more instance' : 'On the bench already: click to select it') : 'Drag onto the bench, or click to add it';
      b.addEventListener('pointerdown', (e) => dragFromTray(e, t, b));
      b.addEventListener('click', () => { if (!b.dataset.dragged) addBlock(t); });
      tray.appendChild(b);
    }
  }

  // --- Inspector -------------------------------------------------------------------------
  let live = null; // the parts of the inspector that follow the numbers
  function rowsFor(t) {
    const c = S.cfg, T = D.tot;
    switch (t) {
      case 'client': return [['Reads asked', `${fmt(M.reads)}/s`], ['Writes asked', `${fmt(M.writes)}/s`], ['Answered', `${fmt(M.readOk + M.writeOk)}/s`],
        ['Not answered in time', `${fmt(M.waiting)}/s`], ['Flood', M.flood ? `${fmt(M.flood)} writes/s` : 'none']];
      case 'edge': return [['Answered from its cache', `${fmt(M.edgeAnswered)}/s`], ['Flood writes refused', `${fmt(M.refusedEdge)}/s`],
        ['Clicks it hid, so far', fmt(T.hidden)]];
      case 'lb': { const f = M.flows['lb>app']; return [['Requests', `${fmt(f ? f.r + f.w : 0)}/s`], ['Instances it can use', `${M.viaLb ? M.usable : 0} of ${c.app.n}`]]; }
      case 'app': return [['CPU, each busy instance', `${fmt(M.cpu)}%`], ['Instances taking traffic', `${M.usable} of ${c.app.n}`],
        ['Reads sent to Postgres', `${fmt(M.misses)}/s`], ['DB connections in use', pct(Math.min(1, M.uPool))],
        ['Writes refused (429)', `${fmt(M.refusedApp)}/s`], ['Calls to the shared counter', `${fmt(M.counter, 1)}/s`]];
      case 'cache': return [['Hit rate', pct(M.hit)], ['Keys', `${fmt(M.keys)} of ${fmt(Lab.CAL.codes)}`],
        ['Lookups', `${fmt((M.flows['app>cache'] || { r: 0 }).r)}/s`], ['Breaker', D.breaker ? 'open: Redis skipped' : 'closed']];
      case 'db':
        if (c.db.shards > 1) return [['Shards up', `${D.shardUp.slice(0, c.db.shards).filter(Boolean).length} of ${c.db.shards}`],
          ['Transactions, each', `${fmt(Math.max(0, ...M.tx.shards))}/s`], ['Links stored', fmt(T.links)], ['Junk links from the flood', fmt(T.junk)]];
      // falls through
      case 'replica': {
        const isP = D.primary === t;
        return [['Role', isP ? 'primary' : 'standby'], ['Transactions', `${fmt(M.tx[t])}/s`], ['How full', pct(Math.min(1, M.pgFull[t]))],
          isP ? ['Links stored', fmt(T.links)] : ['Replication', !M.repl ? 'not wired' : D.lag ? '5 s behind' : M.inSync ? 'streaming' : 'not streaming'],
          isP ? ['Junk links from the flood', fmt(T.junk)] : ['The primary confirms', c.replica.mode === 'sync' ? 'after this node has it' : 'at once'],
          ['Confirmed writes lost', fmt(T.lost)]];
      }
      case 'queue': return [['Waiting', fmt(M.backlog)], ['In', `${fmt(M.queued)}/s`], ['Dropped at the door, so far', fmt(T.dropped)]];
      case 'worker': return [['Counting', `${fmt(M.counted)}/s`], ['Commits', `${fmt(M.commits, 1)}/s`], ['Counted, so far', fmt(T.counted)]];
      case 'watcher': return [['Watching', M.watching ? Lab.nodeName(M.primary) : 'nothing'], ['Missed checks in a row', fmt(Math.floor(D.missFor / Lab.CAL.watcherCheck))],
        ['Fails over after', `${c.watcher.misses}`]];
    }
    return [];
  }
  function totalsRows() {
    const T = D.tot;
    return [['Links stored', fmt(T.links)], ['Junk links from a flood', fmt(T.junk)], ['Clicks counted', fmt(T.counted)],
      ['Clicks nobody counted', fmt(T.uncounted + T.hidden + T.dropped)], ['Confirmed writes lost', fmt(T.lost)],
      ['Failed requests', fmt(T.readErr + T.writeErr)]];
  }
  function fillRows(dl, rows) {
    if (dl.childElementCount !== rows.length * 2) {
      dl.replaceChildren();
      for (const [k] of rows) dl.append(el('dt', null, k), el('dd'));
    }
    rows.forEach(([k, v], i) => { setText(dl.children[i * 2], k); setText(dl.children[i * 2 + 1], v); });
  }
  function control(t, s) {
    const c = S.cfg[t], wrap = el('div', 'set');
    wrap.append(el('span', null, s.label));
    const sharded = S.cfg.db.shards > 1;
    if (s.type === 'choice') {
      const seg = el('div', 'seg');
      for (const [value, text] of s.options) {
        const b = button(null, text, () => setCfg(t, s.key, value));
        b.setAttribute('aria-pressed', String(c[s.key] === value));
        b.dataset.fk = `${t}.${s.key}.${value}`;
        if (t === 'app' && s.key === 'codes' && sharded && value !== 'random') { b.disabled = true; b.title = 'Shards take only random codes'; }
        seg.append(b);
      }
      wrap.append(seg);
    } else if (s.type === 'stepper') {
      const box = el('div', 'stepper');
      const minus = button(null, '−', () => setCfg(t, s.key, Math.max(s.min, c[s.key] - 1)));
      const plus = button(null, '+', () => setCfg(t, s.key, Math.min(s.max, c[s.key] + 1)));
      minus.setAttribute('aria-label', `One fewer: ${s.label}`); minus.dataset.fk = `${t}.${s.key}.minus`;
      plus.setAttribute('aria-label', `One more: ${s.label}`); plus.dataset.fk = `${t}.${s.key}.plus`;
      box.append(minus, el('b', null, String(c[s.key])), plus);
      wrap.append(box);
    } else if (s.type === 'range') {
      const out = el('output', null, fmt(c[s.key]));
      wrap.firstChild.append(' ', out);
      const input = el('input');
      input.type = 'range'; input.min = s.min; input.max = s.max; input.step = s.step; input.value = c[s.key];
      input.id = `set-${t}-${s.key}`;
      input.setAttribute('aria-label', s.label);
      input.addEventListener('input', () => { out.textContent = fmt(+input.value); setRate(+input.value, false); });
      input.addEventListener('change', () => setRate(+input.value, true));
      wrap.append(input);
    }
    return wrap;
  }
  function wiresColumn(col, t) {
    const links = el('div', 'links');
    for (const key of S.edges) {
      const [a, b] = key.split('>');
      if (a !== t && b !== t) continue;
      const bt = button('btn small', `Cut ${BL[a].name} → ${BL[b].name}`, () => cut(key));
      bt.title = cap(Lab.WIRES[key]);
      links.append(bt);
    }
    for (const o of Lab.ORDER) {
      if (o === t || !has(o)) continue;
      const p = Lab.pair(t, o);
      if (!p || S.edges.includes(p.join('>'))) continue;
      const bt = button('btn small', `Wire to ${BL[o].name}`, () => connect(t, o));
      bt.title = cap(Lab.WIRES[p.join('>')]);
      links.append(bt);
    }
    if (links.childElementCount) col.append(el('h3', 'col', 'Wires'), links);
    if (!BL[t].fixed) col.append(button('btn small remove', `Take ${BL[t].name} off the bench`, () => removeBlock(t)));
  }
  function renderInspector() {
    const box = $('inspector');
    const keep = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.fk : null;
    box.replaceChildren();
    live = null;
    const cols = [el('div'), el('div'), el('div'), el('div')];
    box.append(...cols);
    if (sel && sel.kind === 'node' && has(sel.id)) {
      const t = sel.id;
      const title = el('h3', 'title');
      title.innerHTML = Lab.icon(t);
      title.append(el('span', null, BL[t].name));
      const pill = el('span', 'pill');
      pill.append(el('span', 'dot'), el('span', 'st'));
      const fact = el('p', 'fact');
      fact.append(el('b', null, 'The lab measured'), SC.facts[t] || '');
      cols[0].append(title, pill, el('p', null, BL[t].role), fact);
      const rows = el('dl', 'rows');
      cols[1].append(el('h3', 'col', 'Right now'), rows);
      cols[2].append(el('h3', 'col', 'Design'));
      for (const s of BL[t].settings) cols[2].append(control(t, s));
      if (!BL[t].settings.length) cols[2].append(el('p', 'hint', 'Nothing to decide here: it is in the design, or it is not.'));
      if (t === 'app') cols[2].append(el('p', 'hint', 'Ruby is the lab\'s one implementation so far. TypeScript, Go and Rust are planned, with no numbers yet.'));
      if ((t === 'replica' || t === 'watcher') && S.cfg.db.shards > 1) cols[2].append(el('p', 'hint', 'The lab\'s shards have no standby yet, so this block does nothing while the links are on shards.'));
      const actions = Lab.actions(S, D, t);
      if (actions.length) cols[3].append(el('h3', 'col', 'Break it'));
      let row = null, rowWatch = null; // actions with the same thing to watch share a row
      for (const a of actions) {
        const b = button(`btn ${a.tone}`, a.label, () => act(t, a.id));
        b.dataset.fk = `${t}.act.${a.id}`;
        b.disabled = !!a.off;
        if (row && a.watch === rowWatch) { row.append(b); continue; }
        const wrap = el('div', 'act');
        row = el('div', 'links'); rowWatch = a.watch;
        row.append(b);
        wrap.append(row, el('p', null, 'Watch: ' + a.watch));
        cols[3].append(wrap);
      }
      wiresColumn(cols[3], t);
      live = { t, pill, rows };
    } else if (sel && sel.kind === 'wire' && S.edges.includes(sel.id)) {
      const [a, b] = sel.id.split('>');
      cols[0].append(el('h3', 'title', `${BL[a].name} → ${BL[b].name}`), el('p', null, cap(Lab.WIRES[sel.id]) + '.'));
      const rows = el('dl', 'rows');
      cols[1].append(el('h3', 'col', 'Right now'), rows);
      cols[2].append(el('h3', 'col', 'Design'), el('p', 'hint', 'A wire says one block may call another. Cut it, and the caller has to manage without.'));
      cols[3].append(el('h3', 'col', 'Break it'), button('btn break', 'Cut this wire', () => cut(sel.id)));
      live = { wire: sel.id, rows };
    } else {
      sel = null;
      cols[0].append(el('h3', 'title', 'The bench'),
        el('p', null, 'Select a block to change its design or to break it.'),
        el('p', 'hint', 'Drag a block from the tray. Drag from the dot on a block\'s right edge to wire it. Drop a load balancer or an edge on a wire to put it in the path. Delete removes what is selected.'));
      const rows = el('dl', 'rows');
      cols[1].append(el('h3', 'col', 'Counts so far'), rows);
      const gaps = SC.lint(ctx());
      const list = el('ul', 'idle-list');
      for (const g of gaps) list.append(el('li', null, g));
      cols[2].append(el('h3', 'col', 'Open questions in this design'), gaps.length ? list : el('p', 'hint', 'None that the bench knows of. Break something to find one.'));
      cols[2].style.gridColumn = 'span 2';
      cols[3].remove();
      live = { totals: true, rows };
    }
    if (keep) { const f = box.querySelector(`[data-fk="${keep}"]`); if (f && !f.disabled) f.focus(); }
  }
  function updateInspector() {
    if (!live) return;
    if (live.t) {
      if (!has(live.t)) return;
      const st = statusOf(live.t);
      live.pill.className = 'pill is-' + st.cls;
      setText(live.pill.lastChild, st.text);
      fillRows(live.rows, rowsFor(live.t));
    } else if (live.wire) {
      const f = M.flows[live.wire] || { r: 0, w: 0, x: 0 };
      fillRows(live.rows, [['Reads', `${fmt(f.r)}/s`], ['Writes', `${fmt(f.w)}/s`], ['Events, copies, checks', `${fmt(f.x, f.x < 10 ? 1 : 0)}/s`],
        ['The far end', f.bad ? 'is not answering' : 'answers']]);
    } else fillRows(live.rows, totalsRows());
  }

  // --- Missions --------------------------------------------------------------------------
  const missionAt = () => SC.missions.find((m) => m.id === S.mission.at) || SC.missions[0];
  function goMission(id) {
    S.mission.at = id;
    dirty.mission = true;
    save(); render();
  }
  function runMission() {
    const m = missionAt(), x = ctx();
    const ticks = S.mission.ticks[m.id] || (S.mission.ticks[m.id] = m.checks.map(() => false));
    let won = false;
    m.checks.forEach((ch, i) => {
      const id = m.id + ':' + i;
      if (ticks[i]) return;
      let ok = false;
      try { ok = !!ch.test(x); } catch (e) { ok = false; }
      held[id] = ok ? (held[id] || 0) + DT : 0;
      if (ok && held[id] >= (ch.hold || 0.4)) { ticks[i] = true; won = true; }
    });
    if (!won) return;
    dirty.mission = true;
    if (ticks.every(Boolean) && !S.mission.done[m.id]) {
      S.mission.done[m.id] = true;
      shown[m.id] = true;
      log(`Mission done: ${m.title}`, m.measured, null, 'auto');
      toast(`Mission done: ${m.title}. The lab's answer is on the left.`);
    }
    save();
  }
  function renderMission() {
    const rail = $('rail'), ms = SC.missions, m = missionAt(), i = ms.indexOf(m);
    const ticks = S.mission.ticks[m.id] || [], done = !!S.mission.done[m.id];
    const nDone = ms.filter((x) => S.mission.done[x.id]).length;
    rail.replaceChildren();
    const nav = el('div', 'mission-nav');
    const prev = button('btn small', 'Back', () => goMission(ms[i - 1].id));
    const next = button('btn small' + (done ? ' primary' : ''), 'Next', () => goMission(ms[i + 1].id));
    prev.disabled = i === 0; next.disabled = i === ms.length - 1;
    nav.append(prev, el('span', 'count', `Mission ${i + 1} of ${ms.length} · ${nDone} done`), next);
    const dots = el('div', 'dots');
    ms.forEach((x, j) => {
      const b = button((S.mission.done[x.id] ? 'is-done ' : '') + (j === i ? 'is-at' : ''), null, () => goMission(x.id));
      b.title = `${j + 1}. ${x.title}`;
      b.setAttribute('aria-label', `Mission ${j + 1}: ${x.title}${S.mission.done[x.id] ? ' (done)' : ''}`);
      dots.append(b);
    });
    rail.append(nav, dots, el('p', 'eyebrow', SC.chapters[m.chapter]), el('h2', null, m.title), el('p', 'question', m.question));
    const steps = el('ol', 'steps');
    for (const s of m.steps) steps.append(el('li', null, s));
    const checks = el('ul', 'checks');
    m.checks.forEach((ch, j) => {
      const li = el('li', ticks[j] ? 'is-done' : '');
      const box = el('span', 'box');
      box.append(el('i'));
      li.append(box, el('span', null, ch.text));
      checks.append(li);
    });
    const actions = el('div', 'mission-actions');
    actions.append(
      button('btn small', 'Set up the bench', () => applyDesign(m.setup(), `Set up the bench for "${m.title}"`, m.warm)),
      button('btn small', shown[m.id] ? 'Hide the lab\'s answer' : 'Show the lab\'s answer', () => { shown[m.id] = !shown[m.id]; dirty.mission = true; render(); }));
    rail.append(steps, checks, actions);
    if (shown[m.id]) {
      const a = el('div', 'answer' + (done ? ' is-won' : ''));
      a.append(el('h3', null, 'The lab measured'), el('p', null, m.measured), el('h3', null, 'What to say'), el('p', null, m.say),
        el('h3', null, 'Run it for real'), el('code', null, m.rerun), el('p', 'hint', `README: "${m.section}"`));
      rail.append(a);
    }
    const all = el('details', 'all');
    all.append(el('summary', null, `All ${ms.length} missions`));
    let chapter = -1;
    const list = el('div');
    ms.forEach((x, j) => {
      if (x.chapter !== chapter) { chapter = x.chapter; list.append(el('h4', null, SC.chapters[chapter])); }
      const b = button((S.mission.done[x.id] ? 'is-done ' : '') + (j === i ? 'is-at' : ''), null, () => goMission(x.id));
      b.append(el('span', 'n', S.mission.done[x.id] ? '✓' : String(j + 1)), el('span', null, x.title));
      list.append(b);
    });
    all.append(list);
    rail.append(all);
  }
  function updateMission() {
    const m = missionAt(), ticks = S.mission.ticks[m.id] || [];
    const boxes = $('rail').querySelectorAll('.checks .box i');
    m.checks.forEach((ch, i) => {
      if (!boxes[i]) return;
      const part = ticks[i] ? 0 : clamp((held[m.id + ':' + i] || 0) / (ch.hold || 0.4), 0, 1);
      boxes[i].style.width = Math.round(part * 100) + '%';
    });
  }

  // --- Header, load bar, notices ----------------------------------------------------------
  function setRate(v, final) {
    const before = S.cfg.client.reads;
    if (before !== v) setCfg('client', 'reads', v, true);
    if (final) log(`Reads per second → ${fmt(v)}`);
  }
  function syncLoadbar() {
    $('run').textContent = S.run ? 'Stop load' : 'Start load';
    $('run').classList.toggle('primary', !S.run);
    $('rate').value = S.cfg.client.reads;
    $('rate-out').textContent = fmt(S.cfg.client.reads);
    $('hot').value = S.cfg.client.hot ? '1' : '0';
  }
  function buildStatic() {
    $('problem-name').textContent = SC.name;
    $('brief').textContent = SC.brief;
    for (const [v, label] of SC.numbers) {
      const d = el('div');
      d.append(el('dt', null, v), el('dd', null, label));
      $('numbers').append(d);
    }
    for (const g of SC.goals) {
      const li = el('li', 'goal is-idle');
      li.dataset.id = g.id;
      li.append(el('span', 'lamp', '–'), el('span', null, g.text));
      $('goals').append(li);
    }
    SC.presets.forEach(([name], i) => $('preset').add(new Option(name, String(i))));
    for (const p of SC.problems) {
      const li = el('li', p.state === 'On the bench' ? 'is-on' : '');
      li.append(el('b', null, p.name), el('span', 'tag', p.state), el('p', null, p.note));
      $('problem-list').append(li);
    }
    const cal = $('cal');
    const head = cal.createTHead().insertRow();
    for (const h of ['The model assumes', 'Value', 'From the README\'s results']) head.appendChild(el('th', null, h));
    const body = cal.createTBody();
    for (const [what, value, from] of Lab.CAL_TABLE) {
      const tr = body.insertRow();
      tr.append(el('td', null, what), el('td', 'n', value), el('td', null, from));
    }
    const w = $('wires');
    svg('g', { id: 'wire-g' }, w);
    svg('g', { id: 'temp-g' }, w);
    TILES.forEach(([id, label]) => {
      const d = el('div', 'card tile');
      d.dataset.id = id;
      d.append(el('div', 'label', label), el('div', 'value', '–'), el('div', 'sub', ''));
      $('tiles').append(d);
    });
  }
  function updateGoals() {
    const x = ctx();
    for (const g of SC.goals) {
      const li = $('goals').querySelector(`[data-id="${g.id}"]`);
      let state = 'idle';
      try { state = g.test(x); } catch (e) { state = 'idle'; }
      const cls = 'goal is-' + state;
      if (li.className !== cls) {
        li.className = cls;
        li.firstChild.textContent = state === 'ok' ? '✓' : state === 'bad' ? '✕' : '–';
        li.title = state === 'ok' ? 'Met right now' : state === 'bad' ? 'Not met right now' : 'Start the load to see';
      }
    }
  }
  let noticeText = '';
  function updateNotices() {
    const notes = Array.from(new Set(M.notes)).slice(0, 3);
    const text = notes.join('\n');
    if (text === noticeText) return;
    noticeText = text;
    const box = $('notices');
    box.replaceChildren();
    for (const n of notes) box.append(el('li', null, n));
  }

  // --- Dashboard -------------------------------------------------------------------------
  const TILES = [['ok', 'Answered per second'], ['err', 'Errors per second'], ['p99', 'p99, what readers waited'],
    ['hit', 'Cache hit rate'], ['pg', 'Postgres transactions/s'], ['clicks', 'Clicks waiting']];
  function sample() {
    const b = bucket || (bucket = { n: 0, s: {}, c: {} });
    const add = (k, v) => { if (v == null) return; b.s[k] = (b.s[k] || 0) + v; b.c[k] = (b.c[k] || 0) + 1; };
    add('asked', M.reads + M.writes); add('ok', M.readOk + M.writeOk); add('rErr', M.readErr); add('wErr', M.writeErr);
    add('p99', M.p99); add('hit', M.hit == null ? null : M.hit * 100);
    add('txP', M.tx[M.primary]); add('txS', M.tx[M.standby]); add('txSh', M.tx.shards.reduce((a, v) => a + v, 0));
    add('cpu', M.cpu); add('backlog', M.backlog); add('fRef', M.refusedApp + M.refusedEdge); add('fSt', M.floodStored);
    if (++b.n < Math.round(1 / DT)) return;
    const s = { t: D.t };
    for (const k of ['asked', 'ok', 'rErr', 'wErr', 'p99', 'hit', 'txP', 'txS', 'txSh', 'cpu', 'backlog', 'fRef', 'fSt']) s[k] = b.c[k] ? b.s[k] / b.c[k] : null;
    H.push(s);
    if (H.length > KEEP + 2) H.shift();
    bucket = null;
    updateTiles(s);
    drawCharts();
  }
  function updateTiles(s) {
    const sharded = M.sharded, pipeline = has('queue') && has('worker') && wired('app', 'queue') && wired('queue', 'worker') && wired('worker', 'db');
    const errs = (s.rErr || 0) + (s.wErr || 0), short = s.asked && s.ok < s.asked * 0.99;
    const view = {
      ok: [fmt(s.ok), !s.asked ? 'the load is stopped' : short ? `${fmt(s.asked - s.ok)} a second not answered` : `all ${fmt(s.asked)} asked`, short ? 'warn' : ''],
      err: [fmt(errs), errs > 0.5 ? `reads ${fmt(s.rErr)}, writes ${fmt(s.wErr)}` : 'none', errs > 0.5 ? 'bad' : ''],
      p99: [s.p99 == null ? '–' : `${fmt(s.p99, s.p99 < 10 ? 1 : 0)} ms`, s.p99 == null ? 'no reads answered' : s.p99 > 100 ? 'over the 100 ms goal' : 'goal: under 100 ms', s.p99 > 100 ? 'warn' : ''],
      hit: [s.hit == null ? '–' : `${fmt(s.hit, s.hit > 99.5 || s.hit < 10 ? 1 : 0)}%`, s.hit == null ? 'no cache in use' : `${fmt(M.keys)} of ${fmt(Lab.CAL.codes)} codes cached`, ''],
      pg: [fmt(sharded ? s.txSh : (s.txP || 0) + (s.txS || 0)), sharded ? `over ${M.k} shards` : M.repl ? `primary ${fmt(s.txP)}, standby ${fmt(s.txS)}` : 'one database', ''],
      clicks: [fmt(s.backlog), !pipeline ? 'nothing counts the clicks' : M.counting ? `${fmt(D.tot.counted)} counted so far` : 'the worker is not counting', !pipeline || (!M.counting && s.backlog > 0) ? 'warn' : ''],
    };
    for (const tile of $('tiles').children) {
      const [value, sub, tone] = view[tile.dataset.id];
      tile.className = 'card tile' + (tone ? ' is-' + tone : '');
      setText(tile.children[1], value);
      setText(tile.children[2], sub);
    }
  }
  const hover = {};
  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
  }
  function chartDefs() {
    const col = (k) => H.map((s) => [s.t, s[k]]);
    const one = 'var(--read)', two = 'var(--write)';
    return [
      { id: 'answered', title: 'Requests per second', legend: true, series: [{ name: 'asked', color: 'var(--axis)', ref: true, points: col('asked') }, { name: 'answered', color: one, points: col('ok') }] },
      { id: 'errors', title: 'Errors per second (5xx)', floor: 10, legend: true, series: [{ name: 'reads', color: one, points: col('rErr') }, { name: 'writes', color: two, points: col('wErr') }] },
      { id: 'p99', title: 'p99 latency, what readers waited (ms)', unit: ' ms', goal: 100, series: [{ name: 'p99', color: one, points: col('p99') }] },
      { id: 'flood', title: 'Flood writes per second', floor: 10, legend: true, series: [{ name: 'refused (429)', color: one, points: col('fRef') }, { name: 'stored', color: two, points: col('fSt') }] },
      { id: 'hit', title: 'Cache hit rate (%)', max: 100, unit: '%', series: [{ name: 'hit rate', color: one, points: col('hit') }] },
      { id: 'pg', title: 'Postgres transactions per second', legend: true, series: M.sharded
        ? [{ name: 'every shard', color: one, points: col('txSh') }]
        : [{ name: 'primary', color: one, points: col('txP') }, { name: 'standby', color: two, points: col('txS') }] },
      { id: 'cpu', title: 'App CPU, each busy instance (%)', max: 100, unit: '%', series: [{ name: 'CPU', color: one, points: col('cpu') }] },
      { id: 'queue', title: 'Clicks waiting in the queue', floor: 100, series: [{ name: 'waiting', color: one, points: col('backlog') }] },
    ];
  }
  function drawCharts() {
    const box = $('charts'), defs = chartDefs();
    if (box.childElementCount !== defs.length) {
      box.replaceChildren();
      for (const d of defs) { const div = el('div', 'chart'); div.id = 'chart-' + d.id; box.appendChild(div); }
    }
    for (const d of defs) drawChart($('chart-' + d.id), d);
  }
  function drawChart(div, def) {
    const W = div.clientWidth || 300, Hh = 132, left = 40, right = 8, top = 6, bottom = 20;
    const now = D.t, from = now - KEEP;
    const x = (t) => left + ((t - from) / KEEP) * (W - left - right);
    const values = def.series.flatMap((s) => s.points.map((p) => p[1])).filter((v) => v != null);
    const max = def.max || Math.max(def.floor || 0, niceMax(Math.max(0, ...values)));
    const y = (v) => top + (1 - v / max) * (Hh - top - bottom);
    div.replaceChildren();
    const legend = el('div', 'legend');
    if (def.legend) for (const s of def.series) {
      const span = el('span');
      const sw = el('i'); sw.style.background = s.color;
      span.append(sw, s.name);
      legend.appendChild(span);
    }
    div.append(el('h3', null, def.title), legend);
    const root = svg('svg', { viewBox: `0 0 ${W} ${Hh}`, preserveAspectRatio: 'none', role: 'img',
      'aria-label': `${def.title}. Now: ${def.series.map((s) => { const p = s.points[s.points.length - 1]; return `${s.name} ${p && p[1] != null ? fmt(p[1], 1) : 'no data'}`; }).join(', ')}.` });
    div.appendChild(root);
    const tickText = (v) => (max >= 10000 ? fmt(v / 1000, 1) + 'K' : fmt(v, v % 1 === 0 ? 0 : v < 1 ? 2 : 1));
    for (const v of [0, max / 2, max]) {
      svg('line', { x1: left, x2: W - right, y1: y(v), y2: y(v), class: v ? 'gridline' : 'baseline' }, root);
      svg('text', { x: left - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }, root).textContent = tickText(v);
    }
    for (const [t, label, anchor] of [[from, '−3 min', 'start'], [now - 120, '−2 min', 'middle'], [now - 60, '−1 min', 'middle'], [now, 'now', 'end']]) {
      svg('text', { x: x(t), y: Hh - 4, class: 'tick', 'text-anchor': anchor }, root).textContent = label;
    }
    if (def.goal && def.goal <= max) {
      svg('line', { x1: left, x2: W - right, y1: y(def.goal), y2: y(def.goal), class: 'goal-line' }, root);
      svg('text', { x: W - right, y: y(def.goal) - 4, class: 'tick', 'text-anchor': 'end' }, root).textContent = 'goal: 100 ms';
    }
    const events = LOG.filter((e) => e.t >= from && e.t <= now);
    for (const e of events) svg('line', { x1: x(e.t), x2: x(e.t), y1: top, y2: Hh - bottom, class: 'event' }, root);
    for (const s of def.series) {
      let d = '', pen = false, end = null;
      for (const [t, v] of s.points) {
        if (t < from || v == null) { pen = false; continue; }
        d += `${pen ? 'L' : 'M'}${x(t).toFixed(1)},${y(Math.min(v, max)).toFixed(1)}`;
        pen = true; end = [t, v];
      }
      const line = svg('path', { d, class: 'line' + (s.ref ? ' ref' : '') }, root);
      line.style.stroke = s.color;
      if (end && !s.ref) {
        const dot = svg('circle', { cx: x(end[0]), cy: y(Math.min(end[1], max)), r: 4, 'stroke-width': 2 }, root);
        dot.style.fill = s.color; dot.style.stroke = 'var(--surface)';
      }
    }
    if (hover[def.id] != null) {
      const ago = hover[def.id], t = now - ago;
      svg('line', { x1: x(t), x2: x(t), y1: top, y2: Hh - bottom, class: 'crosshair' }, root);
      const tip = el('div', 'tooltip');
      tip.append(el('div', 't', ago ? `${ago} s ago` : 'now'));
      for (const s of def.series) {
        const near = s.points.reduce((best, p) => (Math.abs(p[0] - t) < Math.abs((best ? best[0] : Infinity) - t) ? p : best), null);
        const row = el('div');
        const sw = el('i'); sw.style.cssText = `display:inline-block;width:10px;height:2px;vertical-align:middle;margin-right:5px;background:${s.color}`;
        row.append(sw, `${s.name}: ${near && near[1] != null && Math.abs(near[0] - t) < 3 ? fmt(near[1], near[1] < 10 ? 2 : 0) + (def.unit || '') : '–'}`);
        tip.appendChild(row);
      }
      for (const e of events.filter((ev) => Math.abs(ev.t - t) <= 2).slice(0, 3)) tip.appendChild(el('div', 't ev', '▸ ' + e.label));
      div.appendChild(tip);
      const px = (x(t) / W) * div.clientWidth;
      tip.style.left = Math.max(0, Math.min(div.clientWidth - tip.offsetWidth, px + 12)) + 'px';
    }
    root.addEventListener('pointermove', (e) => {
      const r = root.getBoundingClientRect();
      const t = from + (((e.clientX - r.left) / r.width) * W - left) / (W - left - right) * KEEP;
      const ago = clamp(Math.round(now - t), 0, KEEP);
      if (hover[def.id] === ago) return;
      hover[def.id] = ago;
      drawChart(div, def);
    });
    root.addEventListener('pointerleave', () => { delete hover[def.id]; drawChart(div, def); });
  }
  function renderLog() {
    const box = $('log');
    box.replaceChildren();
    if (!LOG.length) { box.append(el('li', 'hint', 'Nothing yet. Select a block and break it.')); return; }
    for (const e of LOG) {
      const li = el('li', e.kind === 'auto' ? 'is-auto' : '');
      const what = el('div', 'what');
      what.append(el('span', null, e.label));
      if (e.watch) what.append(el('div', 'watch', (e.kind === 'auto' ? '' : 'Watch: ') + e.watch));
      if (e.rerun) what.append(el('code', null, e.rerun));
      li.append(el('span', 'when', clock(e.t)), what);
      box.append(li);
    }
  }
  function renderCommand() {
    const cmd = Lab.command(S);
    $('cmd').textContent = cmd.text;
    const list = $('cannot');
    list.replaceChildren();
    if (cmd.cannot.length) list.append(el('li', null, 'The Docker lab cannot run these parts of your bench as they are:'));
    for (const c of cmd.cannot) list.append(el('li', null, c));
  }

  // --- The loop --------------------------------------------------------------------------
  function render() {
    if (!M) return;
    if (dirty.nodes) { syncNodes(); dirty.nodes = false; dirty.wires = true; }
    updateNodes();
    if (dirty.wires) { layoutWires(); dirty.wires = false; }
    updateWires();
    if (dirty.tray) { renderTray(); dirty.tray = false; }
    if (dirty.inspector) { renderInspector(); dirty.inspector = false; }
    updateInspector();
    if (dirty.mission) { renderMission(); dirty.mission = false; }
    updateMission();
    updateGoals();
    updateNotices();
    setText($('clock'), clock(D.t));
    if (dirty.cmd) { renderCommand(); dirty.cmd = false; }
  }
  function tick() {
    M = Lab.step(S, D, DT);
    while (D.out.length) {
      const o = D.out.shift();
      log(o.label, o.watch, null, 'auto');
      dirty.inspector = true;
    }
    runMission();
    sample();
    render();
  }

  function start(snapshot) {
    S = normalize(snapshot) || load();
    const first = !S;
    if (first) { S = normalize(SC.start()); }
    Lab.settle(S, D);
    Lab.warm(S, D);
    buildStatic();
    readColors();
    fit();
    syncLoadbar();
    M = Lab.step(S, D, DT);
    render();
    renderLog();
    drawCharts();

    $('run').addEventListener('click', () => {
      S.run = !S.run;
      syncLoadbar(); save();
      log(S.run ? 'Start the load' : 'Stop the load');
    });
    $('rate').addEventListener('input', (e) => { $('rate-out').textContent = fmt(+e.target.value); setRate(+e.target.value, false); });
    $('rate').addEventListener('change', (e) => setRate(+e.target.value, true));
    $('hot').addEventListener('change', (e) => setCfg('client', 'hot', e.target.value === '1'));
    $('warm').addEventListener('click', () => {
      if (!has('cache')) { toast('There is no cache on the bench to warm.'); return; }
      Lab.warm(S, D);
      log('Warm the cache', 'Every code was read once, so the cache is as full as it can be.');
    });
    $('preset').addEventListener('change', (e) => {
      const p = SC.presets[+e.target.value];
      e.target.value = '';
      if (p) applyDesign(p[2](), `Start from "${p[0]}"`, true);
    });
    $('clear-log').addEventListener('click', () => { LOG.length = 0; renderLog(); });
    $('cmd-copy').addEventListener('click', () => {
      const text = $('cmd').textContent;
      const done = () => toast('Copied.');
      const fail = () => toast('Copying is blocked here. Select the command and copy it.');
      try { navigator.clipboard.writeText(text).then(done, fail); } catch (e) { fail(); }
    });
    $('problem-open').addEventListener('click', () => { const d = $('problems'); if (d.showModal) d.showModal(); else d.setAttribute('open', ''); });
    $('problems-close').addEventListener('click', () => $('problems').close());
    $('stagewrap').addEventListener('pointerdown', (e) => {
      if (!e.target.closest('.node') && !e.target.classList.contains('wire-hit') && !e.target.closest('.toast')) select(null);
    });
    document.addEventListener('keydown', (e) => {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (e.key === 'Escape' && sel) select(null);
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel) {
        e.preventDefault();
        if (sel.kind === 'wire') cut(sel.id); else removeBlock(sel.id);
      }
    });
    if (window.ResizeObserver) new ResizeObserver(() => { fit(); render(); drawCharts(); }).observe($('stagewrap'));
    else window.addEventListener('resize', () => { fit(); render(); });
    if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);
    new MutationObserver(readColors).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    setInterval(tick, DT * 1000);
    if (!reduced) requestAnimationFrame(frame);
    if (first) log('The bench starts with one box', 'A client, one app and one Postgres, at 1,000 reads a second. Mission 1 is on the left.');
  }

  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => S);
  if (hot && hot.ready) hot.ready(start);
  else start(hot && hot.data);
})();
