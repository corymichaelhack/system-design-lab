// Writes only, at a fixed rate: for comparing how codes are made
// (scripts/code-generation.sh). Every link it makes has a long URL under
// https://example.com/codes/, so the script can find them and delete them after.
//
//   k6 run -e WRITE_RATE=500 -e DURATION=30s load/writes.js
//
// CONFIRMED=1 logs each link it got a 201 for: "<code> <long URL> <ms>", the ms
// when the 201 came. With --console-output=FILE, scripts/failover.sh looks them
// all up after a failover, to count the confirmed writes the database lost.
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE || 'http://localhost:8080';
const RATE = Number(__ENV.WRITE_RATE || 500);
const DURATION = __ENV.DURATION || '30s';
const CONFIRMED = __ENV.CONFIRMED === '1';

export const options = {
  scenarios: {
    writes: {
      executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: Math.max(10, RATE / 20), maxVUs: Math.max(100, RATE),
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const url = `https://example.com/codes/${__VU}-${__ITER}-${Date.now()}`;
  const res = http.post(`${BASE}/shorten`, JSON.stringify({ url }),
    { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /shorten' } });
  check(res, { 'write is 201': (r) => r.status === 201 });
  if (CONFIRMED && res.status === 201) console.log(`${res.json('code')} ${url} ${Date.now()}`);
}

// One JSON line, for the script's table.
export function handleSummary(data) {
  const m = data.metrics;
  const d = m.http_req_duration.values;
  return {
    stdout: JSON.stringify({
      sent: m.http_reqs.values.count,
      failed: m.http_req_failed.values.passes,
      dropped: m.dropped_iterations ? m.dropped_iterations.values.count : 0,
      p50: d['p(50)'], p99: d['p(99)'], max: d.max,
    }) + '\n',
  };
}
