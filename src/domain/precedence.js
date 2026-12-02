// Provider precedence: which provider's stored data the client API shows.
//
// Rule (deterministic, configured):
//   order = [PRIMARY_PROVIDER, ...the other providers in fixed order]
//   For EACH resource independently (score, commentary), serve the first
//   provider in `order` that has data for that resource.
//
// Consequences:
//   * With A primary: once A has a snapshot, the score is A's, always — even if
//     B's numbers look "ahead". We never compare A's and B's sequences, and we
//     never mix fields from two providers into one score.
//   * Before A has sent anything, B's data is shown (fallback), and the response
//     says so via `source`.
//   * A primary that is failing keeps its last good data on screen (the spec
//     allows this). Switching on staleness (automatic failover) is not
//     implemented; see DESIGN.md.
//
// Score and commentary are selected independently: if A has sent commentary but
// no snapshot yet while B has a snapshot, the client gets B's score and A's
// commentary, each labelled with its source. Commentary is never merged across
// providers: ballIds and sequences of different providers are not comparable.

import { PROVIDERS } from './providers.js';

/** Primary first, then the remaining providers in their fixed declared order. */
export function providerOrder(primary, all = PROVIDERS) {
  if (!all.includes(primary)) throw new Error(`Unknown primary provider: ${primary}`);
  return [primary, ...all.filter((p) => p !== primary)];
}

/**
 * Pick the provider to serve for one resource.
 * @param {string[]} order       result of providerOrder()
 * @param {(provider: string) => boolean} hasData
 * @returns {string | null}      null => no provider has data yet
 */
export function selectProvider(order, hasData) {
  return order.find((p) => hasData(p)) ?? null;
}
