// Provider A webhook: POST /webhooks/provider-a
//
// Acknowledgement contract (also in README / DESIGN.md):
//   200 processed  -> the event is durably committed. Do not resend.
//   200 duplicate  -> this deliveryId was already committed earlier; nothing
//                     changed. Do not resend. (A retry after a lost 200 lands here.)
//   400            -> payload invalid. Resending the same body will fail again.
//   422            -> providerMatchId not mapped. Resending will fail until mapped.
//   5xx / timeout / connection reset
//                  -> outcome unknown to the provider: RETRY with the SAME
//                     deliveryId (backoff). Safe because processing is idempotent.
//
// Crash windows:
//   crash before COMMIT        -> nothing stored, provider sees an error, retries, processed.
//   crash after COMMIT, before the 200 is sent
//                              -> stored, provider sees an error, retries, gets "duplicate".
// => at-least-once delivery from the provider + idempotent processing here
//    = each event's effects are applied exactly once.
//
// We answer only AFTER COMMIT, so 200 never means "received but maybe lost".
// That is also why it is 200 and not 202: 202 means "accepted, processing later".

import { Router } from 'express';
import { normalizeProviderAEvent } from '../domain/normalize.js';
import { ingest } from '../services/ingestService.js';

export function webhookRoutes({ pool, log = console }) {
  const router = Router();

  router.post('/webhooks/provider-a', async (req, res) => {
    // Throws ValidationError -> 400 via the error handler (Express 5 forwards
    // rejected promises from async handlers automatically).
    const event = normalizeProviderAEvent(req.body);

    const result = await ingest(
      pool,
      {
        provider: event.provider,
        providerMatchId: event.providerMatchId,
        deliveryId: event.deliveryId,
        snapshot: event.snapshot,
        commentary: event.commentary,
        source: 'webhook',
        rawPayload: req.body,
      },
      { log },
    );

    const outcome = { snapshot: result.snapshot, commentary: result.commentary };
    if (result.duplicate) {
      // Nothing was applied by THIS request. Report the first delivery's outcome
      // under an explicit key so it cannot be misread as "applied just now".
      return res.status(200).json({
        status: 'duplicate',
        deliveryId: event.deliveryId,
        matchId: result.matchId,
        originalOutcome: outcome,
        ...(result.payloadMismatch ? { warning: 'deliveryId reused with different content; ignored' } : {}),
      });
    }
    res.status(200).json({ status: 'processed', deliveryId: event.deliveryId, matchId: result.matchId, ...outcome });
  });

  return router;
}
