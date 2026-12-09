// Performance test: measures throughput, latency and errors at a fixed arrival rate,
// with 100 reads per write (the Weekend 1 ratio). Run smoke.sh first for API correctness;
// this test checks response statuses, not response fields, redirect destinations or expiry.
// k6 can generate traffic without checks or thresholds. We add status checks as endpoint
// assertions, and thresholds make failed checks or performance targets fail the run.
// ceiling.sh runs this same test repeatedly at increasing rates to find saturation.
//
//   k6 run load/load.js                       # 200 reads/s for 30s against :8080
//   k6 run -e RATE=1000 -e DURATION=1m load/load.js
//   k6 run -e HOT_SHARE=90 -e HOT_KEYS=1000 load/load.js   # 90% of reads to 1,000 codes
//
// Run from the url-shortener folder after ./scripts/seed.sh has written load/codes.json.
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE || 'http://localhost:8080';
const RATE = Number(__ENV.RATE || 200);            // reads per second
const WRITE_RATE = Math.max(1, Math.round(RATE / 100));
const DURATION = __ENV.DURATION || '30s';
// Hot keys: HOT_SHARE percent of reads go to the first HOT_KEYS codes in
// codes.json (default 1% of them); the rest pick from all codes. 0 = every code
// equally likely, as before.
const HOT_SHARE = Number(__ENV.HOT_SHARE || 0);

// SharedArray loads the 100k codes once and shares them read-only across all
// virtual users, instead of one copy per user.
// k6 sends every request from one IP, so with the app's rate limiter on, nearly
// every write is refused (429). Counted separately so the summary can say why.
const rateLimited = new Counter('rate_limited');

const codes = new SharedArray('codes', () => JSON.parse(open('./codes.json')));
const HOT_KEYS = Math.min(codes.length, Number(__ENV.HOT_KEYS || Math.ceil(codes.length / 100)));

export const options = {
  // Arrival-rate executors start requests on a fixed schedule whether or not the
  // last ones have finished (an "open" model), like real users who don't wait for
  // each other. A slow server then shows up as latency and dropped iterations,
  // instead of quietly lowering the request rate.
  scenarios: {
    reads: {
      executor: 'constant-arrival-rate', exec: 'read',
      rate: RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: Math.max(20, RATE / 10), maxVUs: Math.max(100, RATE),
    },
    writes: {
      executor: 'constant-arrival-rate', exec: 'write',
      rate: WRITE_RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: 5, maxVUs: 50,
    },
  },
  thresholds: {
    checks: ['rate==1'],                                    // every response-status check must pass
    http_req_failed: ['rate<0.01'],                          // under 1% errors
    'http_req_duration{scenario:reads}': ['p(99)<100'],      // p99 redirect under 100 ms
    'http_req_duration{scenario:writes}': ['p(99)<200'],
    // A run must actually deliver the rate it asked for. Dropped iterations are
    // requests k6 couldn't start on time; allow at most 1% of the requested reads.
    dropped_iterations: [`rate<${RATE * 0.01}`],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export function read() {
  const hot = HOT_SHARE > 0 && Math.random() * 100 < HOT_SHARE;
  const code = codes[Math.floor(Math.random() * (hot ? HOT_KEYS : codes.length))];
  // `name` groups every code under one metric series. Without it, k6 would track
  // 100k separate URLs and run out of memory.
  const res = http.get(`${BASE}/${code}`, { redirects: 0, tags: { name: 'GET /{code}' } });
  check(res, { 'read is 302': (r) => r.status === 302 });
}

export function write() {
  const body = JSON.stringify({ url: `https://example.com/load/${Date.now()}/${Math.random()}` });
  const res = http.post(`${BASE}/shorten`, body, {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /shorten' },
  });
  check(res, { 'write is 201': (r) => r.status === 201 });
  if (res.status === 429) rateLimited.add(1);
}

// A short, comparable summary instead of k6's full report, plus the raw numbers
// in load/results/ for the README's results table.
export function handleSummary(data) {
  const m = data.metrics;
  const ms = (name, stat) => (m[name] ? m[name].values[stat].toFixed(1) : '-');
  const reads = 'http_req_duration{scenario:reads}';
  const writes = 'http_req_duration{scenario:writes}';
  const dropped = m.dropped_iterations ? m.dropped_iterations.values.count : 0;
  const passed = Object.values(m).every((metric) =>
    Object.values(metric.thresholds || {}).every((t) => t.ok));

  const lines = [
    '',
    `target    ${RATE} reads/s + ${WRITE_RATE} writes/s for ${DURATION} against ${BASE}` +
      (HOT_SHARE > 0 ? `, ${HOT_SHARE}% of reads to ${HOT_KEYS} hot codes` : ''),
    `achieved  ${m.http_reqs.values.rate.toFixed(0)} req/s total`,
    `reads     p50 ${ms(reads, 'p(50)')} ms   p95 ${ms(reads, 'p(95)')} ms   p99 ${ms(reads, 'p(99)')} ms   max ${ms(reads, 'max')} ms`,
    `writes    p50 ${ms(writes, 'p(50)')} ms   p95 ${ms(writes, 'p(95)')} ms   p99 ${ms(writes, 'p(99)')} ms   max ${ms(writes, 'max')} ms`,
    // Counts as well as percentages: 3 failures in 180k requests rounds to 0.00%,
    // yet fails the "all status checks pass" threshold.
    // (http_req_failed counts a failed request as a "pass" of the rate: true = failed.)
    `errors    ${(m.http_req_failed.values.rate * 100).toFixed(2)}% (${m.http_req_failed.values.passes} of ${m.http_reqs.values.count} requests)`,
    `checks    ${(m.checks.values.rate * 100).toFixed(2)}% of response-status checks passed (${m.checks.values.fails} failed)`,
    `dropped   ${dropped} iterations${dropped > 0 ? ' (k6 ran out of VUs: the server fell behind)' : ''}`,
    ...(m.rate_limited ? [`limited   ${m.rate_limited.values.count} writes got 429: the rate limiter is on. ` +
      'k6 is one IP; run load tests with RATE_LIMIT_ENABLED=false'] : []),
    `verdict   ${passed ? 'PASS' : 'FAIL'} (p99 reads < 100 ms, writes < 200 ms, errors < 1%, all status checks pass, < 1% dropped)`,
    '',
  ];
  return {
    stdout: lines.join('\n'),
    [`load/results/rate-${RATE}.k6.json`]: JSON.stringify(data, null, 2),
  };
}
