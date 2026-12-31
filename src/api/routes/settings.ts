import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { AppDeps } from '../server.js';
import { requireScope } from '../auth.js';
import { withTenant } from '../../db/pool.js';

const PutSettings = z.object({ strict_event_types: z.boolean() });

/** Read inside an existing tenant transaction. Missing row means defaults. */
export async function isStrict(c: pg.PoolClient): Promise<boolean> {
  const r = await c.query<{ strict_event_types: boolean }>('SELECT strict_event_types FROM tenant_settings');
  return r.rows[0]?.strict_event_types ?? false;
}

export async function settingsRoutes(app: FastifyInstance, deps: AppDeps) {
  app.get('/settings', async (req) => {
    const auth = requireScope(req, 'events:read');
    const strict = await withTenant(deps.pool, auth.tenantId, isStrict);
    return { strict_event_types: strict };
  });

  /**
   * strict_event_types: only accept events, and endpoint subscriptions, for
   * types registered in the catalog. Off by default so a new tenant can start
   * sending right away.
   */
  app.put('/settings', async (req) => {
    const auth = requireScope(req, 'keys:write');
    const body = PutSettings.parse(req.body);
    await withTenant(deps.pool, auth.tenantId, (c) =>
      c.query(
        `INSERT INTO tenant_settings (tenant_id, strict_event_types) VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET strict_event_types = EXCLUDED.strict_event_types, updated_at = now()`,
        [auth.tenantId, body.strict_event_types],
      ),
    );
    return body;
  });
}
