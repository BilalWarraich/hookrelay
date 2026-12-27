import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, drain, Receiver, setup, type Harness } from './helpers.js';

let h: Harness;
let rx: Receiver;
let token: string;

beforeAll(async () => {
  h = await setup({ CIRCUIT_FAILURE_THRESHOLD: 3, CIRCUIT_COOLDOWN_BASE_MS: 60_000, MAX_ATTEMPTS: 20 });
  rx = await new Receiver().start();
  ({ token } = await h.createTenant());
});
afterAll(async () => {
  await rx.stop();
  await h.close();
});
beforeEach(async () => {
  rx.requests.length = 0;
  rx.sequence();
  await h.pool.query('DELETE FROM endpoints');
  await h.pool.query('DELETE FROM events');
});

async function endpoint(): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    headers: auth(token),
    payload: { url: `${rx.url}/hooks` },
  });
  return res.json().id;
}
async function events(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await h.app.inject({ method: 'POST', url: '/v1/events', headers: auth(token), payload: { type: 't', payload: { i } } });
  }
}
async function counts(): Promise<Record<string, number>> {
  const r = await h.pool.query<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM deliveries GROUP BY status',
  );
  return Object.fromEntries(r.rows.map((x) => [x.status, x.n]));
}

describe('circuit breaker', () => {
  it('opens after repeated failures, probes once, then drains the backlog', async () => {
    const ep = await endpoint();
    rx.respond(() => ({ status: 503 }));
    await events(3);

    // Three failures trip the breaker (threshold 3).
    await h.worker.tick();
    let e = (await h.pool.query('SELECT * FROM endpoints WHERE id = $1', [ep])).rows[0];
    expect(e.consecutive_failures).toBe(3);
    expect(e.circuit_open_until.getTime()).toBeGreaterThan(Date.now() + 50_000);

    // While open, nothing is claimed for this endpoint, so nothing is sent.
    await events(3);
    expect(await h.worker.tick()).toBe(0);
    expect(rx.requests).toHaveLength(3);

    // Cooldown passes; the receiver has recovered but is slow.
    await h.pool.query(`UPDATE endpoints SET circuit_open_until = now() - interval '1 second' WHERE id = $1`, [ep]);
    rx.respond(() => ({ status: 200, delayMs: 150 }));

    // All six are due, but only one may probe the half-open endpoint.
    expect(await h.worker.tick()).toBe(6);
    expect(rx.requests).toHaveLength(4);
    expect((await h.metrics.deferred.get()).values[0]?.value).toBe(5);
    e = (await h.pool.query('SELECT * FROM endpoints WHERE id = $1', [ep])).rows[0];
    expect(e.consecutive_failures).toBe(0);
    expect(e.circuit_open_until).toBeNull();

    // Deferred deliveries did not spend an attempt and are released now.
    await drain(h.worker);
    expect(await counts()).toEqual({ succeeded: 6 });
    const attempts = await h.pool.query('SELECT max(attempts)::int AS m FROM deliveries');
    expect(attempts.rows[0].m).toBe(2);
  });

  it('a failed probe re-opens the circuit with a longer cooldown', async () => {
    const ep = await endpoint();
    rx.respond(() => ({ status: 500 }));
    await events(3);
    await h.worker.tick();
    const first = (await h.pool.query('SELECT circuit_open_until FROM endpoints WHERE id = $1', [ep])).rows[0];

    await h.pool.query(`UPDATE endpoints SET circuit_open_until = now() - interval '1 second' WHERE id = $1`, [ep]);
    await h.worker.tick();
    const e = (await h.pool.query('SELECT * FROM endpoints WHERE id = $1', [ep])).rows[0];
    expect(rx.requests).toHaveLength(4);
    expect(e.consecutive_failures).toBe(4);
    // base 60s * 2^(4-3) = 120s
    const waitS = (e.circuit_open_until.getTime() - Date.now()) / 1000;
    expect(waitS).toBeGreaterThan(110);
    expect(e.circuit_open_until.getTime()).toBeGreaterThan(first.circuit_open_until.getTime());
  });

  it('one bad endpoint does not hold up a healthy one', async () => {
    await endpoint();
    const healthyRx = await new Receiver().start();
    healthyRx.respond(() => ({ status: 204 }));
    rx.respond(() => ({ status: 503 }));
    await h.app.inject({
      method: 'POST',
      url: '/v1/endpoints',
      headers: auth(token),
      payload: { url: `${healthyRx.url}/ok` },
    });
    await events(5);
    await drain(h.worker);
    expect(healthyRx.requests).toHaveLength(5);
    await healthyRx.stop();
  });
});

describe('concurrent workers', () => {
  it('four workers deliver 300 events exactly once each (no crashes)', async () => {
    await endpoint();
    const N = 300;
    const values = Array.from({ length: N }, (_, i) => `('t', '{"i":${i}}'::jsonb)`).join(',');
    const tenant = (await h.pool.query('SELECT id FROM tenants LIMIT 1')).rows[0].id;
    await h.pool.query(
      `WITH ev AS (
         INSERT INTO events (tenant_id, event_type, payload)
         SELECT $1, v.t, v.p FROM (VALUES ${values}) AS v(t, p) RETURNING id)
       INSERT INTO deliveries (tenant_id, event_id, endpoint_id)
       SELECT $1, ev.id, e.id FROM ev, endpoints e`,
      [tenant],
    );
    const workers = [h.newWorker(), h.newWorker(), h.newWorker(), h.newWorker()];
    await Promise.all(workers.map((w) => drain(w, 200)));

    const ids = rx.requests.map((r) => String(r.headers['webhook-id']));
    expect(ids).toHaveLength(N);
    expect(new Set(ids).size).toBe(N);
    expect(await counts()).toEqual({ succeeded: N });
  });

  it('the long-running loop picks up new events via LISTEN/NOTIFY', async () => {
    await endpoint();
    const w = h.newWorker({ WORKER_POLL_MS: 60_000 }); // polling alone would take a minute
    await w.start();
    const t0 = Date.now();
    await events(1);
    while (rx.requests.length === 0 && Date.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 20));
    await w.stop();
    expect(rx.requests).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe('leases and fencing', () => {
  it('reclaims a delivery whose worker died, and discards the stale result', async () => {
    await endpoint();
    await events(1);
    const crashed = h.newWorker();
    const [row] = await crashed.claim(1); // claimed, then the worker "dies"
    expect(row).toBeDefined();

    // Nothing else can take it while the lease is live.
    expect(await h.worker.tick()).toBe(0);

    // Lease expires: another worker reclaims and delivers.
    await h.pool.query(`UPDATE deliveries SET lease_expires_at = now() - interval '1 second'`);
    expect(await h.worker.tick()).toBe(1);
    let d = (await h.pool.query('SELECT * FROM deliveries')).rows[0];
    expect(d.status).toBe('succeeded');
    expect(d.attempts).toBe(2); // the crashed claim counts as an attempt

    // The "dead" worker wakes up and finishes its old attempt. Its write is
    // fenced off by the lease token: the newer result stands.
    rx.respond(() => ({ status: 500 }));
    await crashed.process(row!);
    d = (await h.pool.query('SELECT * FROM deliveries')).rows[0];
    expect(d.status).toBe('succeeded');
    const log = await h.pool.query('SELECT attempt, status_code FROM delivery_attempts ORDER BY id');
    expect(log.rows).toEqual([{ attempt: 2, status_code: 204 }]);
    expect((await h.metrics.staleLeases.get()).values[0]?.value).toBe(1);
    // At-least-once, honestly: the receiver did see the message twice.
    expect(rx.requests).toHaveLength(2);
  });
});
