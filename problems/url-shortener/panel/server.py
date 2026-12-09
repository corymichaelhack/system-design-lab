#!/usr/bin/env python3
"""The lab's control panel: the architecture as a diagram you can click.

    python3 panel/server.py        # from url-shortener/; then open http://localhost:8090
    Ctrl-C                         # stops it and puts normal settings back

Click a box to break that part (stop Redis, restart Postgres, kill an app
instance) and watch what users see change, second by second. It runs the same
Docker commands as scripts/experiment.sh, by hand instead of on a schedule:
experiment.sh is for numbers you can compare; this is for poking at the system.

What users see comes from nginx's access log, streamed: every request with its
status and time, including the 502s the apps never see. What happens inside comes
from Prometheus (cache hit rate, Postgres transactions, app CPU, pool waits).
Every action is also marked on the Grafana dashboard.

Safety: the server listens on 127.0.0.1 only and runs a fixed list of commands;
nothing from a request reaches a shell. A web page you visit could still try to
send requests to it, so every POST needs a custom header (a page on another site
can't add one without our permission, which we never give) and the Host header
must be ours (that stops DNS rebinding, where a hostile name points at 127.0.0.1).

Python standard library only, like scripts/timeline.py. Needs the stack up,
k6, and load/codes.json (./scripts/seed.sh).
"""
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent  # the url-shortener folder
PORT = int(os.environ.get("PANEL_PORT", "8090"))
HISTORY = 180  # seconds of history on the charts
PROMETHEUS = "http://localhost:9090"
GRAFANA = "http://localhost:3000"

# Design switches the panel can change, with their choices. The first choice is
# what the panel starts with. The rate limiter starts off: k6 sends every write
# from one IP, so a real limit would refuse nearly all of them.
SWITCHES = {
    "DB_SHARDS": ["3", "0"],  # CONTRACT.md, "Sharding": 3 shards, or one database and its replica
    "CACHE_ENABLED": ["true", "false"],
    "READ_REPLICA_ENABLED": ["true", "false"],
    "DB_POOL": ["5", "2", "1"],
    "RUBY_REPLICAS": ["3", "2", "1"],
    "RATE_LIMIT_ENABLED": ["false", "true"],
    "CACHE_MAXMEMORY": ["256mb", "3mb"],  # 3mb holds ~8,700 of the 100,000 codes
    # CONTRACT.md, "Code generation". Shards take only random codes; the others need db.
    "CODE_STRATEGY": ["random", "sequence", "ranges", "snowflake"],
}
SHARDS = ["shard-0", "shard-1", "shard-2", "shard-3"]  # every one docker-compose.yml defines
LAYOUT_FILE = ROOT / "runtime" / "shard-layout"  # SHARD_LAYOUT_FILE: wins over DB_SHARDS while it has lines
RECORD = ROOT / "runtime" / "primary"  # the leader record: which of db and db-replica is the primary
WATCHER_PID = ROOT / "runtime" / "watcher.pid"  # scripts/watcher.sh writes it while it runs
WATCHER_LOG = ROOT / "runtime" / "watcher.log"  # what the watcher this panel starts says
# What the failover actions showed (README, "An unplanned failover: the watcher").
KILL_WATCH = ("Watcher on: after 3 missed checks it fences this node and promotes the standby, about 3 s with no "
              "primary; this node becomes the standby when you start it. Watcher off: writes get 503 until you "
              "start it again.")
SWITCHOVER_WATCH = ("A planned switchover (scripts/switchover.sh): the standby becomes the primary, writes are down "
                    "for under 1 s, nothing is lost. Refused while the watcher runs.")
# What ./scripts/experiment.sh stop-shard showed (README, "Three shard databases").
SHARD_STOP_WATCH = ("New links whose code lands here get 503: about 1 write in 3. Reads of its codes carry on from "
                    "the cache (turn it off to see them fail). Click counting stops on every shard: one stream for all.")
SHARD_START_WATCH = "Writes succeed at once. The click worker counts what waited: 63,000 clicks in 1.3 s after 30 s down."
RATES = [500, 1000, 2000, 3000, 5000]
HOT_SHARES = [0, 90]


