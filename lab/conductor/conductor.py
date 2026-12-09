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
import json
import math
import os
import re
import signal
import socket
import subprocess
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
SOCKET = "/var/run/docker.sock"

SERVERS = 6          # app-1 to app-6 in lab.compose.yaml
LINKS = 100_000      # links in the database for the visitors to click
BLOCKS = {"client", "lb", "app", "db"}   # the blocks that run for real so far
NEEDED = {"client", "app", "db"}         # a design without these can't run
IMAGES = {"db": "postgres:17", "lb": "nginx:1.30-alpine", "door": "nginx:1.30-alpine",
          "visitors": "grafana/k6:1.4.2", "app-1": "lab-url-shortener/app"}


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


def psql(query, timeout=60):
    ok, out = run("docker", "exec", "-i", "lab-db", "psql", "-U", "app", "-d", "shortener", "-At", "-q",
                  "-c", query, timeout=timeout)
    return out if ok else None


# --- What is running --------------------------------------------------------------------

class Containers:
    """The lab's containers, read from Docker every second."""

    def __init__(self):
        self.lock = threading.Lock()
        self.by_name = {}

    def poll_forever(self):
        filters = urllib.parse.quote(json.dumps({"label": [f"com.docker.compose.project={PROJECT}"]}))
        while True:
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
    """What the visitors saw, read from the front door's log: one line per request."""

    def __init__(self):
        self.lock = threading.Lock()
        self.recent = deque()   # (ended at, is a read, ok, seconds taken), the last 12 seconds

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
                if size > 64 * 1024 * 1024:   # keep the file small: nginx appends, so emptying it is safe
                    os.truncate(DOOR_LOG, 0)
                    position = 0
                    continue
                with open(DOOR_LOG, "rb") as f:
                    f.seek(position)
                    data = f.read()
                cut = data.rfind(b"\n") + 1
                position += cut
                rows = []
                for line in data[:cut].split(b"\n"):
                    p = line.split()
                    if len(p) != 4:
                        continue
                    status = int(p[1])
                    read = p[3] == b"GET"
                    ok = (200 <= status < 400) or status == 404
                    rows.append((float(p[0]), read, ok, float(p[2])))
                cutoff = time.time() - 12
                with self.lock:
                    self.recent.extend(rows)
                    while self.recent and self.recent[0][0] < cutoff:
                        self.recent.popleft()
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


class Database:
    """Lookups and saves a second, from Postgres's own counter of finished transactions."""

    def __init__(self):
        self.lock = threading.Lock()
        self.samples = deque(maxlen=6)

    def poll_forever(self, containers):
        while True:
            if containers.running("lab-db"):
                out = psql("SELECT xact_commit + xact_rollback FROM pg_stat_database WHERE datname = 'shortener'",
                           timeout=5)
                if out and out.strip().isdigit():
                    with self.lock:
                        self.samples.append((time.time(), int(out.strip())))
            else:
                with self.lock:
                    self.samples.clear()
            time.sleep(1)

    def per_second(self):
        with self.lock:
            s = list(self.samples)
        if len(s) < 2:
            return None
        (t0, a), (t1, b) = s[max(0, len(s) - 4)], s[-1]
        # Our own query counts as one a second; leave it out.
        return max(0.0, (b - a) / (t1 - t0) - 1) if t1 > t0 else None


# --- The lab ----------------------------------------------------------------------------

