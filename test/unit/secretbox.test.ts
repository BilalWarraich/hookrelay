import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseKeys, SecretBox, SecretBoxError } from '../../src/lib/secretbox.js';

// Keys are generated per run; nothing secret-looking is checked in.
const k = () => randomBytes(32).toString('base64');

describe('SecretBox', () => {
  it('round-trips and never stores the plaintext', () => {
    const box = new SecretBox(parseKeys(`k1:${k()}`));
    const stored = box.encrypt('signing-key-material', 'tenant-1');
    expect(stored).toMatch(/^enc:v1:k1:/);
    expect(stored).not.toContain('signing-key-material');
    expect(box.decrypt(stored, 'tenant-1')).toBe('signing-key-material');
  });

  it('uses a fresh IV every time', () => {
    const box = new SecretBox(parseKeys(`k1:${k()}`));
    expect(box.encrypt('same', 't')).not.toBe(box.encrypt('same', 't'));
  });

  it('refuses a value moved to another tenant', () => {
    const box = new SecretBox(parseKeys(`k1:${k()}`));
    const stored = box.encrypt('x', 'tenant-a');
    expect(() => box.decrypt(stored, 'tenant-b')).toThrow(SecretBoxError);
  });

  it('refuses the wrong key and a tampered value', () => {
    const a = new SecretBox(parseKeys(`k1:${k()}`));
    const b = new SecretBox(parseKeys(`k1:${k()}`));
    const stored = a.encrypt('x', 't');
    expect(() => b.decrypt(stored, 't')).toThrow(/authentication/);
    const flipped = stored.slice(0, -4) + (stored.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(() => a.decrypt(flipped, 't')).toThrow(SecretBoxError);
  });

  it('decrypts with an older key after rotation and writes with the new one', () => {
    const oldKey = k();
    const before = new SecretBox(parseKeys(`k1:${oldKey}`));
    const stored = before.encrypt('x', 't');
    const after = new SecretBox(parseKeys(`k2:${k()},k1:${oldKey}`));
    expect(after.decrypt(stored, 't')).toBe('x');
    expect(after.isCurrent(stored)).toBe(false);
    expect(after.encrypt('x', 't')).toMatch(/^enc:v1:k2:/);
  });

  it('reports a missing key id clearly', () => {
    const stored = new SecretBox(parseKeys(`gone:${k()}`)).encrypt('x', 't');
    expect(() => new SecretBox(parseKeys(`k1:${k()}`)).decrypt(stored, 't')).toThrow(/no key with id gone/);
  });

  it('passes legacy plaintext through, and is a no-op without keys', () => {
    const box = new SecretBox(parseKeys(`k1:${k()}`));
    expect(box.decrypt('plain-old-value', 't')).toBe('plain-old-value');
    const off = new SecretBox([]);
    expect(off.enabled).toBe(false);
    expect(off.encrypt('x', 't')).toBe('x');
    expect(off.isCurrent('x')).toBe(true);
  });

  it('validates the key list', () => {
    expect(() => parseKeys('k1:short')).toThrow(/32 bytes/);
    expect(() => parseKeys(`bad id:${k()}`)).toThrow(/key id/);
    const key = k();
    expect(() => parseKeys(`k1:${key},k1:${key}`)).toThrow(/duplicate/);
    expect(parseKeys('')).toEqual([]);
  });
});
