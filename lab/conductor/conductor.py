#!/usr/bin/env python3
"""The conductor: builds the design on the board out of real containers, and measures them.

The design lab's page talks only to this server. When you add a block, the
conductor starts its container; when you crash a server, it kills one; and every
second it reports what the visitors saw and how busy each part was. Nothing on
the page is made up: every number comes from the running system.

It runs in its own container (lab/conductor/Dockerfile), started by ./start. It
drives Docker through the Docker socket, so it can do anything Docker can on your
computer. That's why it is careful:

- It listens on 127.0.0.1 only (compose.yaml publishes it there).
- It runs a fixed list of commands. Nothing from a request reaches a shell, and a
  design is checked against the blocks this problem has before anything runs.
- A page on another site can't use it: every POST needs the X-Lab header, which a
  cross-site page can't add, and the Host header must be ours, which stops DNS
  rebinding (a hostile name that points at 127.0.0.1).

Python standard library only.
"""
import http.client
import importlib.util
import json
import math
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(os.environ["LAB_ROOT"])  # the repo, at the same path as on your computer
PORT = int(os.environ.get("LAB_PORT", "4400"))
PROBLEM = os.environ.get("LAB_PROBLEM", "url-shortener")
PROBLEM_DIR = ROOT / "problems" / PROBLEM
COMPOSE_FILE = PROBLEM_DIR / "lab.compose.yaml"
PROJECT = f"lab-{PROBLEM}"
RUNTIME = ROOT / "lab" / "runtime"
WEB = ROOT / "lab" / "web"
DOOR_LOG = RUNTIME / "door.log"
DOOR_TARGET = RUNTIME / "door-target.conf"
MACHINE_FILE = RUNTIME / "machine.json"
BOARD_FILE = RUNTIME / "board.json"     # the board as it stands, for a conductor that restarts
LEADER_FILE = RUNTIME / "db" / "primary"   # the leader record: which database is in charge
SOCKET = "/var/run/docker.sock"

SERVERS = 6          # app-1 to app-6 in lab.compose.yaml
LINKS = 100_000      # links in the database for the visitors to click


