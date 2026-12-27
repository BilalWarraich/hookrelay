import pg from 'pg';

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

export function createPool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, application_name: 'hookrelay' });
  // An idle client can error out (e.g. Postgres restart). Without a listener
  // that would crash the process; the pool already discards the client.
  pool.on('error', () => {});
  return pool;
}

/** Run fn in a transaction on one client. */
export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run fn in a transaction scoped to one tenant. The transaction switches to the
 * hookrelay_tenant role, which is subject to row-level security, and sets
 * app.tenant_id, which the RLS policies compare against. Both settings are
 * SET LOCAL, so they vanish at COMMIT/ROLLBACK and never leak to the next user
 * of the pooled connection. A query that forgets its tenant filter still only
 * sees this tenant's rows.
 */
export async function withTenant<T>(
  pool: pg.Pool,
  tenantId: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return tx(pool, async (c) => {
    await c.query('SET LOCAL ROLE hookrelay_tenant');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    return fn(c);
  });
}
