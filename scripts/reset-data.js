// `npm run db:reset` — wipe ingested match data from the APP database so a
// scenario can be replayed from scratch. Keeps schema, providers, matches and
// id mappings. (Re-running a scenario WITHOUT a reset is also valid: every
// delivery is then a duplicate, which demonstrates idempotency.)

import { loadEnvFile, loadConfig } from '../src/config.js';
import { createPool, closePool } from '../src/db/pool.js';

loadEnvFile();
const pool = createPool({ connectionString: loadConfig().databaseUrl, max: 1 });
try {
  await pool.query(
    'TRUNCATE provider_snapshots, commentary, processed_deliveries, raw_events, provider_poll_status',
  );
  console.log('[reset] ingested data cleared (schema, matches and mappings kept)');
} finally {
  await closePool(pool);
}
