import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  DATABASE_URL: z.string().url().default('postgres://postgres:postgres@localhost:5432/hookrelay'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  /** Bootstrap token for the /admin routes (creating tenants). */
  ADMIN_TOKEN: z.string().min(16).default('dev-admin-token-change-me'),
  /** Allow endpoints on loopback/private networks. Only for local dev and tests. */
  ALLOW_PRIVATE_TARGETS: bool.default(false),
  /** Allow http:// endpoint URLs (https is required otherwise). */
  ALLOW_INSECURE_URLS: bool.default(false),

  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(32),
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
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.message}`);
  }
  const cfg = { ...parsed.data, ...overrides };
  if (cfg.LEASE_MS <= cfg.REQUEST_TIMEOUT_MS * 2) {
    // The lease must outlive the slowest possible attempt, or a healthy worker
    // would routinely lose its lease mid-request and the delivery would be sent twice.
    throw new Error('LEASE_MS must be more than twice REQUEST_TIMEOUT_MS');
  }
  return cfg;
}
