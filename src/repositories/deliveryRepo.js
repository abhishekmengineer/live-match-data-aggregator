// Push idempotency ledger (processed_deliveries).
//
// Protocol, inside the ingest transaction:
//   1. claimDelivery()  -> INSERT ... ON CONFLICT DO NOTHING
//        claimed  => first time we see it; continue processing
//        !claimed => duplicate; read the original record, apply nothing
//   2. ...apply snapshot / commentary...
//   3. recordOutcome()  -> store what step 2 did
//   COMMIT
//
// Why claim FIRST (not insert the ledger row at the end)?
// The claim doubles as a lock. If two requests carry the same deliveryId at
// the same moment, the second INSERT blocks on the first one's uncommitted
// unique-index entry:
//   - first COMMITs   -> second's INSERT does nothing -> duplicate
//   - first ROLLs BACK -> second's INSERT succeeds     -> second processes it
// So exactly one of them applies the event, decided by Postgres.

/** @returns {Promise<boolean>} true if this call claimed the delivery */
export async function claimDelivery(db, { provider, deliveryId, matchId, payloadHash }) {
  const { rowCount } = await db.query(
    `INSERT INTO processed_deliveries (provider, delivery_id, match_id, payload_hash, outcome)
     VALUES ($1, $2, $3, $4, '{}'::jsonb)
     ON CONFLICT (provider, delivery_id) DO NOTHING`,
    [provider, deliveryId, matchId, payloadHash],
  );
  return rowCount === 1;
}

export async function recordOutcome(db, { provider, deliveryId, outcome }) {
  await db.query(
    'UPDATE processed_deliveries SET outcome = $3 WHERE provider = $1 AND delivery_id = $2',
    [provider, deliveryId, JSON.stringify(outcome)],
  );
}

export async function findDelivery(db, provider, deliveryId) {
  const { rows } = await db.query(
    `SELECT payload_hash, outcome, processed_at
       FROM processed_deliveries WHERE provider = $1 AND delivery_id = $2`,
    [provider, deliveryId],
  );
  return rows[0] ?? null;
}
