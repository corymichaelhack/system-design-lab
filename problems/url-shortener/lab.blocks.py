"""What the conductor needs to know about the link shortener's later blocks: which
containers each block is, which of the app's switches it turns on, and how it is
measured. The containers themselves are in lab.compose.yaml, next to this file.

The conductor (lab/conductor/conductor.py) loads this file and stays general. It
starts and stops the containers named here, and when the board changes the app's
switches, it restarts the app servers one at a time so they pick them up.

Python standard library only, like the conductor.
"""
import json
import threading
import time
from collections import deque
from pathlib import Path

# A block that is a container of its own.
#   services: its names in lab.compose.yaml. The container is always "lab-" + name.
#   env:      what the app servers are started with while the block is on the board.
#   name:     what the lab's log calls it.
#   image:    what Docker downloads the first time. None: it runs the app server's own
#             image, which the lab builds.
#   built:    True when image is one the lab builds itself the first time, from the
#             folder that lab.compose.yaml names.
#   needs:    a block it can't work without. It only runs while that one is on the board.
#   fresh:    the volumes in lab.compose.yaml that the block must find empty each time
#             it starts. The conductor deletes them before the block starts and after it stops.
#   fill:     a job in lab.compose.yaml that the conductor runs once the block's containers
#             are up, to put the links in them. Until it is done, the app servers aren't told.
#   begin:    what the conductor tells each of the block's containers before the fill job
#   mark:     runs, and once it has finished: two small empty tables, kept with the links.
#             They go when the volume goes.
#   full:     a question for each container: how many of the two are there? 0: never
#             filled. 2: full. 1: a fill began and did not finish, so the block starts over.
#   rests:    blocks that don't run while this one does.
#   one:      True when "Switch it off" stops one of its containers, not all of them.
#   takes:    the app's switches that this block's own container reads too. When one
#             changes, the conductor starts the container again, after the app servers.
BLOCKS = {
    "cache": {"services": ["cache"], "env": {"CACHE_ENABLED": "true"}, "name": "the cache", "image": "redis:8"},
    # Each click leaves a note in the queue, and the counter adds the notes up in the database.
    "queue": {"services": ["queue"], "env": {"CLICKS_ENABLED": "true"}, "name": "the click queue", "image": "redis:8"},
    "worker": {"services": ["worker"], "env": {}, "name": "the click counter", "image": None, "needs": "queue",
               "takes": ["DB_SHARDS"]},
    # A second Postgres that follows the first (db/node/start.sh). While it is on the
    # board the app servers ask it first when they look a link up. It starts by copying
    # everything, from an empty folder: a copy that was away for a while may have missed
    # more changes than the database still keeps for it, and could never catch up.
    "replica": {"services": ["db-copy"], "env": {"READ_REPLICA_ENABLED": "true"}, "name": "the database copy",
                "image": "postgres:17", "fresh": ["links-copy"]},
    # Asks the database in charge a question every second, and puts the copy in charge
    # when it stops answering (blocks/watchdog/watchdog.sh). It changes nothing about
    # the app servers: they already try both databases and take the one in charge.
    "watcher": {"services": ["watchdog"], "env": {}, "name": "the watchdog", "image": "lab-url-shortener/watchdog",
                "built": True, "needs": "replica"},
    # Three small databases in place of the one. Not a block on the page: it is the
    # Database block's choice "Store the links in" (GROUPS below). The lab keeps no copy
    # of each shard, to go easy on your computer, so the copy and the watchdog rest.
    "shards": {"services": ["shard-0", "shard-1", "shard-2"], "env": {"DB_SHARDS": "3"}, "name": "the shards",
               "image": "postgres:17", "fresh": ["shard-0", "shard-1", "shard-2"], "fill": "shard-fill",
               "begin": "CREATE TABLE IF NOT EXISTS lab_filling ()",
               "mark": "CREATE TABLE IF NOT EXISTS lab_filled ()",
               "full": "SELECT (to_regclass('public.lab_filling') IS NOT NULL)::int"
                       " + (to_regclass('public.lab_filled') IS NOT NULL)::int",
               "rests": ["replica", "watcher"], "one": True},
}