def load_blocks():
    """The problem's own blocks (lab.blocks.py in its folder): their containers, the
    app switches they set, and how they are measured."""
    sys.dont_write_bytecode = True   # no __pycache__ in the repo
    spec = importlib.util.spec_from_file_location("lab_blocks", PROBLEM_DIR / "lab.blocks.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EXTRA = load_blocks()
# The blocks a design may name. A group is not one of them: it is a choice on the board
# (GROUPS in lab.blocks.py), and the conductor puts it there itself.
BLOCKS = {"client", "lb", "app", "db"} | set(EXTRA.BLOCKS) - {g["block"] for g in EXTRA.GROUPS.values()}
NEEDED = {"client", "app", "db"}                             # a design without these can't run
IMAGES = {"db": "postgres:17", "lb": "nginx:1.30-alpine", "door": "nginx:1.30-alpine",
          "visitors": "grafana/k6:1.4.2", "app-1": "lab-url-shortener/app",
          **{b["services"][0]: b["image"] for b in EXTRA.BLOCKS.values() if b["image"]},
          **{s["service"]: s["image"] for s in EXTRA.SENDERS.values()}}
# The images the lab builds itself. The others are downloaded.
BUILT = {"app-1"} | {b["services"][0] for b in EXTRA.BLOCKS.values() if b.get("built")}
# The database's copy, which can take its place, and the block that puts it there.
COPY = EXTRA.BLOCKS[EXTRA.STANDBY]["services"][0]


def log(message):
    print(time.strftime("%H:%M:%S"), message, flush=True)


# --- Docker -----------------------------------------------------------------------------

class Docker:
    """The Docker Engine API over its Unix socket, for reading state cheaply."""

    def _connect(self, timeout):
        conn = http.client.HTTPConnection("docker", timeout=timeout)
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(SOCKET)
        conn.sock = sock
        return conn

    def get(self, path, timeout=10):
        conn = self._connect(timeout)
        try:
            conn.request("GET", path)
            response = conn.getresponse()
            body = response.read()
            return response.status, (json.loads(body) if body else None)
        finally:
            conn.close()

    def stream(self, path, timeout=30):
        """Yields one JSON object per line, until the stream ends."""
        conn = self._connect(timeout)
        try:
            conn.request("GET", path)
            response = conn.getresponse()
            if response.status != 200:
                response.read()
                return
            while True:
                line = response.readline()
                if not line:
                    return
                yield json.loads(line)
        finally:
            conn.close()


DOCKER = Docker()


def run(*command, env=None, timeout=600, stdin=None):
    """Runs one command from the fixed list; returns (ok, output)."""
    try:
        done = subprocess.run(command, cwd=PROBLEM_DIR, capture_output=True, text=True, timeout=timeout,
                              env={**os.environ, **(env or {})}, input=stdin)
    except subprocess.TimeoutExpired:
        return False, f"timed out after {timeout} s"
    return done.returncode == 0, (done.stdout + done.stderr).strip()


def leader():
    """The database in charge, by its name in lab.compose.yaml: "db", or its copy after
    a watchdog put the copy in charge. The leader record says which. A record with
    anything else in it, or none at all, means db."""
    try:
        return COPY if LEADER_FILE.read_text().strip() == COPY else "db"
    except OSError:
        return "db"


def psql(query, timeout=60, db="shortener", node=None):
    """Asks a database one question. node: its container; the one in charge when not given."""
    ok, out = run("docker", "exec", "-i", node or f"lab-{leader()}", "psql", "-U", "app", "-d", db, "-At", "-q",
                  "-c", query, timeout=timeout)
    return out if ok else None


# --- What is running --------------------------------------------------------------------

class Containers:
    """The lab's containers, read from Docker every second."""

    def __init__(self):
        self.lock = threading.Lock()
        self.by_name = {}
        self.primary = f"lab-{leader()}"   # the container of the database in charge

    def refresh(self):
        """Asks Docker now. The lab does this before it changes anything: a list that is
        a second old still shows a server that was stopped a moment ago as running."""
        self.primary = f"lab-{leader()}"
        filters = urllib.parse.quote(json.dumps({"label": [f"com.docker.compose.project={PROJECT}"]}))
        try:
            status, items = DOCKER.get(f"/containers/json?all=1&filters={filters}", timeout=5)
            found = {}
            for c in items or []:
                name = c["Names"][0].lstrip("/")
                text = c.get("Status", "")
                health = "starting" if "health: starting" in text else "unhealthy" if "unhealthy" in text \
                    else "healthy" if "healthy" in text else None
                found[name] = {"state": c["State"], "health": health, "image": c["Image"], "status": text}
            with self.lock:
                self.by_name = found
        except Exception as e:  # Docker restarting, for example
            log(f"could not read the containers: {e}")

    def poll_forever(self):
        while True:
            self.refresh()
            time.sleep(1)

    def get(self, name):
        with self.lock:
            return dict(self.by_name.get(name) or {"state": "missing", "health": None})

    def running(self, name):
        return self.get(name)["state"] == "running"

    def all(self):
        with self.lock:
            return {k: dict(v) for k, v in self.by_name.items()}


class Cpu:
    """How much CPU each container uses, from Docker's stats stream (one sample a second)."""

    def __init__(self, names):
        self.lock = threading.Lock()
        self.cores = {}   # name -> recent samples of cores in use
        for name in names:
            threading.Thread(target=self.follow, args=(name,), daemon=True).start()

    def follow(self, name):
        while True:
            try:
                for s in DOCKER.stream(f"/containers/{name}/stats?stream=true", timeout=10):
                    cpu, pre = s.get("cpu_stats") or {}, s.get("precpu_stats") or {}
                    used = cpu.get("cpu_usage", {}).get("total_usage", 0) - pre.get("cpu_usage", {}).get("total_usage", 0)
                    system = cpu.get("system_cpu_usage", 0) - pre.get("system_cpu_usage", 0)
                    online = cpu.get("online_cpus") or len(cpu.get("cpu_usage", {}).get("percpu_usage") or []) or 1
                    if system > 0 and pre.get("system_cpu_usage"):
                        with self.lock:
                            q = self.cores.setdefault(name, deque(maxlen=10))
                            q.append((time.time(), max(0.0, used / system * online)))
            except Exception:
                pass
            with self.lock:
                self.cores.pop(name, None)
            time.sleep(1)

    def now(self, name, seconds=3):
        """Average cores in use over the last few seconds; None when not running."""
        with self.lock:
            q = list(self.cores.get(name) or [])
        recent = [c for t, c in q if t > time.time() - seconds - 0.5]
        return sum(recent) / len(recent) if recent else None


class Traffic:
    """What the visitors saw, read from the front door's log: one line per request.
    The log also says who sent each request, so what another sender gets (a spammer,
    say) is counted apart and never mixed into the visitors' numbers."""

    def __init__(self):
        self.lock = threading.Lock()
        self.recent = deque()   # (ended at, is a read, ok, seconds taken), the last 12 seconds
        self.others = deque()   # (ended at, who, status): requests that are not the visitors', the last 12 seconds
        self.saved = {}         # who -> how many of its requests were saved (answered 201) since the conductor started
        self.since = time.time()

    def follow_forever(self):
        position = 0
        while True:
            try:
                if not DOOR_LOG.exists():
                    time.sleep(1)
                    continue
                size = DOOR_LOG.stat().st_size
                if size < position:   # someone emptied it
                    position = 0
                with open(DOOR_LOG, "rb") as f:
                    f.seek(position)
                    data = f.read()
                cut = data.rfind(b"\n") + 1
                position += cut
                # Keep the file small: nginx appends, so emptying it is safe. Only once every
                # line in it was read, or the requests in the unread part would never be counted.
                # (A line nginx writes in the instant between the check and the emptying is
                # lost. nginx writes once a second, so that is rare, and at most one batch.)
                if position > 64 * 1024 * 1024 and DOOR_LOG.stat().st_size == position:
                    os.truncate(DOOR_LOG, 0)
                    position = 0
                rows, others, saved = [], [], {}
                for line in data[:cut].split(b"\n"):
                    p = line.split()
                    if len(p) not in (4, 5):   # four: a line from before the door said who
                        continue
                    status = int(p[1])
                    if len(p) == 5 and p[4] != b"visitor":
                        who, ended = p[4].decode(), float(p[0])
                        others.append((ended, who, status))
                        # A conductor that restarts reads the whole log again: count only what is new.
                        if status == 201 and ended >= self.since:
                            saved[who] = saved.get(who, 0) + 1
                        continue
                    read = p[3] == b"GET"
                    ok = (200 <= status < 400) or status == 404
                    rows.append((float(p[0]), read, ok, float(p[2])))
                cutoff = time.time() - 12
                with self.lock:
                    self.recent.extend(rows)
                    self.others.extend(others)
                    for who, n in saved.items():
                        self.saved[who] = self.saved.get(who, 0) + n
                    for q in (self.recent, self.others):
                        while q and q[0][0] < cutoff:
                            q.popleft()
            except Exception as e:
                log(f"could not read the front door's log: {e}")
            time.sleep(0.25)

    def now(self, seconds=3.0, lag=1.5):
        """The last few seconds, ending a moment ago: nginx writes its log once a second."""
        end = time.time() - lag
        start = end - seconds
        with self.lock:
            rows = [r for r in self.recent if start <= r[0] < end]
        reads = [r for r in rows if r[1]]
        writes = [r for r in rows if not r[1]]
        times = sorted(r[3] for r in reads)

        def pct(q):
            return round(times[min(len(times) - 1, int(len(times) * q))] * 1000, 1) if times else None

        per = 1 / seconds
        return {
            "reads": len(reads) * per, "readOk": sum(1 for r in reads if r[2]) * per,
            "readErr": sum(1 for r in reads if not r[2]) * per,
            "writes": len(writes) * per, "writeOk": sum(1 for r in writes if r[2]) * per,
            "writeErr": sum(1 for r in writes if not r[2]) * per,
            "p99": pct(0.99), "p50": pct(0.5),
        }

    def total(self, who):
        """How many of a sender's requests were saved since the conductor started."""
        with self.lock:
            return self.saved.get(who, 0)

    def sender(self, who, seconds=3.0, lag=1.5):
        """What a sender that is not the visitors got, a second, over the same few seconds:
        seen (answered at all), saved (201), refused (429: told to slow down), failed."""
        end = time.time() - lag
        start = end - seconds
        with self.lock:
            codes = [r[2] for r in self.others if r[1] == who and start <= r[0] < end]
        saved, refused = codes.count(201), codes.count(429)
        per = 1 / seconds
        return {"seen": len(codes) * per, "saved": saved * per, "refused": refused * per,
                "failed": (len(codes) - saved - refused) * per}


class Database:
    """Lookups and saves a second, from Postgres's own counter of finished transactions.
    Also what the database is right now: in charge, or a standby that follows its copy
    (after a watchdog put the copy in charge, and the database was started again)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.samples = deque(maxlen=6)
        self.standby = None      # True while it is a standby; None while it does not say
        self.following = None    # True while changes arrive from the one in charge

    def poll_forever(self, containers):
        while True:
            parts = []
            if containers.running("lab-db"):
                # Asked through the "postgres" database, so that asking does not add to the
                # count for "shortener", the one the app uses.
                out = psql("SELECT xact_commit + xact_rollback, pg_is_in_recovery(), "
                           "coalesce((SELECT status FROM pg_stat_wal_receiver), 'alone') "
                           "FROM pg_stat_database WHERE datname = 'shortener'",
                           timeout=5, db="postgres", node="lab-db")
                parts = (out or "").strip().split("|")
            with self.lock:
                if len(parts) == 3 and parts[0].isdigit():
                    self.samples.append((time.time(), int(parts[0])))
                    self.standby, self.following = parts[1] == "t", parts[2] == "streaming"
                else:
                    self.standby = self.following = None
                    if not containers.running("lab-db"):
                        self.samples.clear()
            time.sleep(1)

    def role(self):
        with self.lock:
            return {"standby": self.standby, "following": self.following}

    def promoted(self):
        """The lab has just put the database in charge. Said here at once: the next time this
        asks is up to a second away, and until then the page would see a standby."""
        with self.lock:
            self.standby, self.following = False, False

    def per_second(self, ours=0.0):
        """ours: how many transactions a second a block's own measurement adds. They are
        left out, and so is the database's health check, which Postgres counts as one a
        second (pg_isready in lab.compose.yaml). The number is about the app's work."""
        with self.lock:
            s = list(self.samples)
        if len(s) < 2:
            return None
        (t0, a), (t1, b) = s[max(0, len(s) - 4)], s[-1]
        return max(0.0, (b - a) / (t1 - t0) - 1 - ours) if t1 > t0 else None


# --- The lab ----------------------------------------------------------------------------

class Lab:
    def __init__(self):
        self.containers = Containers()
        self.traffic = Traffic()
        self.database = Database()
        self.probes = EXTRA.probes()   # block -> its own measurement
        self.cpu = Cpu([f"lab-app-{i}" for i in range(1, SERVERS + 1)] + ["lab-lb", "lab-db", "lab-door", "lab-visitors"]
                       + [f"lab-{svc}" for b in EXTRA.BLOCKS.values() for svc in b["services"]]
                       + [f"lab-{s['service']}" for s in EXTRA.SENDERS.values()])
        self.machine = {"cpus": os.cpu_count() or 2}
        self.lock = threading.Lock()
        self.changed = threading.Condition(self.lock)
        self.want = {"blocks": ["client", "app", "db"], "servers": 1, "on": False, "rate": 100}
        self.actions = deque()
        self.crashed = set()        # servers you crashed, kept down until you start them again
        # Blocks you switched off: still on the board, kept down until you switch them on.
        self.off = set()
        # Single containers you switched off, of a block that has several (one shard of three).
        self.down = set()
        self.resets = 0             # goes up at every fresh start, so a step that was under way can tell
        self.acting = False         # an action of yours is being carried out right now
        self.env = dict(EXTRA.APP_ENV)   # the switches app servers are started with, from the board
        self.env_live = None        # the switches every running app server has; None while unknown
        self.rolling = None         # the app server restarting right now to pick up new switches
        self.rate_running = None    # the rate the visitors container was started with
        self.sending = {}           # choice -> the rate its sender's container was started with
        self.spent = set()          # senders the lab stopped: enough of their requests were saved
        # What a sender has saved that is still in the database: what was there when the
        # conductor started (kept), plus what the front door counted since (its count now,
        # less its count at that moment or at the last clear-out: saved_base).
        self.kept = {}
        self.saved_base = {}
        # Fresh starts asked for, and the last one whose clear-out of old links succeeded.
        # A request stays open until the DELETE has really run.
        self.fresh_asked = 0
        self.fresh_done = 0
        self.counted = False        # count_saved has asked the database (it may be down when the conductor starts)
        self.led = leader()         # the database in charge when the lab last looked (guard_forever)
        self.target = None          # where the front door sends visitors
        self.busy = None            # what the lab is doing right now, in words
        self.events = deque(maxlen=40)
        self.setup = [
            {"id": "parts", "label": "Getting the parts ready", "state": "waiting", "detail": ""},
            {"id": "database", "label": "Starting the database", "state": "waiting", "detail": ""},
            {"id": "links", "label": f"Adding {LINKS:,} links for visitors to click", "state": "waiting", "detail": ""},
            {"id": "measure", "label": "Measuring one server on your computer", "state": "waiting", "detail": ""},
        ]
        self.ready = False
        self.failed = None

    # -- words for the page --------------------------------------------------------------

    def event(self, text, command=""):
        if self.events and self.events[0]["text"] == text:
            self.events[0]["t"] = time.time()   # the same thing again (a retry): one line, with the latest time
        else:
            self.events.appendleft({"t": time.time(), "text": text, "command": command})
        log(text + (f"  ({command})" if command else ""))

    def keep(self):
        """Writes the board down, so a conductor that restarts can carry on where it was.
        Call it with the lock held."""
        board = {"want": {k: self.want.get(k) for k in ("blocks", "servers", "rate", "on", "cfg")},
                 "crashed": sorted(self.crashed), "off": sorted(self.off), "down": sorted(self.down)}
        try:
            tmp = BOARD_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(board))
            tmp.replace(BOARD_FILE)
        except OSError as e:
            log(f"could not write the board down: {e}")

    def recall(self):
        """When only the conductor restarted (after an update, say) and the lab's containers
        kept running, carry on with the board as it was: the design, the servers you crashed
        and the blocks you switched off. After ./stop, or after your computer restarts,
        nothing is running, and the lab starts small with no visitors, as on a first start."""
        try:
            # The database or the front door: you may have crashed the database yourself.
            for name in ("lab-db", "lab-door"):
                status, info = DOCKER.get(f"/containers/{name}/json", timeout=5)
                if status == 200 and info["State"]["Running"]:
                    break
            else:
                return
            saved = json.loads(BOARD_FILE.read_text())
            want = saved["want"]
            blocks, servers, rate, on = (want[k] for k in ("blocks", "servers", "rate", "on"))
            if not (isinstance(blocks, list) and NEEDED <= set(blocks) <= BLOCKS
                    and type(servers) is int and 1 <= servers <= SERVERS
                    and type(rate) is int and rate >= 1 and type(on) is bool):
                raise ValueError("not a board this lab can run")
            cfg = EXTRA.read_cfg(want.get("cfg"))
            crashed = {i for i in saved["crashed"] if type(i) is int and 1 <= i <= servers}
            board = EXTRA.board(blocks, cfg)
            # Only what the page's own buttons can leave behind: a block that can be switched
            # off as a whole, or the one container that "Switch it off" stops (see do).
            off = {b for b in saved["off"] if b == "db" or (b in EXTRA.BLOCKS and b in board
                                                            and (b, "stop") in EXTRA.ACTIONS and not EXTRA.BLOCKS[b].get("one"))}
            down = {svc for svc in saved.get("down", [])
                    if any(b.get("one") and svc == b["services"][-1] and (name, "stop") in EXTRA.ACTIONS
                           for name, b in EXTRA.BLOCKS.items() if name in board)}
            running = None
            status, v = DOCKER.get("/containers/lab-visitors/json", timeout=5)
            if status == 200 and v["State"]["Running"]:
                # The visitors kept arriving. Knowing their rate, the lab leaves them alone.
                env = dict(e.split("=", 1) for e in v["Config"]["Env"] if "=" in e)
                running = int(env["RATE"]) if env.get("RATE", "").isdigit() else None
        except FileNotFoundError:
            return   # no board was written down yet
        except (OSError, ValueError, KeyError, TypeError) as e:
            log(f"could not read the board back, so starting small: {e}")
            return
        with self.lock:
            self.want = {"blocks": sorted(blocks), "servers": servers, "rate": rate, "on": on, "cfg": cfg}
            self.crashed, self.off, self.down, self.rate_running = crashed, off, down, running
            # The app servers already run with the board's switches. Starting from the usual
            # ones instead would restart every server twice: once to those, and once back.
            self.env = EXTRA.app_env(EXTRA.running(blocks, cfg), cfg)
        self.event("The lab restarted and carries on with the board as it was")

    def in_db(self, key):
        """How many of a sender's requests were saved and are still in the database."""
        service = EXTRA.SENDERS[key]["service"]
        return self.kept.get(key, 0) + self.traffic.total(service) - self.saved_base.get(key, 0)

    def count_saved(self):
        """Asks the database what each sender had already saved, once, as the conductor
        starts: its own count begins at zero, and the links of an earlier run are still there."""
        ok = True
        for key, s in EXTRA.SENDERS.items():
            if not s.get("saved"):
                continue
            base = self.traffic.total(s["service"])
            out = psql(s["saved"], timeout=120)
            if out and out.strip().isdigit():
                self.kept[key], self.saved_base[key] = int(out.strip()), base
            else:
                ok = False
        self.counted = ok

    def compose(self, *args, timeout=600, rate=None, more=None):
        env = {**self.env, "SERVER_CPU_QUOTA": str(self.machine.get("quota", 10000)),
               "RATE": str(rate if rate is not None else (self.rate_running or 100)), **(more or {})}
        return run("docker", "compose", "-f", str(COMPOSE_FILE), *args, env=env, timeout=timeout)

    def step(self, sid, state, detail=""):
        for s in self.setup:
            if s["id"] == sid:
                s["state"], s["detail"] = state, detail

    # -- getting ready -------------------------------------------------------------------

    def prepare(self):
        """Runs once at start: images, database, links, and how big one server is."""
        try:
            self.size_servers()
            self.step("parts", "doing")
            missing = [svc for svc, image in IMAGES.items() if DOCKER.get(f"/images/{image}/json")[0] != 200]
            pulls = [svc for svc in missing if svc not in BUILT]
            if pulls:
                self.step("parts", "doing", "Downloading the database, the cache, nginx and k6 (first time only)")
                ok, out = self.compose("pull", "--quiet", *pulls, timeout=1800)
                if not ok:
                    raise RuntimeError("Docker could not download a part. Check your internet connection, "
                                       "then press Try again.\n\n" + out[-600:])
            if "app-1" in missing:
                self.step("parts", "doing", "Building the app server (first time only: a few minutes)")
                ok, out = self.compose("build", "app-1", timeout=1800)
                if not ok:
                    raise RuntimeError("The app server would not build.\n\n" + out[-800:])
            small = [svc for svc in missing if svc in BUILT and svc != "app-1"]
            if small:
                # From images the steps above have fetched, plus Docker's own command-line tool.
                self.step("parts", "doing", "Building the lab's small helpers (first time only)")
                ok, out = self.compose("build", *small, timeout=900)
                if not ok:
                    raise RuntimeError("A part of the lab would not build. Check your internet connection, "
                                       "then press Try again.\n\n" + out[-800:])
            self.step("parts", "done")

            # A database you crashed before the conductor restarted stays down: starting it
            # here would quietly undo what you did. That works when nothing below needs it:
            # the links were read on an earlier start, and so was this computer's measurement.
            # Otherwise the lab can't get ready without it, and it starts.
            self.containers.refresh()
            # The copy is named in charge and is not running: after ./stop, or after your
            # computer restarted. The lab starts small, with the database in charge.
            if leader() != "db" and not self.containers.running(f"lab-{COPY}") and not self.go_home():
                raise RuntimeError("The lab could not put the database back in charge. ./stop and then ./start "
                                   "starts it fresh.")
            crashed = "db" in self.off and not self.containers.running("lab-db") \
                and (RUNTIME / "codes.json").exists() and self.measured() is not None
            if "db" in self.off and not crashed:
                with self.lock:
                    self.off.discard("db")
                    self.keep()
            self.step("database", "doing")
            if not crashed:
                ok, out = self.compose("up", "-d", "--wait", "db", timeout=180)
                if not ok or not self.crown():
                    raise RuntimeError("The database would not start.\n\n" + out[-600:])
            self.refresh_parts()
            self.step("database", "done", "You crashed it. It stays down until you start it again." if crashed else "")

            self.step("links", "doing")
            if not crashed:
                have = int((psql("SELECT count(*) FROM urls") or "0").strip() or 0)
                if have < LINKS:
                    ok, out = self.compose("run", "--rm", "--no-deps", "-T", "app-1", "bundle", "exec", "ruby",
                                           "bin/seed.rb", str(LINKS - have), timeout=600)
                    if not ok:
                        raise RuntimeError("Could not add the links.\n\n" + out[-600:])
                codes = psql(f"SELECT json_agg(code) FROM (SELECT code FROM urls ORDER BY id LIMIT {LINKS}) s")
                if not codes or not codes.startswith("["):
                    raise RuntimeError("Could not read the links back from the database.")
                (RUNTIME / "codes.json").write_text(codes)
                self.count_saved()   # with the database down, apply asks once it is back
            self.step("links", "done")

            self.step("measure", "doing")
            self.measure()
            self.step("measure", "done", f"One server handles about {self.machine['one']:,} visitors a second")
            with self.lock:
                # A board from before this measurement may ask for more than the computer can send.
                self.want["rate"] = min(self.want["rate"], self.machine["max"])
                for key in EXTRA.SENDERS:
                    if (self.want.get("cfg") or {}).get(key, 0) > self.machine["max"]:
                        self.want["cfg"][key] = self.machine["max"]
                self.ready = True
                self.changed.notify_all()
            self.event("The lab is ready")
        except Exception as e:
            for s in self.setup:
                if s["state"] == "doing":
                    s["state"] = "failed"
            self.failed = str(e)
            log(f"setup failed: {e}")

    def refresh_parts(self):
        """After the lab is updated, containers that kept running were made from the old
        lab.compose.yaml: an old front door, for example, has its config in another
        place, and can no longer be told where to send visitors. `up` leaves a container
        alone when nothing about it changed, and replaces it when something did."""
        self.containers.refresh()
        names = ["door", "lb"] + [f"app-{i}" for i in range(1, SERVERS + 1)] \
            + [svc for b in EXTRA.BLOCKS.values() for svc in b["services"]]
        running = [svc for svc in names if self.containers.running(f"lab-{svc}")]
        if running:
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", *running, timeout=300)
            if not ok:
                raise RuntimeError("Could not bring the lab's parts up to date. ./stop and then ./start "
                                   "starts them fresh.\n\n" + out[-600:])
        # The front door and the load balancer read their config files when they start, so
        # one that kept running still follows the old files. A reload drops no request.
        for name in ("lab-door", "lab-lb"):
            if self.containers.running(name):
                run("docker", "exec", name, "nginx", "-c", "/etc/nginx/lab/nginx.conf", "-s", "reload", timeout=20)

    def size_servers(self):
        """How big one app server is: a share of a core, so the missions fit your computer.
        Missions need up to four servers plus the visitors, the doors and the database."""
        cpus = self.machine["cpus"]
        share = max(0.25, min(1.0, math.floor(cpus * 0.17 * 4) / 4))
        self.machine.update(serverCpus=share, quota=int(share * 10000))

    def measured(self):
        """The measurement an earlier start wrote down, if it is of this computer and this
        app server. None when there is none: then the lab measures again."""
        image = (DOCKER.get(f"/images/{IMAGES['app-1']}/json")[1] or {}).get("Id")
        try:
            saved = json.loads(MACHINE_FILE.read_text())
            if saved.get("cpus") == self.machine["cpus"] and saved.get("image") == image and saved.get("one"):
                return saved
        except (OSError, ValueError):
            pass
        return None

    def measure(self):
        """Finds how many visitors one server can take on this computer, and how many visitors
        this computer can send in all: the visitors, the doors and the database use CPU too."""
        image = (DOCKER.get(f"/images/{IMAGES['app-1']}/json")[1] or {}).get("Id")
        saved = self.measured()
        if saved:
            self.machine.update(saved)
            return
        for svc in ("app-1", "door"):
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", svc, timeout=180)
            if not ok:
                raise RuntimeError(f"Could not start {svc} to measure it.\n\n" + out[-600:])
        self.point_door("server app-1:8000 resolve;")
        nice = lambda v, step: max(step, int(v // step * step))

        def sample():
            cores = {n: self.cpu.now(n, seconds=3) or 0 for n in ("lab-app-1", "lab-visitors", "lab-door", "lab-db")}
            return self.traffic.now(seconds=3), cores

        def visitors(rate, wait):
            ok, out = self.compose("up", "-d", "--no-deps", "--force-recreate", "visitors", rate=rate, timeout=120)
            if not ok:
                raise RuntimeError("Could not start the visitors.\n\n" + out[-600:])
            time.sleep(wait)
            return sample()

        def full(seen, rate):
            return seen["p99"] is None or seen["p99"] > 100 or seen["readOk"] < 0.92 * rate

        # Find the limit the way mission 2 does: more visitors, step by step, until
        # the slowest replies pass 100 ms or some visitors go unanswered.
        rest = lambda c: c["lab-visitors"] + c["lab-db"] + 2 * c["lab-door"]   # with a load balancer like the door
        low, cores_low = visitors(int(200 * self.machine["serverCpus"]), 9)
        if not low["readOk"] or not cores_low["lab-app-1"]:
            raise RuntimeError("The measurement got no answers from the app server.")
        rate = max(50, int(0.5 * self.machine["serverCpus"] / (cores_low["lab-app-1"] / low["readOk"])))
        best = None
        # Each step is 12% more visitors. The search ends by itself: past some rate the
        # server falls behind, or the visitors' own container does. Sixty steps is 900 times
        # the first rate, far past any computer, so running out of steps means something
        # is wrong, and the lab says so instead of settling for a number that is too low.
        for _ in range(60):
            seen, cores = visitors(rate, 8)   # k6 takes a few seconds to reach a new rate
            # One slow sample can be a hiccup: a pause of a second somewhere on your computer,
            # not the server running out of room. A server that is really full stays slow, so
            # look twice more before calling it the limit. (Stopping at the first slow sample
            # measured a server at half of what it could really do.)
            for _ in range(2):
                if not full(seen, rate):
                    break
                time.sleep(4)
                seen, cores = sample()
            self.step("measure", "doing", f"{rate:,} visitors a second: slowest replies {seen['p99'] or 0:.0f} ms")
            log(f"measure: {rate}/s answered {seen['readOk']:.0f}/s, p99 {seen['p99']} ms, "
                f"app {cores['lab-app-1']:.2f} cores")
            if full(seen, rate):
                break
            best = (rate, seen, cores)
            rate = int(rate * 1.12)
        else:
            self.compose("rm", "-sf", "visitors", timeout=60)
            raise RuntimeError(f"The measurement never found one server's limit: it still answered "
                               f"fast at {best[0]:,} visitors a second. Press Try again.")
        self.compose("rm", "-sf", "visitors", timeout=60)
        if not best:
            raise RuntimeError("One app server could not keep up with even a few visitors.")
        top, seen, cores = best
        one = nice(0.95 * top, 50)
        # What each extra visitor costs everything else, from the gentle run and the busiest one.
        per_app = cores["lab-app-1"] / seen["readOk"]
        per_rest = max((rest(cores) - rest(cores_low)) / max(1, seen["readOk"] - low["readOk"]),
                       0.5 * rest(cores) / seen["readOk"])
        fixed = max(0.0, rest(cores) - per_rest * seen["readOk"])
        most = nice(min((0.8 * self.machine["cpus"] - fixed) / (per_app + per_rest), 4.5 * one), 100)
        log(f"measure: limit {top}/s, per_app {per_app * 1000:.3f} per_rest {per_rest * 1000:.3f} fixed {fixed:.2f}")
        self.machine.update(one=one, max=max(most, 2 * one), image=image, measured=time.time())
        MACHINE_FILE.write_text(json.dumps(self.machine))
        self.event(f"Measured: one server handles about {one:,} visitors a second; "
                   f"your computer can send up to {self.machine['max']:,}")

    # -- building the design -------------------------------------------------------------

    def point_door(self, target):
        """Sends visitors to another block. True when the front door took the change."""
        if target == self.target and DOOR_TARGET.exists():
            return True
        DOOR_TARGET.write_text(target + "\n")
        if self.containers.running("lab-door") or self.compose("ps", "-q", "door")[1]:
            ok, out = run("docker", "exec", "lab-door", "nginx", "-c", "/etc/nginx/lab/nginx.conf", "-s", "reload",
                          timeout=20)
            if not ok:
                # Say so, and try again at the next change: visitors still go the old way.
                self.event(f"The front door could not switch to {target.split()[1]}: {out[-200:]}")
                return False
        self.target = target
        return True

    def work_forever(self):
        """Applies the latest design and your actions, one at a time, in order."""
        while True:
            with self.lock:
                while not self.ready or (not self.actions and self.want.get("_applied")):
                    self.changed.wait()
                action = self.actions.popleft() if self.actions else None
                want = dict(self.want)
                if action is None:
                    self.want["_applied"] = True
                self.acting = action is not None
            done = True
            try:
                self.containers.refresh()
                if action:
                    self.do(*action)
                else:
                    done = self.apply(want)
            except Exception as e:
                done = action is not None
                self.event(f"Something went wrong: {e}")
            finally:
                self.busy = None
                self.acting = False
            if not done:
                # A step failed, so the containers don't match the board yet. Try again in a
                # few seconds, or at once if the board changes first.
                with self.lock:
                    self.changed.wait(timeout=5)
                    self.want.pop("_applied", None)

    def apply(self, want):
        """Makes the running containers match the board. True when they do. False when a
        step failed: the lab's log says which, and the lab tries again."""
        board, n = EXTRA.board(want["blocks"], want.get("cfg")), want["servers"]
        # A block that rests (the click counter, with no queue) stays on the board, and
        # "switched off" stays as you left it, but nothing of it runs.
        blocks = EXTRA.running(want["blocks"], want.get("cfg"))
        done = True

        def sending(key):
            """How many requests a second a sender (a spammer) should send now. Senders are a
            choice on the board, and they pause with the visitors."""
            return (want.get("cfg") or {}).get(key, 0) if want["on"] and key not in self.spent else 0

        with self.lock:
            asked = self.fresh_asked
        fresh = asked != self.fresh_done
        # A sender the board no longer asks for stops first: the steps below can take a
        # while (a rolling restart, say), and it would keep sending all through them. On a
        # fresh start every sender stops, so that nothing it saves is cleared out with the
        # old links. One the new board asks for starts again at the end.
        for key, s in EXTRA.SENDERS.items():
            if (fresh or not sending(key)) and (self.containers.running(f"lab-{s['service']}") or self.sending.get(key)):
                self.compose("rm", "-sf", s["service"], timeout=60)
                self.sending.pop(key, None)
                self.event(f"Stopped {s['name']}", f"docker compose rm -sf {s['service']}")
        # A watchdog that is leaving, or a fresh start: the watchdog stops before the lab
        # looks at who is in charge. Left running, it could put the copy in charge a
        # moment after the lab looked, while the lab is taking the copy away.
        if (fresh or EXTRA.WATCHDOG not in blocks) and not self.stop_watchdog():
            return False
        # The copy is in charge, and can't stay there: a fresh start begins with the
        # database in charge, a board without the copy has only the database, and a copy
        # that is not running is in charge of nothing.
        if leader() != "db" and (fresh or EXTRA.STANDBY not in blocks or not self.containers.running(f"lab-{COPY}")):
            if not self.go_home():
                return False   # nothing below may run on a guess about who is in charge
        # The database runs unless you crashed it. A fresh start puts it back.
        if "db" not in self.off and not self.containers.running("lab-db"):
            self.busy = "Starting the database"
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", "db", timeout=180)
            self.event("Started the database" if ok else f"Could not start the database: {out[-200:]}",
                       "docker compose up -d db")
            self.containers.refresh()
            done = ok
        done = self.crown() and done
        if not self.counted and self.containers.running(f"lab-{leader()}"):
            self.count_saved()   # the database in charge was down when the conductor started
        if fresh and self.containers.running("lab-db"):
            done = self.tidy_links(asked) and done   # while the database is down the request stays open
        with self.lock:   # a fresh start may arrive at any moment and clears both
            before = (set(self.crashed), set(self.off), set(self.down))
            self.crashed = {i for i in self.crashed if i <= n}
            self.off &= board
            self.down &= {svc for name in board & set(EXTRA.BLOCKS) for svc in EXTRA.BLOCKS[name]["services"]}
            if (self.crashed, self.off, self.down) != before:
                self.keep()
        # The blocks with containers of their own. They start before the app servers
        # learn about them, and stop only after the app servers have let go of them.
        groups = {b["name"]: b["services"] for b in EXTRA.BLOCKS.values()}
        wanted = {svc for name in blocks & set(EXTRA.BLOCKS) for svc in EXTRA.BLOCKS[name]["services"]}
        missing = set()   # blocks whose container would not start: the app servers aren't told about them
        def ready(svc):
            info = self.containers.get(f"lab-{svc}")
            return info["state"] == "running" and info["health"] in ("healthy", None)

        # A block that follows the app's switches (takes, in lab.blocks.py) comes last: the
        # block it saves into is in place by then.
        for name in sorted(blocks & set(EXTRA.BLOCKS) - self.off, key=lambda name: ("takes" in EXTRA.BLOCKS[name], name)):
            b = EXTRA.BLOCKS[name]
            many = len(b["services"]) > 1
            label = b["name"].capitalize()
            services = [svc for svc in b["services"] if svc not in self.down]
            whole = len(services) == len(b["services"])   # none of its containers is switched off
            # A block that starts from nothing, with no container running: empty its volumes
            # first. One that runs and is not ready yet is still copying. It is left to
            # finish, however long that takes: emptying it would start the copy all over.
            # A block that the lab fills is also emptied by a fresh start, once the database
            # has cleared out its own new links: the block holds the links made since, too.
            # (Not with one of its containers switched off, which only the lab's own fresh
            # start can meet, after it stopped a spammer. Then the block keeps what it has
            # until you go back to one database, or start fresh yourself.)
            again = bool(b.get("fill")) and fresh and self.fresh_done == asked
            if b.get("fresh") and whole and (again or not any(self.containers.running(f"lab-{svc}") for svc in services)):
                if not self.containers.running("lab-db"):   # here the database is the one in charge: see go_home
                    # It starts by copying the database, and there is nothing to copy from.
                    self.event(f"{label} {'wait' if many else 'waits'} for the database: "
                               f"{'they start' if many else 'it starts'} by copying it")
                    missing.add(name)
                    done = False
                    continue
                if b.get("fill"):
                    self.let_go(name, blocks)
                self.empty(name)
            need = [svc for svc in services if not ready(svc)]
            if need:
                # Not running, or running and not ready yet: `up --wait` starts it if needed,
                # and waits until its health check passes either way.
                was = all(self.containers.running(f"lab-{svc}") for svc in need)
                self.busy = f"Starting {b['name']}"
                ok, out = self.compose("up", "-d", "--no-deps", "--wait", *need, timeout=180)
                command = "docker compose up -d " + " ".join(need)
                if ok:
                    self.event(f"{label} {'are' if many else 'is'} ready" if was else f"Started {b['name']}", command)
                else:
                    # The app servers are not told about a block until it is ready.
                    self.event(f"{label} {'are' if many else 'is'} not ready yet" if was
                               else f"Could not start {b['name']}: {out[-200:]}", command)
                    missing.add(name)
                    done = False
                    continue
            # With one of its containers switched off, it was filled before you did that.
            if b.get("fill") and whole and not self.fill(name, blocks):
                missing.add(name)
                done = False
        # A block you switched off is not missing: the app servers still expect it,
        # which is the point of switching it off.
        self.env = EXTRA.app_env(blocks - missing, want.get("cfg"))
        if self.env_live != self.env:
            self.env_live = None   # a change is on its way to the app servers: nothing is in use until it lands
        start = [f"app-{i}" for i in range(1, n + 1)
                 if i not in self.crashed and not self.containers.running(f"lab-app-{i}")]
        stop = [f"app-{i}" for i in range(n + 1, SERVERS + 1) if self.containers.running(f"lab-app-{i}")]
        if start:
            self.busy = "Starting " + words(start)
            ok, out = self.compose("up", "-d", "--no-deps", *start, timeout=180)
            self.event(f"Started {words(start)}" if ok else f"Could not start {words(start)}: {out[-200:]}",
                       "docker compose up -d " + " ".join(start))
        if self.roll(n) and self.follow(blocks):
            for what, services in groups.items():
                leaving = [svc for svc in services if svc not in wanted and self.containers.running(f"lab-{svc}")]
                if leaving:
                    self.compose("stop", "-t", "2", *leaving, timeout=60)
                    self.event(f"Stopped {what}", "docker compose stop " + " ".join(leaving))
            for name, b in EXTRA.BLOCKS.items():
                # Its files go too: the next time it starts, it starts from nothing.
                if b.get("fresh") and name not in blocks and \
                        any(self.containers.get(f"lab-{svc}")["state"] != "missing" for svc in b["services"]):
                    self.empty(name)
        else:
            done = False   # something still uses a block that is leaving the board: keep the block for now
        if "lb" in blocks and not self.containers.running("lab-lb"):
            self.busy = "Starting the load balancer"
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", "lb", timeout=120)
            self.event("Started the load balancer" if ok else f"Could not start the load balancer: {out[-200:]}",
                       "docker compose up -d lb")
            done = done and ok
        if not self.containers.running("lab-door"):
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", "door", timeout=120)
            if not ok:
                self.event(f"Could not start the front door: {out[-200:]}", "docker compose up -d door")
                done = False
        target = "server lb:80 resolve;" if "lb" in blocks else "server app-1:8000 resolve;"
        if target != self.target:
            if self.point_door(target):
                self.event("Visitors now arrive at the load balancer" if "lb" in blocks
                           else "Visitors now go straight to app server 1",
                           f"front door → {target.split()[1]}")
            else:
                done = False
        if "lb" not in blocks and self.containers.running("lab-lb"):
            self.compose("stop", "-t", "1", "lb", timeout=60)
            self.event("Stopped the load balancer", "docker compose stop lb")
        if stop:
            self.busy = "Stopping " + words(stop)
            self.compose("stop", "-t", "2", *stop, timeout=120)
            self.event(f"Stopped {words(stop)}", "docker compose stop " + " ".join(stop))
        rate = want["rate"]
        if want["on"]:
            if self.rate_running != rate or not self.containers.running("lab-visitors"):
                self.busy = f"Sending {rate:,} visitors a second"
                ok, out = self.compose("up", "-d", "--no-deps", "--force-recreate", "visitors", rate=rate, timeout=120)
                if ok:
                    self.rate_running = rate
                self.event(f"Visitors: {rate:,} a second" if ok else f"Could not start the visitors: {out[-200:]}",
                           f"RATE={rate} docker compose up -d visitors")
                done = done and ok
        elif self.containers.running("lab-visitors") or self.rate_running:
            self.compose("rm", "-sf", "visitors", timeout=60)
            self.rate_running = None
            self.event("Visitors paused", "docker compose rm -sf visitors")
        # A sender the board asks for starts last, when everything it sends to is in place.
        for key, s in EXTRA.SENDERS.items():
            svc, name, rate = s["service"], s["name"], sending(key)
            if rate and (self.sending.get(key) != rate or not self.containers.running(f"lab-{svc}")):
                self.busy = f"Starting {name}"
                ok, out = self.compose("up", "-d", "--no-deps", "--force-recreate", svc,
                                       more={s["env"]: str(rate)}, timeout=120)
                if ok:
                    self.sending[key] = rate
                self.event(f"Started {name}: {rate:,} requests a second" if ok else f"Could not start {name}: {out[-200:]}",
                           f"{s['env']}={rate} docker compose up -d {svc}")
                done = done and ok
        return done

    def empty(self, name):
        """Removes a block's containers and the volumes it must find empty when it starts
        (fresh, in lab.blocks.py). The names come from that file, never from a request."""
        b = EXTRA.BLOCKS[name]
        self.compose("rm", "-sf", *b["services"], timeout=60)
        run("docker", "volume", "rm", "-f", *(f"{PROJECT}_{volume}" for volume in b["fresh"]), timeout=60)
        self.containers.refresh()

    def fill(self, name, blocks, again=True):
        """Puts the links in a block that the lab fills (fill, begin, mark and full, in
        lab.blocks.py), unless it is full already. The job copies every link and every
        link's click count from the database in charge. The conductor leaves one mark in
        each container before the job runs, and a second one when it has finished.

        One mark and not the other: a fill began and did not finish (the job failed, or
        the conductor restarted in the middle). The block is emptied and filled again,
        once. A second run on top of the first would leave the first run's click counts
        as they were: the job never changes a row that is there.
        True when the block is full."""
        b = EXTRA.BLOCKS[name]
        nodes = [f"lab-{svc}" for svc in b["services"]]
        marks = [(psql(b["full"], timeout=30, node=node) or "").strip() for node in nodes]
        if all(mark == "2" for mark in marks):
            return True
        if not all(mark in ("0", "1", "2") for mark in marks):
            self.event(f"Could not ask {b['name']} whether they are full. The lab tries again.")
            return False
        if any(mark != "0" for mark in marks):
            self.event(f"{b['name'].capitalize()} were left half filled. They start over, from nothing")
            self.let_go(name, blocks)
            self.empty(name)
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", *b["services"], timeout=180)
            return ok and again and self.fill(name, blocks, again=False)
        self.busy = f"Copying the links to {b['name']}"
        ok, out = all(psql(b["begin"], timeout=30, node=node) is not None for node in nodes), "could not mark them"
        if ok:
            ok, out = self.compose("run", "--rm", "--no-deps", "-T", b["fill"], timeout=600)
        ok = ok and all(psql(b["mark"], timeout=30, node=node) is not None for node in nodes)
        self.event(f"Copied the links to {b['name']}, each link to the one it belongs on" if ok
                   else f"Could not copy the links to {b['name']}. They start over, from nothing: {out[-200:]}",
                   f"docker compose run --rm {b['fill']}")
        if not ok:
            self.let_go(name, blocks)
            self.empty(name)
        return ok

    def let_go(self, name, blocks):
        """Before a block that the lab fills starts over: whatever saves into it by itself
        (the click counter, while it runs with the block's switches) stops, and starts
        again once the block is full. Left running, it would save a link's new clicks
        into the empty block, and the fill would then leave that link's old count out:
        the fill never changes a row that is there already."""
        b = EXTRA.BLOCKS[name]
        for other in sorted(blocks & set(EXTRA.BLOCKS)):
            o = EXTRA.BLOCKS[other]
            for svc in o["services"] if o.get("takes") else []:
                status, info = DOCKER.get(f"/containers/lab-{svc}/json", timeout=5)
                if status != 200 or not info["State"]["Running"]:
                    continue
                have = dict(e.split("=", 1) for e in info["Config"]["Env"] if "=" in e)
                if all(have.get(k) == b["env"].get(k) for k in o["takes"]):
                    self.compose("stop", "-t", "2", svc, timeout=60)
                    self.event(f"Stopped {o['name']} while {b['name']} start over", f"docker compose stop {svc}")

    def follow(self, blocks):
        """A block that reads one of the app's switches itself (takes, in lab.blocks.py)
        starts again when the switch has changed, after the app servers have it. The click
        counter is one: it must save each count where the app servers look for it.
        True when every such container runs with the switches of the board."""
        done = True
        for name in sorted(blocks & set(EXTRA.BLOCKS) - self.off):
            b = EXTRA.BLOCKS[name]
            for svc in b["services"] if b.get("takes") else []:
                status, info = DOCKER.get(f"/containers/lab-{svc}/json", timeout=5)
                if status != 200 or not info["State"]["Running"]:
                    continue   # it starts with the right switches
                have = dict(e.split("=", 1) for e in info["Config"]["Env"] if "=" in e)
                new = {k: self.env[k] for k in b["takes"] if have.get(k) != self.env[k]}
                if not new:
                    continue
                self.busy = f"Restarting {b['name']} with its new settings"
                ok, out = self.compose("up", "-d", "--no-deps", "--wait", svc, timeout=120)
                switches = " ".join(f"{k}={v}" for k, v in sorted(new.items()))
                self.event(f"Restarted {b['name']} with its new settings" if ok
                           else f"Could not restart {b['name']}: {out[-200:]}",
                           f"{switches} docker compose up -d {svc}")
                done = done and ok
        return done

    def go_home(self):
        """Puts the database back in charge, after a watchdog put its copy there. The copy
        stops, the leader record goes, and the copy's files go when it next starts (fresh,
        in lab.blocks.py): it starts over, as a copy of the database.

        A database that was started again after the switch follows the copy, and has
        nearly everything the copy has. One that stayed down has only what it had when
        it crashed. What the copy saved since then is dropped: new links of the visitors,
        which a fresh start clears out anyway, and the clicks counted in that time.

        True when the record names the database again. False when a step failed: then
        nothing was changed that the lab can't try again, and no database was promoted."""
        self.busy = "Putting the database back in charge"
        # The watchdog first. It would take the copy's stop for a crash, and step in.
        if not self.stop_watchdog():
            return False
        # A database in charge that is stopped, not killed, first sends the one that
        # follows it every change it has.
        ok, out = self.compose("stop", "-t", "20", COPY, timeout=60)
        self.containers.refresh()
        if self.containers.running(f"lab-{COPY}"):
            # It still takes writes. Changing the record now would put two in charge.
            self.event(f"Could not stop the database copy, which is in charge. The lab tries again: {out[-200:]}")
            return False
        try:
            LEADER_FILE.unlink(missing_ok=True)
        except OSError as e:
            self.event(f"Could not remove the leader record. The lab tries again: {e}")
            return False
        self.led = "db"
        down = ", though it is still crashed" if "db" in self.off and not self.containers.running("lab-db") else ""
        self.event(f"The database is back in charge{down}. Its copy starts over, from nothing, the next time it starts",
                   f"docker compose stop {COPY}; rm lab/runtime/db/primary")
        return True

    def stop_watchdog(self):
        """Stops the watchdog, and makes sure. True when it is not running."""
        services = EXTRA.BLOCKS[EXTRA.WATCHDOG]["services"]
        if not any(self.containers.running(f"lab-{svc}") for svc in services):
            return True
        ok, out = self.compose("stop", "-t", "2", *services, timeout=60)
        self.containers.refresh()
        if any(self.containers.running(f"lab-{svc}") for svc in services):
            self.event(f"Could not stop the watchdog. The lab tries again: {out[-200:]}")
            return False
        return True

    def crown(self):
        """A database that is named in charge, runs, and is still a standby: promote it.
        That is the database after go_home, if it had followed the copy. Its start script
        leaves the promotion to whoever changed the record (db/node/start.sh).
        True when the database in charge takes writes, or is down."""
        if leader() != "db" or not self.containers.running("lab-db"):
            return True
        out = psql("SELECT pg_is_in_recovery()", timeout=10, db="postgres", node="lab-db")
        if out is None:
            return False
        if out.strip() != "t":
            return True
        self.busy = "Putting the database back in charge"
        # Waits until it takes writes, 60 seconds at most.
        out = psql("SELECT pg_promote(true, 60)", timeout=70, db="postgres", node="lab-db")
        ok = out is not None and out.strip() == "t"
        if ok:
            self.database.promoted()
        self.event("The database takes new links again" if ok else "The database could not be put in charge. The lab tries again.",
                   "SELECT pg_promote()")
        return ok

    def tidy_links(self, asked):
        """A fresh start also clears out every link made before it, except the lab's own:
        the new links of the visitors, and the fake ones of a spammer. Nobody clicks them,
        and left alone they would slowly fill your disk. The lab's own links are the ones
        with the lowest ids, the same ones the visitors click (codes.json, in prepare).
        True when the database did it. If not, the request stays open and the lab tries again."""
        self.busy = "Clearing out the links made since the last fresh start"
        totals = {key: self.traffic.total(s["service"]) for key, s in EXTRA.SENDERS.items()}
        out = psql(f"WITH gone AS (DELETE FROM urls WHERE id > (SELECT id FROM urls ORDER BY id "
                   f"OFFSET {LINKS - 1} LIMIT 1) RETURNING 1) SELECT count(*) FROM gone", timeout=600)
        if not (out and out.strip().isdigit()):
            self.event("Could not clear out the links made since the last fresh start. The lab tries again.")
            return False
        self.kept, self.saved_base, self.fresh_done = {}, totals, asked
        if int(out):
            self.event(f"Cleared out {int(out):,} links made since the last fresh start",
                       "DELETE FROM urls WHERE id > (the lab's own links)")
        return True

    def guard_forever(self):
        """Stops a sender once enough of its requests were saved (most, in lab.blocks.py).
        Also writes in the lab's log when the watchdog has changed which database is in charge."""
        while True:
            time.sleep(1)
            now = leader()
            if now != self.led:
                # Not the lab's own doing (go_home says so itself): the watchdog's.
                self.led = now
                if now != "db":
                    self.event("The watchdog put the database copy in charge",
                               "docker kill lab-db; SELECT pg_promote() on lab-db-copy")
                # Go over the design again: if the copy was leaving the board just then,
                # it can't stay in charge.
                with self.lock:
                    self.want.pop("_applied", None)
                    self.changed.notify_all()
            for key, s in EXTRA.SENDERS.items():
                if not s.get("most") or key in self.spent or not self.sending.get(key):
                    continue
                if self.in_db(key) < s["most"]:
                    continue
                with self.lock:
                    self.spent.add(key)
                    self.fresh_asked += 1             # and clear out what it saved
                    self.want.pop("_applied", None)   # go over the design again: that stops it
                    self.changed.notify_all()
                self.event(f"The lab stopped {s['name']}: {s['most']:,} of its requests were saved, "
                           f"and more would start to fill your disk")

    def roll(self, n):
        """A rolling restart: the app servers that run with old switches start again with
        the new ones, one at a time. Behind a load balancer the others carry the visitors
        meanwhile, which is how a real team changes a setting without anyone noticing.
        True when every server that should run does, with the new switches."""
        done, restarted = True, False
        for i in range(1, n + 1):
            if i in self.crashed:
                continue
            status, info = DOCKER.get(f"/containers/lab-app-{i}/json", timeout=5)
            if status != 200 or not info["State"]["Running"]:
                done = False   # it should be running and isn't: it has picked nothing up
                continue
            have = dict(e.split("=", 1) for e in info["Config"]["Env"] if "=" in e)
            new = {k: v for k, v in self.env.items() if have.get(k) != v}
            if not new:
                continue
            self.busy = f"Restarting app server {i} with its new settings"
            if restarted:
                # The load balancer stops trusting a server that went away, for 2 seconds
                # (fail_timeout in blocks/load-balancer/nginx.conf). Wait until the last
                # one has visitors again before taking the next one away.
                time.sleep(3)
            self.rolling = i
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", f"app-{i}", timeout=180)
            restarted = True
            self.rolling = None
            done = done and ok
            switches = " ".join(f"{k}={v}" for k, v in sorted(new.items()))
            self.event(f"Restarted app server {i} with its new settings" if ok
                       else f"Could not restart app server {i}: {out[-200:]}",
                       f"{switches} docker compose up -d app-{i}")
        self.env_live = dict(self.env) if done else None
        return done

    def do(self, block, action):
        """Carries out one thing you did to a block. A fresh start that arrives while it is
        under way wins: what the step would have recorded (a crash, a switch-off) is dropped,
        and the fresh design puts the container back."""
        with self.lock:
            n, resets = self.want["servers"], self.resets
            blocks = EXTRA.board(self.want["blocks"], self.want.get("cfg"))
            running = EXTRA.running(self.want["blocks"], self.want.get("cfg"))

        def record(change):
            with self.lock:
                if self.resets == resets:
                    change()
                    self.keep()

        if block == "app" and action == "kill":
            up = [i for i in range(1, n + 1) if i not in self.crashed and self.containers.running(f"lab-app-{i}")]
            if not up:
                return
            i = up[-1]
            ok, out = run("docker", "kill", f"lab-app-{i}", timeout=30)
            record(lambda: self.crashed.add(i))
            self.event(f"Crashed app server {i}", f"docker kill lab-app-{i}")
        elif block == "app" and action == "start":
            with self.lock:
                again = sorted(i for i in self.crashed if i <= n)
                self.crashed.clear()
                self.keep()
            if again:
                names = [f"app-{i}" for i in again]
                self.busy = "Starting " + words(names)
                self.compose("up", "-d", "--no-deps", *names, timeout=180)
                self.event(f"Started {words(names)} again", "docker compose up -d " + " ".join(names))
        elif block == "db" and action == "kill":
            if not self.containers.running("lab-db"):
                return
            ok, out = run("docker", "kill", "lab-db", timeout=30)
            if ok:
                # Kept down until you start it: the lab would otherwise put it straight back.
                record(lambda: self.off.add("db"))
            self.event("Crashed the database" if ok else f"Could not crash the database: {out[-200:]}",
                       "docker kill lab-db")
        elif block == "db" and action == "start":
            with self.lock:
                self.off.discard("db")
                self.keep()
            if not self.containers.running("lab-db"):
                self.busy = "Starting the database"
                ok, out = self.compose("up", "-d", "--no-deps", "--wait", "db", timeout=180)
                # With its copy in charge, it comes back as the one that follows.
                again = "Started the database again" if leader() == "db" \
                    else "Started the database again. Its copy stays in charge, and the database follows it"
                self.event(again if ok else f"Could not start the database: {out[-200:]}", "docker compose up -d db")
                self.containers.refresh()
                self.crown()
            # Go over the design again: a block that waited for the database can start now.
            with self.lock:
                self.want.pop("_applied", None)
        elif (block, action) in EXTRA.ACTIONS and block in blocks:
            b = EXTRA.BLOCKS[block]
            services, what, one = b["services"], b["name"], b.get("one")
            resting = block not in running   # nothing of it runs
            if one:
                # "Switch it off" stops one of its containers, the last one, and only one at
                # a time. Not before the app servers use the block: until then the lab is
                # still filling it.
                down = [svc for svc in services if svc in self.down]
                in_use = self.env_live is not None and all(self.env_live.get(k) == v for k, v in b["env"].items())
                services = down if action == "start" else [] if down or resting or not in_use else services[-1:]
                if not services:
                    return
                what = f"one of {b['name']} ({', '.join(services)})"
            if action == "stop":
                self.busy = f"Switching off {what}"
                ok, out = self.compose("stop", "-t", "2", *services, timeout=60)
                self.containers.refresh()
                if ok and not any(self.containers.running(f"lab-{svc}") for svc in services):
                    # Only now is it off: the board never says so while the container still runs.
                    record(lambda: self.down.update(services) if one else self.off.add(block))
                    self.event(f"Switched off {what}", "docker compose stop " + " ".join(services))
                else:
                    self.event(f"Could not switch off {what}: {out[-200:]}", "docker compose stop " + " ".join(services))
            else:
                with self.lock:
                    if one:
                        self.down.difference_update(services)
                    else:
                        self.off.discard(block)
                    self.keep()
                if not resting:   # a resting block starts when the block it needs is on the board
                    self.busy = f"Starting {what}"
                    ok, out = self.compose("up", "-d", "--no-deps", "--wait", *services, timeout=120)
                    self.event(f"Switched {what} back on" if ok else f"Could not start {what}: {out[-200:]}",
                               "docker compose up -d " + " ".join(services))
            # Go over the whole design again: it starts what should run, and tells the app
            # servers about a block that could not start earlier.
            with self.lock:
                self.want.pop("_applied", None)

    # -- requests from the page ----------------------------------------------------------

    def set_design(self, d):
        blocks = d.get("blocks")
        if not isinstance(blocks, list) or not set(blocks) <= BLOCKS or not NEEDED <= set(blocks):
            raise ValueError("unknown blocks")
        servers, rate, on = d.get("servers"), d.get("rate"), d.get("on")
        top = self.machine.get("max", 1000)
        if not isinstance(servers, int) or not 1 <= servers <= SERVERS:
            raise ValueError("servers must be 1 to 6")
        if not isinstance(rate, int) or not 1 <= rate <= top:
            raise ValueError(f"rate must be 1 to {top}")
        if not isinstance(on, bool):
            raise ValueError("on must be true or false")
        cfg = EXTRA.read_cfg(d.get("cfg"), top)
        with self.lock:
            # A sender the lab stopped may start again once the board has switched it off.
            self.spent -= {key for key in EXTRA.SENDERS if not cfg.get(key)}
            if d.get("reset") is True:
                # A fresh start, taken once and in the order you asked: what you crashed or
                # switched off before it comes back, and what you do after it stays done.
                self.crashed.clear()
                self.off.clear()
                self.down.clear()
                self.actions.clear()
                self.spent.clear()
                self.fresh_asked += 1
                self.resets += 1
            self.want = {"blocks": sorted(blocks), "servers": servers, "rate": rate, "on": on, "cfg": cfg}
            self.keep()
            self.changed.notify_all()

    def add_action(self, block, action):
        if (block, action) not in {("app", "kill"), ("app", "start"), ("db", "kill"), ("db", "start")} | EXTRA.ACTIONS:
            raise ValueError("unknown action")
        with self.lock:
            self.actions.append((block, action))
            self.changed.notify_all()

    def state(self):
        c = self.containers
        want = self.want
        on = EXTRA.board(want["blocks"], want.get("cfg"))
        servers = []
        for i in range(1, SERVERS + 1):
            info = c.get(f"lab-app-{i}")
            cores = self.cpu.now(f"lab-app-{i}")
            if i in self.crashed:
                st = "crashed"
            elif info["state"] == "running":
                st = "starting" if info["health"] == "starting" else "up"
            elif i <= want["servers"]:
                st = "starting" if self.ready else "off"
            else:
                st = "off"
            busy = None if cores is None or st != "up" else round(100 * cores / self.machine.get("serverCpus", 1), 1)
            servers.append({"n": i, "state": st, "busy": busy})

        def block(name):
            info = c.get(name)
            if info["state"] == "running":
                return "starting" if info["health"] == "starting" else "up"
            return "off" if info["state"] in ("missing", "created") else "down"

        def extra(name, svc):
            """A block from lab.blocks.py: up, starting (on the board, not ready yet), down
            (you switched it off), or off. Only a container that passes its health check is up."""
            if name in self.off or svc in self.down:
                return "down"
            info = c.get(f"lab-{svc}")
            if info["state"] == "running" and info["health"] in ("healthy", None):
                return "up"
            return "starting" if name in on else "off"

        def extras(name, b):
            """A block's state. With several containers: the worst of theirs, then each one's
            own (each), and the cores each one uses (cpu)."""
            each = [extra(name, svc) for svc in b["services"]]
            if len(each) == 1:
                return {"state": each[0]}
            return {"state": next((s for s in ("down", "starting", "off") if s in each), "up"), "each": each,
                    "cpu": [self.cpu.now(f"lab-{svc}") for svc in b["services"]]}

        def choices():
            """The board's choices as every running app server has them; None while a change is on its way."""
            out = {}
            for key, setting in EXTRA.SETTINGS.items():
                have = (self.env_live or {}).get(setting["env"])
                out[key] = next((v for v, text in setting["values"].items() if text == have), None)
            return out

        lead = leader()
        hood = []
        for name, info in sorted(c.all().items()):
            cores = self.cpu.now(name)
            hood.append({"name": name, "image": info["image"], "state": info["state"], "status": info["status"],
                         "cpu": None if cores is None else round(cores * 100, 1)})
        return {
            "t": time.time(),
            "ready": self.ready, "failed": self.failed, "setup": self.setup,
            "fresh": self.fresh_asked != self.fresh_done,   # a fresh start is asked for and not finished
            "machine": {k: self.machine.get(k) for k in ("cpus", "serverCpus", "one", "max")},
            "design": {k: want.get(k) for k in ("blocks", "servers", "rate", "on", "cfg")},
            "busy": self.busy,
            "visitors": {"on": c.running("lab-visitors"), "rate": self.rate_running},
            "door": self.target.split()[1] if self.target else None,
            "servers": servers,
            "rolling": self.rolling,
            "actions": len(self.actions) + (1 if self.acting else 0),   # things you did that are not finished yet
            "settings": choices(),
            "lb": {"state": block("lab-lb"), "cpu": self.cpu.now("lab-lb")},
            # A block's own numbers. inUse: every running app server has its switches.
            "blocks": {name: {**extras(name, b),
                              "inUse": self.env_live is not None
                              and all(self.env_live.get(k) == v for k, v in b["env"].items()),
                              **(self.probes[name].now() if name in self.probes else {})}
                       for name, b in EXTRA.BLOCKS.items()},
            # standby: it follows its copy, which is in charge. perSecond leaves out what the
            # blocks' own measurements ask the database in charge.
            "db": {"state": block("lab-db"), **self.database.role(),
                   "perSecond": self.database.per_second(sum(p.db_queries() for p in self.probes.values())
                                                         if lead == "db" else 0)},
            # The database the leader record names: "db", or the block that took its place.
            "leader": "db" if lead == "db" else EXTRA.STANDBY,
            "traffic": self.traffic.now(),
            # The senders that are not the visitors: what the board asked for, and what the
            # front door saw of them. stopped: the lab stopped it (see guard_forever).
            # total: how many of its requests were saved and are still in the database.
            "senders": {key: {"on": c.running(f"lab-{s['service']}"), "rate": self.sending.get(key),
                              "stopped": key in self.spent, **self.traffic.sender(s["service"]),
                              "total": self.in_db(key)}
                        for key, s in EXTRA.SENDERS.items()},
            "events": list(self.events)[:20],
            "hood": hood,
        }

    def retry(self):
        if self.failed and not self.ready:
            self.failed = None
            for s in self.setup:
                if s["state"] == "failed":
                    s["state"] = "waiting"
            threading.Thread(target=self.prepare, daemon=True).start()

    def start(self):
        RUNTIME.mkdir(parents=True, exist_ok=True)
        (RUNTIME / "db").mkdir(exist_ok=True)   # where the leader record goes (lab.compose.yaml)
        if not DOOR_TARGET.exists():
            DOOR_TARGET.write_text("server app-1:8000 resolve;\n")
        self.target = DOOR_TARGET.read_text().strip()
        self.recall()
        with self.lock:
            self.keep()   # a board left from before ./stop must not come back at a later restart
        for target in (self.containers.poll_forever, self.traffic.follow_forever, self.work_forever, self.prepare,
                       self.guard_forever):
            threading.Thread(target=target, daemon=True).start()
        threading.Thread(target=self.database.poll_forever, args=(self.containers,), daemon=True).start()
        for probe in self.probes.values():
            threading.Thread(target=probe.poll_forever, args=(run, self.containers), daemon=True).start()


def words(services):
    nums = [s.split("-")[1] for s in services]
    return ("app server " if len(nums) == 1 else "app servers ") + ", ".join(nums)


# --- The web server ---------------------------------------------------------------------

TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json"}


class Handler(BaseHTTPRequestHandler):
    lab = None
    server_version = "lab-conductor"

    def log_message(self, *args):
        pass

    def ours(self):
        return self.headers.get("Host", "") in (f"localhost:{PORT}", f"127.0.0.1:{PORT}")

    def send(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.ours():
            return self.send(403, {"error": "wrong host"})
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/state":
            return self.send(200, self.lab.state())
        if path == "/course.js":
            file = PROBLEM_DIR / "course.js"
        else:
            file = (WEB / ("index.html" if path == "/" else path.lstrip("/"))).resolve()
            if WEB.resolve() not in file.parents:
                return self.send(404, {"error": "not found"})
        if file.suffix not in TYPES or not file.is_file():
            return self.send(404, {"error": "not found"})
        self.send(200, file.read_bytes(), TYPES[file.suffix])

    def do_POST(self):
        if not self.ours() or self.headers.get("X-Lab") != "1" or \
                not self.headers.get("Content-Type", "").startswith("application/json"):
            return self.send(403, {"error": "not allowed"})
        size = int(self.headers.get("Content-Length") or 0)
        if size > 65536:
            return self.send(413, {"error": "too big"})
        try:
            body = json.loads(self.rfile.read(size) or b"{}")
            path = urllib.parse.urlparse(self.path).path
            if path == "/api/design":
                self.lab.set_design(body)
            elif path == "/api/action":
                self.lab.add_action(body.get("block"), body.get("action"))
            elif path == "/api/retry":
                self.lab.retry()
            else:
                return self.send(404, {"error": "not found"})
        except (ValueError, AttributeError) as e:
            return self.send(400, {"error": str(e)})
        self.send(200, {"ok": True})


def main():
    lab = Lab()
    Handler.lab = lab
    lab.start()
    server = ThreadingHTTPServer(("0.0.0.0", 4400), Handler)
    server.daemon_threads = True
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))   # the blocks keep running; ./stop stops them
    log(f"The design lab is at http://localhost:{PORT}")
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
