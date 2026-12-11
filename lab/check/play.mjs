// Plays the course's missions against the running lab, with no browser, and says
// whether each task ticks. A developer tool: run it after changing a mission, the
// conductor, or a part, to see that the missions can still be won for real.
//
//   node lab/check/play.mjs                 # every mission, in order
//   node lab/check/play.mjs scale crash     # only these missions (ids from course.js)
//   LAB_URL=http://localhost:4400 node lab/check/play.mjs hello
//
// It loads the page's real blocks.js, live.js and course.js, so the designs, the
// numbers (Lab.step) and every task's test are the page's own. What lives in app.js
// (it needs a DOM) is mirrored below in small pieces, each marked "mirrors app.js
// <function>", so the two can be kept in step. Node standard library only.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LAB_URL = process.env.LAB_URL || 'http://localhost:4400';
const TIMEOUT = 120;      // seconds a task may take before it is a FAIL
const READ = 5;           // seconds spent reading the intro, once the start design runs
const FILES = ['lab/web/js/blocks.js', 'lab/web/js/live.js', 'problems/url-shortener/course.js'];

// --- How to play a task -------------------------------------------------------------------
// Most tasks are played from their own target and ctl (see moveFor). When one needs
// something else, add it here: PLAYS[missionId][taskIndex] = { ... }, where
//   move:    the name of a move in MOVES, or an async function (p, task) => { ... }
//   timeout: seconds before the task is a FAIL (default TIMEOUT)
//   plus anything the move reads, such as value for 'choose' or to for 'rate'.
// For example, a later mission might need:
//   cache:    { 1: { move: 'choose', block: 'app', key: 'fallback', value: true } },
//   failover: { 0: { move: 'act', block: 'db', id: 'stop', timeout: 180 } },
//   flood:    { 2: { move: async (p) => { await p.choose('client', 'flood', 1); await p.sleep(5); await p.choose('app', 'limiter', true); } } },
const PLAYS = {
  'cache-down': { 1: { value: true } },   // "If the cache stops answering": Ask the database instead
  spam: { 0: { value: 1 }, 1: { value: true } },   // start one spammer; switch the limit on
  shards: { 0: { value: 3, timeout: 240 } },       // "Store the links in": 3 smaller ones
  peak: { 0: { step: 1800, dwell: 8 } },           // the rush in two big steps, not twelve small ones
};

// --- Load the page's own files ------------------------------------------------------------
const pending = new Set();  // requests in flight, so the script can wait for the last one before it ends
function labFetch(url, opts = {}) {
  const { cache, ...rest } = opts;  // the browser's cache option means nothing here
  const p = fetch(new URL(url, LAB_URL), rest).then(async (r) => {
    if (!r.ok && rest.method === 'POST') say(`  ! the conductor refused ${url}: ${r.status} ${(await r.clone().text()).slice(0, 200)}`);
    return r;
  });
  pending.add(p);
  p.catch(() => {}).finally(() => pending.delete(p));
  return p;
}
const win = { console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: labFetch };
win.window = win;
vm.createContext(win);
for (const f of FILES) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), win, { filename: f });
const Lab = win.Lab, SC = Lab.SCENARIO, BL = Lab.BLOCKS, MS = SC.missions, G = SC.gauges;

// --- What app.js keeps, mirrored --------------------------------------------------------------
const DT = 0.2;           // mirrors app.js DT: the page ticks five times a second
let S = null, D = Lab.fresh(), M = null, R = {}, ui = { seen: {} }, sel = null;
let mission = null, ticks = [], held = [], unlocked = new Set();
let got = [];             // not in app.js: when each task ticked, and the numbers then

const T = (v) => (typeof v === 'function' ? v(Lab.K, R) : v);                 // mirrors app.js T
const has = (t) => !!(S && S.nodes[t]);                                        // mirrors app.js has
const wired = (a, b) => S.edges.indexOf(a + '>' + b) >= 0;                     // mirrors app.js wired
const ctx = () => ({ S, D, M, c: S.cfg, has, wired, ui });                     // mirrors app.js ctx

