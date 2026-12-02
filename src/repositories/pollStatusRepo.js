// Health of each polled resource (provider_poll_status).
// Written OUTSIDE the ingest transaction, and never touches match data: a
// failed poll records an error here and leaves snapshots/commentary as they
// were, which is exactly why the last good state survives a provider outage.

export async function recordSuccess(db, { provider, matchId, resource }) {
  await db.query(
    `INSERT INTO provider_poll_status
       (provider, match_id, resource, last_attempt_at, last_success_at, consecutive_failures)
     VALUES ($1, $2, $3, now(), now(), 0)
     ON CONFLICT (provider, match_id, resource) DO UPDATE SET
       last_attempt_at = now(),
       last_success_at = now(),
       consecutive_failures = 0`,
    [provider, matchId, resource],
  );
}

export async function recordFailure(db, { provider, matchId, resource, error }) {
  await db.query(
    `INSERT INTO provider_poll_status
       (provider, match_id, resource, last_attempt_at, last_error_at, last_error, consecutive_failures)
     VALUES ($1, $2, $3, now(), now(), $4, 1)
     ON CONFLICT (provider, match_id, resource) DO UPDATE SET
       last_attempt_at = now(),
       last_error_at = now(),
       last_error = EXCLUDED.last_error,
       consecutive_failures = provider_poll_status.consecutive_failures + 1`,
    [provider, matchId, resource, String(error).slice(0, 500)],
  );
}
