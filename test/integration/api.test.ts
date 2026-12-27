import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, setup, ADMIN_TOKEN, type Harness } from './helpers.js';
import { withTenant } from '../../src/db/pool.js';
import { buildApp } from '../../src/api/server.js';
import { Metrics } from '../../src/metrics.js';

let h: Harness;
let a: { tenantId: string; token: string };
let b: { tenantId: string; token: string };

beforeAll(async () => {
  h = await setup();
  a = await h.createTenant('tenant-a');
  b = await h.createTenant('tenant-b');
});
afterAll(() => h.close());

const post = (token: string, url: string, payload: unknown, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'POST', url, headers: { ...auth(token), ...headers }, payload: payload as object });
const get = (token: string, url: string) => h.app.inject({ method: 'GET', url, headers: auth(token) });

describe('authentication', () => {
  it('rejects missing, malformed and wrong keys', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/endpoints' })).statusCode).toBe(401);
    expect((await get('nonsense', '/v1/endpoints')).statusCode).toBe(401);
    const wrong = a.token.slice(0, -4) + 'AAAA';
    expect((await get(wrong, '/v1/endpoints')).statusCode).toBe(401);
  });

  it('protects the admin routes', async () => {
    const res = await h.app.inject({ method: 'POST', url: '/admin/tenants', payload: { name: 'x' } });
    expect(res.statusCode).toBe(401);
    const bad = await h.app.inject({
      method: 'POST',
      url: '/admin/tenants',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}x` },
      payload: { name: 'x' },
    });
    expect(bad.statusCode).toBe(401);
  });
});

describe('RBAC with scoped keys', () => {
  it('enforces scopes per route', async () => {
    const res = await post(a.token, '/v1/api-keys', { name: 'ci publisher', role: 'publisher' });
    expect(res.statusCode).toBe(201);
    const publisher = res.json().token as string;

    expect((await post(publisher, '/v1/events', { type: 'x', payload: {} })).statusCode).toBe(202);
    const denied = await get(publisher, '/v1/endpoints');
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.message).toMatch(/endpoints:read/);
    expect((await post(publisher, '/v1/api-keys', { name: 'x', role: 'viewer' })).statusCode).toBe(403);
  });

  it('prevents privilege escalation when minting keys', async () => {
    const limited = await post(a.token, '/v1/api-keys', { name: 'key admin', scopes: ['keys:write', 'events:read'] });
    const token = limited.json().token as string;
    const escalate = await post(token, '/v1/api-keys', { name: 'sneaky', role: 'owner' });
    expect(escalate.statusCode).toBe(403);
    expect(escalate.json().error.message).toMatch(/cannot grant/);
    expect((await post(token, '/v1/api-keys', { name: 'ok', scopes: ['events:read'] })).statusCode).toBe(201);
  });

  it('revoked keys stop working immediately', async () => {
    const res = await post(a.token, '/v1/api-keys', { name: 'temp', role: 'viewer' });
    const { id, token } = res.json();
    expect((await get(token, '/v1/endpoints')).statusCode).toBe(200);
    const del = await h.app.inject({ method: 'DELETE', url: `/v1/api-keys/${id}`, headers: auth(a.token) });
    expect(del.statusCode).toBe(204);
    expect((await get(token, '/v1/endpoints')).statusCode).toBe(401);
  });
});

describe('tenant isolation (row-level security)', () => {
  it('hides other tenants’ rows through the API', async () => {
    const ep = await post(a.token, '/v1/endpoints', { url: 'https://example.com/a' });
    const id = ep.json().id;
    expect((await get(b.token, `/v1/endpoints/${id}`)).statusCode).toBe(404);
    expect((await get(b.token, '/v1/endpoints')).json().data).toEqual([]);
    const patch = await h.app.inject({
      method: 'PATCH',
      url: `/v1/endpoints/${id}`,
      headers: auth(b.token),
      payload: { enabled: false },
    });
    expect(patch.statusCode).toBe(404);
  });

  it('holds even for a query with no tenant filter at all', async () => {
    const total = await h.pool.query('SELECT count(*)::int AS n FROM endpoints');
    expect(total.rows[0].n).toBeGreaterThan(0);
    const seenByB = await withTenant(h.pool, b.tenantId, (c) => c.query('SELECT count(*)::int AS n FROM endpoints'));
    expect(seenByB.rows[0].n).toBe(0);
  });

  it('blocks writing rows into another tenant', async () => {
    await expect(
      withTenant(h.pool, b.tenantId, (c) =>
        c.query(`INSERT INTO endpoints (tenant_id, url, secret) VALUES ($1, 'https://evil.example', 'whsec_x')`, [
          a.tenantId,
        ]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('does not leak the tenant setting to the next user of a pooled connection', async () => {
    await withTenant(h.pool, a.tenantId, (c) => c.query('SELECT 1'));
    const r = await h.pool.query("SELECT current_setting('app.tenant_id', true) AS t, current_user AS u");
    expect(r.rows[0].t || null).toBeNull();
    expect(r.rows[0].u).not.toBe('hookrelay_tenant');
  });
});

describe('idempotent ingestion', () => {
  it('replays the original response for a repeated key', async () => {
    const body = { type: 'order.created', payload: { id: 1 } };
    const first = await post(a.token, '/v1/events', body, { 'idempotency-key': 'order-1' });
    const second = await post(a.token, '/v1/events', body, { 'idempotency-key': 'order-1' });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json().id).toBe(first.json().id);
  });

  it('refuses a reused key with a different body', async () => {
    await post(a.token, '/v1/events', { type: 't', payload: { v: 1 } }, { 'idempotency-key': 'k2' });
    const res = await post(a.token, '/v1/events', { type: 't', payload: { v: 2 } }, { 'idempotency-key': 'k2' });
    expect(res.statusCode).toBe(409);
  });

  it('keys are per tenant', async () => {
    const body = { type: 't', payload: {} };
    const ra = await post(a.token, '/v1/events', body, { 'idempotency-key': 'shared' });
    const rb = await post(b.token, '/v1/events', body, { 'idempotency-key': 'shared' });
    expect(rb.statusCode).toBe(202);
    expect(rb.json().id).not.toBe(ra.json().id);
  });

  it('creates exactly one event under concurrent retries', async () => {
    const body = { type: 'race', payload: { n: 1 } };
    const results = await Promise.all(
      Array.from({ length: 20 }, () => post(a.token, '/v1/events', body, { 'idempotency-key': 'race-key' })),
    );
    expect(results.filter((r) => r.statusCode === 202)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(19);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
  });
});

describe('validation and policy', () => {
  it('returns 400 with issues for a bad body', async () => {
    const res = await post(a.token, '/v1/events', { type: 'has spaces', payload: 'not-an-object' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.issues.length).toBeGreaterThan(0);
  });

  it('refuses private and plain-http endpoint URLs under the production policy', async () => {
    const strict = await buildApp({
      pool: h.pool,
      config: { ...h.config, ALLOW_PRIVATE_TARGETS: false, ALLOW_INSECURE_URLS: false },
      metrics: new Metrics(),
    });
    for (const url of ['https://169.254.169.254/latest', 'https://localhost/x', 'http://example.com/']) {
      const res = await strict.inject({ method: 'POST', url: '/v1/endpoints', headers: auth(a.token), payload: { url } });
      expect(res.statusCode, url).toBe(422);
    }
    await strict.close();
  });
});

describe('listing deliveries', () => {
  it('pages with a keyset cursor without gaps or repeats', async () => {
    const t = await h.createTenant('pager');
    await post(t.token, '/v1/endpoints', { url: 'https://example.com/p' });
    for (let i = 0; i < 7; i++) await post(t.token, '/v1/events', { type: 'p', payload: { i } });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(t.token, `/v1/deliveries?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      const body = res.json();
      seen.push(...body.data.map((d: { id: string }) => d.id));
      cursor = body.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('rejects a forged cursor', async () => {
    expect((await get(a.token, '/v1/deliveries?cursor=Zm9v')).statusCode).toBe(400);
  });
});

describe('operational endpoints', () => {
  it('serves health, readiness and metrics', async () => {
    expect((await h.app.inject({ url: '/healthz' })).statusCode).toBe(200);
    expect((await h.app.inject({ url: '/readyz' })).statusCode).toBe(200);
    const m = await h.app.inject({ url: '/metrics' });
    expect(m.body).toContain('hookrelay_events_ingested_total');
  });
});
