// GET /health — operational view, not part of the client contract.
//
// Why it exists (spec asks to justify extra endpoints):
//   * Lets a reviewer / operator see that the DB is reachable and how the
//     Provider B poller is doing (last success, last error, failure streak)
//     while the client API keeps serving the last good data.
//
//   200 { status: "ok" }        DB reachable, no poller failing
//   200 { status: "degraded" }  DB reachable, a polled resource is failing
//                               (clients still get last good data -> still 200)
//   503 { status: "down" }      DB unreachable

import { Router } from 'express';
import { pingDb } from '../db/pool.js';

const iso = (d) => (d ? new Date(d).toISOString() : null);

export function healthRoutes({ pool }) {
  const router = Router();

  router.get('/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await pingDb(pool);
    } catch (err) {
      return res.status(503).json({ status: 'down', db: 'unreachable', error: err.message });
    }

    const { rows } = await pool.query(
      `SELECT provider, match_id, resource, last_attempt_at, last_success_at,
              last_error_at, last_error, consecutive_failures
         FROM provider_poll_status ORDER BY provider, match_id, resource`,
    );
    const polling = rows.map((r) => ({
      provider: r.provider,
      matchId: r.match_id,
      resource: r.resource,
      lastAttemptAt: iso(r.last_attempt_at),
      lastSuccessAt: iso(r.last_success_at),
      lastErrorAt: iso(r.last_error_at),
      lastError: r.last_error,
      consecutiveFailures: r.consecutive_failures,
    }));
    const degraded = polling.some((p) => p.consecutiveFailures > 0);
    res.json({ status: degraded ? 'degraded' : 'ok', db: 'up', polling });
  });

  return router;
}
