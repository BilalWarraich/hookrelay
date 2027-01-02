import { z } from 'zod';
import { parseKeys } from './lib/secretbox.js';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

/** Only ever accepted outside production. */
export const DEV_ADMIN_TOKEN = 'dev-admin-token-change-me';

const schema = z.object({
  DATABASE_URL: z.string().url().default('postgres://postgres:postgres@localhost:5432/hookrelay'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  NODE_ENV: z.string().default('development'),
  /**
   * Bootstrap token for the /admin routes (creating tenants). Required in
   * production; the default exists only so local development works out of the box.
   */
  ADMIN_TOKEN: z.string().min(16).default(DEV_ADMIN_TOKEN),
  /** Allow endpoints on loopback/private networks. Only for local dev and tests. */
  ALLOW_PRIVATE_TARGETS: bool.default(false),
  /** Allow http:// endpoint URLs (https is required otherwise). */
  ALLOW_INSECURE_URLS: bool.default(false),

  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(32),
  /**
   * Most deliveries one tenant may have in flight across all workers. 0 turns
   * the cap off. With a cap, claims also interleave tenants round robin, so a
   * burst from one tenant can't starve the rest.
   */
  TENANT_MAX_IN_FLIGHT: z.coerce.number().int().nonnegative().default(0),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),
  WORKER_METRICS_PORT: z.coerce.number().int().default(9464),
  LEASE_MS: z.coerce.number().int().positive().default(60_000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),

  MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  BACKOFF_BASE_MS: z.coerce.number().int().nonnegative().default(5_000),
  BACKOFF_CAP_MS: z.coerce.number().int().nonnegative().default(3_600_000),
  RETRY_AFTER_CAP_MS: z.coerce.number().int().nonnegative().default(3_600_000),

  CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CIRCUIT_COOLDOWN_BASE_MS: z.coerce.number().int().nonnegative().default(30_000),
  CIRCUIT_COOLDOWN_CAP_MS: z.coerce.number().int().nonnegative().default(1_800_000),
  /** How long a half-open probe holds the endpoint before another probe may go. */
  CIRCUIT_PROBE_MS: z.coerce.number().int().positive().default(30_000),

  RETENTION_DAYS: z.coerce.number().int().positive().default(30),

  /**
   * Keys for encrypting endpoint signing secrets at rest, as
   * "id:base64,id:base64" (32-byte keys). The first is used for new writes;
   * all of them can decrypt. Empty means secrets are stored in plaintext.
   */
  SECRETS_KEYS: z.string().default(''),

  /**
   * Send a W3C traceparent header to receivers, so a customer who also uses
   * tracing can join their handling of the webhook to our delivery span. Off by
   * default: it reveals trace ids to third parties.
   */
  OUTBOUND_TRACEPARENT: bool.default(false),

  /** Per-tenant event ingest rate (events per second). 0 turns limiting off. */
  RATE_LIMIT_PER_SEC: z.coerce.number().nonnegative().default(0),
  /** Bucket size: how many events a tenant may send at once after being idle. */
  RATE_LIMIT_BURST: z.coerce.number().int().positive().default(100),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.message}`);
  }
  const cfg = { ...parsed.data, ...overrides };
  if (cfg.NODE_ENV === 'production' && cfg.ADMIN_TOKEN === DEV_ADMIN_TOKEN) {
    // Fail fast rather than run a production server with a token that is
    // printed in the README.
    throw new Error('ADMIN_TOKEN must be set to a unique secret when NODE_ENV=production');
  }
  parseKeys(cfg.SECRETS_KEYS); // fail at startup, not on the first delivery
  if (cfg.LEASE_MS <= cfg.REQUEST_TIMEOUT_MS * 2) {
    // The lease must outlive the slowest possible attempt, or a healthy worker
    // would routinely lose its lease mid-request and the delivery would be sent twice.
    throw new Error('LEASE_MS must be more than twice REQUEST_TIMEOUT_MS');
  }
  return cfg;
}
