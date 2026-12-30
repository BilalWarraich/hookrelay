import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, setup, type Harness } from './helpers.js';

let h: Harness;

beforeAll(async () => {
  // 1 event/s, bursts of 5. Refill is driven by the database clock, so tests
  // move a tenant's bucket back in time instead of sleeping.
  h = await setup({ RATE_LIMIT_PER_SEC: 1, RATE_LIMIT_BURST: 5 });
});
afterAll(() => h.close());

const send = (token: string) =>
  h.app.inject({ method: 'POST', url: '/v1/events', headers: auth(token), payload: { type: 't', payload: {} } });

async function age(tenantId: string, seconds: number) {
  await h.pool.query(
    `UPDATE tenant_rate_limits SET updated_at = updated_at - make_interval(secs => $2) WHERE tenant_id = $1`,
    [tenantId, seconds],
  );
}

describe('per-tenant ingest rate limiting', () => {
  it('allows a burst, then refuses with 429 and Retry-After', async () => {
    const t = await h.createTenant('burst');
    const ok = [];
    for (let i = 0; i < 5; i++) ok.push(await send(t.token));
    expect(ok.map((r) => r.statusCode)).toEqual([202, 202, 202, 202, 202]);
    expect(ok.map((r) => r.headers['ratelimit-remaining'])).toEqual(['4', '3', '2', '1', '0']);

    const limited = await send(t.token);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.headers['ratelimit-limit']).toBe('5');
  });

  it('refills at the configured rate, up to the burst size', async () => {
    const t = await h.createTenant('refill');
    for (let i = 0; i < 5; i++) await send(t.token);
    expect((await send(t.token)).statusCode).toBe(429);

    await age(t.tenantId, 2.5); // 2.5 tokens back
    expect((await send(t.token)).statusCode).toBe(202);
    expect((await send(t.token)).statusCode).toBe(202);
    expect((await send(t.token)).statusCode).toBe(429);

    await age(t.tenantId, 3600); // a long idle period refills only to the burst
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await send(t.token)).statusCode);
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
  });

  it('keeps tenants independent', async () => {
    const a = await h.createTenant('a');
    const b = await h.createTenant('b');
    for (let i = 0; i < 5; i++) await send(a.token);
    expect((await send(a.token)).statusCode).toBe(429);
    expect((await send(b.token)).statusCode).toBe(202);
  });

  it('is exact under concurrent requests', async () => {
    const t = await h.createTenant('race');
    const results = await Promise.all(Array.from({ length: 20 }, () => send(t.token)));
    expect(results.filter((r) => r.statusCode === 202)).toHaveLength(5);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(15);
  });

  it('does not apply to other routes', async () => {
    const t = await h.createTenant('reads');
    for (let i = 0; i < 5; i++) await send(t.token);
    const list = await h.app.inject({ method: 'GET', url: '/v1/deliveries', headers: auth(t.token) });
    expect(list.statusCode).toBe(200);
    expect(list.headers['ratelimit-limit']).toBeUndefined();
  });

  it('counts refusals in the metrics', async () => {
    const m = await h.metrics.rateLimited.get();
    expect(m.values[0]?.value).toBeGreaterThan(0);
  });
});
