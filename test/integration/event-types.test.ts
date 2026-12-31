import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, setup, type Harness } from './helpers.js';

let h: Harness;

beforeAll(async () => {
  h = await setup();
});
afterAll(() => h.close());

const orderSchema = {
  type: 'object',
  required: ['order_id', 'total'],
  properties: {
    order_id: { type: 'integer', minimum: 1 },
    total: { type: 'string', pattern: '^[0-9]+\\.[0-9]{2}$' },
  },
  additionalProperties: false,
};

function api(token: string) {
  const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: unknown) =>
    h.app.inject({ method, url, headers: auth(token), ...(payload === undefined ? {} : { payload: payload as object }) });
  return {
    putType: (name: string, body: unknown) => call('PUT', `/v1/event-types/${name}`, body),
    send: (type: string, payload: unknown) => call('POST', '/v1/events', { type, payload }),
    strict: (on: boolean) => call('PUT', '/v1/settings', { strict_event_types: on }),
    call,
  };
}

describe('event type catalog', () => {
  it('registers, lists, replaces and deletes types', async () => {
    const t = api((await h.createTenant('catalog')).token);
    const created = await t.putType('order.created', { description: 'An order was placed', schema: orderSchema });
    expect(created.statusCode).toBe(201);
    const replaced = await t.putType('order.created', { description: 'Order placed', schema: orderSchema });
    expect(replaced.statusCode).toBe(200);

    const list = await t.call('GET', '/v1/event-types');
    expect(list.json().data).toEqual([expect.objectContaining({ name: 'order.created', description: 'Order placed' })]);
    expect((await t.call('GET', '/v1/event-types/order.created')).json().schema).toEqual(orderSchema);

    expect((await t.call('DELETE', '/v1/event-types/order.created')).statusCode).toBe(204);
    expect((await t.call('GET', '/v1/event-types/order.created')).statusCode).toBe(404);
  });

  it('rejects a schema that is not valid JSON Schema', async () => {
    const t = api((await h.createTenant('bad-schema')).token);
    const res = await t.putType('x', { schema: { type: 'object', properties: { a: { type: 'not-a-type' } } } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('invalid_schema');
    const unknownKeyword = await t.putType('y', { schema: { type: 'object', madeUpKeyword: true } });
    expect(unknownKeyword.statusCode).toBe(422);
  });

  it('keeps each tenant’s catalog separate', async () => {
    const a = api((await h.createTenant('cat-a')).token);
    const b = api((await h.createTenant('cat-b')).token);
    await a.putType('only.a', {});
    expect((await b.call('GET', '/v1/event-types')).json().data).toEqual([]);
    expect((await b.call('GET', '/v1/event-types/only.a')).statusCode).toBe(404);
  });
});

describe('payload validation', () => {
  it('accepts matching payloads and explains mismatches', async () => {
    const t = api((await h.createTenant('validate')).token);
    await t.putType('order.created', { schema: orderSchema });

    expect((await t.send('order.created', { order_id: 7, total: '19.99' })).statusCode).toBe(202);

    const bad = await t.send('order.created', { order_id: 0, total: '19.9', extra: true });
    expect(bad.statusCode).toBe(422);
    const err = bad.json().error;
    expect(err.code).toBe('payload_invalid');
    const paths = err.issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['/order_id', '/total']));
    expect(err.issues.some((i: { message: string }) => /additional/.test(i.message))).toBe(true);
  });

  it('picks up an edited schema on the next event', async () => {
    const t = api((await h.createTenant('edit')).token);
    expect((await t.putType('ping', { schema: { type: 'object', required: ['n'] } })).statusCode).toBe(201);
    expect((await t.send('ping', {})).statusCode).toBe(422);
    await t.putType('ping', { schema: { type: 'object' } });
    expect((await t.send('ping', {})).statusCode).toBe(202);
  });

  it('does not create an event or deliveries for a rejected payload', async () => {
    const tenant = await h.createTenant('no-side-effects');
    const t = api(tenant.token);
    await t.call('POST', '/v1/endpoints', { url: 'https://example.com/h' });
    await t.putType('order.created', { schema: orderSchema });
    await t.send('order.created', { nope: 1 });
    const n = await h.pool.query('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [tenant.tenantId]);
    expect(n.rows[0].n).toBe(0);
  });

  it('lets unregistered and schema-less types through outside strict mode', async () => {
    const t = api((await h.createTenant('lenient')).token);
    await t.putType('free.form', { description: 'no schema' });
    expect((await t.send('free.form', { anything: [1, 2] })).statusCode).toBe(202);
    expect((await t.send('never.registered', {})).statusCode).toBe(202);
  });
});

describe('strict mode', () => {
  it('only accepts registered types for events and endpoint subscriptions', async () => {
    const t = api((await h.createTenant('strict')).token);
    expect((await t.call('GET', '/v1/settings')).json()).toEqual({ strict_event_types: false });
    expect((await t.strict(true)).statusCode).toBe(200);
    await t.putType('invoice.paid', {});

    const unknown = await t.send('invoice.typo', {});
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error.code).toBe('unknown_event_type');
    expect((await t.send('invoice.paid', {})).statusCode).toBe(202);

    const ep = await t.call('POST', '/v1/endpoints', { url: 'https://example.com/h', event_types: ['invoice.typo'] });
    expect(ep.statusCode).toBe(422);
    expect(ep.json().error.message).toMatch(/invoice\.typo/);
    const ok = await t.call('POST', '/v1/endpoints', { url: 'https://example.com/h', event_types: ['invoice.paid'] });
    expect(ok.statusCode).toBe(201);
    const patch = await t.call('PATCH', `/v1/endpoints/${ok.json().id}`, { event_types: ['invoice.paid', 'nope'] });
    expect(patch.statusCode).toBe(422);

    await t.strict(false);
    expect((await t.send('invoice.typo', {})).statusCode).toBe(202);
  });

  it('needs the keys:write scope to change settings', async () => {
    const owner = api((await h.createTenant('scoped')).token);
    const key = await owner.call('POST', '/v1/api-keys', { name: 'ops', role: 'operator' });
    const operator = api(key.json().token);
    expect((await operator.strict(true)).statusCode).toBe(403);
    expect((await operator.call('GET', '/v1/settings')).statusCode).toBe(200);
  });
});