def primary_node():
    """The primary of db and db-replica, as the leader record names it (db when there is none)."""
    try:
        name = RECORD.read_text().strip()
    except OSError:
        name = ""
    return name or "db"


def standby_node():
    return "db-replica" if primary_node() == "db" else "db"


def watcher_pid():
    """scripts/watcher.sh's pid while it runs (whoever started it), else None."""
    try:
        pid = int(WATCHER_PID.read_text())
        os.kill(pid, 0)
    except (OSError, ValueError):
        return None
    return pid


def watcher_state():
    """On or off, and what it last said (if this panel started it): its log without the "watching" lines."""
    try:
        lines = [line.strip() for line in WATCHER_LOG.read_text().splitlines() if " watching " not in line]
    except OSError:
        lines = []
    return {"on": watcher_pid() is not None, "lines": lines[-4:]}


def log(message):
    print(f"{datetime.now():%H:%M:%S}  {message}", flush=True)


def run(*command, timeout=180, env=None, stdin=None):
    """Runs one command from the url-shortener folder. Returns (ok, output)."""
    try:
        done = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=timeout, env=env,
                              input=stdin)
    except subprocess.TimeoutExpired:
        return False, f"timed out after {timeout} s"
    output = (done.stdout + done.stderr).strip()
    return done.returncode == 0, output


def compose_env(settings):
    """The environment for `docker compose`, with our switches and nothing else's."""
    env = {k: v for k, v in os.environ.items() if k not in SWITCHES and k != "RUBY_SRC"}
    env.update(settings or {})
    return env


# --- What users see: nginx's access log, one bucket per second ------------------

# nginx's "timed" format (nginx/conf.d/default.conf), after Docker's timestamp:
# 2026-12-07T00:33:13.1Z 172.18.0.1 "GET /100wW8 HTTP/1.1" 302 upstream=172.18.0.7:8000 total=0.001s app=0.001s
LINE = re.compile(r'^(\S+) \S+ "(\S+) (\S+) [^"]*" (\d{3}) upstream=(.*?) total=([\d.]+)s')


class Traffic:
    """Per-second counts from nginx's log. A second is summed up (p99 and all) once
    it's two seconds old, so late log lines still land in the right second."""

    def __init__(self):
        self.lock = threading.Lock()
        self.open = {}  # second -> bucket still collecting
        self.done = deque(maxlen=HISTORY)  # finished seconds, oldest first
        self.last = int(time.time()) - 3  # the newest finished second
        self._epochs = {}  # "2026-12-07T00:33:13" -> epoch, parsed once per second

    @staticmethod
    def bucket(t):
        return {"t": t, "reads": 0, "writes": 0, "limited": 0, "errors": 0, "retried": 0, "times": [], "apps": {}}

    def epoch(self, stamp):
        second = stamp[:19]
        if second not in self._epochs:
            if len(self._epochs) > 600:
                self._epochs.clear()
            self._epochs[second] = int(datetime.strptime(second, "%Y-%m-%dT%H:%M:%S")
                                       .replace(tzinfo=timezone.utc).timestamp())
        return self._epochs[second]

    def add(self, line):
        m = LINE.match(line)
        if not m:
            return
        stamp, method, path, status, upstream, total = m.groups()
        if path in ("/healthz", "/metrics"):
            return
        t = self.epoch(stamp)
        status = int(status)
        with self.lock:
            if t <= self.last:
                return  # too late: that second is already summed up
            b = self.open.get(t) or self.open.setdefault(t, self.bucket(t))
            if status == 429:
                b["limited"] += 1
            elif status >= 500:
                b["errors"] += 1  # 500, 502 (no instance answered), 503 (database down), 504
            elif method == "POST":
                b["writes"] += 1
            else:
                b["reads"] += 1  # 302 and 404 are both answers the app meant to give
            b["retried"] += "," in upstream  # nginx tried more than one instance
            b["times"].append(float(total))
            last = upstream.split(",")[-1].strip().split(":")[0]  # the instance that answered
            b["apps"][last] = b["apps"].get(last, 0) + 1

    def tick(self):
        """Sums up every second that is 2+ seconds old, with or without requests."""
        ready = int(time.time()) - 2
        with self.lock:
            while self.last < ready:
                self.last += 1
                b = self.open.pop(self.last, None) or self.bucket(self.last)
                times = sorted(b.pop("times"))
                b["p99"] = round(times[min(len(times) - 1, int(len(times) * 0.99))] * 1000, 1) if times else None
                b["count"] = len(times)
                self.done.append(b)

    def snapshot(self):
        with self.lock:
            return list(self.done)


