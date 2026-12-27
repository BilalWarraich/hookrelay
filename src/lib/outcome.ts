/**
 * Decide what happens after one delivery attempt. Kept pure (no I/O, no clock)
 * so every branch is unit tested.
 */
export type AttemptResult =
  | { kind: 'response'; status: number; retryAfterMs?: number }
  | { kind: 'error'; message: string };

export type Decision =
  | { action: 'succeed' }
  | { action: 'retry'; delayMs: number }
  | { action: 'dead'; reason: string }
  /** The receiver said the endpoint is gone (410): stop sending to it at all. */
  | { action: 'disable_endpoint'; reason: string };

export interface RetryPolicy {
  maxAttempts: number;
  backoff: (attempt: number) => number;
  retryAfterCapMs: number;
}

export function decide(result: AttemptResult, attempt: number, policy: RetryPolicy): Decision {
  if (result.kind === 'response') {
    if (result.status >= 200 && result.status < 300) return { action: 'succeed' };
    if (result.status === 410) return { action: 'disable_endpoint', reason: 'receiver returned 410 Gone' };
  }
  if (attempt >= policy.maxAttempts) {
    const why = result.kind === 'response' ? `HTTP ${result.status}` : result.message;
    return { action: 'dead', reason: `gave up after ${attempt} attempts (last: ${why})` };
  }
  let delayMs = policy.backoff(attempt);
  // Honour Retry-After from 429/503, but never wait longer than the cap, and
  // never retry sooner than the receiver asked.
  if (result.kind === 'response' && result.retryAfterMs !== undefined) {
    delayMs = Math.max(delayMs, Math.min(result.retryAfterMs, policy.retryAfterCapMs));
  }
  return { action: 'retry', delayMs };
}

/** True when an attempt counts as an endpoint failure for the circuit breaker. */
export function isEndpointFailure(result: AttemptResult): boolean {
  if (result.kind === 'error') return true;
  return result.status >= 500 || result.status === 408 || result.status === 429;
}
