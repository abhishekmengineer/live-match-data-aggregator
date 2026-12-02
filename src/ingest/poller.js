// Provider B poller.
//
// Every tick, for every match mapped to provider-b:
//   GET {base}/provider/matches/{providerMatchId}/score       -> ingest (snapshot)
//   GET {base}/provider/matches/{providerMatchId}/commentary  -> ingest (items)
// through the SAME ingest() as webhooks, so the snapshot / revision rules are
// identical for push and poll.
//
// Differences from the push path (also in DESIGN.md):
//   * No deliveryId -> no dedup ledger. Idempotency comes purely from the
//     version rules: an unchanged body fails every "is newer" check.
//   * Score and commentary are polled and ingested independently (two
//     transactions): one endpoint failing does not block the other.
//   * Errors are ours to handle (no provider retry): any failure is recorded
//     in provider_poll_status and the next tick simply tries again. Stored
//     match data is never touched on failure -> last good state stays served.
//
// Scheduling: a setTimeout chain, re-armed only AFTER a tick finishes, so
// ticks can never overlap even if the provider or DB is slow (setInterval
// could stack concurrent ticks). Each request has its own timeout.

import { PROVIDER_B } from '../domain/providers.js';
import { normalizeProviderBCommentary, normalizeProviderBScore } from '../domain/normalize.js';
import { ingest } from '../services/ingestService.js';
import * as matchRepo from '../repositories/matchRepo.js';
import * as pollStatusRepo from '../repositories/pollStatusRepo.js';

class PollError extends Error {}

/**
 * @param {object} deps
 * @param {import('pg').Pool} deps.pool
 * @param {string} deps.baseUrl          Provider B base URL
 * @param {number} deps.intervalMs
 * @param {number} deps.timeoutMs        per HTTP request
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {Console} [deps.log]
 */
export function createPoller({ pool, baseUrl, intervalMs, timeoutMs, fetchImpl = fetch, log = console }) {
  let timer = null;
  let running = false;
  let inFlight = null; // promise of the current tick, so stop() can wait for it

  async function fetchJson(path) {
    let res;
    try {
      res = await fetchImpl(new URL(path, baseUrl), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new PollError(err.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : `network error: ${err.cause?.code ?? err.message}`);
    }
    if (!res.ok) throw new PollError(`HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new PollError('response is not valid JSON');
    }
  }

  /** Poll + ingest one resource of one match. Never throws: failures are recorded. */
  async function pollResource(target, resource) {
    const { providerMatchId, matchId } = target;
    const status = { provider: PROVIDER_B, matchId, resource };
    try {
      const body = await fetchJson(`/provider/matches/${encodeURIComponent(providerMatchId)}/${resource}`);
      let input;
      if (resource === 'score') {
        const n = normalizeProviderBScore(body);
        input = { ...n, commentary: [], source: 'poll_score' };
      } else {
        const n = normalizeProviderBCommentary(body);
        if (n.rejected.length) log.warn(`[poller] ${providerMatchId}: dropped invalid items`, n.rejected);
        input = { ...n, snapshot: null, source: 'poll_commentary' };
      }
      // A body for a different match than we asked for is a provider bug; refuse it.
      if (input.providerMatchId !== providerMatchId) {
        throw new PollError(`asked for ${providerMatchId}, got ${input.providerMatchId}`);
      }
      const result = await ingest(pool, { ...input, rawPayload: body }, { log });
      await pollStatusRepo.recordSuccess(pool, status);
      return { resource, ok: true, result };
    } catch (err) {
      const message = err.issues ? `${err.message}: ${JSON.stringify(err.issues)}` : err.message;
      log.warn(`[poller] ${providerMatchId} ${resource} failed: ${message} (serving last good data)`);
      try {
        await pollStatusRepo.recordFailure(pool, { ...status, error: message });
      } catch (dbErr) {
        log.error('[poller] could not record poll failure:', dbErr.message); // DB down too
      }
      return { resource, ok: false, error: message };
    }
  }

  /**
   * One full polling pass over all provider-b matches. Exposed so tests can
   * drive the poller deterministically without timers.
   */
  async function pollOnce() {
    let targets;
    try {
      // Re-read every tick: a mapping added to the DB is picked up without restart.
      targets = await matchRepo.listProviderMatches(pool, PROVIDER_B);
    } catch (err) {
      log.error('[poller] cannot load poll targets:', err.message);
      return [];
    }
    const results = [];
    for (const target of targets) {
      // score and commentary in parallel: independent resources and transactions
      results.push(...(await Promise.all([pollResource(target, 'score'), pollResource(target, 'commentary')])));
    }
    return results;
  }

  function schedule() {
    if (!running) return;
    timer = setTimeout(async () => {
      inFlight = pollOnce();
      await inFlight;
      inFlight = null;
      schedule(); // re-arm only after the tick completed -> no overlap
    }, intervalMs);
  }

  return {
    pollOnce,
    start() {
      if (running) return;
      running = true;
      log.log(`[poller] polling ${baseUrl} every ${intervalMs}ms`);
      // First tick immediately, then every intervalMs after each tick ends.
      inFlight = pollOnce().finally(() => {
        inFlight = null;
        schedule();
      });
    },
    /** Stop scheduling and wait for an in-flight tick, so shutdown never cuts a poll mid-way. */
    async stop() {
      running = false;
      clearTimeout(timer);
      if (inFlight) await inFlight;
    },
  };
}