# The database and its copy can swap places. The leader record (lab/runtime/db/primary)
# names the one in charge, and both start scripts read it (db/node/start.sh).
#   STANDBY:  the block that can take the database's place.
#   WATCHDOG: the block that puts it there. When the lab itself moves the two back, it
#             stops this block first, or it would take the move for a crash and step in.
STANDBY = "replica"
WATCHDOG = "watcher"

# Every switch the app servers have, and its value when nothing on the board changes it.
APP_ENV = {"CACHE_ENABLED": "false", "CACHE_FALLBACK": "false", "CLICKS_ENABLED": "false",
           "RATE_LIMIT_ENABLED": "false", "READ_REPLICA_ENABLED": "false", "DB_SHARDS": "0"}

# A choice on the board that is one of the app's switches.
#   env:    the switch, and its value for each choice.
#   needs:  the block the choice is about. Without it the switch keeps its usual
#           value, so changing the choice restarts nothing.
SETTINGS = {
    "fallback": {"env": "CACHE_FALLBACK", "values": {False: "false", True: "true"}, "needs": "cache"},
    # The limit on new links keeps one small count for each person, and keeps it in the
    # cache's Redis, where every app server sees the same count.
    "limiter": {"env": "RATE_LIMIT_ENABLED", "values": {False: "false", True: "true"}, "needs": "cache"},
}

# A choice on the board that is a program of its own, sending requests of its own
# through the front door. The choice is how many it sends a second; 0 is none.
#   service: its name in lab.compose.yaml, and what the front door's log calls it.
#   env:     the variable that carries the rate to its container.
#   name:    what the lab's log calls it.
#   image:   what Docker downloads the first time.
#   most:    how many of its requests may be saved (answered 201) and still be in the
#            database before the lab stops it and clears them out. A million fake links
#            is about 170 MB of your disk, and a spammer left running overnight would fill it.
#   saved:   how the database counts what it saved. The conductor asks once, when it
#            starts, because its own count starts at zero then (blocks/spammer/spammer.js
#            makes the addresses this looks for).
SENDERS = {
    "flood": {"service": "spammer", "env": "SPAM_RATE", "name": "the spammer", "image": "grafana/k6:1.4.2",
              "most": 1_000_000,
              "saved": "SELECT count(*) FROM urls WHERE long_url LIKE 'https://spam.example/%'"},
}

# A choice on the board that is a group of containers of its own. The group is an
# entry in BLOCKS that the page never names as a block: the choice puts it on the
# board, or takes it off.
#   block:  its entry in BLOCKS.
#   values: the choice's values, and whether the group runs for each.
GROUPS = {
    "shards": {"block": "shards", "values": {1: False, 3: True}},
}

# What you can do to a block besides adding and removing it. A block that is
# switched off stays on the board, and the app servers still expect it.
ACTIONS = {("cache", "stop"), ("cache", "start"), ("worker", "stop"), ("worker", "start"),
           ("shards", "stop"), ("shards", "start")}


def read_cfg(cfg, top=None):
    """The board's choices, checked. Choices this file doesn't know are an error.
    top: the most requests a second this computer can send, when the lab knows it."""
    if cfg is None:
        return {}
    if not isinstance(cfg, dict) or not set(cfg) <= set(SETTINGS) | set(SENDERS) | set(GROUPS):
        raise ValueError("unknown choices")
    for key, value in cfg.items():
        if key in SENDERS:
            if type(value) is not int or value < 0 or (top is not None and value > top):
                raise ValueError(f"{key} must be 0 to {top}")
        elif key in GROUPS:
            if type(value) is not int or value not in GROUPS[key]["values"]:
                raise ValueError(f"{key} has no such choice")
        # True == 1 in Python, so check the type too.
        elif not any(value is v for v in SETTINGS[key]["values"]):
            raise ValueError(f"{key} has no such choice")
    return dict(cfg)


def board(blocks, cfg=None):
    """Everything a design puts on the board: its blocks, and each group that one of
    its choices asks for."""
    out = set(blocks)
    for key, group in GROUPS.items():
        if group["values"].get((cfg or {}).get(key)):
            out.add(group["block"])
    return out


def running(blocks, cfg=None):
    """The blocks of a design that run. A block that needs another one rests without it
    (the click counter needs the queue): it stays on the board and nothing of it runs.
    So does a block that another one on the board sends to rest (rests, in BLOCKS)."""
    on = board(blocks, cfg)
    resting = {name for name, b in BLOCKS.items() if b.get("needs") and b["needs"] not in on}
    for name in on & set(BLOCKS):
        resting |= set(BLOCKS[name].get("rests", []))
    return on - resting


