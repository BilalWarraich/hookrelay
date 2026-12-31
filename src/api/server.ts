import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { ZodError } from 'zod';
import type { Config } from '../config.js';
import type { Metrics } from '../metrics.js';
import { authenticate } from './auth.js';
import { HttpError } from './errors.js';
import { adminRoutes } from './routes/admin.js';
import { keyRoutes } from './routes/keys.js';
import { endpointRoutes } from './routes/endpoints.js';
import { eventRoutes } from './routes/events.js';
import { deliveryRoutes } from './routes/deliveries.js';
import { eventTypeRoutes } from './routes/eventTypes.js';
import { settingsRoutes } from './routes/settings.js';

export interface AppDeps {
  pool: pg.Pool;
  config: Config;
  metrics: Metrics;
  logger?: boolean | object;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? false,
    bodyLimit: 256 * 1024, // webhook payloads are small; refuse huge bodies early
    genReqId: () => crypto.randomUUID(),
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, ...err.details } });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: { code: 'invalid_request', message: 'request validation failed', issues: err.issues },
      });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: 'bad_request', message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal', message: 'internal error' } });
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await deps.pool.query('SELECT 1');
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', deps.metrics.registry.contentType);
    return deps.metrics.registry.metrics();
  });

  await app.register(async (admin) => adminRoutes(admin, deps), { prefix: '/admin' });

  await app.register(
    async (v1) => {
      v1.addHook('onRequest', async (req) => {
        req.auth = await authenticate(deps.pool, req);
      });
      await keyRoutes(v1, deps);
      await endpointRoutes(v1, deps);
      await eventRoutes(v1, deps);
      await deliveryRoutes(v1, deps);
      await eventTypeRoutes(v1, deps);
      await settingsRoutes(v1, deps);
    },
    { prefix: '/v1' },
  );

  return app;
}