class Lab:
    def __init__(self):
        self.containers = Containers()
        self.traffic = Traffic()
        self.database = Database()
        self.cpu = Cpu([f"lab-app-{i}" for i in range(1, SERVERS + 1)] + ["lab-lb", "lab-db", "lab-door", "lab-visitors"])
        self.machine = {"cpus": os.cpu_count() or 2}
        self.lock = threading.Lock()
        self.changed = threading.Condition(self.lock)
        self.want = {"blocks": ["client", "app", "db"], "servers": 1, "on": False, "rate": 100}
        self.actions = deque()
        self.crashed = set()        # servers you crashed, kept down until you start them again
        self.rate_running = None    # the rate the visitors container was started with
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
        self.events.appendleft({"t": time.time(), "text": text, "command": command})
        log(text + (f"  ({command})" if command else ""))

    def compose(self, *args, timeout=600, rate=None):
        env = {"SERVER_CPU_QUOTA": str(self.machine.get("quota", 10000)),
               "RATE": str(rate if rate is not None else (self.rate_running or 100))}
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
            pulls = [svc for svc in missing if svc != "app-1"]
            if pulls:
                self.step("parts", "doing", "Downloading the database, nginx and k6 (first time only)")
                ok, out = self.compose("pull", "--quiet", *pulls, timeout=1800)
                if not ok:
                    raise RuntimeError("Docker could not download a part. Check your internet connection, "
                                       "then press Try again.\n\n" + out[-600:])
            if "app-1" in missing:
                self.step("parts", "doing", "Building the app server (first time only: a few minutes)")
                ok, out = self.compose("build", "app-1", timeout=1800)
                if not ok:
                    raise RuntimeError("The app server would not build.\n\n" + out[-800:])
            self.step("parts", "done")

            self.step("database", "doing")
            ok, out = self.compose("up", "-d", "--wait", "db", timeout=180)
            if not ok:
                raise RuntimeError("The database would not start.\n\n" + out[-600:])
            self.step("database", "done")

            self.step("links", "doing")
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
            self.step("links", "done")

            self.step("measure", "doing")
            self.measure()
            self.step("measure", "done", f"One server handles about {self.machine['one']:,} visitors a second")
            with self.lock:
                self.ready = True
                self.changed.notify_all()
            self.event("The lab is ready")
        except Exception as e:
            for s in self.setup:
                if s["state"] == "doing":
                    s["state"] = "failed"
            self.failed = str(e)
            log(f"setup failed: {e}")

    def size_servers(self):
        """How big one app server is: a share of a core, so the missions fit your computer.
        Missions need up to four servers plus the visitors, the doors and the database."""
        cpus = self.machine["cpus"]
        share = max(0.25, min(1.0, math.floor(cpus * 0.17 * 4) / 4))
        self.machine.update(serverCpus=share, quota=int(share * 10000))

    def measure(self):
        """Finds how many visitors one server can take on this computer, and how many visitors
        this computer can send in all: the visitors, the doors and the database use CPU too."""
        image = (DOCKER.get(f"/images/{IMAGES['app-1']}/json")[1] or {}).get("Id")
        try:
            saved = json.loads(MACHINE_FILE.read_text())
            if saved.get("cpus") == self.machine["cpus"] and saved.get("image") == image and saved.get("one"):
                self.machine.update(saved)
                return
        except (OSError, ValueError):
            pass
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
        for _ in range(16):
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
        if target == self.target and DOOR_TARGET.exists():
            return
        DOOR_TARGET.write_text(target + "\n")
        if self.containers.running("lab-door") or self.compose("ps", "-q", "door")[1]:
            ok, out = run("docker", "exec", "lab-door", "nginx", "-s", "reload", timeout=20)
            if not ok:
                log(f"door reload: {out}")
        self.target = target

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
            try:
                if action:
                    self.do(*action)
                else:
                    self.apply(want)
            except Exception as e:
                self.event(f"Something went wrong: {e}")
            finally:
                self.busy = None

    def apply(self, want):
        blocks, n = set(want["blocks"]), want["servers"]
        if want.get("reset"):
            self.crashed.clear()
        self.crashed = {i for i in self.crashed if i <= n}
        start = [f"app-{i}" for i in range(1, n + 1)
                 if i not in self.crashed and not self.containers.running(f"lab-app-{i}")]
        stop = [f"app-{i}" for i in range(n + 1, SERVERS + 1) if self.containers.running(f"lab-app-{i}")]
        if start:
            self.busy = "Starting " + words(start)
            ok, out = self.compose("up", "-d", "--no-deps", *start, timeout=180)
            self.event(f"Started {words(start)}" if ok else f"Could not start {words(start)}: {out[-200:]}",
                       "docker compose up -d " + " ".join(start))
        if "lb" in blocks and not self.containers.running("lab-lb"):
            self.busy = "Starting the load balancer"
            ok, out = self.compose("up", "-d", "--no-deps", "--wait", "lb", timeout=120)
            self.event("Started the load balancer" if ok else f"Could not start the load balancer: {out[-200:]}",
                       "docker compose up -d lb")
        if not self.containers.running("lab-door"):
            self.compose("up", "-d", "--no-deps", "--wait", "door", timeout=120)
        target = "server lb:80 resolve;" if "lb" in blocks else "server app-1:8000 resolve;"
        if target != self.target:
            self.point_door(target)
            self.event("Visitors now arrive at the load balancer" if "lb" in blocks
                       else "Visitors now go straight to app server 1",
                       f"front door → {target.split()[1]}")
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
        elif self.containers.running("lab-visitors") or self.rate_running:
            self.compose("rm", "-sf", "visitors", timeout=60)
            self.rate_running = None
            self.event("Visitors paused", "docker compose rm -sf visitors")

    def do(self, block, action):
        n = self.want["servers"]
        if block == "app" and action == "kill":
            up = [i for i in range(1, n + 1) if i not in self.crashed and self.containers.running(f"lab-app-{i}")]
            if not up:
                return
            i = up[-1]
            ok, out = run("docker", "kill", f"lab-app-{i}", timeout=30)
            self.crashed.add(i)
            self.event(f"Crashed app server {i}", f"docker kill lab-app-{i}")
        elif block == "app" and action == "start":
            again = sorted(i for i in self.crashed if i <= n)
            self.crashed.clear()
            if again:
                names = [f"app-{i}" for i in again]
                self.busy = "Starting " + words(names)
                self.compose("up", "-d", "--no-deps", *names, timeout=180)
                self.event(f"Started {words(names)} again", "docker compose up -d " + " ".join(names))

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
        with self.lock:
            self.want = {"blocks": sorted(blocks), "servers": servers, "rate": rate, "on": on,
                         "reset": d.get("reset") is True}
            self.changed.notify_all()

    def add_action(self, block, action):
        if (block, action) not in {("app", "kill"), ("app", "start")}:
            raise ValueError("unknown action")
        with self.lock:
            self.actions.append((block, action))
            self.changed.notify_all()

    def state(self):
        c = self.containers
        want = self.want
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

        hood = []
        for name, info in sorted(c.all().items()):
            cores = self.cpu.now(name)
            hood.append({"name": name, "image": info["image"], "state": info["state"], "status": info["status"],
                         "cpu": None if cores is None else round(cores * 100, 1)})
        return {
            "t": time.time(),
            "ready": self.ready, "failed": self.failed, "setup": self.setup,
            "machine": {k: self.machine.get(k) for k in ("cpus", "serverCpus", "one", "max")},
            "design": {k: want.get(k) for k in ("blocks", "servers", "rate", "on")},
            "busy": self.busy,
            "visitors": {"on": c.running("lab-visitors"), "rate": self.rate_running},
            "door": self.target.split()[1] if self.target else None,
            "servers": servers,
            "lb": {"state": block("lab-lb"), "cpu": self.cpu.now("lab-lb")},
            "db": {"state": block("lab-db"), "perSecond": self.database.per_second()},
            "traffic": self.traffic.now(),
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
        if not DOOR_TARGET.exists():
            DOOR_TARGET.write_text("server app-1:8000 resolve;\n")
        self.target = DOOR_TARGET.read_text().strip()
        for target in (self.containers.poll_forever, self.traffic.follow_forever, self.work_forever, self.prepare):
            threading.Thread(target=target, daemon=True).start()
        threading.Thread(target=self.database.poll_forever, args=(self.containers,), daemon=True).start()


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
