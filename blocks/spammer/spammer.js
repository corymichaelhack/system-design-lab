// The spammer: one program that creates RATE fake links every second, for as long
// as the lab lets it run. Every request comes from this one container, so to your
// system it is one person. The lab reads the results at the front door, not here.
//
// It uses the front door's second entrance, port 81. Requests that come in there
// keep their real address, and the door's log marks them as the spammer's
// (blocks/front-door/nginx.conf).
import http from 'k6/http';

const TARGET = __ENV.TARGET || 'http://door:81';
const RATE = Math.max(1, Number(__ENV.RATE || 100));

export const options = {
  discardResponseBodies: true,
  summaryTrendStats: [],
  scenarios: {
    spam: {
      executor: 'constant-arrival-rate', exec: 'spam',
      rate: RATE, timeUnit: '1s', duration: '24h',
      // At most this many requests wait for an answer at once. When your system is
      // slow, the spammer has to wait too, and sends fewer than it wants to.
      preAllocatedVUs: Math.max(20, Math.ceil(RATE / 20)), maxVUs: Math.max(100, Math.ceil(RATE / 5)),
    },
  },
};

export function spam() {
  const url = `https://spam.example/${Date.now()}/${Math.floor(Math.random() * 1e9)}`;
  http.post(`${TARGET}/shorten`, JSON.stringify({ url }), {
    headers: { 'Content-Type': 'application/json' }, tags: { name: 'fake link' }, timeout: '5s',
    responseCallback: http.expectedStatuses(201, 429),   // 429 is your system saying no
  });
}

export function handleSummary() {
  return {};
}
