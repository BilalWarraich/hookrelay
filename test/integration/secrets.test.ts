import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, drain, Receiver, setup, type Harness } from './helpers.js';
import { verify } from '../../src/lib/signing.js';
import { parseKeys, SecretBox } from '../../src/lib/secretbox.js';
import { reencryptSecrets } from '../../src/secrets.js';

// Generated per run, so no key material is checked in.
const key1 = `k1:${randomBytes(32).toString('base64')}`;
const key2 = `k2:${randomBytes(32).toString('base64')}`;

let h: Harness;
let rx: Receiver;
let token: string;
let tenantId: string;

beforeAll(async () => {
  h = await setup({ SECRETS_KEYS: key1 });
  rx = await new Receiver().start();
  ({ token, tenantId } = await h.createTenant());
});
afterAll(async () => {
  await rx.stop();
  await h.close();
});
beforeEach(async () => {
  rx.requests.length = 0;
  await h.pool.query('DELETE FROM endpoints');
});

async function createEndpoint() {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    headers: auth(token),
    payload: { url: `${rx.url}/hooks` },
  });
  return res.json() as { id: string; secret: string };
}
async function sendEvent() {
  await h.app.inject({ method: 'POST', url: '/v1/events', headers: auth(token), payload: { type: 't', payload: {} } });
}
async function stored(id: string) {
  return (await h.pool.query('SELECT secret, previous_secret FROM endpoints WHERE id = $1', [id])).rows[0];
}

describe('endpoint secrets at rest', () => {
  it('stores only ciphertext, and deliveries still verify with the plaintext secret', async () => {
    const ep = await createEndpoint();
    const row = await stored(ep.id);
    expect(row.secret).toMatch(/^enc:v1:k1:/);
    expect(row.secret).not.toContain(ep.secret);

    await sendEvent();
    await drain(h.worker);
    expect(rx.requests).toHaveLength(1);
    expect(() => verify(ep.secret, rx.requests[0]!.headers, rx.requests[0]!.body)).not.toThrow();
  });

  it('keeps both secrets encrypted during a rotation and signs with both', async () => {
    const ep = await createEndpoint();
    const rot = await h.app.inject({
      method: 'POST',
      url: `/v1/endpoints/${ep.id}/rotate-secret`,
      headers: auth(token),
      payload: { grace_hours: 1 },
    });
    const row = await stored(ep.id);
    expect(row.secret).toMatch(/^enc:v1:/);
    expect(row.previous_secret).toMatch(/^enc:v1:/);

    await sendEvent();
    await drain(h.worker);
    const req = rx.requests[0]!;
    expect(() => verify(ep.secret, req.headers, req.body)).not.toThrow();
    expect(() => verify(rot.json().secret, req.headers, req.body)).not.toThrow();
  });

  it('re-encrypts legacy plaintext and old-key rows under the new key', async () => {
    const ep = await createEndpoint(); // written under k1
    const legacy = await h.pool.query<{ id: string }>(
      `INSERT INTO endpoints (tenant_id, url, secret) VALUES ($1, $2, 'legacy-plaintext-value') RETURNING id`,
      [tenantId, `${rx.url}/legacy`],
    );

    const rotated = new SecretBox(parseKeys(`${key2},${key1}`));
    expect(await reencryptSecrets(h.pool, rotated)).toBe(2);
    expect((await stored(ep.id)).secret).toMatch(/^enc:v1:k2:/);
    const legacyRow = await stored(legacy.rows[0]!.id);
    expect(legacyRow.secret).toMatch(/^enc:v1:k2:/);
    expect(rotated.decrypt(legacyRow.secret, tenantId)).toBe('legacy-plaintext-value');

    // Idempotent: a second run has nothing left to do.
    expect(await reencryptSecrets(h.pool, rotated)).toBe(0);

    // Once everything is on k2, k1 can be dropped from the key list.
    const onlyNew = h.newWorker({ SECRETS_KEYS: key2 });
    await sendEvent();
    await drain(onlyNew);
    expect(rx.requests).toHaveLength(2); // one per endpoint
    const toEp = rx.requests.find((r) => r.path === '/hooks')!;
    expect(() => verify(ep.secret, toEp.headers, toEp.body)).not.toThrow();
  });

  it('a worker without the right key records a failed attempt instead of sending', async () => {
    await createEndpoint();
    await sendEvent();
    const wrongKey = h.newWorker({ SECRETS_KEYS: key2 });
    await wrongKey.tick();
    expect(rx.requests).toHaveLength(0);
    const d = (await h.pool.query('SELECT status, attempts, last_error FROM deliveries ORDER BY created_at DESC LIMIT 1'))
      .rows[0];
    expect(d.status).toBe('pending');
    expect(d.last_error).toMatch(/cannot decrypt endpoint secret: no key with id k1/);
    // It is not the receiver's fault, so the circuit breaker is untouched.
    const e = (await h.pool.query('SELECT consecutive_failures FROM endpoints')).rows[0];
    expect(e.consecutive_failures).toBe(0);

    // The right worker then delivers it.
    await drain(h.worker);
    expect(rx.requests).toHaveLength(1);
  });

  it('refuses to start with a malformed key list', () => {
    expect(() => h.newWorker({ SECRETS_KEYS: 'k1:tooshort' })).toThrow(/32 bytes/);
  });
});
