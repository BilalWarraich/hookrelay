import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encryption at rest for endpoint signing secrets. The service has to be able
 * to read these back (an HMAC needs the key itself), so hashing is not an
 * option; AES-256-GCM is.
 *
 * Stored form: enc:v1:<key id>:<base64(iv | ciphertext | tag)>
 *
 * - The key id makes rotation possible: new values are always written with
 *   the first (active) key, and any listed key can still decrypt.
 * - The tenant id is bound in as additional authenticated data, so a value
 *   copied onto another tenant's row fails to decrypt instead of quietly
 *   signing that tenant's webhooks.
 * - Values without the enc: prefix are legacy plaintext and are passed
 *   through, so existing rows keep working until they are re-encrypted.
 */
export interface DataKey {
  id: string;
  key: Buffer;
}

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBoxError extends Error {}

/** Parse "id1:base64,id2:base64". The first key is the active one. */
export function parseKeys(spec: string): DataKey[] {
  const keys = spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const sep = entry.indexOf(':');
      const id = entry.slice(0, Math.max(sep, 0));
      if (sep < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new SecretBoxError('bad key id in SECRETS_KEYS');
      const key = Buffer.from(entry.slice(sep + 1), 'base64');
      if (key.length !== 32) throw new SecretBoxError(`key ${id} must be 32 bytes of base64`);
      return { id, key };
    });
  if (new Set(keys.map((k) => k.id)).size !== keys.length) throw new SecretBoxError('duplicate key id');
  return keys;
}

export class SecretBox {
  private readonly byId: Map<string, Buffer>;

  constructor(private readonly keys: DataKey[]) {
    this.byId = new Map(keys.map((k) => [k.id, k.key]));
  }

  get enabled(): boolean {
    return this.keys.length > 0;
  }

  get activeKeyId(): string | undefined {
    return this.keys[0]?.id;
  }

  encrypt(plaintext: string, aad: string): string {
    const active = this.keys[0];
    if (!active) return plaintext; // encryption not configured
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', active.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `${PREFIX}${active.id}:${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64')}`;
  }

  decrypt(stored: string, aad: string): string {
    if (!stored.startsWith(PREFIX)) return stored; // legacy plaintext
    const rest = stored.slice(PREFIX.length);
    const sep = rest.indexOf(':');
    const id = rest.slice(0, Math.max(sep, 0));
    const key = this.byId.get(id);
    if (!key) throw new SecretBoxError(`no key with id ${id} is configured`);
    const raw = Buffer.from(rest.slice(sep + 1), 'base64');
    if (raw.length < IV_BYTES + TAG_BYTES) throw new SecretBoxError('ciphertext too short');
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    try {
      const plain = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
      return plain.toString('utf8');
    } catch {
      throw new SecretBoxError('secret failed authentication (wrong key or tampered value)');
    }
  }

  /** True when the value is already encrypted under the active key. */
  isCurrent(stored: string): boolean {
    return !this.enabled || stored.startsWith(`${PREFIX}${this.activeKeyId}:`);
  }
}
