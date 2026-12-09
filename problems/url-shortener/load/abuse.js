// Abuse test: one client floods POST /shorten while everyone else reads. Run it
// with the rate limiter off, then on, and compare what the flood costs the system.
// Every request here comes from one IP (yours), so with the limiter on, the flood
// is held to the per-IP burst and refill rate (CONTRACT.md, Rate limiting).
//
//   k6 run load/abuse.js                                   # 2,000 reads/s, 1,000 writes/s, 60 s
//   k6 run -e RATE=2000 -e ABUSE_RATE=1500 -e DURATION=30s load/abuse.js
//
// Run from the url-shortener folder after ./scripts/seed.sh has written load/codes.json.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const BASE = __ENV.BASE || 'http://localhost:8080';
const RATE = Number(__ENV.RATE || 2000);              // normal reads per second
const ABUSE_RATE = Number(__ENV.ABUSE_RATE || 1000);  // flood writes per second
const DURATION = __ENV.DURATION || '60s';

const codes = new SharedArray('codes', () => JSON.parse(open('./codes.json')));
const accepted = new Counter('flood_accepted');  // 201: a link was stored
const refused = new Counter('flood_refused');    // 429: the limiter said no

export const options = {
  scenarios: {
    reads: {
      executor: 'constant-arrival-rate', exec: 'read',
      rate: RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: Math.max(20, RATE / 10), maxVUs: Math.max(100, RATE),
    },
    flood: {
      executor: 'constant-arrival-rate', exec: 'flood',
      rate: ABUSE_RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: Math.max(20, ABUSE_RATE / 10), maxVUs: Math.max(100, ABUSE_RATE),
    },
  },
  thresholds: {
    // The question this test asks: do normal users notice the flood?
    'http_req_duration{scenario:reads}': ['p(99)<100'],
    'checks{scenario:reads}': ['rate==1'],
    // The flood may be refused, but never with a server error.
    'checks{scenario:flood}': ['rate==1'],
    // Always true; listed only so k6 computes the flood's own latency numbers.
    'http_req_duration{scenario:flood}': ['max>=0'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export function read() {
  const code = codes[Math.floor(Math.random() * codes.length)];
  const res = http.get(`${BASE}/${code}`, { redirects: 0, tags: { name: 'GET /{code}' } });
  check(res, { 'read is 302': (r) => r.status === 302 });
}

export function flood() {
  const body = JSON.stringify({ url: `https://spam.example/${Date.now()}/${Math.random()}` });
  const res = http.post(`${BASE}/shorten`, body, {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /shorten' },
    responseCallback: http.expectedStatuses(201, 429), // a 429 is the limiter working
  });
  check(res, { 'flood is 201 or 429': (r) => r.status === 201 || r.status === 429 });
  if (res.status === 201) accepted.add(1);
  if (res.status === 429) refused.add(1);
}

export function handleSummary(data) {
  const m = data.metrics;
  const ms = (name, stat) => (m[name] ? m[name].values[stat].toFixed(1) : '-');
  const reads = 'http_req_duration{scenario:reads}';
  const flood = 'http_req_duration{scenario:flood}';
  const count = (name) => (m[name] ? m[name].values.count : 0);
  const passed = Object.values(m).every((metric) =>
    Object.values(metric.thresholds || {}).every((t) => t.ok));
  return {
    stdout: [
      '',
      `target    ${RATE} reads/s + a flood of ${ABUSE_RATE} writes/s for ${DURATION} against ${BASE}`,
      `reads     p50 ${ms(reads, 'p(50)')} ms   p95 ${ms(reads, 'p(95)')} ms   p99 ${ms(reads, 'p(99)')} ms   max ${ms(reads, 'max')} ms`,
      `flood     p50 ${ms(flood, 'p(50)')} ms   p95 ${ms(flood, 'p(95)')} ms   p99 ${ms(flood, 'p(99)')} ms   max ${ms(flood, 'max')} ms`,
      `stored    ${count('flood_accepted')} flood links (201)`,
      `refused   ${count('flood_refused')} (429)`,
      `dropped   ${count('dropped_iterations')} iterations k6 couldn't start on time`,
      `verdict   ${passed ? 'PASS' : 'FAIL'} (read p99 < 100 ms, every read 302, every flood request 201 or 429)`,
      '',
    ].join('\n'),
    [`load/results/abuse-${ABUSE_RATE}.k6.json`]: JSON.stringify(data, null, 2),
  };
}
