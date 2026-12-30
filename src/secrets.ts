import type pg from 'pg';
import type { SecretBox } from './lib/secretbox.js';
import { tx } from './db/pool.js';

/**
 * Bring every stored endpoint secret up to the active key: encrypt legacy
 * plaintext rows and re-encrypt rows written under an older key. Works in
 * small batches with SKIP LOCKED, so it is safe to run while the API and
 * workers are live, and safe to run twice. Returns the number of rows changed.
 */
export async function reencryptSecrets(pool: pg.Pool, box: SecretBox, batchSize = 500): Promise<number> {
  if (!box.enabled) throw new Error('SECRETS_KEYS is empty: nothing to encrypt with');
  const current = `enc:v1:${box.activeKeyId}:%`;
  let changed = 0;
  for (;;) {
    const n = await tx(pool, async (c) => {
      const rows = await c.query<{ id: string; tenant_id: string; secret: string; previous_secret: string | null }>(
        `SELECT id, tenant_id, secret, previous_secret FROM endpoints
         WHERE secret NOT LIKE $1 OR (previous_secret IS NOT NULL AND previous_secret NOT LIKE $1)
         ORDER BY id LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [current, batchSize],
      );
      for (const r of rows.rows) {
        const secret = box.encrypt(box.decrypt(r.secret, r.tenant_id), r.tenant_id);
        const previous = r.previous_secret === null ? null : box.encrypt(box.decrypt(r.previous_secret, r.tenant_id), r.tenant_id);
        await c.query('UPDATE endpoints SET secret = $2, previous_secret = $3 WHERE id = $1', [r.id, secret, previous]);
      }
      return rows.rowCount ?? 0;
    });
    changed += n;
    if (n < batchSize) return changed;
  }
}
