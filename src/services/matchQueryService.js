// Read side: builds client responses from stored per-provider data using the
// precedence rule. Read-only; never writes.
//
// Response conventions
//   * camelCase, timestamps as ISO-8601 strings.
//   * Every score / commentary payload says which provider it came from
//     (`source`), so a precedence fallback is visible, never silent.
//   * Provider snapshot (sequence, revision) is NOT exposed on the score: it is
//     a provider-internal counter, meaningless across providers, and clients
//     must not start comparing it. Commentary items do expose `sequence`
//     because it is the display order of the list they are in (single provider).

import { NotFoundError } from '../errors.js';
import { providerOrder, selectProvider } from '../domain/precedence.js';
import * as matchRepo from '../repositories/matchRepo.js';
import * as snapshotRepo from '../repositories/snapshotRepo.js';
import * as commentaryRepo from '../repositories/commentaryRepo.js';

// Status shown before any provider has sent a snapshot (assumption, see DESIGN.md).
const DEFAULT_STATUS = 'scheduled';

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Score view from one provider's snapshot row (or "nothing yet"). */
function toScore(provider, row) {
  if (!row) {
    return { status: DEFAULT_STATUS, score: null, source: null, sourceTime: null, updatedAt: null };
  }
  return {
    status: row.status,
    score: { innings: row.innings, runs: row.runs, wickets: row.wickets, overs: row.overs },
    source: provider,
    sourceTime: iso(row.source_time), // provider's occurredAt/asOf: informational, for lag
    updatedAt: iso(row.applied_at), // when we applied it
  };
}

function toBall(row) {
  return {
    ballId: row.ball_id,
    sequence: row.sequence,
    revision: row.revision,
    innings: row.innings,
    over: row.over_number,
    ball: row.ball_number,
    text: row.text,
    occurredAt: iso(row.source_time),
    updatedAt: iso(row.applied_at),
  };
}

export function createMatchQueryService({ pool, primaryProvider }) {
  // Computed once: precedence is configuration, not per-request input.
  const order = providerOrder(primaryProvider);

  /** Pick the score for one match from a provider -> snapshot row map. */
  function pickScore(snapshotsByProvider) {
    const provider = selectProvider(order, (p) => snapshotsByProvider.has(p));
    return toScore(provider, provider ? snapshotsByProvider.get(provider) : null);
  }

  async function requireMatch(matchId) {
    const match = await matchRepo.findMatch(pool, matchId);
    if (!match) throw new NotFoundError(`Unknown match id "${matchId}"`);
    return match;
  }

  return {
    /** GET /matches — 2 queries total, regardless of the number of matches (no N+1). */
    async listMatches() {
      const matches = await matchRepo.listMatches(pool);
      const snapshots = await snapshotRepo.findByMatches(pool, matches.map((m) => m.id));
      return matches.map((m) => {
        const s = pickScore(snapshots.get(m.id) ?? new Map());
        return { id: m.id, name: m.name, startTime: iso(m.start_time), status: s.status, score: s.score, source: s.source };
      });
    },

    /** GET /matches/:id */
    async getMatch(matchId) {
      const match = await requireMatch(matchId);
      const s = pickScore(await snapshotRepo.findByMatch(pool, matchId));
      return {
        id: match.id,
        name: match.name,
        startTime: iso(match.start_time),
        ...s,
      };
    },

    /** GET /matches/:id/score */
    async getScore(matchId) {
      await requireMatch(matchId);
      const s = pickScore(await snapshotRepo.findByMatch(pool, matchId));
      return {
        matchId,
        status: s.status,
        innings: s.score?.innings ?? null,
        runs: s.score?.runs ?? null,
        wickets: s.score?.wickets ?? null,
        overs: s.score?.overs ?? null,
        source: s.source,
        sourceTime: s.sourceTime,
        updatedAt: s.updatedAt,
      };
    },

    /** GET /matches/:id/commentary — one entry per ball, sequence order, newest revision. */
    async getCommentary(matchId) {
      await requireMatch(matchId);
      const available = await commentaryRepo.providersWithCommentary(pool, matchId);
      const provider = selectProvider(order, (p) => available.has(p));
      const rows = provider ? await commentaryRepo.listByMatch(pool, provider, matchId) : [];
      return { matchId, source: provider, items: rows.map(toBall) };
    },
  };
}
