// The visitors: k6 sends RATE clicks on short links every second, and one new
// link for every 100 clicks, through the front door. It keeps going until the
// lab stops it. The lab reads the results at the front door, not here.
//
// Arrival rate, not a fixed number of users: visitors keep arriving on schedule
// whether or not the system keeps up, like real people. A slow system then
// shows up as long waits and unanswered visitors, not as a quietly lower rate.
import http from 'k6/http';
import { SharedArray } from 'k6/data';

const TARGET = __ENV.TARGET || 'http://door';
const RATE = Math.max(1, Number(__ENV.RATE || 100));
const WRITES = Math.max(1, Math.round(RATE / 100));
const codes = new SharedArray('codes', () => JSON.parse(open('/lab/runtime/codes.json')));

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: [],
  scenarios: {
    clicks: {
      executor: 'constant-arrival-rate', exec: 'click',
      rate: RATE, timeUnit: '1s', duration: '24h',
      preAllocatedVUs: Math.max(20, Math.ceil(RATE / 20)), maxVUs: Math.max(200, RATE),
    },
    links: {
      executor: 'constant-arrival-rate', exec: 'create',
      rate: WRITES, timeUnit: '1s', duration: '24h',
      preAllocatedVUs: 5, maxVUs: 100,
    },
  },
};

export function click() {
  const code = codes[Math.floor(Math.random() * codes.length)];
  http.get(`${TARGET}/${code}`, { redirects: 0, tags: { name: 'click' }, timeout: '15s' });
}

export function create() {
  const url = `https://example.com/visitor/${Date.now()}/${Math.floor(Math.random() * 1e9)}`;
  http.post(`${TARGET}/shorten`, JSON.stringify({ url }), {
    headers: { 'Content-Type': 'application/json' }, tags: { name: 'new link' }, timeout: '15s',
  });
}

export function handleSummary() {
  return {};
}