def follow_nginx(traffic, stopping):
    """Streams nginx's log into `traffic`, and starts again if the stream ends
    (for example, when the lb container restarts)."""
    while not stopping.is_set():
        process = subprocess.Popen(
            ["docker", "compose", "logs", "-f", "-t", "--no-log-prefix", "--since", str(int(time.time())), "lb"],
            cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
        for line in process.stdout:
            traffic.add(line)
            if stopping.is_set():
                break
        process.kill()
        stopping.wait(1)


def tick_forever(traffic, stopping):
    while not stopping.wait(0.5):
        traffic.tick()


# --- What happens inside: Prometheus and Docker, every 2 s -----------------------

def prometheus(query):
    """Instant query. Returns [(labels, value), ...], or [] if Prometheus didn't answer."""
    url = f"{PROMETHEUS}/api/v1/query?" + urllib.parse.urlencode({"query": query})
    try:
        result = json.load(urllib.request.urlopen(url, timeout=3))["data"]["result"]
    except (OSError, ValueError, KeyError):
        return []
    out = []
    for r in result:
        value = float(r["value"][1])
        out.append((r["metric"], None if value != value else value))  # NaN: nothing to divide
    return out


def one(query):
    result = prometheus(query)
    return result[0][1] if result else None


def tx_of(is_replica):
    """Transactions/s on the node that is the primary (0) or the standby (1) now. Each
    node reports its role; a dead node's exporter repeats its last one, so only nodes
    that are up count."""
    return ('sum(sum by (node) (rate(pg_stat_database_xact_commit{datname="shortener"}[10s]))'
            f' and on (node) (pg_replication_is_replica{{node!=""}} == {is_replica} and pg_up == 1))')


QUERIES = {
    "hit": '100 * sum(rate(cache_lookups_total{result=~"hit|negative_hit"}[10s]))'
           ' / sum(rate(cache_lookups_total[10s]))',
    "primary_tx": tx_of(0),
    "replica_tx": tx_of(1),
    "pool_wait": '1000 * histogram_quantile(0.99, sum by (le) (rate(db_pool_wait_seconds_bucket[10s])))',
    # Redis answers reads but refuses writes when it is out of memory.
    "refused": 'sum(rate(cache_writes_total{result="refused"}[10s]))',
    # How new codes are made: round trips to a shared id counter, and random codes already taken.
    "counter_calls": 'sum(rate(code_counter_calls_total[10s]))',
    "collisions": 'sum(rate(code_collisions_total[10s]))',
}

# The newest links, from the standby. Not ORDER BY created_at: it has no index,
# so that reads the whole table (~40 ms) on every poll. Each strategy's ids live
# in their own range (sequence and random below 10^10, ranges from 10^10,
# Snowflake from 10^15), so the newest of each range come from the primary-key
# index in well under a millisecond.
NEWEST_CODES = """
SELECT code FROM (
  (SELECT code, created_at FROM urls WHERE id < 10000000000 ORDER BY id DESC LIMIT 20)
  UNION ALL (SELECT code, created_at FROM urls WHERE id >= 10000000000 AND id < 1000000000000000 ORDER BY id DESC LIMIT 20)
  UNION ALL (SELECT code, created_at FROM urls WHERE id >= 1000000000000000 ORDER BY id DESC LIMIT 20)
) newest WHERE created_at > now() - interval '1 minute' ORDER BY created_at DESC LIMIT 20
"""
CODE = re.compile(r"[0-9a-zA-Z]{1,16}")

# The shards have no Prometheus exporter: ask each one. Transactions committed so
# far, and the links it holds (Postgres's running count: no scan of the table).
SHARD_STATS = """
SELECT xact_commit, (SELECT n_live_tup FROM pg_stat_user_tables WHERE relname = 'urls')
FROM pg_stat_database WHERE datname = current_database()
"""


def read_layout_file():
    """The layout file's lines ({"DB_SHARDS": "4", "DB_SHARDS_FROM": "3"}), or {} for the settings."""
    try:
        text = LAYOUT_FILE.read_text()
    except OSError:
        return {}
    lines = (line.strip() for line in text.splitlines())
    return dict(line.split("=", 1) for line in lines if "=" in line and not line.startswith("#"))


class Inside:
    def __init__(self):
        self.lock = threading.Lock()
        self.history = deque(maxlen=HISTORY // 2)
        self.containers = {}  # service or container name -> details
        self.latest = {}
        self.codes = []  # the newest links' codes, newest first
        self.commits = {shard: deque(maxlen=6) for shard in SHARDS}  # (time, xact_commit): ~10 s

    def poll(self):
        containers = self.read_containers()
        numbers = {key: one(query) for key, query in QUERIES.items()}
        cpu_by_ip = {labels.get("instance", "").split(":")[0]: value
                     for labels, value in prometheus('100 * rate(process_cpu_seconds_total{job="app"}[10s])')}
        for c in containers.values():
            if c["service"] == "ruby":
                c["cpu"] = cpu_by_ip.get(c.get("ip"))
        # Redis's own numbers, not the panel's setting: a limit changed by hand
        # (CONFIG SET maxmemory) shows here too.
        ok, out = run("docker", "compose", "exec", "-T", "cache", "sh", "-c",
                      "redis-cli DBSIZE && redis-cli INFO memory", timeout=5)
        lines = out.splitlines() if ok else []
        memory = dict(line.strip().split(":", 1) for line in lines[1:] if ":" in line)
        numbers["keys"] = int(lines[0]) if lines and lines[0].isdigit() else None
        numbers["mem_used"] = int(memory["used_memory"]) if "used_memory" in memory else None
        numbers["mem_max"] = int(memory["maxmemory"]) if "maxmemory" in memory else None
        ok, out = run("docker", "compose", "exec", "-T", standby_node(), "psql", "-U", "app", "-d", "shortener",
                      "-Atc", NEWEST_CODES, timeout=5)
        codes = [c for c in out.split() if CODE.fullmatch(c)] if ok else []
        numbers["shards"] = self.poll_shards(containers)
        numbers["shards_tx"] = sum(s["tx"] or 0 for s in numbers["shards"].values()) if numbers["shards"] else None
        numbers["layout_file"] = read_layout_file()
        numbers["primary"] = primary_node()
        numbers["watcher"] = watcher_state()
        numbers["t"] = int(time.time())
        with self.lock:
            self.containers = containers
            self.latest = numbers
            self.codes = codes
            self.history.append(numbers)

    def poll_shards(self, containers):
        """{"shard-0": {"tx": transactions/s over ~10 s, "links": n}, ...} for each running shard.
        Postgres reports a connection's commits up to a second late, so one 2-second
        step would jump about; the rate is over the last ~10 s, like Prometheus's."""
        running = [c["service"] for c in containers.values() if c["service"] in SHARDS and c["state"] == "running"]

        def ask(shard):
            ok, out = run("docker", "compose", "exec", "-T", shard, "psql", "-U", "app", "-d", "shortener",
                          "-Atc", SHARD_STATS, timeout=5)
            return shard, time.time(), out if ok else ""

        stats = {}
        with ThreadPoolExecutor(max_workers=len(SHARDS)) as pool:
            for shard, t, out in pool.map(ask, running):
                commits, _, links = out.partition("|")
                if not commits.isdigit():
                    continue
                seen = self.commits[shard]
                seen.append((t, int(commits)))
                (t0, c0), (t1, c1) = seen[0], seen[-1]
                stats[shard] = {"tx": (c1 - c0) / (t1 - t0) if t1 > t0 else None,
                                "links": int(links) if links.isdigit() else None}
        for shard in SHARDS:  # a stopped shard starts its count again from its next start
            if shard not in stats:
                self.commits[shard].clear()
        return stats

    @staticmethod
    def read_containers():
        ok, output = run("docker", "compose", "ps", "-a", "--format", "json", timeout=10)
        containers = {}
        if not ok:
            return containers
        for line in output.splitlines():
            try:
                c = json.loads(line)
            except ValueError:
                continue
            containers[c["Name"]] = {"name": c["Name"], "service": c["Service"], "state": c["State"],
                                     "health": c.get("Health", "")}
        apps = [name for name, c in containers.items() if c["service"] == "ruby"]
        if apps:
            ok, output = run("docker", "inspect", "-f",
                             "{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", *apps, timeout=10)
            for line in output.splitlines() if ok else []:
                name, _, ip = line.strip().lstrip("/").partition(" ")
                if name in containers:
                    containers[name]["ip"] = ip
        return containers

    def snapshot(self):
        with self.lock:
            return {"containers": list(self.containers.values()), "latest": self.latest,
                    "history": list(self.history), "codes": self.codes}


def poll_forever(inside, stopping):
    while not stopping.is_set():
        started = time.time()
        try:
            inside.poll()
        except Exception as e:  # keep polling; show the problem in the terminal
            log(f"poll failed: {e}")
        stopping.wait(max(0.2, 2 - (time.time() - started)))


# --- Actions ---------------------------------------------------------------------

class Lab:
    def __init__(self):
        self.lock = threading.Lock()  # one action at a time
        self.busy = None  # what's running now, shown on the page
        self.settings = {key: choices[0] for key, choices in SWITCHES.items()}
        self.k6 = None
        self.load = None  # {"rate": ..., "hot_share": ..., "since": ...}
        self.events = deque(maxlen=50)
        self.inside = None  # set in main(): the scan reads the newest codes from it
        self.watcher = None  # the scripts/watcher.sh this panel started (a Popen)

    # Each action: (label, what to watch, function returning (ok, output)).
    def actions(self, target):
        # Either node can be the primary: the leader record says which (db/node/start.sh).
        primary, standby = primary_node(), standby_node()
        # Where cache misses go, for the hints: the shards (the layout file wins while
        # it has lines), else the standby, else the primary.
        fallback = ""
        if read_layout_file() or self.settings["DB_SHARDS"] != "0":
            misses_tx = "each shard's tx/s"
        elif self.settings["READ_REPLICA_ENABLED"] == "true":
            misses_tx, fallback = "the standby's tx/s", " If the standby is down, the primary takes them."
        else:
            misses_tx = "the primary's tx/s"
        watcher = (("watcher-off", "Stop the watcher", "Killing the primary then leaves writes down until you start it.",
                    self.stop_watcher) if watcher_pid() else
                   ("watcher-on", "Start the watcher", "scripts/watcher.sh checks the primary every second and fails "
                    "over after 3 missed checks. Then kill the primary.", self.start_watcher))
        service = {
            "cache": [
                ("stop", "Stop Redis", f"Reads fall back to Postgres: {misses_tx} jumps.{fallback} Expect 0 errors.",
                 lambda: run("docker", "compose", "stop", "cache")),
                ("start", "Start Redis", "The circuit closes within ~5 s; hit rate climbs back as keys refill.",
                 lambda: run("docker", "compose", "start", "cache")),
                ("flush", "Empty the cache", f"Every read misses once, then hits: a short spike in {misses_tx}.",
                 lambda: run("docker", "compose", "exec", "-T", "cache", "redis-cli", "FLUSHALL")),
            ],
            primary: [
                ("scan", "Scan for links", "A scanner tries the next 5 numbers after each of the 20 newest codes. "
                 "Sequence and ranges: most guesses find a link. Random: none. Snowflake: the result says.",
                 self.scan),
                ("restart", "Restart the primary", "Writes fail for a few seconds (503), then recover without restarting the apps.",
                 lambda: run("docker", "compose", "restart", "--no-deps", primary)),
                ("stop", "Stop the primary", "Writes get 503 with Retry-After; reads carry on from the cache and the standby.",
                 lambda: run("docker", "compose", "stop", primary)),
                ("start", "Start the primary", "Writes recover within a second of Postgres being ready.",
                 lambda: run("docker", "compose", "start", primary)),
                ("kill", "Kill the primary", KILL_WATCH, lambda: run("docker", "compose", "kill", primary)),
                ("switchover", "Switch over", SWITCHOVER_WATCH, lambda: run("./scripts/switchover.sh")),
                watcher,
            ],
            standby: [
                ("stop", "Stop the standby", "Cache misses move to the primary. Turn the cache off first to make it count.",
                 lambda: run("docker", "compose", "stop", standby)),
                ("start", "Start the standby", "It streams from the primary within ~2 s (a node that was the primary "
                 "rewinds first); after ~5 s the circuit closes and reads return to it.",
                 lambda: run("docker", "compose", "start", standby)),
            ],
        }
        for shard in SHARDS:
            service[shard] = [
                ("stop", "Stop this shard", SHARD_STOP_WATCH, lambda shard=shard: run("docker", "compose", "stop", shard)),
                ("start", "Start this shard", SHARD_START_WATCH,
                 lambda shard=shard: run("docker", "compose", "start", shard)),
            ]
        if target in service:
            return service[target]
        if re.fullmatch(r"url-shortener-ruby-\d+", target):
            return [
                ("kill", "Kill this instance", "nginx retries the requests it was handling on another one; the others take its share.",
                 lambda: run("docker", "kill", target)),
                ("start", "Start this instance", "nginx finds it again within 5 s (it re-resolves Docker's DNS).",
                 lambda: run("docker", "start", target)),
            ]
        return []

    def scan(self):
        """scripts/code_scan.rb in an app container, from the newest codes."""
        codes = self.inside.snapshot()["codes"] if self.inside else []
        return run("docker", "compose", "exec", "-T", "ruby", "ruby", "-", self.settings["CODE_STRATEGY"], *codes,
                   stdin=(ROOT / "scripts" / "code_scan.rb").read_text(), timeout=30)

    def apply_settings(self, settings):
        self.settings = settings
        return run("docker", "compose", "up", "-d", "--wait", env=compose_env(settings))

    def warm(self):
        return run("k6", "run", "-q", "load/warm.js", timeout=600)

    def start_load(self, rate, hot_share):
        self.stop_load()
        args = ["k6", "run", "-q", "-e", f"RATE={rate}", "-e", "DURATION=60m"]
        if hot_share:
            args += ["-e", f"HOT_SHARE={hot_share}"]
        output = open(ROOT / "load" / "results" / "panel-k6.txt", "w")
        self.k6 = subprocess.Popen(args + ["load/load.js"], cwd=ROOT, stdout=output, stderr=subprocess.STDOUT)
        self.load = {"rate": rate, "hot_share": hot_share, "since": int(time.time())}
        return True, f"k6 pid {self.k6.pid}"

    def stop_load(self):
        if self.k6 and self.k6.poll() is None:
            self.k6.send_signal(signal.SIGINT)
            try:
                self.k6.wait(10)
            except subprocess.TimeoutExpired:
                self.k6.kill()
        self.k6 = None
        self.load = None
        return True, "stopped"

    def load_state(self):
        if self.k6 and self.k6.poll() is not None:  # k6 ended on its own
            self.k6, self.load = None, None
        return self.load

    def perform(self, label, function, watch="", show_output=False):
        """Runs one action in the background. False if another is still running."""
        with self.lock:
            if self.busy:
                return False
            self.busy = label
        annotate(label)

        def work():
            started = time.time()
            try:
                ok, output = function()
            except Exception as e:
                ok, output = False, str(e)
            took = time.time() - started
            self.events.appendleft({"t": int(started), "label": label, "ok": ok, "took": round(took, 1),
                                    "output": output[-400:], "watch": watch, "show_output": show_output})
            log(f"{label}: {'done' if ok else 'FAILED'} in {took:.1f} s{'' if ok else ' - ' + output[-200:]}")
            with self.lock:
                self.busy = None

        threading.Thread(target=work, daemon=True).start()
        return True

    def start_watcher(self):
        """scripts/watcher.sh in the background, its output in runtime/watcher.log."""
        if watcher_pid():
            return False, "a watcher runs already"
        with open(WATCHER_LOG, "w") as out:  # the child keeps its own copy of the file
            self.watcher = subprocess.Popen(["./scripts/watcher.sh"], cwd=ROOT, stdout=out, stderr=subprocess.STDOUT)
        time.sleep(1)
        if self.watcher.poll() is not None:
            return False, WATCHER_LOG.read_text()
        return True, "watching"

    def stop_watcher(self):
        pid = watcher_pid()
        if pid:
            os.kill(pid, signal.SIGTERM)  # it removes its pid file as it exits
        if self.watcher:
            try:
                self.watcher.wait(timeout=5)
            except subprocess.TimeoutExpired:
                return False, "the watcher didn't stop"
            self.watcher = None
        return True, "stopped" if pid else "not running"

    def restore(self):
        """Normal settings and every service running: what experiment.sh does at
        the end of every run. A watcher this panel started stops; the roles of db
        and db-replica stay as they are (Switch over swaps them)."""
        self.stop_load()
        if self.watcher:
            self.stop_watcher()
        log("Putting things back: normal settings, every service running...")
        ok, output = run("docker", "compose", "up", "-d", "--wait", env=compose_env({}))
        if not ok:
            log(f"docker compose up -d --wait failed: {output[-300:]}")


def annotate(text):
    """Marks the action on every Grafana panel (the "Experiments" layer)."""
    body = json.dumps({"time": int(time.time() * 1000), "tags": ["experiment", "panel"], "text": f"panel: {text}"})
    request = urllib.request.Request(f"{GRAFANA}/api/annotations", data=body.encode(), method="POST",
                                     headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(request, timeout=2).read()
    except OSError:
        pass  # Grafana isn't required


# --- HTTP ------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    lab = traffic = inside = None  # set in main()
    page = Path(__file__).with_name("index.html")

    def log_message(self, *args):  # quiet: the page polls every second
        pass

    def ours(self):
        """Rejects requests whose Host isn't this server (DNS rebinding)."""
        if self.headers.get("Host") in (f"127.0.0.1:{PORT}", f"localhost:{PORT}"):
            return True
        self.reply(403, {"error": "wrong Host"})
        return False

    def reply(self, status, body, content_type="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self.ours():
            return
        if self.path == "/":
            self.reply(200, self.page.read_bytes(), "text/html; charset=utf-8")
        elif self.path == "/api/state":
            lab = self.lab
            actions = {}
            for c in self.inside.snapshot()["containers"]:
                target = c["service"] if c["service"] != "ruby" else c["name"]
                actions[target] = [{"id": a, "label": label, "watch": watch} for a, label, watch, _ in lab.actions(target)]
            self.reply(200, {
                "now": int(time.time()), "busy": lab.busy, "settings": lab.settings, "switches": SWITCHES,
                "rates": RATES, "hot_shares": HOT_SHARES, "load": lab.load_state(),
                "events": list(lab.events),
                "traffic": self.traffic.snapshot(), "inside": self.inside.snapshot(), "actions": actions,
                "grafana": GRAFANA,
            })
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        if not self.ours():
            return
        # A page on another site can send a plain POST here, but not one with a
        # custom header: the browser would first ask us (CORS), and we never agree.
        if self.headers.get("X-Lab-Panel") != "1":
            self.reply(403, {"error": "missing X-Lab-Panel header"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length > 10_000:
            self.reply(413, {"error": "too large"})
            return
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            self.reply(400, {"error": "invalid JSON"})
            return

        lab = self.lab
        if self.path == "/api/action":
            target, action = str(body.get("target", "")), str(body.get("action", ""))
            match = [a for a in lab.actions(target) if a[0] == action]
            if not match:
                self.reply(400, {"error": f"unknown action {action!r} for {target!r}"})
                return
            _, label, watch, function = match[0]
            if target.startswith("url-shortener-ruby-"):
                label = label.replace("this instance", f"app {target.rsplit('-', 1)[1]}")
            label = label.replace("this shard", target)
            if target in ("db", "db-replica") and not action.startswith("watcher"):
                label = f"{label} ({target})"  # which node: either can be the primary
            # The scan's answer is its output; other actions show theirs only on failure.
            started = lab.perform(label, function, watch, show_output=action == "scan")
        elif self.path == "/api/settings":
            settings = {key: str(body.get(key, lab.settings[key])) for key in SWITCHES}
            bad = [key for key, value in settings.items() if value not in SWITCHES[key]]
            if bad:
                self.reply(400, {"error": f"invalid value for {', '.join(bad)}"})
                return
            if settings["DB_SHARDS"] != "0" and settings["CODE_STRATEGY"] != "random":
                self.reply(400, {"error": f"Shards take only random codes: {settings['CODE_STRATEGY']} makes codes "
                                          "from a counter in the one database. Choose one database first."})
                return
            changed = ", ".join(f"{k}={v}" for k, v in settings.items() if v != lab.settings[k]) or "no change"
            started = lab.perform(f"Apply settings: {changed}", lambda: lab.apply_settings(settings),
                                  "Compose recreates what changed: app instances (a few seconds of 502s), or Redis (empty: warm it).")
        elif self.path == "/api/load":
            rate, hot = body.get("rate"), body.get("hot_share", 0)
            if rate == 0:
                started = lab.perform("Stop load", lab.stop_load)
            elif rate in RATES and hot in HOT_SHARES:
                what = f"Start load: {rate} reads/s" + (f", {hot}% to 1% of codes" if hot else "")
                started = lab.perform(what, lambda: lab.start_load(rate, hot))
            else:
                self.reply(400, {"error": "rate must be one of " + ", ".join(map(str, RATES))})
                return
        elif self.path == "/api/warm":
            started = lab.perform("Warm the cache (every code once)", lab.warm,
                                  "Takes ~20 s; hit rate should then stay near 100% under load.")
        else:
            self.reply(404, {"error": "not found"})
            return
        self.reply(202 if started else 409, {"ok": started, "busy": lab.busy})


def stop(*_):
    raise KeyboardInterrupt  # Ctrl-C or SIGTERM: leave serve_forever and clean up


def main():
    ok, output = run("docker", "compose", "ps", "--status", "running", "-q", "lb", timeout=10)
    if not ok or not output:
        sys.exit("The stack isn't running. Start it first: docker compose up -d")

    # The port first: a second panel must stop here, before it changes the stack
    # under the one already running.
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        sys.exit(f"Port {PORT} is taken ({e.strerror}): is a panel running already? Stop it with Ctrl-C first.")
    server.daemon_threads = True

    lab = Lab()
    log("Applying the panel's starting settings (rate limiter off: k6 sends every write from one IP)...")
    ok, output = lab.apply_settings(lab.settings)
    if not ok:
        sys.exit(f"docker compose up -d --wait failed:\n{output}")

    stopping = threading.Event()
    traffic, inside = Traffic(), Inside()
    for target, args in ((follow_nginx, (traffic, stopping)), (tick_forever, (traffic, stopping)),
                         (poll_forever, (inside, stopping))):
        threading.Thread(target=target, args=args, daemon=True).start()

    lab.inside = inside
    Handler.lab, Handler.traffic, Handler.inside = lab, traffic, inside
    # Explicitly, for Ctrl-C too: a process started in the background begins with
    # Ctrl-C ignored, and Python keeps it that way unless told otherwise.
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    log(f"Control panel: http://localhost:{PORT}   (Ctrl-C stops it and puts normal settings back)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stopping.set()
        server.server_close()
        lab.restore()
        log("Done.")


if __name__ == "__main__":
    main()
