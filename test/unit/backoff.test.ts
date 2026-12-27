import { describe, expect, it } from 'vitest';
import { backoffMs, parseRetryAfter } from '../../src/lib/backoff.js';

describe('backoffMs (full jitter)', () => {
  it('grows exponentially at the top of the jitter range', () => {
    const max = () => 0.999999;
    expect(backoffMs(1, 1000, 1e9, max)).toBe(999);
    expect(backoffMs(2, 1000, 1e9, max)).toBe(1999);
    expect(backoffMs(5, 1000, 1e9, max)).toBe(15999);
  });

  it('is capped', () => {
    expect(backoffMs(40, 1000, 60_000, () => 0.999999)).toBe(59_999);
  });

  it('can be zero (full jitter starts at 0)', () => {
    expect(backoffMs(3, 1000, 1e9, () => 0)).toBe(0);
  });

  it('stays within [0, cap] for random draws', () => {
    for (let a = 1; a < 50; a++) {
      const d = backoffMs(a, 5000, 3_600_000);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(3_600_000);
    }
  });
});

describe('parseRetryAfter', () => {
  it('parses delta seconds', () => expect(parseRetryAfter('120')).toBe(120_000));
  it('parses an HTTP date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now)).toBe(30_000);
  });
  it('clamps past dates to 0', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Wed, 31 Dec 2025 00:00:00 GMT', now)).toBe(0);
  });
  it('ignores junk', () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
  });
});
