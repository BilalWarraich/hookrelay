import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SCOPES = [
  'events:write',
  'events:read',
  'endpoints:read',
  'endpoints:write',
  'deliveries:read',
  'deliveries:write',
  'keys:write',
] as const;
export type Scope = (typeof SCOPES)[number];

/** Role presets: named bundles of scopes, so keys are easy to hand out. */
export const ROLES: Record<string, Scope[]> = {
  owner: [...SCOPES],
  publisher: ['events:write'],
  operator: ['events:read', 'endpoints:read', 'endpoints:write', 'deliveries:read', 'deliveries:write'],
  viewer: ['events:read', 'endpoints:read', 'deliveries:read'],
};

export interface NewKey {
  id: string;
  token: string;
  secretHash: Buffer;
}

/** Token format: hr_<12 hex id>_<43 char secret>. The id is the lookup key. */
export function newApiKey(): NewKey {
  const id = randomBytes(6).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { id, token: `hr_${id}_${secret}`, secretHash: hashSecret(secret) };
}

export function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

export function parseToken(token: string): { id: string; secret: string } | null {
  const m = /^hr_([0-9a-f]{12})_([A-Za-z0-9_-]{20,})$/.exec(token);
  if (!m?.[1] || !m[2]) return null;
  return { id: m[1], secret: m[2] };
}

export function secretMatches(secret: string, storedHash: Buffer): boolean {
  const h = hashSecret(secret);
  return h.length === storedHash.length && timingSafeEqual(h, storedHash);
}