def app_env(blocks, cfg=None):
    """The app servers' switches for a set of blocks and the board's choices."""
    env = dict(APP_ENV)
    for block in sorted(blocks):
        env.update(BLOCKS.get(block, {}).get("env", {}))
    for key, value in (cfg or {}).items():
        setting = SETTINGS.get(key)
        if setting and setting["needs"] in blocks:
            env[setting["env"]] = setting["values"][value]
    return env


class RedisCounters:
    """A Redis container's own counters, asked once a second with redis-cli.

    Redis counts every lookup it answered (a hit) and every one it could not (a
    miss). The share answered from memory is hits out of both, over the last few
    seconds."""

    def __init__(self, container):
        self.container = container
        self.lock = threading.Lock()
        self.samples = deque(maxlen=6)   # (when, hits, misses, keys)

    def db_queries(self):
        return 0   # asks Redis, not the database

    def poll_forever(self, run, containers):
        while True:
            row = None
            if containers.running(self.container):
                ok, out = run("docker", "exec", self.container, "redis-cli", "info", timeout=5)
                if ok:
                    row = self.read(out)
            with self.lock:
                # No answer, or counters that went backwards (Redis restarted): start again.
                if row is None or (self.samples and row[1] + row[2] < self.samples[-1][1] + self.samples[-1][2]):
                    self.samples.clear()
                if row:
                    self.samples.append(row)
            time.sleep(1)

    @staticmethod
    def read(info):
        found = {}
        for line in info.splitlines():
            key, _, value = line.partition(":")
            found[key] = value.strip()
        try:
            # "db0:keys=1234,expires=1234,..." is missing while Redis holds nothing.
            keys = int(found["db0"].split(",")[0].split("=")[1]) if "db0" in found else 0
            return time.time(), int(found["keyspace_hits"]), int(found["keyspace_misses"]), keys
        except (KeyError, ValueError, IndexError):
            return None

    def now(self):
        with self.lock:
            s = list(self.samples)
        if len(s) < 2:
            return {"hit": None, "keys": s[-1][3] if s else None, "lookups": 0}
        (t0, h0, m0, _), (t1, h1, m1, keys) = s[max(0, len(s) - 4)], s[-1]
        asked = (h1 - h0) + (m1 - m0)
        return {"hit": round((h1 - h0) / asked, 4) if asked > 0 else None, "keys": keys,
                "lookups": round(asked / (t1 - t0), 1) if t1 > t0 else 0}


class Sampled:
    """A number asked for once a second, kept for a few seconds so it can say how fast it changes."""

    def __init__(self):
        self.lock = threading.Lock()
        self.samples = deque(maxlen=6)   # (when, ...)

    def read(self, run, containers):
        """One sample, or None when there is nothing to ask right now."""
        raise NotImplementedError

    def poll_forever(self, run, containers):
        while True:
            row = self.read(run, containers)
            with self.lock:
                if row is None:
                    self.samples.clear()
                else:
                    self.samples.append((time.time(), *row))
            time.sleep(1)

    def db_queries(self):
        """How many transactions a second this measurement costs the app's database. The
        lab leaves them out of "Database lookups a second"."""
        return 0

    def window(self):
        """The newest sample and one from about three seconds before it, or None."""
        with self.lock:
            s = list(self.samples)
        return (s[max(0, len(s) - 4)], s[-1]) if s else None


class ClickQueue(Sampled):
    """The click queue's own numbers: how many clicks wait in it, and how many arrive
    a second. The queue is a Redis stream called "clicks". Redis knows how long it is
    and how many notes were ever added. The counter removes a note once it is counted,
    so the length is the number of clicks still waiting."""

    def __init__(self, container):
        super().__init__()
        self.container = container

    def read(self, run, containers):
        if not containers.running(self.container):
            return None
        ok, out = run("docker", "exec", self.container, "redis-cli", "XINFO", "STREAM", "clicks", timeout=5)
        if not ok:
            return None
        if "no such key" in out:
            return 0, 0   # nobody has clicked yet, so there is no stream
        lines = out.splitlines()   # a name on one line, its value on the next
        try:
            return tuple(int(lines[lines.index(name) + 1]) for name in ("length", "entries-added"))
        except (ValueError, IndexError):
            return None

    def now(self):
        w = self.window()
        if not w:
            return {"waiting": None, "added": None}
        (t0, _, a0), (t1, waiting, a1) = w
        return {"waiting": waiting, "added": round(max(0, a1 - a0) / (t1 - t0), 1) if t1 > t0 else None}


