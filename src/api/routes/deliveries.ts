import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { HttpError, notFound } from '../errors.js';
import { withTenant } from '../../db/pool.js';
import { WAKE_CHANNEL } from '../../worker/worker.js';

const ListQuery = z.object({
  status: z.enum(['pending', 'delivering', 'succeeded', 'dead']).optional(),
  endpoint_id: z.string().uuid().optional(),
  event_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

/** Keyset cursor over (created_at, id): stable under inserts, no OFFSET scans. */
function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}|${id}`).toString('base64url');
}
function decodeCursor(cursor: string): [string, string] {
  const [ts, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!ts || !id || Number.isNaN(Date.parse(ts)) || !z.string().uuid().safeParse(id).success) {
    throw new HttpError(400, 'invalid_cursor', 'malformed cursor');
  }
  return [ts, id];
}

export async function deliveryRoutes(app: FastifyInstance, deps: AppDeps) {
  app.get('/deliveries', async (req) => {
    const auth = requireScope(req, 'deliveries:read');
    const q = ListQuery.parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, ...vals: unknown[]) => {
      let s = sql;
      for (const v of vals) {
        params.push(v);
        s = s.replace('?', `$${params.length}`);
      }
      where.push(s);
    };
    if (q.status) add('status = ?', q.status);
    if (q.endpoint_id) add('endpoint_id = ?', q.endpoint_id);
    if (q.event_id) add('event_id = ?', q.event_id);
    if (q.cursor) add('(created_at, id) < (?::timestamptz, ?::uuid)', ...decodeCursor(q.cursor));
    params.push(q.limit + 1);
    const sql = `SELECT id, event_id, endpoint_id, status, attempts, next_attempt_at, last_status_code,
                        last_error, created_at, completed_at
                 FROM deliveries ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
    const res = await withTenant(deps.pool, auth.tenantId, (c) => c.query(sql, params));
    const rows = res.rows.slice(0, q.limit);
    const last = rows[rows.length - 1];
    return {
      data: rows,
      next_cursor: res.rows.length > q.limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  });

  app.get<{ Params: { id: string } }>('/deliveries/:id', async (req) => {
    const auth = requireScope(req, 'deliveries:read');
    const id = z.string().uuid().parse(req.params.id);
    return withTenant(deps.pool, auth.tenantId, async (c) => {
      const d = await c.query('SELECT * FROM deliveries WHERE id = $1', [id]);
      if (!d.rows[0]) throw notFound('delivery');
      const { lease_token: _hidden, tenant_id: _t, ...delivery } = d.rows[0];
      const attempts = await c.query(
        `SELECT attempt, started_at, duration_ms, status_code, error, response_snippet
         FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt`,
        [id],
      );
      return { ...delivery, attempt_log: attempts.rows };
    });
  });

  /** Manually replay a dead delivery (e.g. after the receiver is fixed). */
  app.post<{ Params: { id: string } }>('/deliveries/:id/retry', async (req, reply) => {
    const auth = requireScope(req, 'deliveries:write');
    const id = z.string().uuid().parse(req.params.id);
    const res = await withTenant(deps.pool, auth.tenantId, async (c) => {
      const r = await c.query<{ status: string }>(
        `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), completed_at = NULL,
           last_error = NULL, updated_at = now()
         WHERE id = $1 AND status = 'dead' RETURNING status`,
        [id],
      );
      if (r.rowCount === 0) {
        const exists = await c.query<{ status: string }>('SELECT status FROM deliveries WHERE id = $1', [id]);
        if (!exists.rows[0]) throw notFound('delivery');
        throw new HttpError(409, 'conflict', `only dead deliveries can be retried (this one is ${exists.rows[0].status})`);
      }
      await c.query('SELECT pg_notify($1, $2)', [WAKE_CHANNEL, id]);
      return r.rows[0];
    });
    return reply.status(202).send({ id, status: res!.status });
  });
}
