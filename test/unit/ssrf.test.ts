import { describe, expect, it } from 'vitest';
import { assertAllowedUrl, guardedLookup, isBlockedAddress, UrlPolicyError } from '../../src/lib/ssrf.js';

const strict = { allowPrivate: false, allowInsecure: false };

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:10.0.0.1',
    '::ffff:127.0.0.1',
    'not-an-ip',
  ])('blocks %s', (addr) => expect(isBlockedAddress(addr)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', (addr) =>
    expect(isBlockedAddress(addr)).toBe(false),
  );
});

describe('assertAllowedUrl', () => {
  it('accepts a public https URL', () => {
    expect(assertAllowedUrl('https://example.com/hooks', strict).hostname).toBe('example.com');
  });
  it('requires https unless insecure is allowed', () => {
    expect(() => assertAllowedUrl('http://example.com', strict)).toThrow(UrlPolicyError);
    expect(() => assertAllowedUrl('http://example.com', { ...strict, allowInsecure: true })).not.toThrow();
    expect(() => assertAllowedUrl('ftp://example.com', { ...strict, allowInsecure: true })).toThrow(UrlPolicyError);
  });
  it('rejects private literals and local names', () => {
    for (const u of [
      'https://127.0.0.1/',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/',
      'https://localhost/',
      'https://db.internal/',
    ]) {
      expect(() => assertAllowedUrl(u, strict), u).toThrow(UrlPolicyError);
    }
  });
  it('rejects credentials in the URL', () => {
    expect(() => assertAllowedUrl('https://user:pw@example.com/', strict)).toThrow(/credentials/);
  });
});

describe('guardedLookup', () => {
  it('refuses a hostname that resolves to loopback (DNS rebinding defence)', async () => {
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) =>
      guardedLookup(false)('localhost', {}, (e) => resolve(e)),
    );
    expect(err?.code).toBe('ESSRF');
  });
  it('lets it through when private targets are allowed', async () => {
    const addr = await new Promise<string>((resolve, reject) =>
      guardedLookup(true)('localhost', {}, (e, a) => (e ? reject(e) : resolve(a as string))),
    );
    expect(isBlockedAddress(addr)).toBe(true);
  });
});