class ClicksCounted(Sampled):
    """What the click counter has saved: the sum of every link's clicks, asked of
    Postgres itself. Only asked while the click queue runs. The table has one row for
    each link that was ever clicked, 100,000 at most here, which Postgres adds up in a
    few milliseconds."""

    def db_queries(self):
        # Each time it asks, Postgres counts two transactions: one for connecting and one
        # for the question (measured: 20 questions added 40). How often it really asks
        # comes from the samples' own times. (The lab takes them off the database's
        # number. After a switch they land on the copy, whose number is then 2 too high.)
        with self.lock:
            s = list(self.samples)
        if len(s) < 2 or time.time() - s[-1][0] > 3:
            return 0
        return 2 * (len(s) - 1) / (s[-1][0] - s[0][0])

    def read(self, run, containers):
        node = containers.primary   # the database in charge: the counter saves there
        if not (containers.running("lab-queue") and containers.running(node)):
            return None
        ok, out = run("docker", "exec", "-i", node, "psql", "-U", "app", "-d", "shortener", "-At", "-q",
                      "-c", "SELECT coalesce(sum(clicks), 0) FROM click_counts", timeout=5)
        return (int(out.strip()),) if ok and out.strip().isdigit() else None

    def now(self):
        w = self.window()
        if not w:
            return {"total": None, "counted": None}
        (t0, n0), (t1, n1) = w
        return {"total": n1, "counted": round(max(0, n1 - n0) / (t1 - t0), 1) if t1 > t0 else None}


class Standby(Sampled):
    """The database copy's own numbers, asked of the copy itself: whether it is a standby
    or in charge, whether it is following the database right now, and how many lookups
    a second it answers.

    A standby holds one connection to its primary, and the changes arrive over it. While
    that connection is up, Postgres lists it in pg_stat_wal_receiver as "streaming". A
    standby is "in recovery" until it is promoted: then it is in charge, and takes
    writes. The lookups are its counter of finished transactions, like the database's
    own. Asked through the "postgres" database, so that asking adds nothing to the count."""

    def __init__(self, container):
        super().__init__()
        self.container = container

    def read(self, run, containers):
        if not containers.running(self.container):
            return None
        ok, out = run("docker", "exec", "-i", self.container, "psql", "-U", "app", "-d", "postgres", "-At", "-q",
                      "-c", "SELECT coalesce((SELECT status FROM pg_stat_wal_receiver), 'alone'), "
                            "pg_is_in_recovery(), xact_commit + xact_rollback "
                            "FROM pg_stat_database WHERE datname = 'shortener'",
                      timeout=5)
        parts = out.strip().split("|")
        if not ok or len(parts) != 3 or not parts[2].isdigit():
            return None
        return parts[0] == "streaming", parts[1] == "t", int(parts[2])

    def now(self):
        w = self.window()
        if not w:
            return {"following": None, "standby": None, "perSecond": None}
        (t0, _, _, n0), (t1, following, standby, n1) = w
        # Less one a second: the health check (pg_isready in lab.compose.yaml), as for the database.
        return {"following": following, "standby": standby,
                "perSecond": round(max(0.0, (n1 - n0) / (t1 - t0) - 1), 1) if t1 > t0 else None}


