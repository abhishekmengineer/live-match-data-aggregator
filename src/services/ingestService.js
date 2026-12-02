// The ONE write path for both providers.
// Push (webhook) and poll (poller) normalize their payloads into the same
// shape and call ingest(). Snapshot / revision / duplicate rules therefore
// exist exactly once.
//
// Everything for one message happens in ONE transaction:
//   resolve match -> [claim deliveryId] -> snapshot upsert -> commentary upserts
//   -> [record outcome] -> [archive raw payload] -> COMMIT
// Either all of it is durable, or none of it is.

import { withTransaction } from '../db/tx.js';
import { payloadHash } from '../domain/hash.js';
import { UnknownProviderMatchError } from '../errors.js';
import * as matchRepo from '../repositories/matchRepo.js';
import * as deliveryRepo from '../repositories/deliveryRepo.js';
import * as snapshotRepo from '../repositories/snapshotRepo.js';
import * as commentaryRepo from '../repositories/commentaryRepo.js';
import { insertRawEvent } from '../repositories/rawEventRepo.js';

/**
 * @typedef {object} IngestInput
 * @property {string} provider
 * @property {string} providerMatchId
 * @property {string} [deliveryId]   push only; enables duplicate detection
 * @property {object|null} snapshot  normalized snapshot or null
 * @property {object[]} commentary   normalized items (may be empty)
 * @property {'webhook'|'poll_score'|'poll_commentary'} source
 * @property {object} rawPayload     original provider body, for hash + archive
 *
 * @typedef {object} IngestResult
 * @property {string} matchId
 * @property {boolean} duplicate
 * @property {'applied'|'stale'|'absent'} snapshot
 * @property {{ ballId: string, result: 'inserted'|'updated'|'stale' }[]} commentary
 * @property {boolean} [payloadMismatch]  duplicate deliveryId with different content
 */

/**
 * @param {import('pg').Pool} pool
 * @param {IngestInput} input
 * @param {{ log?: Pick<Console, 'warn'> }} [opts]
 * @returns {Promise<IngestResult>}
 */
export async function ingest(pool, input, { log = console } = {}) {
  const { provider, providerMatchId, deliveryId, source, rawPayload } = input;

  return withTransaction(pool, async (client) => {
    const matchId = await matchRepo.findMatchIdByProviderMatch(client, provider, providerMatchId);
    if (!matchId) throw new UnknownProviderMatchError(provider, providerMatchId);

    // --- 1. Idempotency (push) --------------------------------------------
    if (deliveryId) {
      const hash = payloadHash(rawPayload);
      const claimed = await deliveryRepo.claimDelivery(client, {
        provider, deliveryId, matchId, payloadHash: hash,
      });
      if (!claimed) {
        // Already processed (or processed concurrently and committed first).
        // Apply NOTHING; report what the original delivery did.
        const original = await deliveryRepo.findDelivery(client, provider, deliveryId);
        const payloadMismatch = original.payload_hash !== hash;
        if (payloadMismatch) {
          log.warn(
            `[ingest] ${provider} reused deliveryId ${deliveryId} with different content; ignored as duplicate`,
          );
        }
        return { ...original.outcome, matchId, duplicate: true, payloadMismatch };
      }
    }

    // --- 2. Snapshot (independent of commentary) ---------------------------
    // A stale snapshot does NOT stop the commentary in the same message from
    // being applied (worked example, steps 5 and 6).
    let snapshotResult = 'absent';
    if (input.snapshot) {
      const applied = await snapshotRepo.upsertIfNewer(client, provider, matchId, input.snapshot);
      snapshotResult = applied ? 'applied' : 'stale';
    }

    // --- 3. Commentary ------------------------------------------------------
    // Sorted by ballId so concurrent transactions touching the same balls lock
    // rows in the same order => no deadlock between two big poll batches.
    const items = [...input.commentary].sort((a, b) => (a.ballId < b.ballId ? -1 : a.ballId > b.ballId ? 1 : 0));
    const commentaryResults = [];
    for (const item of items) {
      const result = await commentaryRepo.upsertIfNewer(client, provider, matchId, item);
      commentaryResults.push({ ballId: item.ballId, result });
    }

    const outcome = { snapshot: snapshotResult, commentary: commentaryResults };
    const changed =
      snapshotResult === 'applied' || commentaryResults.some((c) => c.result !== 'stale');

    // --- 4. Ledger outcome + archive ----------------------------------------
    if (deliveryId) {
      await deliveryRepo.recordOutcome(client, { provider, deliveryId, outcome });
    }
    // Webhooks: every accepted (non-duplicate) delivery is a distinct message -> archive.
    // Polls: identical bodies repeat every interval -> archive only when state changed,
    // otherwise raw_events would fill with copies of the same response.
    if (source === 'webhook' || changed) {
      await insertRawEvent(client, { provider, matchId, source, deliveryId, payload: rawPayload });
    }

    return { matchId, duplicate: false, ...outcome };
  });
}
