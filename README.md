# System design lab

Hands-on builds of classic system design interview problems. Each one runs locally
with Docker, gets load tested, and gets broken on purpose so the trade-offs are
measured, not memorized.

| Problem | Status | Implementations | Headline result |
| --- | --- | --- | --- |
| [URL shortener](url-shortener/) | Weekend 1 done ([checklist](url-shortener/CHECKLIST.md)) | Ruby; TypeScript, Go, Rust planned | 1 → 3 Ruby instances: 3,300 → 6,000 reads/s |

## Prerequisites

- Docker Desktop or OrbStack (every service and every language runs in a container,
  so you don't need Ruby, Node, Go or Rust installed locally)
- k6 for load testing (`brew install k6`), from Weekend 2 on
- Python 3 for JSON parsing in the smoke checks and throughput sweep scripts
