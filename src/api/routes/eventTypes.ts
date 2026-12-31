import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { HttpError, notFound } from '../errors.js';
import { compileSchema, SchemaError } from '../../lib/schemas.js';
import { withTenant } from '../../db/pool.js';

export const EventTypeName = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/, 'letters, digits and . _ : - only');

const PutEventType = z.object({
  description: z.string().max(500).optional(),
  schema: z.record(z.string(), z.unknown()).nullable().optional(),
});

const COLUMNS = 'name, description, schema, created_at, updated_at';

export async function eventTypeRoutes(app: FastifyInstance, deps: AppDeps) {
  /** Register or replace an event type. The schema is compiled before saving. */
  app.put<{ Params: { name: string } }>('/event-types/:name', async (req, reply) => {
    const auth = requireScope(req, 'endpoints:write');
    const name = EventTypeName.parse(req.params.name);
    const body = PutEventType.parse(req.body ?? {});
    if (body.schema) {
      try {
        compileSchema(body.schema);
      } catch (err) {
        if (err instanceof SchemaError) throw new HttpError(422, 'invalid_schema', err.message);
        throw err;
      }
    }
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query<{ created_at: Date; updated_at: Date }>(
        `INSERT INTO event_types (tenant_id, name, description, schema) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, name) DO UPDATE
         SET description = EXCLUDED.description, schema = EXCLUDED.schema, updated_at = clock_timestamp()
         RETURNING ${COLUMNS}`,
        [auth.tenantId, name, body.description ?? null, body.schema ?? null],
      ),
    );
    const row = res.rows[0]!;
    const created = row.created_at.getTime() === row.updated_at.getTime();
    return reply.status(created ? 201 : 200).send(row);
  });

  app.get('/event-types', async (req) => {
    const auth = requireScope(req, 'events:read');
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(`SELECT ${COLUMNS} FROM event_types ORDER BY name`),
    );
    return { data: res.rows };
  });

  app.get<{ Params: { name: string } }>('/event-types/:name', async (req) => {
    const auth = requireScope(req, 'events:read');
    const name = EventTypeName.parse(req.params.name);
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(`SELECT ${COLUMNS} FROM event_types WHERE name = $1`, [name]),
    );
    if (!res.rows[0]) throw notFound('event type');
    return res.rows[0];
  });

  app.delete<{ Params: { name: string } }>('/event-types/:name', async (req, reply) => {
    const auth = requireScope(req, 'endpoints:write');
    const name = EventTypeName.parse(req.params.name);
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query('DELETE FROM event_types WHERE name = $1', [name]),
    );
    if (res.rowCount === 0) throw notFound('event type');
    return reply.status(204).send();
  });
}
