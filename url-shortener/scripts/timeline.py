"""A second-by-second picture of one experiment, in STEP-second rows.

    docker compose logs -t --no-log-prefix --since START --until END lb |
      python3 scripts/timeline.py START END STEP EVENTS_FILE

What users saw comes from nginx's access log: every request with its status and
time, including 502s the apps never see, and requests nginx retried on another
instance. What happened inside comes from Prometheus. EVENTS_FILE has one
"<epoch> <label>" line per fault or recovery; each label shows on its row.
Written by scripts/experiment.sh; usable on its own for any window.
"""
import json
import math
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone

start, end, step = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
rows_total = (end - start) // step + 1

events = {}
with open(sys.argv[4]) as f:
    for line in f:
        if line.strip():
            t, label = line.rstrip("\n").split(" ", 1)
            events.setdefault((int(t) - start) // step, []).append(label)

# nginx's "timed" format (nginx/conf.d/default.conf), after Docker's timestamp:
# 2026-12-07T00:33:13.1Z 172.18.0.1 "GET /100wW8 HTTP/1.1" 302 upstream=172.18.0.7:8000 total=0.001s app=0.001s
LINE = re.compile(r'^(\S+) \S+ "(\S+) (\S+) [^"]*" (\d{3}) upstream=(.*?) total=([\d.]+)s')


def empty():
    return {"read_ok": 0, "read_err": 0, "write_ok": 0, "limited": 0, "write_err": 0, "retried": 0, "times": []}


rows = [empty() for _ in range(rows_total)]
for line in sys.stdin:
    m = LINE.match(line)
    if not m:
        continue
    stamp, method, path, status, upstream, total = m.groups()
    if path in ("/healthz", "/metrics"):
        continue
    t = int(datetime.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp())
    if not start <= t <= end:
        continue
    row = rows[(t - start) // step]
    status = int(status)
    if method == "POST":
        kind = "write_ok" if status == 201 else "limited" if status == 429 else "write_err"
    else:
        kind = "read_ok" if status < 400 else "read_err"
    row[kind] += 1
    row["retried"] += "," in upstream  # nginx tried more than one instance
    row["times"].append(float(total))


def prometheus(query):
    url = "http://localhost:9090/api/v1/query_range?" + urllib.parse.urlencode(
        {"query": query, "start": start, "end": end, "step": step})
    try:
        result = json.load(urllib.request.urlopen(url, timeout=10))["data"]["result"]
    except OSError:
        return {}
    return {(int(t) - start) // step: float(v) for t, v in result[0]["values"]} if result else {}


inside = {
    "hit %": prometheus('100 * sum(rate(cache_lookups_total{result=~"hit|negative_hit"}[10s]))'
                        ' / sum(rate(cache_lookups_total[10s]))'),
    "primary tx/s": prometheus('sum(rate(pg_stat_database_xact_commit{datname="shortener",role="primary"}[10s]))'),
    "replica tx/s": prometheus('sum(rate(pg_stat_database_xact_commit{datname="shortener",role="replica"}[10s]))'),
    "apps up": prometheus('count(up{job="app"} == 1)'),
    # 100% = one full core, the most one instance can use (1 vCPU each).
    "busiest app %": prometheus('100 * max(rate(process_cpu_seconds_total{job="app"}[10s]))'),
}


def p99_ms(times):
    if not times:
        return "-"
    times = sorted(times)
    return f"{times[min(len(times) - 1, int(len(times) * 0.99))] * 1000:.0f}"


def inside_cell(value):
    # Missing, or NaN when there was nothing to divide (e.g. no cache lookups at all).
    if value is None or math.isnan(value):
        return f"{'-':>12}"
    return f"{value:>12.0f}"


head = ["t(s)", "reads/s", "read errs", "writes/s", "429s", "write errs", "retried", "p99 ms", *inside]
print("  ".join(f"{h:>12}" if i else f"{h:>5}" for i, h in enumerate(head)))
totals = empty()
for i, row in enumerate(rows):
    for key in ("read_err", "write_err", "limited", "retried"):
        totals[key] += row[key]
    cells = [f"{i * step:>5}",
             f"{row['read_ok'] / step:>12.0f}", f"{row['read_err']:>12}",
             f"{row['write_ok'] / step:>12.1f}", f"{row['limited']:>12}", f"{row['write_err']:>12}",
             f"{row['retried']:>12}", f"{p99_ms(row['times']):>12}"]
    cells += [inside_cell(series.get(i)) for series in inside.values()]
    note = "  <- " + "; ".join(events[i]) if i in events else ""
    print("  ".join(cells) + note)

print(f"\nTotals: {totals['read_err']} read errors, {totals['write_err']} write errors, "
      f"{totals['limited']} rate-limited (429), {totals['retried']} retried by nginx on another instance.")
print("reads/s and writes/s are successful requests per second; the other request columns are counts per row.")
print("p99 is nginx's total time for every request in the row: what clients waited.")
