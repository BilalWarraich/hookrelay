import { describe, expect, it } from 'vitest';
import { generateSecret, sign, signHeaders, verify, SignatureError } from '../../src/lib/signing.js';

describe('signing', () => {
  it('matches the Standard Webhooks reference vector', () => {
    // Public test vector from the Standard Webhooks spec, not a real secret.
    // It is given here without its usual "whsec_" prefix (which sign() accepts
    // either way), because secret scanners read that prefix as a live
    // Stripe-style signing secret.
    const sig = sign(
      'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    );
    expect(sig).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('treats the whsec_ prefix as optional', () => {
    const secret = generateSecret();
    expect(sign(secret, 'm', 1, 'b')).toBe(sign(secret.slice('whsec_'.length), 'm', 1, 'b'));
  });

  it('round-trips through verify', () => {
    const secret = generateSecret();
    const now = 1_700_000_000;
    const headers = signHeaders([secret], 'msg_1', now, '{"a":1}');
    expect(() => verify(secret, { ...headers }, '{"a":1}', { nowSec: now })).not.toThrow();
  });

  it('rejects a tampered body', () => {
    const secret = generateSecret();
    const headers = signHeaders([secret], 'msg_1', 100, '{"a":1}');
    expect(() => verify(secret, { ...headers }, '{"a":2}', { nowSec: 100 })).toThrow(SignatureError);
  });

  it('rejects replays outside the tolerance window', () => {
    const secret = generateSecret();
    const headers = signHeaders([secret], 'msg_1', 1000, 'x');
    expect(() => verify(secret, { ...headers }, 'x', { nowSec: 1000 + 301 })).toThrow(/tolerance/);
    expect(() => verify(secret, { ...headers }, 'x', { nowSec: 1000 - 301 })).toThrow(/tolerance/);
  });

  it('accepts either signature during secret rotation', () => {
    const oldSecret = generateSecret();
    const newSecret = generateSecret();
    const headers = signHeaders([newSecret, oldSecret], 'msg_1', 5, 'x');
    expect(headers['webhook-signature'].split(' ')).toHaveLength(2);
    expect(() => verify(oldSecret, { ...headers }, 'x', { nowSec: 5 })).not.toThrow();
    expect(() => verify(newSecret, { ...headers }, 'x', { nowSec: 5 })).not.toThrow();
    expect(() => verify(generateSecret(), { ...headers }, 'x', { nowSec: 5 })).toThrow(SignatureError);
  });
});
