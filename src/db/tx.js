// Transaction helper. Every multi-statement write goes through withTransaction.
//
// Why not pool.query('BEGIN') ... pool.query('COMMIT')?
// Each pool.query() may run on a DIFFERENT connection, and a transaction lives
// on one connection. So we check out one client and run everything on it.

/**
 * Run `fn(client)` inside BEGIN/COMMIT on a single dedicated connection.
 * - fn resolves  -> COMMIT, returns fn's result
 * - fn throws    -> ROLLBACK, rethrows the ORIGINAL error
 * - always       -> the client goes back to the pool (or is destroyed if broken)
 *
 * Isolation level: Postgres default READ COMMITTED. That is enough here
 * because correctness does not rely on reading-then-writing in app code:
 * every rule is enforced by a single atomic statement (unique keys plus
 * INSERT ... ON CONFLICT ... DO UPDATE ... WHERE <newer>). Postgres row-locks
 * the conflicting row and re-checks the WHERE against the latest committed
 * version, so two concurrent writers cannot both "win".
 *
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn) {
  const client = await pool.connect();
  let broken = null; // set if the connection itself is unusable
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // ROLLBACK itself failed => the connection is probably dead. Mark it so
      // release() destroys it instead of returning a poisoned client to the pool.
      broken = rollbackErr;
    }
    throw err; // the original error is the useful one
  } finally {
    // release(truthy) => destroy the connection; release() => reuse it.
    client.release(broken ?? undefined);
  }
}
