// Latest score snapshot per (provider, match).

import { SNAPSHOT_NEWER_SQL } from '../domain/versioning.js';

/**
 * Store `snapshot` only if it is strictly newer than the stored one.
 * One atomic statement:
 *   - no row yet        -> INSERT
 *   - row exists, newer -> UPDATE (the WHERE passes)
 *   - row exists, not newer -> nothing (the WHERE fails), rowCount 0
 * Under concurrency Postgres locks the existing row and re-evaluates the WHERE
 * against the latest committed version, so a stale write can never overwrite
 * a newer one, whatever order the transactions commit in.
 *
 * @returns {Promise<boolean>} true if applied
 */
export async function upsertIfNewer(db, provider, matchId, s) {
  const { rowCount } = await db.query(
    `INSERT INTO provider_snapshots
       (provider, match_id, sequence, revision, status, innings, runs, wickets, overs, source_time, applied_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (provider, match_id) DO UPDATE SET
       sequence    = EXCLUDED.sequence,
       revision    = EXCLUDED.revision,
       status      = EXCLUDED.status,
       innings     = EXCLUDED.innings,
       runs        = EXCLUDED.runs,
       wickets     = EXCLUDED.wickets,
       overs       = EXCLUDED.overs,
       source_time = EXCLUDED.source_time,
       applied_at  = now()
     WHERE ${SNAPSHOT_NEWER_SQL}`,
    [provider, matchId, s.sequence, s.revision, s.status, s.innings, s.runs, s.wickets, s.overs, s.sourceTime],
  );
  return rowCount === 1;
}

/** All providers' snapshots for a match, keyed by provider. */
export async function findByMatch(db, matchId) {
  const { rows } = await db.query(
    `SELECT provider, sequence, revision, status, innings, runs, wickets, overs, source_time, applied_at
       FROM provider_snapshots WHERE match_id = $1`,
    [matchId],
  );
  return new Map(rows.map((r) => [r.provider, r]));
}

/** Snapshots for many matches (GET /matches), keyed by match then provider. */
export async function findByMatches(db, matchIds) {
  const { rows } = await db.query(
    `SELECT match_id, provider, sequence, revision, status, innings, runs, wickets, overs, source_time, applied_at
       FROM provider_snapshots WHERE match_id = ANY($1)`,
    [matchIds],
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.match_id)) out.set(r.match_id, new Map());
    out.get(r.match_id).set(r.provider, r);
  }
  return out;
}