class Shards(Sampled):
    """Each shard's own numbers, asked of each shard once a second: how many lookups and
    saves a second it handles, and the clicks counted on it. A link's click count lives
    on the shard that holds the link, so the total is the sum over the shards."""

    def __init__(self, containers):
        super().__init__()
        self.names = containers

    def read(self, run, containers):
        if not any(containers.running(name) for name in self.names):
            return None
        row = []
        for name in self.names:
            done = clicks = None
            if containers.running(name):
                ok, out = run("docker", "exec", "-i", name, "psql", "-U", "app", "-d", "shortener", "-At", "-q",
                              "-c", "SELECT (SELECT xact_commit + xact_rollback FROM pg_stat_database "
                                    "WHERE datname = 'shortener'), (SELECT coalesce(sum(clicks), 0) FROM click_counts)",
                              timeout=5)
                parts = out.strip().split("|")
                if ok and len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    done, clicks = int(parts[0]), int(parts[1])
            row.append((done, clicks))
        return (tuple(row),)

    def now(self):
        w = self.window()
        if not w:
            return {"perSecond": [None] * len(self.names), "total": None, "counted": None}
        (t0, before), (t1, after) = w
        span = t1 - t0
        # Less three a second: the health check (pg_isready in lab.compose.yaml), and this
        # question itself, which Postgres counts as two (one for connecting, one for asking).
        each = [round(max(0.0, (b[0] - a[0]) / span - 3), 1) if span > 0 and a[0] is not None and b[0] is not None else None
                for a, b in zip(before, after)]
        # With a shard off, the total is not known, and the counter waits for that shard anyway.
        total = sum(b[1] for b in after) if all(b[1] is not None for b in after) else None
        was = sum(a[1] for a in before) if all(a[1] is not None for a in before) else None
        counted = round(max(0, total - was) / span, 1) if span > 0 and total is not None and was is not None else None
        return {"perSecond": each, "total": total, "counted": counted}


class Watchdog:
    """What the watchdog itself wrote down after its last check (blocks/watchdog/watchdog.sh):
    which database it watches, how many checks in a row got no answer, and its last switch.
    It writes a small file next to the leader record, and this reads it once a second."""

    NAMES = {"db": "db", "db-copy": "replica"}   # the watchdog's names for the two -> their blocks

    def __init__(self, container):
        self.container = container
        self.file = Path(__file__).resolve().parents[2] / "lab" / "runtime" / "db" / "watchdog.json"
        self.lock = threading.Lock()
        self.seen = None

    def db_queries(self):
        return 0   # it asks through the "postgres" database, which the lab doesn't count

    def poll_forever(self, run, containers):
        while True:
            seen = None
            if containers.running(self.container):
                try:
                    seen = self.checked(json.loads(self.file.read_text()))
                except (OSError, ValueError):
                    seen = None
            with self.lock:
                self.seen = seen
            time.sleep(1)

    @classmethod
    def checked(cls, doc):
        """The file's content, taken apart and checked. A container wrote it, so nothing in
        it is trusted: names must be the two this file knows, and numbers must be numbers.
        None for a file that is old (the watchdog has not checked yet, or is stuck) or wrong."""
        def number(v):
            return type(v) in (int, float) and v == v and abs(v) != float("inf")

        def count(v):
            return v if type(v) is int and 0 <= v <= 1000 else None

        def name(v):
            return cls.NAMES.get(v) if isinstance(v, str) else None

        if not isinstance(doc, dict) or not number(doc.get("at")) or time.time() - doc["at"] > 5:
            return None
        if name(doc.get("watching")) is None:
            return None
        last, switch = doc.get("last"), None
        # died: when Docker saw the old database stop. missed: the first check with no
        # answer. noticed: the last one, when the watchdog stepped in. promoted: when the
        # other database took writes.
        if isinstance(last, dict) and name(last.get("from")) and name(last.get("to")) \
                and all(number(last.get(k)) for k in ("missed", "noticed", "promoted")):
            switch = {"from": name(last["from"]), "to": name(last["to"]),
                      "died": last["died"] if number(last.get("died")) else None,
                      **{k: last[k] for k in ("missed", "noticed", "promoted")}}
        return {"watching": name(doc["watching"]), "misses": count(doc.get("misses")),
                "most": count(doc.get("most")), "last": switch}

    def now(self):
        with self.lock:
            seen = self.seen
        return dict(seen) if seen else {"watching": None, "misses": None, "most": None, "last": None}


def probes():
    """One measurement per block that has its own numbers."""
    return {"cache": RedisCounters("lab-cache"), "queue": ClickQueue("lab-queue"), "worker": ClicksCounted(),
            "replica": Standby("lab-db-copy"), "watcher": Watchdog("lab-watchdog"),
            "shards": Shards([f"lab-{svc}" for svc in BLOCKS["shards"]["services"]])}
