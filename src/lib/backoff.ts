/**
 * Exponential backoff with "full jitter" (AWS Architecture Blog, 2015):
 *   delay = random(0, min(cap, base * 2^(attempt-1)))
 * Full jitter spreads retries from many deliveries that failed together (the
 * classic case: a receiver goes down and every queued delivery fails at once),
 * so they don't come back as a synchronized thundering herd.
 */
export function backoffMs(attempt: number, baseMs: number, capMs: number, rand: () => number = Math.random): number {
  if (attempt < 1) attempt = 1;
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(attempt - 1, 30));
  return Math.floor(rand() * exp);
}

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into ms.
 * Returns undefined when absent or unparseable.
 */
export function parseRetryAfter(value: string | undefined, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - nowMs);
}
