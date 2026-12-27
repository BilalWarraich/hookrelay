import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import type { FastifyInstance } from 'fastify';
import { loadConfig, type Config } from '../../src/config.js';
import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';
import { Metrics } from '../../src/metrics.js';
import { buildApp } from '../../src/api/server.js';
import { Worker } from '../../src/worker/worker.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
export const ADMIN_TOKEN = 'test-admin-token-0123456789';
export const silent = pino({ level: 'silent' });

/** A fresh database per test file, so files can run in parallel. */
export async function createTestDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `hookrelay_test_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export interface Received {
  headers: IncomingHttpHeaders;
  body: string;
  path: string;
}

export type Responder = (r: Received) => { status: number; headers?: Record<string, string>; delayMs?: number };

/** A local webhook receiver whose answers each test scripts. */
export class Receiver {
  readonly requests: Received[] = [];
  private responder: Responder = () => ({ status: 204 });
  private server!: Server;
  url = '';

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rec = { headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), path: req.url ?? '/' };
        this.requests.push(rec);
        const { status, headers, delayMs } = this.responder(rec);
        setTimeout(() => {
          res.writeHead(status, headers);
          res.end(status >= 400 ? 'nope' : '');
        }, delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  respond(fn: Responder): void {
    this.responder = fn;
  }

  /** Answer with these statuses in order, then 204 forever. */
  sequence(...statuses: number[]): void {
    const queue = [...statuses];
    this.responder = () => ({ status: queue.shift() ?? 204 });
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

export interface Harness {
  pool: pg.Pool;
  app: FastifyInstance;
  config: Config;
  metrics: Metrics;
  worker: Worker;
  newWorker: (overrides?: Partial<Config>) => Worker;
  createTenant: (name?: string) => Promise<{ tenantId: string; token: string }>;
  close: () => Promise<void>;
}

export async function setup(overrides: Partial<Config> = {}): Promise<Harness> {
  const db = await createTestDatabase();
  const config = loadConfig(
    {},
    {
      DATABASE_URL: db.url,
      ADMIN_TOKEN,
      ALLOW_PRIVATE_TARGETS: true,
      ALLOW_INSECURE_URLS: true,
      BACKOFF_BASE_MS: 0,
      REQUEST_TIMEOUT_MS: 2_000,
      LEASE_MS: 10_000,
      MAX_ATTEMPTS: 5,
      ...overrides,
    },
  );
  const pool = createPool(db.url, 20);
  await migrate(pool, MIGRATIONS_DIR);
  const metrics = new Metrics();
  const app = await buildApp({ pool, config, metrics });
  const workers: Worker[] = [];
  const newWorker = (o: Partial<Config> = {}) => {
    const w = new Worker({ pool, config: { ...config, ...o }, metrics, logger: silent });
    workers.push(w);
    return w;
  };
  const worker = newWorker();

  return {
    pool,
    app,
    config,
    metrics,
    worker,
    newWorker,
    createTenant: async (name = 'acme') => {
      const res = await app.inject({
        method: 'POST',
        url: '/admin/tenants',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        payload: { name },
      });
      if (res.statusCode !== 201) throw new Error(`create tenant: ${res.statusCode} ${res.body}`);
      const body = res.json();
      return { tenantId: body.tenant.id, token: body.api_key.token };
    },
    close: async () => {
      await Promise.allSettled(workers.map((w) => w.stop()));
      await app.close();
      await pool.end();
      await db.drop();
    },
  };
}

export function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Tick until nothing is due (or the limit is hit). */
export async function drain(worker: Worker, maxTicks = 50): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if ((await worker.tick()) === 0) return;
  }
  throw new Error('queue did not drain');
}
