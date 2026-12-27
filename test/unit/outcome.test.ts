import { describe, expect, it } from 'vitest';
import { decide, isEndpointFailure, type RetryPolicy } from '../../src/lib/outcome.js';

const policy: RetryPolicy = { maxAttempts: 5, backoff: (a) => a * 1000, retryAfterCapMs: 60_000 };

describe('decide', () => {
  it('succeeds on any 2xx', () => {
    for (const status of [200, 201, 202, 204, 299]) {
      expect(decide({ kind: 'response', status }, 1, policy)).toEqual({ action: 'succeed' });
    }
  });

  it('disables the endpoint on 410 Gone', () => {
    expect(decide({ kind: 'response', status: 410 }, 1, policy).action).toBe('disable_endpoint');
  });

  it('retries 5xx, 4xx and network errors with backoff', () => {
    expect(decide({ kind: 'response', status: 503 }, 2, policy)).toEqual({ action: 'retry', delayMs: 2000 });
    expect(decide({ kind: 'response', status: 400 }, 1, policy)).toEqual({ action: 'retry', delayMs: 1000 });
    expect(decide({ kind: 'error', message: 'ECONNREFUSED' }, 3, policy)).toEqual({ action: 'retry', delayMs: 3000 });
  });

  it('honours Retry-After when it is longer than the backoff', () => {
    expect(decide({ kind: 'response', status: 429, retryAfterMs: 30_000 }, 1, policy)).toEqual({
      action: 'retry',
      delayMs: 30_000,
    });
  });

  it('caps Retry-After', () => {
    expect(decide({ kind: 'response', status: 429, retryAfterMs: 86_400_000 }, 1, policy)).toEqual({
      action: 'retry',
      delayMs: 60_000,
    });
  });

  it('keeps the backoff when Retry-After is shorter', () => {
    expect(decide({ kind: 'response', status: 503, retryAfterMs: 1 }, 4, policy)).toEqual({ action: 'retry', delayMs: 4000 });
  });

  it('goes dead after the last attempt', () => {
    const d = decide({ kind: 'response', status: 500 }, 5, policy);
    expect(d.action).toBe('dead');
    expect(d.action === 'dead' && d.reason).toMatch(/5 attempts.*HTTP 500/);
  });
});

describe('isEndpointFailure', () => {
  it('counts outages, not bad messages', () => {
    expect(isEndpointFailure({ kind: 'error', message: 'timeout' })).toBe(true);
    expect(isEndpointFailure({ kind: 'response', status: 502 })).toBe(true);
    expect(isEndpointFailure({ kind: 'response', status: 429 })).toBe(true);
    expect(isEndpointFailure({ kind: 'response', status: 408 })).toBe(true);
    expect(isEndpointFailure({ kind: 'response', status: 400 })).toBe(false);
    expect(isEndpointFailure({ kind: 'response', status: 200 })).toBe(false);
  });
});
