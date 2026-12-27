import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { HttpError, notFound } from '../errors.js';
import { newApiKey, ROLES, SCOPES, type Scope } from '../../lib/apikeys.js';
import { withTenant } from '../../db/pool.js';

const CreateKey = z
  .object({
    name: z.string().min(1).max(200),
    role: z.enum(Object.keys(ROLES) as [string, ...string[]]).optional(),
    scopes: z.array(z.enum(SCOPES)).min(1).optional(),
  })
  .refine((b) => (b.role === undefined) !== (b.scopes === undefined), { message: 'give exactly one of role or scopes' });

export async function keyRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post('/api-keys', async (req, reply) => {
    const auth = requireScope(req, 'keys:write');
    const body = CreateKey.parse(req.body);
    const scopes: Scope[] = body.role ? ROLES[body.role]! : [...new Set(body.scopes!)];
    // No privilege escalation: a key can only mint keys with scopes it holds.
    const missing = scopes.filter((s) => !auth.scopes.has(s));
    if (missing.length) {
      throw new HttpError(403, 'forbidden', `cannot grant scopes you do not hold: ${missing.join(', ')}`);
    }
    const key = newApiKey();
    await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query('INSERT INTO api_keys (id, tenant_id, name, secret_hash, scopes) VALUES ($1, $2, $3, $4, $5)', [
        key.id,
        auth.tenantId,
        body.name,
        key.secretHash,
        scopes,
      ]),
    );
    return reply.status(201).send({ id: key.id, token: key.token, name: body.name, scopes });
  });

  app.get('/api-keys', async (req) => {
    const auth = requireScope(req, 'keys:write');
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query('SELECT id, name, scopes, created_at, revoked_at FROM api_keys ORDER BY created_at'),
    );
    return { data: res.rows };
  });

  app.delete<{ Params: { id: string } }>('/api-keys/:id', async (req, reply) => {
    const auth = requireScope(req, 'keys:write');
    if (req.params.id === auth.keyId) throw new HttpError(409, 'conflict', 'a key cannot revoke itself');
    const res = await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [req.params.id]),
    );
    if (res.rowCount === 0) throw notFound('API key');
    return reply.status(204).send();
  });
}
