// Postgres connection pool: creation and shutdown.
//
// No global singleton on purpose: server.js creates ONE pool and passes it
// down (dependency injection). Tests create their own pool against the test
// database, and the restart test can close one pool and open another.

import pg from 'pg';

// --- Type parsing ----------------------------------------------------------
// By default node-postgres returns BIGINT (int8, OID 20) as a STRING, because
// a JS number cannot represent every 64-bit integer. Our sequence/revision
// columns are BIGINT (providers may use large counters), and they must be
// numbers in API responses. We parse to Number, but refuse silently losing
// precision: a value above 2^53-1 throws instead of being rounded.
//
// Note: this is a process-wide setting in `pg`; it is set once at import.
const INT8_OID = 20;
pg.types.setTypeParser(INT8_OID, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`BIGINT ${value} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return n;
});

/**
 * @param {{ connectionString: string, max?: number, applicationName?: string }} opts
 * @returns {pg.Pool}
 */
export function createPool({ connectionString, max = 10, applicationName = 'match-aggregator' }) {
  const pool = new pg.Pool({
    connectionString,
    max, // max open connections = max concurrent transactions
    idleTimeoutMillis: 30_000, // close connections idle this long
    connectionTimeoutMillis: 5_000, // fail fast if the DB is unreachable, instead of hanging a request
    application_name: applicationName, // visible in pg_stat_activity when debugging
  });

  // REQUIRED: if an IDLE pooled connection dies (DB restart, network blip),
  // pg emits 'error' on the pool. With no listener, Node treats it as an
  // unhandled 'error' event and crashes the process. The pool discards the
  // broken client itself; we only log.
  pool.on('error', (err) => {
    console.error('[db] idle client error (client discarded):', err.message);
  });

  return pool;
}

/**
 * Wait for checked-out clients to be released, then close all connections.
 * Call on shutdown (SIGTERM) and at the end of tests, otherwise the open
 * sockets keep the Node process alive.
 */
export async function closePool(pool) {
  await pool.end();
}

/** Cheap connectivity check (used at startup and by GET /health). */
export async function pingDb(pool) {
  await pool.query('SELECT 1');
}
