// Version rules from the spec, in ONE place, in two forms:
//   1. Pure JS functions  -> unit-tested, readable statement of the rule.
//   2. SQL predicates     -> what the repositories put in the upsert WHERE.
// Postgres is the enforcer (atomic under concurrency); the JS form documents
// and tests the same rule. Integration tests prove the SQL form matches.
//
// Rules are only ever applied within ONE provider. Comparing a provider-a
// version with a provider-b version is meaningless and never happens: every
// stored row is keyed by provider.

/**
 * Lexicographic compare of snapshot versions, sequence first.
 * @param {{ sequence: number, revision: number }} a
 * @param {{ sequence: number, revision: number }} b
 * @returns {-1 | 0 | 1}
 */
export function compareSnapshotVersion(a, b) {
  if (a.sequence !== b.sequence) return a.sequence > b.sequence ? 1 : -1;
  if (a.revision !== b.revision) return a.revision > b.revision ? 1 : -1;
  return 0;
}

/**
 * Snapshot rule: apply only if STRICTLY newer than what is stored for the
 * same provider. Nothing stored yet => apply.
 *   (5,1) > (4,9)   (4,2) > (4,1)   (4,1) is not > (4,1)
 */
export function isSnapshotNewer(incoming, stored) {
  if (stored == null) return true;
  return compareSnapshotVersion(incoming, stored) > 0;
}

/**
 * Commentary rule (per ballId): a greater revision replaces the stored item;
 * equal or lower leaves it unchanged. Nothing stored for this ballId => insert.
 * Note: commentary `sequence` is display order, NOT part of the version.
 */
export function isCommentaryNewer(incoming, stored) {
  if (stored == null) return true;
  return incoming.revision > stored.revision;
}

// --- SQL forms -------------------------------------------------------------
// Used as `ON CONFLICT (...) DO UPDATE SET ... WHERE <predicate>`.
// In that clause the existing row is referenced by table name and the
// proposed row by EXCLUDED. A row-value comparison in Postgres is
// lexicographic, exactly matching compareSnapshotVersion.

export const SNAPSHOT_NEWER_SQL =
  '(provider_snapshots.sequence, provider_snapshots.revision) < (EXCLUDED.sequence, EXCLUDED.revision)';

export const COMMENTARY_NEWER_SQL = 'commentary.revision < EXCLUDED.revision';
