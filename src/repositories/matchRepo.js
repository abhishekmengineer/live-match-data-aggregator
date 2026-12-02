// Matches and provider-id mapping.
// Every repository function takes `db` as its first argument: either the pool
// (single statement, autocommit) or a transaction client from withTransaction.
// The same function therefore works inside or outside a transaction.

/** @returns {Promise<string | null>} client match id */
export async function findMatchIdByProviderMatch(db, provider, providerMatchId) {
  const { rows } = await db.query(
    'SELECT match_id FROM provider_matches WHERE provider = $1 AND provider_match_id = $2',
    [provider, providerMatchId],
  );
  return rows[0]?.match_id ?? null;
}

/** @returns {Promise<string | null>} provider match id for a client match */
export async function findProviderMatchId(db, provider, matchId) {
  const { rows } = await db.query(
    'SELECT provider_match_id FROM provider_matches WHERE provider = $1 AND match_id = $2',
    [provider, matchId],
  );
  return rows[0]?.provider_match_id ?? null;
}

/** All mapped matches of one provider: [{ providerMatchId, matchId }] (poll targets). */
export async function listProviderMatches(db, provider) {
  const { rows } = await db.query(
    `SELECT provider_match_id, match_id FROM provider_matches
      WHERE provider = $1 ORDER BY match_id`,
    [provider],
  );
  return rows.map((r) => ({ providerMatchId: r.provider_match_id, matchId: r.match_id }));
}

export async function findMatch(db, matchId) {
  const { rows } = await db.query(
    'SELECT id, name, start_time FROM matches WHERE id = $1',
    [matchId],
  );
  return rows[0] ?? null;
}

export async function listMatches(db) {
  const { rows } = await db.query('SELECT id, name, start_time FROM matches ORDER BY id');
  return rows;
}
