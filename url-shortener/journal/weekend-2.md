# Weekend 2: Scale it, measure it, break it

In progress (started December 6, 2026). Progress: [CHECKLIST.md](../CHECKLIST.md).
Full numbers: the Results section of the [README](../README.md#results).

## Results so far

| Setup | Ceiling (reads/s, p99 < 100 ms) | First thing to saturate |
| --- | --- | --- |
| 1 Ruby instance (1 vCPU), no cache | ~3,300 | The app's one core; Postgres at ~20% |
| 3 Ruby instances (1 vCPU each), no cache | ~6,000 | All three app cores; Postgres at ~60–77% |

## What we added

- **k6 load test** ([load/load.js](../load/load.js)): 100 reads per write at a fixed
  arrival rate, so a slow server shows up as latency and dropped requests rather
  than a quietly lower request rate. [scripts/ceiling.sh](../scripts/ceiling.sh) steps
  the rate and samples container CPU.
- **Prometheus + Grafana** on :9090 and :3000: request rate, latency, status codes,
  app CPU, DB pool use, Postgres connections and transactions.
- **3 app instances** behind nginx. nginx and Prometheus both find new instances
  through Docker DNS, with no restart.
- **Container hardening**: the app runs as an unprivileged user on a read-only
  filesystem with all Linux capabilities dropped; published ports bind to 127.0.0.1.

## Lessons

- **Measure before optimizing.** The plan's next step was a cache, but the baseline
  showed the app's CPU, not Postgres, was the limit. A cache would have barely helped.
- **Overload looks like waiting, not errors.** At 4,000 req/s on one instance: 0%
  errors, but the median request took 353 ms instead of 0.6 ms.
- **The app can't see its own queue.** At 2,000 req/s the app measured p99 1.9 ms;
  k6 measured 10.9 ms. Time spent in nginx, the network and waiting for a free Puma
  thread is invisible from inside the app.
- **Fixing one limit uncovers the next.** Scaling the app exposed nginx's 1,024
  connections per worker. Past that, throughput *collapsed* (1,500 req/s at a
  10,000 target, less than one instance): slow responses made clients open more
  connections, which made everything slower.
- **Know when the test rig is the bottleneck.** Above ~8,000 req/s, failures come
  from macOS's 128-connection listen queue in front of Docker, not from the system.
- **Scaling isn't linear on shared hardware.** 3 instances gave 1.8x, because each
  request cost about twice the CPU. Probably the containers, k6 and Docker share the
  same 12 cores; not yet proven.

## What broke

| Symptom | Cause | Fix |
| --- | --- | --- |
| nginx config edits didn't reach the container | Single-file bind mount stays on the old file after an editor replaces it | Mount the folder |
| 5xx panel axis showed 0–10,000% | All-zero data and no max: Grafana picked 0–100 for a 0–1 ratio | Soft max of 5% |
| Throughput collapsed above 6,000 req/s with 3 instances | nginx `worker_connections 1024` | Raised to 8,192 |
| App crashed on startup after hardening | Read-only filesystem; Bundler tried to update `Gemfile.lock` at boot | Lockfile with checksums, frozen bundle at build time |
| `connection refused` above ~8,000 req/s | macOS listen queue (128) in Docker Desktop's port forwarder | Not fixed: run k6 inside Docker |
