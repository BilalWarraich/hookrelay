import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { HttpError, notFound } from '../errors.js';
import { withTenant } from '../../db/pool.js';
import { WAKE_CHANNEL } from '../../worker/worker.js';
import { takeToken } from '../ratelimit.js';
import { cachedValidator, describeErrors } from '../../lib/schemas.js';
import { isStrict } from './settings.js';
import { SpanKind } from '@opentelemetry/api';
import { fromTraceparent, inSpan, toTraceparent } from '../../tracing.js';

const CreateEvent = z.object({
  type: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  payload: z.record(z.string(), z.unknown()),
});
const IdempotencyKey = z.string().min(1).max(255);

export async function eventRoutes(app: FastifyInstance, deps: AppDeps) {
  /**
   * Ingest an event. The event row and one delivery per matching endpoint are
   * written in the same transaction (transactional fan-out), so a crash can
   * never leave an accepted event with missing deliveries. NOTIFY is
   * transactional too: workers are woken only after the commit.
   */
  app.post('/events', async (req, reply) => {
    // A producer that sends a traceparent header gets its own trace continued.
    const incoming = req.headers.traceparent;
    const parent = fromTraceparent(Array.isArray(incoming) ? incoming[0] : incoming);
    return inSpan('hookrelay.ingest', { kind: SpanKind.SERVER }, parent, async (span) => {
    const auth = requireScope(req, 'events:write');
    span.setAttribute('hookrelay.tenant_id', auth.tenantId);
    const { RATE_LIMIT_PER_SEC: rate, RATE_LIMIT_BURST: burst } = deps.config;
    if (rate > 0) {
      const rl = await takeToken(deps.pool, auth.tenantId, rate, burst);
      reply.header('ratelimit-limit', rl.limit);
      reply.header('ratelimit-remaining', rl.remaining);
      reply.header('ratelimit-reset', rl.resetSec);
      if (!rl.allowed) {
        deps.metrics.rateLimited.inc();
        return reply
          .status(429)
          .header('retry-after', rl.retryAfterSec)
          .send({ error: { code: 'rate_limited', message: `rate limit is ${rate} events/s with a burst of ${burst}` } });
      }
    }
    const body = CreateEvent.parse(req.body);
    span.setAttribute('hookrelay.event_type', body.type);
    const rawKey = req.headers['idempotency-key'];
    const key = rawKey === undefined ? null : IdempotencyKey.parse(Array.isArray(rawKey) ? rawKey[0] : rawKey);
    const requestHash = createHash('sha256').update(JSON.stringify(body)).digest();

    const out = await withTenant(deps.pool, auth.tenantId, async (c) => {
      // Payloads for a registered type must match its schema, if it has one.
      const known = await c.query<{ schema: object | null; updated_at: Date }>(
        'SELECT schema, updated_at FROM event_types WHERE name = $1',
        [body.type],
      );
      const type = known.rows[0];
      if (!type && (await isStrict(c))) {
        throw new HttpError(422, 'unknown_event_type', `${body.type} is not a registered event type`);
      }
      if (type?.schema) {
        const validate = cachedValidator(`${auth.tenantId}:${body.type}:${type.updated_at.getTime()}`, type.schema);
        if (!validate(body.payload)) {
          throw new HttpError(422, 'payload_invalid', `payload does not match the schema for ${body.type}`, {
            issues: describeErrors(validate.errors),
          });
        }
      }

      const ins = await c.query<{ id: string; created_at: Date }>(
        `INSERT INTO events (tenant_id, event_type, payload, idempotency_key, request_hash, trace_context)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING id, created_at`,
        [auth.tenantId, body.type, body.payload, key, requestHash, toTraceparent()],
      );
      const created = ins.rows[0];
      if (!created) {
        // Same key seen before. Same body: return the original result. A
        // different body under the same key is a client bug: refuse it.
        const prev = await c.query<{ id: string; created_at: Date; request_hash: Buffer; n: string }>(
          `SELECT id, created_at, request_hash,
             (SELECT count(*) FROM deliveries WHERE event_id = events.id)::text AS n
           FROM events WHERE idempotency_key = $1`,
          [key],
        );
        const p = prev.rows[0]!;
        if (!p.request_hash.equals(requestHash)) {
          throw new HttpError(409, 'idempotency_conflict', 'Idempotency-Key was already used with a different request');
        }
        return { replay: true, id: p.id, created_at: p.created_at, deliveries: Number(p.n) };
      }
      const fan = await c.query(
        `INSERT INTO deliveries (tenant_id, event_id, endpoint_id)
         SELECT $1, $2, e.id FROM endpoints e
         WHERE e.enabled AND (e.event_types IS NULL OR $3 = ANY (e.event_types))`,
        [auth.tenantId, created.id, body.type],
      );
      if (fan.rowCount) await c.query('SELECT pg_notify($1, $2)', [WAKE_CHANNEL, created.id]);
      return { replay: false, id: created.id, created_at: created.created_at, deliveries: fan.rowCount ?? 0 };
    });

    deps.metrics.eventsIngested.inc({ result: out.replay ? 'idempotent_replay' : 'created' });
    if (!out.replay) deps.metrics.deliveriesFannedOut.inc(out.deliveries);
    span.setAttributes({
      'hookrelay.event_id': out.id,
      'hookrelay.deliveries': out.deliveries,
      'hookrelay.idempotent_replay': out.replay,
    });
    return reply
      .status(out.replay ? 200 : 202)
      .header('idempotent-replayed', String(out.replay))
      .send({ id: out.id, type: body.type, created_at: out.created_at, deliveries: out.deliveries });
    });
  });

  app.get<{ Params: { id: string } }>('/events/:id', async (req) => {
    const auth = requireScope(req, 'events:read');
    const id = z.string().uuid().parse(req.params.id);
    return withTenant(deps.pool, auth.tenantId, async (c) => {
      const ev = await c.query('SELECT id, event_type AS type, payload, idempotency_key, created_at FROM events WHERE id = $1', [
        id,
      ]);
      if (!ev.rows[0]) throw notFound('event');
      const ds = await c.query(
        `SELECT id, endpoint_id, status, attempts, next_attempt_at, last_status_code, last_error, completed_at
         FROM deliveries WHERE event_id = $1 ORDER BY created_at`,
        [id],
      );
      return { ...ev.rows[0], deliveries: ds.rows };
    });
  });
}
