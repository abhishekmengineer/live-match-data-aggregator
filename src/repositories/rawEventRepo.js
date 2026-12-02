// Append-only archive of accepted provider payloads (audit / debugging / replay).

export async function insertRawEvent(db, { provider, matchId, source, deliveryId = null, payload }) {
  await db.query(
    `INSERT INTO raw_events (provider, match_id, source, delivery_id, payload)
     VALUES ($1, $2, $3, $4, $5)`,
    [provider, matchId, source, deliveryId, JSON.stringify(payload)],
  );
}
