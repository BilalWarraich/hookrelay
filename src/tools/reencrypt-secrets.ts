/**
 * Encrypt (or re-encrypt under the newest key) every endpoint signing secret.
 * Run after first setting SECRETS_KEYS, and after adding a new key to the front
 * of the list. Old keys can be removed from SECRETS_KEYS once this has run.
 *
 *   SECRETS_KEYS=k2:...,k1:... npm run secrets:reencrypt
 */
import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { parseKeys, SecretBox } from '../lib/secretbox.js';
import { reencryptSecrets } from '../secrets.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL, 2);
try {
  const box = new SecretBox(parseKeys(config.SECRETS_KEYS));
  const n = await reencryptSecrets(pool, box);
  console.log(`re-encrypted ${n} endpoint(s) under key ${box.activeKeyId}`);
} finally {
  await pool.end();
}
