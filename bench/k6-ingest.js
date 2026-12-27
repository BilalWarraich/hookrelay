// k6 load test for the ingest path against a running stack.
//   TOKEN=hr_... k6 run bench/k6-ingest.js
import http from 'k6/http';
import { check } from 'k6';

export const options = {
  scenarios: {
    ingest: { executor: 'constant-arrival-rate', rate: 500, timeUnit: '1s', duration: '1m', preAllocatedVUs: 100 },
  },
  thresholds: { http_req_failed: ['rate<0.01'], http_req_duration: ['p(99)<250'] },
};

const BASE = __ENV.BASE_URL || 'http://localhost:3000';

export default function () {
  const res = http.post(
    `${BASE}/v1/events`,
    JSON.stringify({ type: 'order.created', payload: { order_id: __ITER, vu: __VU } }),
    {
      headers: {
        authorization: `Bearer ${__ENV.TOKEN}`,
        'content-type': 'application/json',
        'idempotency-key': `${__VU}-${__ITER}`,
      },
    },
  );
  check(res, { accepted: (r) => r.status === 202 });
}
