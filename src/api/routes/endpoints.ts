import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { HttpError, notFound } from '../errors.js';
import { assertAllowedUrl, UrlPolicyError } from '../../lib/ssrf.js';
import { generateSecret } from '../../lib/signing.js';
import { parseKeys, SecretBox } from '../../lib/secretbox.js';
import { withTenant } from '../../db/pool.js';
import { WAKE_CHANNEL } from '../../worker/worker.js';
import type pg from 'pg';
import { isStrict } from './settings.js';

const EventType = z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/, 'letters, digits and . _ : - only');
const Uuid = z.string().uuid();

const CreateEndpoint = z.object({
  url: z.string().max(2000),
  description: z.string().max(500).optional(),
  event_types: z.array(EventType).min(1).max(100).optional(),
  secret: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/=]{24,}$/)
    .optional(),
});

const UpdateEndpoint = z.object({
  url: z.string().max(2000).optional(),
  description: z.string().max(500).nullable().optional(),
  event_types: z.array(EventType).min(1).max(100).nullable().optional(),
  enabled: z.boolean().optional(),
});

const Rotate = z.object({ grace_hours: z.number().min(0).max(168).default(24) }).default({ grace_hours: 24 });
const Recover = z.object({ since: z.string().datetime() });

const PUBLIC_COLUMNS = `id, url, description, event_types, enabled, disabled_reason, consecutive_failures,
  circuit_open_until, previous_secret_expires_at, created_at, updated_at`;

/** In strict mode, endpoints may only subscribe to registered event types. */
async function assertKnownTypes(c: pg.PoolClient, types: string[] | null | undefined): Promise<void> {
  if (!types?.length || !(await isStrict(c))) return;
  const r = await c.query<{ name: string }>('SELECT name FROM event_types WHERE name = ANY ($1)', [types]);
  const known = new Set(r.rows.map((x) => x.name));
  const missing = types.filter((t) => !known.has(t));
  if (missing.length) {
    throw new HttpError(422, 'unknown_event_type', `not registered event types: ${missing.join(', ')}`);
  }
}

