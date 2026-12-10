"""What the conductor needs to know about the link shortener's later blocks: which
containers each block is, which of the app's switches it turns on, and how it is
measured. The containers themselves are in lab.compose.yaml, next to this file.

The conductor (lab/conductor/conductor.py) loads this file and stays general. It
starts and stops the containers named here, and when the board changes the app's
switches, it restarts the app servers one at a time so they pick them up.

Python standard library only, like the conductor.
"""
import threading
import time
from collections import deque

# A block that is a container of its own.
#   services: its names in lab.compose.yaml. The container is always "lab-" + name.
#   env:      what the app servers are started with while the block is on the board.
#   name:     what the lab's log calls it.
#   image:    what Docker downloads the first time (the lab never builds these).
BLOCKS = {
    "cache": {"services": ["cache"], "env": {"CACHE_ENABLED": "true"}, "name": "the cache", "image": "redis:8"},
}

# Every switch the app servers have, and its value when nothing on the board changes it.
APP_ENV = {"CACHE_ENABLED": "false"}


def app_env(blocks):
    """The app servers' switches for a set of blocks."""
    env = dict(APP_ENV)
    for block in sorted(blocks):
        env.update(BLOCKS.get(block, {}).get("env", {}))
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


def probes():
    """One measurement per block that has its own numbers."""
    return {"cache": RedisCounters("lab-cache")}
