// Minimal forward-only migration runner + idempotent seed.
//
// Runs automatically on aggregator startup (and from `npm run migrate`), so a
// reviewer never applies SQL by hand.
//
// Guarantees:
//   * Each migration file is applied exactly once (tracked in schema_migrations).
//   * All pending migrations run in ONE transaction. Postgres DDL is
//     transactional, so a failure leaves the schema exactly as it was.
//   * Two processes starting at once cannot both migrate: an advisory lock
//     serialises them; the second one waits, then sees nothing pending.
//   * Editing an already-applied migration is detected (checksum mismatch)
//     and refused, instead of silently diverging from the real schema.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withTransaction } from './tx.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migrations/', import.meta.url));
const SEED_FILE = fileURLToPath(new URL('../../db/seed.sql', import.meta.url));

// Arbitrary app-wide constant; any process migrating this DB uses the same key.
const MIGRATION_LOCK_KEY = 42_001_001;

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function loadMigrationFiles() {
  const names = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  // Zero-padded prefixes (001_, 002_) make lexical sort == intended order.
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(MIGRATIONS_DIR + name, 'utf8');
      return { name, sql, checksum: sha256(sql) };
    }),
  );
}

/**
 * Apply pending migrations. Returns the names applied in this run.
 * @param {import('pg').Pool} pool
 */
export async function migrate(pool, { log = console.log } = {}) {
  const files = await loadMigrationFiles();

  return withTransaction(pool, async (client) => {
    // Transaction-scoped lock: released automatically at COMMIT/ROLLBACK,
    // even if this process crashes mid-migration.
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name        TEXT PRIMARY KEY,
        checksum    TEXT NOT NULL,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query('SELECT name, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));

    const ran = [];
    for (const file of files) {
      if (applied.has(file.name)) {
        if (applied.get(file.name) !== file.checksum) {
          throw new Error(
            `Migration ${file.name} was modified after being applied. ` +
              'Add a new migration instead of editing an applied one.',
          );
        }
        continue;
      }
      await client.query(file.sql); // multi-statement file: simple query protocol, no params
      await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
        file.name,
        file.checksum,
      ]);
      ran.push(file.name);
      log(`[migrate] applied ${file.name}`);
    }
    if (ran.length === 0) log('[migrate] schema up to date');
    return ran;
  });
}

/** Apply db/seed.sql (idempotent). */
export async function seed(pool, { log = console.log } = {}) {
  const sql = await readFile(SEED_FILE, 'utf8');
  await withTransaction(pool, (client) => client.query(sql));
  log('[migrate] seed applied');
}

/** Everything the app needs before serving traffic. */
export async function prepareDatabase(pool, opts) {
  await migrate(pool, opts);
  await seed(pool, opts);
}

// --- CLI: `npm run migrate` ------------------------------------------------
// Only runs when this file is executed directly, not when imported.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { loadEnvFile, loadConfig } = await import('../config.js');
  const { createPool, closePool } = await import('./pool.js');
  loadEnvFile();
  // `npm run migrate -- --test` targets the test database.
  const useTest = process.argv.includes('--test');
  const connectionString = useTest ? process.env.TEST_DATABASE_URL : loadConfig().databaseUrl;
  if (!connectionString) throw new Error('TEST_DATABASE_URL is not set');
  const pool = createPool({ connectionString, max: 1 });
  try {
    await prepareDatabase(pool);
  } finally {
    await closePool(pool);
  }
}
