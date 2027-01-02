import { createServer } from 'node:http';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { Metrics } from './metrics.js';
import { createLogger } from './logger.js';
import { Worker } from './worker/worker.js';
import { MIGRATIONS_DIR } from './paths.js';
import { startTracing } from './tracing.js';

const config = loadConfig();
const tracing = startTracing('hookrelay-worker');
const log = createLogger(config.LOG_LEVEL);
// +2: one connection for LISTEN, one spare for the probes/samplers.
const pool = createPool(config.DATABASE_URL, Math.min(config.WORKER_CONCURRENCY, 30) + 2);
await migrate(pool, MIGRATIONS_DIR);

const metrics = new Metrics(true);
const worker = new Worker({ pool, config, metrics, logger: log });
await worker.start();

const metricsServer = createServer(async (req, res) => {
  if (req.url === '/metrics') {
    res.setHeader('content-type', metrics.registry.contentType);
    res.end(await metrics.registry.metrics());
  } else if (req.url === '/healthz') {
    res.end('ok');
  } else {
    res.statusCode = 404;
    res.end();
  }
}).listen(config.WORKER_METRICS_PORT);

log.info({ concurrency: config.WORKER_CONCURRENCY }, 'worker started');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    log.info({ sig }, 'draining in-flight deliveries');
    await worker.stop();
    metricsServer.close();
    await pool.end();
    await tracing?.shutdown(); // flush spans still buffered
    process.exit(0);
  });
}
