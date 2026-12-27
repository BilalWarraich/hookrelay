import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signing compatible with the Standard Webhooks spec
 * (https://www.standardwebhooks.com): the receiver gets
 *   webhook-id:        stable message id (same on every retry, for dedupe)
 *   webhook-timestamp: unix seconds when this attempt was signed
 *   webhook-signature: space-separated "v1,<base64 HMAC-SHA256>" entries
 * The signed content is `${id}.${timestamp}.${body}`.
 */

const PREFIX = 'whsec_';

export function generateSecret(): string {
  return PREFIX + randomBytes(24).toString('base64');
}

function keyBytes(secret: string): Buffer {
  const raw = secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret;
  return Buffer.from(raw, 'base64');
}

export function sign(secret: string, msgId: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', keyBytes(secret)).update(`${msgId}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

export interface SignedHeaders {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
}

/** Sign with every currently valid secret, so receivers survive a rotation. */
export function signHeaders(secrets: string[], msgId: string, timestamp: number, body: string): SignedHeaders {
  return {
    'webhook-id': msgId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': secrets.map((s) => sign(s, msgId, timestamp, body)).join(' '),
  };
}

export class SignatureError extends Error {}

/**
 * Receiver-side verification. Rejects stale or future timestamps (replay
 * protection) and compares in constant time.
 */
export function verify(
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  body: string,
  opts: { toleranceSec?: number; nowSec?: number } = {},
): void {
  const get = (h: string) => {
    const v = headers[h];
    return Array.isArray(v) ? v[0] : v;
  };
  const id = get('webhook-id');
  const ts = get('webhook-timestamp');
  const sigs = get('webhook-signature');
  if (!id || !ts || !sigs) throw new SignatureError('missing webhook headers');

  const timestamp = Number(ts);
  if (!Number.isInteger(timestamp)) throw new SignatureError('bad timestamp');
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSec ?? 300;
  if (Math.abs(now - timestamp) > tolerance) throw new SignatureError('timestamp outside tolerance');

  const expected = Buffer.from(sign(secret, id, timestamp, body).slice(3), 'base64');
  for (const entry of sigs.split(' ')) {
    const [version, value] = entry.split(',', 2);
    if (version !== 'v1' || !value) continue;
    const got = Buffer.from(value, 'base64');
    if (got.length === expected.length && timingSafeEqual(got, expected)) return;
  }
  throw new SignatureError('no matching signature');
}
