// Commentary: one row per (provider, match, ballId).

import { COMMENTARY_NEWER_SQL } from '../domain/versioning.js';

/**
 * Insert a new ball, or replace it if `item.revision` is greater than the
 * stored revision. Equal/lower revision => no change.
 * A replacing revision overwrites all descriptive fields, not only text: it is
 * the provider's latest statement about that ball. first_received_at is kept.
 *
 * `(xmax = 0)` is a standard Postgres idiom: xmax is 0 on a freshly inserted
 * row version and non-zero on one produced by UPDATE. It lets one statement
 * report inserted vs updated without a second query.
 *
 * @returns {Promise<'inserted' | 'updated' | 'stale'>}
 */
export async function upsertIfNewer(db, provider, matchId, item) {
  const { rows } = await db.query(
    `INSERT INTO commentary
       (provider, match_id, ball_id, sequence, revision, innings, over_number, ball_number, text, source_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (provider, match_id, ball_id) DO UPDATE SET
       sequence    = EXCLUDED.sequence,
       revision    = EXCLUDED.revision,
       innings     = EXCLUDED.innings,
       over_number = EXCLUDED.over_number,
       ball_number = EXCLUDED.ball_number,
       text        = EXCLUDED.text,
       source_time = EXCLUDED.source_time,
       applied_at  = now()
     WHERE ${COMMENTARY_NEWER_SQL}
     RETURNING (xmax = 0) AS inserted`,
    [
      provider, matchId, item.ballId, item.sequence, item.revision,
      item.innings, item.over, item.ball, item.text, item.sourceTime,
    ],
  );
  if (rows.length === 0) return 'stale';
  return rows[0].inserted ? 'inserted' : 'updated';
}

/** Ordered client view for one provider. Uses commentary_display_order_idx. */
export async function listByMatch(db, provider, matchId) {
  const { rows } = await db.query(
    `SELECT ball_id, sequence, revision, innings, over_number, ball_number, text, source_time, applied_at
       FROM commentary
      WHERE provider = $1 AND match_id = $2
      ORDER BY sequence, ball_id`,
    [provider, matchId],
  );
  return rows;
}

/** Which providers have at least one ball for this match (for precedence). */
export async function providersWithCommentary(db, matchId) {
  const { rows } = await db.query(
    'SELECT DISTINCT provider FROM commentary WHERE match_id = $1',
    [matchId],
  );
  return new Set(rows.map((r) => r.provider));
}
