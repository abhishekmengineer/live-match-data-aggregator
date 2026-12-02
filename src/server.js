// Process entry point: config -> DB pool -> migrations/seed -> HTTP -> poller.

import { loadEnvFile, loadConfig } from './config.js';
import { createPool, closePool, pingDb } from './db/pool.js';
import { prepareDatabase } from './db/migrate.js';
import { buildApp } from './app.js';
import { createPoller } from './ingest/poller.js';

loadEnvFile();
const config = loadConfig();

const pool = createPool({ connectionString: config.databaseUrl, max: config.pgPoolMax });
await pingDb(pool); // fail fast with a clear error if Postgres is unreachable
await prepareDatabase(pool);

const app = buildApp({ pool, primaryProvider: config.primaryProvider });
const server = app.listen(config.port, () => {
  console.log(`[server] aggregator listening on http://localhost:${server.address().port}`);
  console.log(`[server] primary provider: ${config.primaryProvider}`);
});

const poller = config.poll.enabled
  ? createPoller({
      pool,
      baseUrl: config.poll.providerBBaseUrl,
      intervalMs: config.poll.intervalMs,
      timeoutMs: config.poll.timeoutMs,
    })
  : null;
poller?.start();
if (!poller) console.log('[server] provider-b polling disabled (POLL_ENABLED=false)');

// Graceful shutdown, in dependency order:
//   1. stop the poller and wait for its in-flight tick (its transaction finishes)
//   2. stop accepting HTTP connections, let in-flight requests finish
//   3. close the DB pool
// A hard kill instead is also safe: an uncommitted transaction rolls back,
// and the next poll / provider retry re-applies it (see DESIGN.md).
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] ${signal} received, shutting down`);
  setTimeout(() => process.exit(1), 10_000).unref(); // don't hang forever
  await poller?.stop();
  server.close(async () => {
    await closePool(pool);
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