export async function endpointRoutes(app: FastifyInstance, deps: AppDeps) {
  const policy = {
    allowPrivate: deps.config.ALLOW_PRIVATE_TARGETS,
    allowInsecure: deps.config.ALLOW_INSECURE_URLS,
  };
  const box = new SecretBox(parseKeys(deps.config.SECRETS_KEYS));
  const checkUrl = (url: string) => {
    try {
      return assertAllowedUrl(url, policy).toString();
    } catch (err) {
      if (err instanceof UrlPolicyError) throw new HttpError(422, 'url_not_allowed', err.message);
      throw err;
    }
  };

  app.post('/endpoints', async (req, reply) => {
    const auth = requireScope(req, 'endpoints:write');
    const body = CreateEndpoint.parse(req.body);
    const url = checkUrl(body.url);
    const secret = body.secret ?? generateSecret();
    const res = await withTenant(deps.pool, auth.tenantId, async (c) => {
      await assertKnownTypes(c, body.event_types);
      return c.query(
        `INSERT INTO endpoints (tenant_id, url, description, event_types, secret)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${PUBLIC_COLUMNS}`,
        [auth.tenantId, url, body.description ?? null, body.event_types ?? null, box.encrypt(secret, auth.tenantId)],
      );
    });
    // The signing secret is returned on create and rotate only.
    return reply.status(201).send({ ...res.rows[0], secret });
  });

  app.get('/endpoints', async (req) => {
    const auth = requireScope(req, 'endpoints:read');
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(`SELECT ${PUBLIC_COLUMNS} FROM endpoints ORDER BY created_at`),
    );
    return { data: res.rows };
  });

  app.get<{ Params: { id: string } }>('/endpoints/:id', async (req) => {
    const auth = requireScope(req, 'endpoints:read');
    const id = Uuid.parse(req.params.id);
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(
        `SELECT ${PUBLIC_COLUMNS},
           (SELECT json_object_agg(status, n) FROM (
              SELECT status, count(*) AS n FROM deliveries WHERE endpoint_id = $1 GROUP BY status) s) AS delivery_counts
         FROM endpoints WHERE id = $1`,
        [id],
      ),
    );
    if (!res.rows[0]) throw notFound('endpoint');
    return res.rows[0];
  });

  app.patch<{ Params: { id: string } }>('/endpoints/:id', async (req) => {
    const auth = requireScope(req, 'endpoints:write');
    const id = Uuid.parse(req.params.id);
    const body = UpdateEndpoint.parse(req.body);
    const sets: string[] = [];
    const params: unknown[] = [id];
    const set = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    if (body.url !== undefined) set('url', checkUrl(body.url));
    if (body.description !== undefined) set('description', body.description);
    if (body.event_types !== undefined) set('event_types', body.event_types);
    if (body.enabled !== undefined) {
      set('enabled', body.enabled);
      // Re-enabling is an explicit "the receiver is fixed": clear breaker state.
      if (body.enabled) sets.push('disabled_reason = NULL', 'consecutive_failures = 0', 'circuit_open_until = NULL');
    }
    if (sets.length === 0) throw new HttpError(400, 'invalid_request', 'nothing to update');
    const res = await withTenant(deps.pool, auth.tenantId, async (c) => {
      await assertKnownTypes(c, body.event_types);
      const r = await c.query(
        `UPDATE endpoints SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${PUBLIC_COLUMNS}`,
        params,
      );
      if (body.enabled) await c.query('SELECT pg_notify($1, $2)', [WAKE_CHANNEL, id]);
      return r;
    });
    if (!res.rows[0]) throw notFound('endpoint');
    return res.rows[0];
  });

  app.delete<{ Params: { id: string } }>('/endpoints/:id', async (req, reply) => {
    const auth = requireScope(req, 'endpoints:write');
    const id = Uuid.parse(req.params.id);
    const res = await withTenant(deps.pool, auth.tenantId, (c) => c.query('DELETE FROM endpoints WHERE id = $1', [id]));
    if (res.rowCount === 0) throw notFound('endpoint');
    return reply.status(204).send();
  });

  /**
   * Zero-downtime secret rotation: the old secret keeps being sent as a second
   * signature for grace_hours, so receivers can deploy the new one at leisure.
   */
  app.post<{ Params: { id: string } }>('/endpoints/:id/rotate-secret', async (req) => {
    const auth = requireScope(req, 'endpoints:write');
    const id = Uuid.parse(req.params.id);
    const { grace_hours } = Rotate.parse(req.body ?? undefined);
    const secret = generateSecret();
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(
        `UPDATE endpoints SET previous_secret = secret,
           previous_secret_expires_at = now() + make_interval(secs => $3::double precision * 3600),
           secret = $2, updated_at = now()
         WHERE id = $1 RETURNING ${PUBLIC_COLUMNS}`,
        [id, box.encrypt(secret, auth.tenantId), grace_hours],
      ),
    );
    if (!res.rows[0]) throw notFound('endpoint');
    return { ...res.rows[0], secret };
  });

  /** Requeue every dead delivery for this endpoint since a point in time. */
  app.post<{ Params: { id: string } }>('/endpoints/:id/recover', async (req) => {
    const auth = requireScope(req, 'deliveries:write');
    const id = Uuid.parse(req.params.id);
    const { since } = Recover.parse(req.body);
    const n = await withTenant(deps.pool, auth.tenantId, async (c) => {
      const r = await c.query(
        `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(),
           completed_at = NULL, last_error = NULL, updated_at = now()
         WHERE endpoint_id = $1 AND status = 'dead' AND created_at >= $2`,
        [id, since],
      );
      if (r.rowCount) await c.query('SELECT pg_notify($1, $2)', [WAKE_CHANNEL, id]);
      return r.rowCount ?? 0;
    });
    return { requeued: n };
  });
}
