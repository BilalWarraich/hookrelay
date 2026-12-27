import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { parseToken, secretMatches, type Scope } from '../lib/apikeys.js';
import { HttpError } from './errors.js';

export interface AuthContext {
  tenantId: string;
  keyId: string;
  scopes: Set<Scope>;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return undefined;
  return h.slice(7).trim();
}

export async function authenticate(pool: pg.Pool, req: FastifyRequest): Promise<AuthContext> {
  const token = bearer(req);
  const parsed = token ? parseToken(token) : null;
  if (!parsed) throw new HttpError(401, 'unauthorized', 'missing or malformed API key');
  // Looked up by id; the secret is compared against its hash in constant time.
  const res = await pool.query<{ tenant_id: string; secret_hash: Buffer; scopes: Scope[] }>(
    'SELECT tenant_id, secret_hash, scopes FROM api_keys WHERE id = $1 AND revoked_at IS NULL',
    [parsed.id],
  );
  const row = res.rows[0];
  if (!row || !secretMatches(parsed.secret, row.secret_hash)) {
    throw new HttpError(401, 'unauthorized', 'invalid API key');
  }
  return { tenantId: row.tenant_id, keyId: parsed.id, scopes: new Set(row.scopes) };
}

export function requireScope(req: FastifyRequest, scope: Scope): AuthContext {
  const auth = req.auth;
  if (!auth) throw new HttpError(401, 'unauthorized', 'not authenticated');
  if (!auth.scopes.has(scope)) throw new HttpError(403, 'forbidden', `API key lacks the ${scope} scope`);
  return auth;
}

export function assertAdmin(req: FastifyRequest, adminToken: string): void {
  const got = Buffer.from(bearer(req) ?? '');
  const want = Buffer.from(adminToken);
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    throw new HttpError(401, 'unauthorized', 'admin token required');
  }
}
