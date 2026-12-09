// TLS at the edge: reads only, at a fixed rate, through the edge over HTTP (:8081) or
// HTTPS (:8443), with keep-alive or a new connection for every request. The edge's
// CPU and log (scripts/edge-tls.sh) say what each costs it; this says what clients
// waited.
//
//   k6 run -e BASE=https://localhost:8443 load/tls.js                     # keep-alive
//   k6 run -e BASE=https://localhost:8443 -e NEW_CONNECTIONS=1 load/tls.js
//
// Settings: BASE, RATE (reads/s, default 200), DURATION (default 30s),
// NEW_CONNECTIONS=1 (no keep-alive: TCP and TLS setup on every request).
// Run from the url-shortener folder after ./scripts/seed.sh has written load/codes.json.
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Trend } from 'k6/metrics';

const BASE = __ENV.BASE || 'https://localhost:8443';
const RATE = Number(__ENV.RATE || 200);
const DURATION = __ENV.DURATION || '30s';
const NEW_CONNECTIONS = __ENV.NEW_CONNECTIONS === '1';

const codes = new SharedArray('codes', () => JSON.parse(open('./codes.json')));
// What a client waits for: connect + TLS handshake + the request itself. k6's own
// http_req_duration leaves out the first two, the cost this test is about.
const waited = new Trend('waited', true);

export const options = {
  scenarios: {
    reads: {
      executor: 'constant-arrival-rate',
      rate: RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: 20, maxVUs: 200,
    },
  },
  // No keep-alive: within an iteration and between a VU's iterations.
  noConnectionReuse: NEW_CONNECTIONS,
  noVUConnectionReuse: NEW_CONNECTIONS,
  // The edge's certificate is self-signed (edge-cert in docker-compose.yml).
  insecureSkipTLSVerify: true,
  summaryTrendStats: ['avg', 'p(50)', 'p(99)', 'max'],
};

export default function () {
  const code = codes[Math.floor(Math.random() * codes.length)];
  const res = http.get(`${BASE}/${code}`, { redirects: 0, tags: { name: 'GET /{code}' } });
  check(res, { 'read is 302': (r) => r.status === 302 });
  waited.add(res.timings.connecting + res.timings.tls_handshaking + res.timings.duration);
}

export function handleSummary(data) {
  const m = data.metrics;
  const ms = (name, stat) => (m[name] ? m[name].values[stat].toFixed(2) : '-');
  const failed = m.checks ? m.checks.values.fails : 0;
  return {
    stdout: [
      `requests  ${m.http_reqs.values.count} (${failed} not 302, ${m.dropped_iterations ? m.dropped_iterations.values.count : 0} dropped)`,
      `waited    p50 ${ms('waited', 'p(50)')} ms   p99 ${ms('waited', 'p(99)')} ms   (connect + tls + request)`,
      `request   p50 ${ms('http_req_duration', 'p(50)')} ms   p99 ${ms('http_req_duration', 'p(99)')} ms`,
      `connect   avg ${ms('http_req_connecting', 'avg')} ms   p99 ${ms('http_req_connecting', 'p(99)')} ms`,
      `tls       avg ${ms('http_req_tls_handshaking', 'avg')} ms   p99 ${ms('http_req_tls_handshaking', 'p(99)')} ms`,
      '',
    ].join('\n'),
  };
}
