import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { assertAdmin } from '../auth.js';
import { newApiKey, ROLES } from '../../lib/apikeys.js';
import { tx } from '../../db/pool.js';

const CreateTenant = z.object({ name: z.string().min(1).max(200) });

export async function adminRoutes(app: FastifyInstance, deps: AppDeps) {
  app.addHook('onRequest', async (req) => assertAdmin(req, deps.config.ADMIN_TOKEN));

  /** Create a tenant and its first owner key. The token is shown once. */
  app.post('/tenants', async (req, reply) => {
    const body = CreateTenant.parse(req.body);
    const key = newApiKey();
    const tenant = await tx(deps.pool, async (c) => {
      const t = await c.query<{ id: string; name: string; created_at: Date }>(
        'INSERT INTO tenants (name) VALUES ($1) RETURNING id, name, created_at',
        [body.name],
      );
      const row = t.rows[0]!;
      await c.query('INSERT INTO api_keys (id, tenant_id, name, secret_hash, scopes) VALUES ($1, $2, $3, $4, $5)', [
        key.id,
        row.id,
        'owner (bootstrap)',
        key.secretHash,
        ROLES.owner,
      ]);
      return row;
    });
    return reply.status(201).send({ tenant, api_key: { id: key.id, token: key.token, scopes: ROLES.owner } });
  });
}
