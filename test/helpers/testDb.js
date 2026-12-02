// Shared setup for integration tests: a pool on the TEST database, schema
// migrated, and a reset() that wipes match data between tests.

import { loadEnvFile } from '../../src/config.js';
import { createPool } from '../../src/db/pool.js';
import { prepareDatabase } from '../../src/db/migrate.js';

loadEnvFile();

export const silentLog = { log() {}, info() {}, warn() {}, error() {} };

export function testDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL must be set (see .env.example)');
  // Guard: tests TRUNCATE tables. Never run them against the app database.
  if (url === process.env.DATABASE_URL) {
    throw new Error('TEST_DATABASE_URL must differ from DATABASE_URL');
  }
  return url;
}

export async function createTestPool() {
  const pool = createPool({ connectionString: testDatabaseUrl(), max: 10, applicationName: 'aggregator-tests' });
  await prepareDatabase(pool, { log() {} });
  return pool;
}

/** Remove all ingested state; keep schema, providers, matches and mappings. */
export async function resetData(pool) {
  await pool.query(
    'TRUNCATE provider_snapshots, commentary, processed_deliveries, raw_events, provider_poll_status',
  );
}
