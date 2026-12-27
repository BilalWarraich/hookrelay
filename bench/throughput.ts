/**
 * Local benchmark: ingest throughput through the real HTTP API, then delivery
 * throughput with several workers against a local receiver.
 *
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm run bench
 *
 * It creates and drops its own database. Numbers depend heavily on the
 * machine and on Postgres settings; treat them as a smoke test, not a claim.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import { Agent, request } from 'undici';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { Metrics } from '../src/metrics.js';
import { buildApp } from '../src/api/server.js';
import { Worker } from '../src/worker/worker.js';
import { MIGRATIONS_DIR } from '../src/paths.js';

const EVENTS = Number(process.env.EVENTS ?? 5000);
const ENDPOINTS = Number(process.env.ENDPOINTS ?? 2);
const CLIENTS = Number(process.env.CLIENTS ?? 50);
const WORKERS = Number(process.env.WORKERS ?? 4);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 32);
const adminUrl = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';

const dbName = `hookrelay_bench_${randomBytes(3).toString('hex')}`;
const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(`CREATE DATABASE ${dbName}`);
const url = new URL(adminUrl);
url.pathname = `/${dbName}`;

const received = { n: 0 };
const receiver = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    received.n++;
    res.statusCode = 204;
    res.end();
  });
});
await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
const rxUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

const config = loadConfig({}, {
  DATABASE_URL: url.toString(),
  ALLOW_PRIVATE_TARGETS: true,
  ALLOW_INSECURE_URLS: true,
  WORKER_CONCURRENCY: CONCURRENCY,
  WORKER_POLL_MS: 50,
});
const pool = createPool(config.DATABASE_URL, 40);
await migrate(pool, MIGRATIONS_DIR);
const app = await buildApp({ pool, config, metrics: new Metrics() });
await app.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

const t = await app.inject({
  method: 'POST',
  url: '/admin/tenants',
  headers: { authorization: `Bearer ${config.ADMIN_TOKEN}` },
  payload: { name: 'bench' },
});
const token = t.json().api_key.token as string;
for (let i = 0; i < ENDPOINTS; i++) {
  await app.inject({ method: 'POST', url: '/v1/endpoints', headers: { authorization: `Bearer ${token}` }, payload: { url: rxUrl } });
}

// --- ingest -----------------------------------------------------------------
const http = new Agent({ connections: CLIENTS });
const latencies: number[] = [];
let next = 0;
const t0 = performance.now();
await Promise.all(
  Array.from({ length: CLIENTS }, async () => {
    while (next < EVENTS) {
      const i = next++;
      const s = performance.now();
      const res = await request(`${base}/v1/events`, {
        method: 'POST',
        dispatcher: http,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': `e-${i}` },
        body: JSON.stringify({ type: 'order.created', payload: { order_id: i, amount: 1999, currency: 'SAR' } }),
      });
      await res.body.dump();
      if (res.statusCode !== 202) throw new Error(`ingest ${res.statusCode}`);
      latencies.push(performance.now() - s);
    }
  }),
);
const ingestS = (performance.now() - t0) / 1000;
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!.toFixed(1);

// --- delivery ---------------------------------------------------------------
const total = EVENTS * ENDPOINTS;
const log = pino({ level: 'silent' });
const workers = Array.from({ length: WORKERS }, () => new Worker({ pool, config, metrics: new Metrics(), logger: log }));
const d0 = performance.now();
await Promise.all(workers.map((w) => w.start()));
while (received.n < total) await new Promise((r) => setTimeout(r, 25));
const deliverS = (performance.now() - d0) / 1000;
await Promise.all(workers.map((w) => w.stop()));

console.log(`\nhookrelay local benchmark (${EVENTS} events x ${ENDPOINTS} endpoints)`);
console.log(`ingest:   ${(EVENTS / ingestS).toFixed(0)} events/s over HTTP, ${CLIENTS} clients; p50 ${pct(50)} ms, p99 ${pct(99)} ms`);
console.log(`delivery: ${(total / deliverS).toFixed(0)} deliveries/s, ${WORKERS} workers x ${CONCURRENCY} concurrency`);

await app.close();
await http.close();
await pool.end();
receiver.close();
await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
await admin.end();
process.exit(0);
