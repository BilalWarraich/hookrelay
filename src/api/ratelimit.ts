import type pg from 'pg';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until a request would be allowed again (0 when allowed). */
  retryAfterSec: number;
  /** Seconds until the bucket is full again. */
  resetSec: number;
}

/**
 * Token bucket per tenant, kept in Postgres. Refill and spend happen in one
 * upsert: the bucket is topped up by (elapsed seconds × rate), capped at the
 * burst size, and one token is taken only if one is available. Concurrent
 * requests for the same tenant serialize on that tenant's row, so the count
 * is exact across API replicas. The database clock is the only clock used.
 */
const TAKE_SQL = `
INSERT INTO tenant_rate_limits AS b (tenant_id, tokens, updated_at)
VALUES ($1, $3::double precision - 1, now())
ON CONFLICT (tenant_id) DO UPDATE
SET tokens = LEAST($3::double precision,
                   b.tokens + extract(epoch FROM now() - b.updated_at) * $2::double precision) - 1,
    updated_at = now()
WHERE LEAST($3::double precision,
            b.tokens + extract(epoch FROM now() - b.updated_at) * $2::double precision) >= 1
RETURNING tokens`;

const PEEK_SQL = `
SELECT LEAST($3::double precision,
             tokens + extract(epoch FROM now() - updated_at) * $2::double precision) AS tokens
FROM tenant_rate_limits WHERE tenant_id = $1`;

export async function takeToken(
  pool: pg.Pool,
  tenantId: string,
  ratePerSec: number,
  burst: number,
): Promise<RateLimitResult> {
  const taken = await pool.query<{ tokens: number }>(TAKE_SQL, [tenantId, ratePerSec, burst]);
  const row = taken.rows[0];
  if (row) {
    const tokens = Math.max(0, row.tokens);
    return {
      allowed: true,
      limit: burst,
      remaining: Math.floor(tokens),
      retryAfterSec: 0,
      resetSec: Math.ceil((burst - tokens) / ratePerSec),
    };
  }
  const peek = await pool.query<{ tokens: number }>(PEEK_SQL, [tenantId, ratePerSec, burst]);
  const tokens = Math.max(0, peek.rows[0]?.tokens ?? 0);
  return {
    allowed: false,
    limit: burst,
    remaining: 0,
    retryAfterSec: Math.max(1, Math.ceil((1 - tokens) / ratePerSec)),
    resetSec: Math.ceil((burst - tokens) / ratePerSec),
  };
}