function tidy(s) {        // mirrors app.js tidy
  const out = { v: 1, nodes: {}, cfg: {}, run: s.run !== false };
  for (const t of Lab.ORDER) {
    out.cfg[t] = Object.assign({}, BL[t].defaults, s.cfg[t]);
    for (const k of BL[t].settings) if (k.type === 'stepper') out.cfg[t][k.key] = Math.max(k.min, Math.min(k.max, +out.cfg[t][k.key] || k.min));
    const n = s.nodes[t];
    if (n && isFinite(n.x) && isFinite(n.y)) out.nodes[t] = { x: +n.x, y: +n.y };
    else if (BL[t].fixed) out.nodes[t] = { x: BL[t].slot[0], y: BL[t].slot[1] };
  }
  out.edges = Lab.wires(out.nodes);
  return out;
}
function setBoard(design) { // mirrors app.js setBoard (no warm: no mission has one)
  S = tidy(design);
  D = Lab.fresh();
  Lab.settle(S, D, { reset: true });   // a fresh start: crashed servers come back too
  sel = null;
  M = Lab.step(S, D, DT);
}
function enter(m) {       // mirrors app.js enter
  mission = m;
  ticks = m.tasks.map(() => false);
  unlock();
  held = [];
  R = {};
  ui = { seen: {}, hint: false, more: false };
  setBoard(m.start(Lab.K));
}
function unlock() {       // mirrors app.js unlock: earlier missions, this one's list, and its tasks up to the one you are on
  const at = MS.indexOf(mission), now = ticks.indexOf(false);
  unlocked = new Set();
  MS.slice(0, at + 1).forEach((x, j) => {
    for (const k of x.unlock || []) unlocked.add(k);
    x.tasks.forEach((t, i) => { if (j < at || now < 0 || i <= now) for (const k of t.unlock || []) unlocked.add(k); });
  });
}
const gated = new Set();  // mirrors app.js gated: what the course opens at some point
for (const x of MS) { for (const k of x.unlock || []) gated.add(k); for (const t of x.tasks) for (const k of t.unlock || []) gated.add(k); }
function changed() {      // mirrors app.js changed
  S.edges = Lab.wires(S.nodes);
  Lab.settle(S, D);
}
function addBlock(type) { // mirrors app.js addBlock (minus moving blocks to make room on the board)
  if (has(type)) return;
  const [x, y] = BL[type].slot;
  S.nodes[type] = { x, y };
  sel = type;
  ui.seen[type] = true;
  changed();
}
function setCfg(type, key, value) { // mirrors app.js setCfg
  const before = S.cfg[type][key];
  if (before === value) return;
  S.cfg[type][key] = value;
  if (type === 'app' && key === 'n') for (let i = before; i < value; i++) D.appUp[i] = true;
  if (type === 'db' && key === 'shards') { D.shardUp = [true, true, true, true]; D.moveUntil = 0; }
  changed();
}
function pick(t) {        // mirrors app.js pick
  sel = t;
  if (t) ui.seen[t] = true;
}
function wordsKey(type, a) { // mirrors the key from app.js wordsFor
  return `${type === 'replica' ? 'db' : type}:${a.id.split(':')[0]}`;
}
function act(type, a) {   // mirrors app.js act
  if (!Lab.act(S, D, type, a.id)) return false;
  if (a.tone === 'break') { R.before = middle(R.recent || []) ?? M.p99; R.worst = M.p99; R.broke = true; R.errors = 0; }
  return true;
}
function trayTypes() {    // mirrors app.js trayTypes (guided mode)
  const out = [];
  for (const m of MS.slice(0, MS.indexOf(mission) + 1)) for (const t of m.adds || []) if (!has(t) && !out.includes(t)) out.push(t);
  return out;
}
function openSetting(t, key) { // mirrors the open() filter in app.js renderPanel (guided mode)
  const s = BL[t].settings.find((x) => x.key === key);
  const ok = s && !s.hidden && Lab.REAL_SETTINGS.includes(`${t}.${key}`) && !s.adv && unlocked.has(`${t}.${key}`);
  return ok ? s : null;
}
function panelActions(t) {  // mirrors the actions filter in app.js renderPanel (guided mode)
  return Lab.actions(S, D, t).filter((a) => unlocked.has(wordsKey(t, a)) || (a.tone === 'fix' && !gated.has(wordsKey(t, a))));
}
function runTasks() {     // mirrors app.js runTasks
  const i = ticks.indexOf(false);
  if (i < 0) return;
  const t = mission.tasks[i];
  let ok = false;
  try { ok = !!t.test(ctx()); } catch (e) { ok = false; }
  held[i] = ok ? (held[i] || 0) + DT : 0;
  if (!ok || held[i] < (t.hold || 0.4)) return;
  ticks[i] = true;
  unlock();
  got[i] = { t: Date.now(), nums: numbers() };   // not in app.js: noted for the report
}
function middle(xs) {     // mirrors app.js middle
  if (!xs.length) return null;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function remember() {     // mirrors app.js remember
  if (!M.on) return;
  R.rate = M.reads; R.busy = M.cpu; R.n = S.cfg.app.n;
  if (M.p99 != null) { R.p99 = M.p99; R.recent = (R.recent || []).concat(M.p99).slice(-10); }
  R.errors = (R.errors || 0) + (M.readErr + M.writeErr) * DT;
  if (R.broke && M.p99 != null) R.worst = Math.max(R.worst || 0, M.p99);
  R.fastFor = M.usable === 1 && M.p99 != null && M.p99 < 100 && M.waiting < 0.05 * M.reads ? (R.fastFor || 0) + DT : 0;
  if (R.fastFor >= 3) R.bestOne = Math.max(R.bestOne || 0, M.reads);
  if (mission.remember) mission.remember(R, ctx());   // a mission's own measurements
}
function tick() {         // mirrors app.js tick (minus drawing, and minus re-entering when the lab becomes ready)
  const st = Lab.live.state, ready = !!(st && st.ready);
  M = Lab.step(S, D, DT);
  if (M.floodStopped && S.cfg.client.flood) setCfg('client', 'flood', 0);   // the lab stopped the spammer: the choice follows
  if (ready) remember();
  runTasks();
}

// --- The moves a learner makes ----------------------------------------------------------------
class Stop extends Error {}       // the task ticked (or timed out): the move ends
class Cannot extends Error {}     // the move can't be made, as the page stands
const RATE = { min: 50, step: 50 };  // mirrors app.js setRange: the slider goes 50 to K.max in steps of 50

function player(task, opts, live) {
  const p = {
    x: ctx,
    say: (text) => say(`     → ${text}`),
    async sleep(sec) {    // waits, but ends the move as soon as the task ticks
      const end = Date.now() + sec * 1000;
      while (Date.now() < end) { if (live.over) throw new Stop(); await wait(100); }
      if (live.over) throw new Stop();
    },
    async until(cond, sec) { // waits for cond(), up to sec seconds; says whether it came true
      const end = Date.now() + sec * 1000;
      while (Date.now() < end) { if (live.over) throw new Stop(); if (cond()) return true; await wait(200); }
      return false;
    },
    run() {               // the Send visitors button: mirrors its click handler in app.js start
      if (S.run) return;
      S.run = !S.run;
      Lab.settle(S, D);
      p.say('press Send visitors');
    },
    open(t) {             // click a block on the board
      if (!has(t)) throw new Cannot(`the ${t} block is not on the board, so it can't be clicked`);
      pick(t);
      p.say(`click the ${t === 'app' && S.cfg.app.n === 1 ? BL.app.one : BL[t].name}`); // mirrors app.js nameOf
    },
    add(t) {              // click a block in the tray
      if (!BL[t]) throw new Cannot(`there is no block called "${t}" in blocks.js`);
      if (!trayTypes().includes(t)) throw new Cannot(`the ${BL[t].name} is not in the tray in this mission (add it to the mission's adds)`);
      addBlock(t);
      p.say(`add the ${BL[t].name}`);
    },
    choose(t, key, value) { // pick one option of a choice setting
      p.open(t);
      const s = openSetting(t, key);
      if (!s) throw new Cannot(`the setting ${t}.${key} is not open on the panel (is it in Lab.REAL_SETTINGS, and unlocked by a mission?)`);
      if (s.type === 'stepper') { if (value < s.min || value > s.max) throw new Cannot(`${t}.${key} goes ${s.min} to ${s.max}, not ${value}`); }
      else if (!s.options.some(([v, , adv]) => v === value && !adv)) throw new Cannot(`${t}.${key} has no option ${JSON.stringify(value)} on the panel`);
      setCfg(t, key, value);
      p.say(`set ${s.label.toLowerCase()} to ${JSON.stringify(value)}`);
    },
    act(t, id) {          // press a button on a block's panel
      p.open(t);
      const all = panelActions(t), a = all.find((x) => x.id.split(':')[0] === id && !x.off) || all.find((x) => x.id.split(':')[0] === id);
      if (!a) throw new Cannot(`the ${BL[t].name} panel has no "${id}" button here (Lab.actions offers ${JSON.stringify(Lab.actions(S, D, t).map((x) => x.id))}; is it unlocked?)`);
      if (a.off) throw new Cannot(`the "${a.label}" button is greyed out`);
      act(t, a);
      p.say(`press ${SC.actions[wordsKey(t, a)]?.[0] || a.label}`);
    },
  };
  return p;
}

const MOVES = {
  async wait() {},        // a task that only takes patience: nothing to press
  async run(p) { p.run(); },
  async open(p, task, o) { p.open(o.block); },
  async add(p, task, o) { p.add(o.block); },
  async choose(p, task, o) {
    if (o.value === undefined) throw new Cannot(`set.${o.key} on ${o.block} needs a value: add PLAYS.${mission.id}[${mission.tasks.indexOf(task)}] = { move: 'choose', value: ... }`);
    p.choose(o.block, o.key, o.value);
  },
  async act(p, task, o) { p.act(o.block, o.id); },
  // Press + one server (or other stepper) at a time, wait for it to come up, and give
  // the numbers time to settle before pressing again.
  async raise(p, task, o) {
    const t = o.block, key = o.key;
    for (;;) {
      const s = openSetting(t, key);
      if (!s) throw new Cannot(`the setting ${t}.${key} is not open on the panel`);
      const n = S.cfg[t][key];
      if (n >= s.max) return;
      p.choose(t, key, n + 1);
      if (t === 'app' && key === 'n') {
        const since = Date.now();
        const up = await p.until(() => D.appState[n] === 'up', o.startup || 90);
        p.say(up ? `app server ${n + 1} is up after ${secs(since)}` : `app server ${n + 1} is still ${D.appState[n]} after ${secs(since)}`);
      }
      await p.sleep(o.settle || 20);
    }
  },
  // The visitors slider, raised a step at a time; after each step, wait until the
  // visitors really run at the new rate, then a few seconds more.
  async rate(p, task, o) {
    const top = Lab.K.max, step = o.step || Math.max(RATE.step, Math.round((0.1 * Lab.K.one) / RATE.step) * RATE.step);
    for (;;) {
      const now = S.cfg.client.reads, to = o.to ? Math.min(top, o.to(Lab.K)) : top;
      if (now >= to) return;
      const next = Math.min(to, Math.round((now + step) / RATE.step) * RATE.step);
      setCfg('client', 'reads', next);
      p.say(`slide the visitors to ${num(next)} a second`);
      const since = Date.now();
      if (!(await p.until(() => M.on && M.reads === next, 40))) p.say(`the visitors are not running at ${num(next)} yet after ${secs(since)}`);
      await p.sleep(o.dwell || 5);
    }
  },
};

// The move for a task: its PLAYS entry if it has one, else worked out from target and ctl.
function moveFor(m, i) {
  const task = m.tasks[i], o = Object.assign({}, (PLAYS[m.id] || {})[i]);
  const target = task.target || '', ctl = task.ctl || '';
  const block = target.startsWith('tray:') ? target.slice(5) : target;
  o.block = o.block || block;
  if (!o.move) {
    if (!target) o.move = 'wait';
    else if (target === 'run') o.move = 'run';
    else if (target === 'rate') o.move = 'rate';
    else if (target.startsWith('tray:')) o.move = 'add';
    else if (BL[target] && !ctl) o.move = 'open';
    else if (BL[target] && ctl.startsWith('set.')) {
      o.key = o.key || ctl.slice(4);
      const s = BL[target].settings.find((x) => x.key === o.key);
      o.move = s && s.type === 'stepper' ? 'raise' : 'choose';
    } else if (BL[target] && ctl.startsWith('act.')) { o.move = 'act'; o.id = o.id || ctl.slice(4); }
  }
  if (typeof o.move === 'function') return { fn: o.move, o };
  if (!MOVES[o.move]) {
    const what = o.move ? `no move called "${o.move}"` : `no way to play target "${target}"${ctl ? ` with ctl "${ctl}"` : ''}`;
    return { error: `${what}. Add PLAYS.${m.id}[${i}] = { move: ... } in lab/check/play.mjs` };
  }
  return { fn: MOVES[o.move], o };
}

// --- Saying what happened ----------------------------------------------------------------------
const say = (s) => console.log(s);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const num = (v) => (v == null ? '–' : Math.round(v).toLocaleString('en-US'));
const plain = (html) => String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
function numbers() {      // the gauges' own values and formats, from course.js
  const x = ctx(), show = (g) => { const v = G[g].value(x); return v == null ? '–' : G[g].show(v); };
  const n = S.cfg.app.n, sts = D.appState.slice(0, n), count = (s) => sts.filter((x) => x === s).length;
  const other = ['crashed', 'starting', 'off'].filter(count).map((s) => `${count(s)} ${s}`).join(', ');
  // The mission's own gauges too, when they are not among the usual four.
  const own = (mission.gauges || []).filter((g) => !['answered', 'speed', 'busy', 'errors'].includes(g)).map((g) => ` · ${G[g].label.toLowerCase()} ${show(g)}`).join('');
  return `visitors ${num(M.reads)}/s · answered ${show('answered')} · p99 ${show('speed')} · busy ${show('busy')} · errors ${show('errors')}/s · servers up ${count('up')} of ${n}${other ? ` (${other})` : ''}${own}`;
}

// --- Playing ---------------------------------------------------------------------------------
async function playTask(m, i) {
  const task = m.tasks[i], since = Date.now();
  const { fn, o, error } = moveFor(m, i);
  say(`  ${i + 1}. ${plain(T(task.text))}`);
  if (error) { say(`     FAIL: ${error}`); return false; }
  const timeout = o.timeout || TIMEOUT, live = { over: false };
  let broke = null;
  const move = Promise.resolve().then(() => fn(player(task, o, live), task, o)).catch((e) => {
    if (e instanceof Stop) return;
    broke = e instanceof Cannot ? e.message : e.stack;
  });
  while (!got[i] && !broke && Date.now() - since < timeout * 1000) await wait(100);
  live.over = true;
  await move;
  if (got[i]) {
    const at = got[i].t - since;   // below zero: it ticked before its move, while an earlier task finished
    say(`     ${at < 0 ? 'ticked before any move' : `ticked in ${(at / 1000).toFixed(1)} s`} · ${got[i].nums}`);
    return true;
  }
  say(broke ? `     FAIL: can't play it: ${broke}` : `     FAIL: did not tick in ${timeout} s`);
  say(`     last numbers: ${numbers()}`);
  return false;
}

async function playMission(m) {
  const k = MS.indexOf(m) + 1, since = Date.now();
  say(`\nMission ${k}: ${plain(m.title)} (${m.id})`);
  enter(m);
  got = [];
  say(`  starts with ${Object.keys(S.nodes).filter((t) => t !== 'client').map((t) => (t === 'app' ? `${S.cfg.app.n} app server${S.cfg.app.n > 1 ? 's' : ''}` : BL[t].name.toLowerCase())).join(', ')}; ${num(S.cfg.client.reads)} visitors a second, ${S.run ? 'sending' : 'paused'}`);
  const loop = setInterval(tick, DT * 1000);
  let ok = true;
  try {
    // Like a learner reading the intro, wait for the board to show the mission's start
    // before the first move, so each task is played against the design it was written for.
    const since = Date.now(), ready = await until(startRunning, 120);
    if (ready) say(`  the lab runs the start design after ${secs(since)}`);
    else {
      // Playing on would test whatever design is running instead, and could pass by luck.
      say(`  FAIL: the lab still does not run this mission's start design after ${secs(since)}. Is the lab open in a browser tab? A tab sends its own design. The conductor's log (docker logs lab-conductor) says what it did.`);
      ok = false;
    }
    if (ok && S.run && !(await until(() => M.on && M.p99 != null, 30))) say('  ! no replies yet after 30 s; playing anyway');
    if (ok) await wait(READ * 1000);
    for (let i = 0; i < m.tasks.length && ok; i++) ok = await playTask(m, i);
  } finally {
    clearInterval(loop);
  }
  if (ok && m.done && m.done.yours) say(`  What you measured: ${plain(T(m.done.yours))}`);
  say(`  ${ok ? 'PASS' : 'FAIL'} in ${secs(since)}`);
  return ok;
}

const until = async (cond, sec) => { const end = Date.now() + sec * 1000; while (Date.now() < end) { if (cond()) return true; await wait(200); } return false; };
function startRunning() { // the conductor runs what the board shows, with every server up
  const st = Lab.live.state, n = S.cfg.app.n;
  if (!st || !st.ready || st.busy) return false;
  const blocks = Lab.REAL.filter((t) => S.nodes[t]).sort().join();
  if ([...st.design.blocks].sort().join() !== blocks || st.design.servers !== n || st.design.on !== !!S.run) return false;
  if (!st.servers.slice(0, n).every((s) => s.state === 'up')) return false;
  if (has('lb') ? st.lb.state !== 'up' || st.door !== 'lb:80' : st.door !== 'app-1:8000') return false;
  return S.run ? st.visitors.on && st.visitors.rate === S.cfg.client.reads : !st.visitors.on;
}

// Pause the visitors, the way the page's Pause button does, and check the lab agrees.
let paused = false;
async function pause() {
  if (paused || !S) return;           // no mission started: this script changed nothing
  paused = true;
  if (S.run) { S.run = false; Lab.settle(S, D); }
  await wait(400);                      // live.js waits 300 ms before it sends a change
  await Promise.allSettled([...pending]);
  for (let tries = 0; tries < 40; tries++) {
    try {
      const st = await (await fetch(new URL('/api/state', LAB_URL))).json();
      if (!st.visitors.on && !st.design.on) { say('Lab paused: no visitors running.'); return; }
    } catch (e) { break; }
    await wait(500);
  }
  say('! Could not confirm the lab is paused. Press Pause on the page, or check GET /api/state.');
}

async function main() {
  const ids = process.argv.slice(2);
  const unknown = ids.filter((id) => !MS.some((m) => m.id === id));
  if (unknown.length) {
    say(`No mission called ${unknown.join(', ')}. Missions: ${MS.map((m) => m.id).join(', ')}`);
    return 2;
  }
  const chosen = ids.length ? ids.map((id) => MS.find((m) => m.id === id)) : MS;

  // live.js polls the conductor on its own; wait for it to say the lab is ready.
  const since = Date.now();
  while (!(Lab.live.state && Lab.live.state.ready && Lab.K.one)) {
    if (Date.now() - since > 15000) {
      say(Lab.live.state ? `The lab at ${LAB_URL} is not ready yet. Open it in a browser to see the setup steps.` : `Can't reach the lab at ${LAB_URL}. Is it running (./start)?`);
      return 2;
    }
    await wait(200);
  }
  say(`Lab at ${LAB_URL}: one server handles ${num(Lab.K.one)} visitors a second, this computer can send ${num(Lab.K.max)}, ${Lab.K.cpus} cores, ${Lab.K.serverCpus} core${Lab.K.serverCpus === 1 ? '' : 's'} per server.`);
  say(`Playing ${chosen.map((m) => m.id).join(', ')}.`);

  const results = [];
  for (const m of chosen) results.push([m, await playMission(m)]);

  say('\nSummary');
  for (const [m, ok] of results) say(`  ${ok ? 'PASS' : 'FAIL'}  ${m.id.padEnd(8)} ${plain(m.title)}`);
  return results.every(([, ok]) => ok) ? 0 : 1;
}

process.on('SIGINT', async () => {
  say('\nStopped. Pausing the lab...');
  await pause();
  process.exit(130);
});
let code = 1;
try { code = await main(); } catch (e) { say(e.stack); }
await pause();
process.exit(code);
