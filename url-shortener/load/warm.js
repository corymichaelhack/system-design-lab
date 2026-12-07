// Warms the cache: reads every code in load/codes.json exactly once, with 64
// virtual users going as fast as the stack allows. A random warm-up only reaches
// part of the cache (20 s at 3,000 reads/s touches ~45% of 100k codes, because
// random picks repeat); this one reaches all of them, so every experiment starts
// from the same warm cache.
//
//   k6 run load/warm.js
import http from 'k6/http';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';

const BASE = __ENV.BASE || 'http://localhost:8080';
const codes = new SharedArray('codes', () => JSON.parse(open('./codes.json')));

export const options = {
  scenarios: {
    warm: { executor: 'shared-iterations', vus: 64, iterations: codes.length, maxDuration: '5m' },
  },
};

export default function () {
  const code = codes[exec.scenario.iterationInTest];
  http.get(`${BASE}/${code}`, { redirects: 0, tags: { name: 'GET /{code}' } });
}

export function handleSummary(data) {
  const seconds = (data.state.testRunDurationMs / 1000).toFixed(0);
  return { stdout: `warmed ${data.metrics.iterations.values.count} codes in ${seconds} s\n` };
}
