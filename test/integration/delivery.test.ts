import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, drain, Receiver, setup, type Harness } from './helpers.js';
import { verify } from '../../src/lib/signing.js';

let h: Harness;
let rx: Receiver;
let token: string;

beforeAll(async () => {
  h = await setup();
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

async function createEndpoint(body: Record<string, unknown> = {}) {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    headers: auth(token),
    payload: { url: `${rx.url}/hooks`, ...body },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; secret: string };
}

async function sendEvent(type = 'order.created', payload: Record<string, unknown> = { order_id: 42 }) {
  const res = await h.app.inject({ method: 'POST', url: '/v1/events', headers: auth(token), payload: { type, payload } });
  expect(res.statusCode, res.body).toBe(202);
  return res.json() as { id: string; deliveries: number };
}

async function delivery(eventId: string) {
  const r = await h.pool.query('SELECT * FROM deliveries WHERE event_id = $1', [eventId]);
  return r.rows[0];
}

describe('delivery', () => {
  it('delivers a signed, Standard Webhooks shaped request', async () => {
    const ep = await createEndpoint();
    const ev = await sendEvent('order.created', { order_id: 42, total: '19.99' });
    expect(ev.deliveries).toBe(1);

    await drain(h.worker);

    expect(rx.requests).toHaveLength(1);
    const req = rx.requests[0]!;
    expect(req.path).toBe('/hooks');
    expect(req.headers['webhook-id']).toBe(`msg_${ev.id}`);
    expect(() => verify(ep.secret, req.headers, req.body)).not.toThrow();
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({ type: 'order.created', data: { order_id: 42, total: '19.99' } });
    expect(Date.parse(body.timestamp)).not.toBeNaN();

    const d = await delivery(ev.id);
    expect(d.status).toBe('succeeded');
    expect(d.attempts).toBe(1);
    expect(d.lease_token).toBeNull();
  });

  it('only fans out to endpoints subscribed to the event type', async () => {
    await createEndpoint({ event_types: ['invoice.paid'] });
    const all = await createEndpoint();
    const ev = await sendEvent('order.created');
    expect(ev.deliveries).toBe(1);
    const d = await delivery(ev.id);
    expect(d.endpoint_id).toBe(all.id);
  });

  it('retries with the same webhook-id until it succeeds, logging every attempt', async () => {
    await createEndpoint();
    rx.sequence(503, 500);
    const ev = await sendEvent();

    await drain(h.worker);

    expect(rx.requests.map((r) => r.headers['hookrelay-attempt'])).toEqual(['1', '2', '3']);
    expect(new Set(rx.requests.map((r) => r.headers['webhook-id'])).size).toBe(1);
    const d = await delivery(ev.id);
    expect(d.status).toBe('succeeded');

    const res = await h.app.inject({ method: 'GET', url: `/v1/deliveries/${d.id}`, headers: auth(token) });
    expect(res.json().attempt_log.map((a: { status_code: number }) => a.status_code)).toEqual([503, 500, 204]);
    expect(res.json().lease_token).toBeUndefined();
  });

  it('dead-letters after MAX_ATTEMPTS, then a manual retry delivers it', async () => {
    await createEndpoint();
    rx.respond(() => ({ status: 400 }));
    const ev = await sendEvent();
    await drain(h.worker);

    let d = await delivery(ev.id);
    expect(d.status).toBe('dead');
    expect(d.attempts).toBe(h.config.MAX_ATTEMPTS);
    expect(d.last_error).toMatch(/gave up after 5 attempts/);

    rx.sequence();
    const retry = await h.app.inject({ method: 'POST', url: `/v1/deliveries/${d.id}/retry`, headers: auth(token) });
    expect(retry.statusCode).toBe(202);
    const again = await h.app.inject({ method: 'POST', url: `/v1/deliveries/${d.id}/retry`, headers: auth(token) });
    expect(again.statusCode).toBe(409);

    await drain(h.worker);
    d = await delivery(ev.id);
    expect(d.status).toBe('succeeded');
    expect(d.attempts).toBe(1);
  });

  it('bulk-recovers dead deliveries for an endpoint', async () => {
    const ep = await createEndpoint();
    // 400, not 500: repeated 5xx would trip the circuit breaker before the
    // deliveries ran out of attempts (covered in reliability.test.ts).
    rx.respond(() => ({ status: 400 }));
    await sendEvent();
    await sendEvent();
    await drain(h.worker);
    rx.sequence();

    const res = await h.app.inject({
      method: 'POST',
      url: `/v1/endpoints/${ep.id}/recover`,
      headers: auth(token),
      payload: { since: new Date(Date.now() - 60_000).toISOString() },
    });
    expect(res.json()).toEqual({ requeued: 2 });
  });

  it('disables an endpoint that answers 410 Gone, and re-enabling resumes it', async () => {
    const ep = await createEndpoint();
    rx.sequence(410);
    const first = await sendEvent();
    await drain(h.worker);
    expect((await delivery(first.id)).status).toBe('dead');

    const got = await h.app.inject({ method: 'GET', url: `/v1/endpoints/${ep.id}`, headers: auth(token) });
    expect(got.json()).toMatchObject({ enabled: false, disabled_reason: expect.stringMatching(/410/) });
    expect(got.json().secret).toBeUndefined();

    const second = await sendEvent();
    expect(second.deliveries).toBe(0);

    const patch = await h.app.inject({
      method: 'PATCH',
      url: `/v1/endpoints/${ep.id}`,
      headers: auth(token),
      payload: { enabled: true },
    });
    expect(patch.json().enabled).toBe(true);
    expect((await sendEvent()).deliveries).toBe(1);
  });

  it('honours Retry-After from a 429', async () => {
    await createEndpoint();
    rx.respond(() => ({ status: 429, headers: { 'retry-after': '120' } }));
    const ev = await sendEvent();
    await h.worker.tick();
    const r = await h.pool.query(
      `SELECT status, extract(epoch FROM next_attempt_at - now()) AS wait FROM deliveries WHERE event_id = $1`,
      [ev.id],
    );
    expect(r.rows[0].status).toBe('pending');
    expect(Number(r.rows[0].wait)).toBeGreaterThan(110);
    expect(Number(r.rows[0].wait)).toBeLessThanOrEqual(120);
  });

  it('signs with both secrets during a rotation grace period', async () => {
    const ep = await createEndpoint();
    const rot = await h.app.inject({
      method: 'POST',
      url: `/v1/endpoints/${ep.id}/rotate-secret`,
      headers: auth(token),
      payload: { grace_hours: 1 },
    });
    expect(rot.statusCode).toBe(200);
    const newSecret = rot.json().secret as string;
    expect(newSecret).not.toBe(ep.secret);

    await sendEvent();
    await drain(h.worker);
    const req = rx.requests[0]!;
    expect(String(req.headers['webhook-signature']).split(' ')).toHaveLength(2);
    expect(() => verify(ep.secret, req.headers, req.body)).not.toThrow();
    expect(() => verify(newSecret, req.headers, req.body)).not.toThrow();
  });

  it('records a network failure as a retryable attempt', async () => {
    const r = await h.app.inject({
      method: 'POST',
      url: '/v1/endpoints',
      headers: auth(token),
      payload: { url: 'http://127.0.0.1:1/unreachable' },
    });
    expect(r.statusCode).toBe(201);
    const ev = await sendEvent();
    await h.worker.tick();
    const d = await delivery(ev.id);
    expect(d.status).toBe('pending');
    expect(d.last_error).toMatch(/ECONNREFUSED/);
  });
});

describe('SSRF protection at send time', () => {
  it('refuses to connect when a hostname resolves to a private address', async () => {
    // The API allowed this endpoint (private targets on in tests), but a worker
    // with the production setting must still refuse it at connect time.
    const strictWorker = h.newWorker({ ALLOW_PRIVATE_TARGETS: false });
    const port = new URL(rx.url).port;
    await h.app.inject({
      method: 'POST',
      url: '/v1/endpoints',
      headers: auth(token),
      payload: { url: `http://localhost:${port}/hooks` },
    });
    const ev = await sendEvent();
    await strictWorker.tick();
    expect(rx.requests).toHaveLength(0);
    expect((await delivery(ev.id)).last_error).toMatch(/ESSRF|private address/);
  });
});
