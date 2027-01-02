import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { Metrics } from './metrics.js';
import { buildApp } from './api/server.js';
import { MIGRATIONS_DIR } from './paths.js';
import { startTracing } from './tracing.js';

const config = loadConfig();
const tracing = startTracing('hookrelay-api');
const pool = createPool(config.DATABASE_URL, 20);
await migrate(pool, MIGRATIONS_DIR);

const app = await buildApp({ pool, config, metrics: new Metrics(true), logger: { level: config.LOG_LEVEL } });
await app.listen({ port: config.PORT, host: config.HOST });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    app.log.info({ sig }, 'shutting down');
    await app.close(); // stops accepting, drains in-flight requests
    await pool.end();
    await tracing?.shutdown(); // flush spans still buffered
    process.exit(0);
  });
}
