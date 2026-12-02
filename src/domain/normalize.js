// Provider payload -> internal model, with validation.
//
// This is the anti-corruption layer: provider field names and shapes stop
// here. Everything downstream (service, repositories, API) only sees the
// internal model below, identical for push and poll.
//
// Internal model
//   Snapshot   { sequence, revision, status, innings, runs, wickets, overs, sourceTime }
//   Commentary { ballId, sequence, revision, innings, over, ball, text, sourceTime }
//   sourceTime: Date | null  (A: occurredAt, B: asOf / item occurredAt) — informational only
//
// Validation policy
//   * STRICT on fields that drive correctness (ids, sequence, revision) and on
//     fields we store and serve (status, score, text). Wrong type => reject.
//     No coercion: "42" is not 42. Silent coercion hides provider bugs.
//   * LENIENT on informational timestamps: optional, but must be valid if present.
//   * Unknown extra fields are ignored (providers add fields over time).
//   * Cricket facts are not cross-checked (overs vs over/ball, wickets <= 10...).

import { ValidationError } from '../errors.js';
import { MATCH_STATUSES, PROVIDER_A, PROVIDER_B } from './providers.js';

// --- tiny validation toolkit -------------------------------------------------
// Hand-written instead of a schema library: ~40 lines, no dependency, and
// every rule is visible to a reviewer. Issues are collected, not thrown one by
// one, so a 400 response lists everything wrong with the payload at once.

class Checker {
  constructor() {
    /** @type {{ path: string, message: string }[]} */
    this.issues = [];
  }
  fail(path, message) {
    this.issues.push({ path, message });
    return undefined;
  }
  object(value, path) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return this.fail(path, 'must be an object');
    }
    return value;
  }
  string(value, path) {
    if (typeof value !== 'string' || value.trim() === '') {
      return this.fail(path, 'must be a non-empty string');
    }
    return value;
  }
  text(value, path) {
    // Commentary text is stored "as given": any string, even empty.
    if (typeof value !== 'string') return this.fail(path, 'must be a string');
    return value;
  }
  int(value, path, min) {
    if (!Number.isSafeInteger(value) || value < min) {
      return this.fail(path, `must be an integer >= ${min}`);
    }
    return value;
  }
  oneOf(value, path, allowed) {
    if (!allowed.includes(value)) return this.fail(path, `must be one of ${allowed.join(', ')}`);
    return value;
  }
  literal(value, path, expected) {
    if (value !== expected) return this.fail(path, `must be "${expected}"`);
    return value;
  }
  optionalTime(value, path) {
    if (value === undefined || value === null) return null;
    // Require an ISO-8601 string with a date AND time; Date.parse alone would
    // accept things like "2026" or "Oct 22".
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(Date.parse(value))) {
      return this.fail(path, 'must be an ISO-8601 timestamp');
    }
    return new Date(value);
  }
  throwIfInvalid(message) {
    if (this.issues.length > 0) throw new ValidationError(message, this.issues);
  }
}

// --- shared shapes -------------------------------------------------------------

function snapshot(c, raw, path, timeField) {
  if (!c.object(raw, path)) return null;
  return {
    sequence: c.int(raw.sequence, `${path}.sequence`, 0),
    revision: c.int(raw.revision, `${path}.revision`, 1),
    status: c.oneOf(raw.status, `${path}.status`, MATCH_STATUSES),
    innings: c.int(raw.innings, `${path}.innings`, 1),
    runs: c.int(raw.runs, `${path}.runs`, 0),
    wickets: c.int(raw.wickets, `${path}.wickets`, 0),
    overs: c.string(raw.overs, `${path}.overs`), // opaque; format not validated
    sourceTime: timeField === undefined ? null : c.optionalTime(raw[timeField], `${path}.${timeField}`),
  };
}

function commentaryItem(c, raw, path, sourceTime) {
  if (!c.object(raw, path)) return null;
  return {
    ballId: c.string(raw.ballId, `${path}.ballId`),
    sequence: c.int(raw.sequence, `${path}.sequence`, 0),
    revision: c.int(raw.revision, `${path}.revision`, 1),
    innings: c.int(raw.innings, `${path}.innings`, 1),
    over: c.int(raw.over, `${path}.over`, 0),
    ball: c.int(raw.ball, `${path}.ball`, 0),
    text: c.text(raw.text, `${path}.text`),
    sourceTime,
  };
}

// --- Provider A (push) ---------------------------------------------------------

/**
 * Validate + normalize one Provider A webhook event.
 * `snapshot` and `commentary` are each optional, but at least one is required:
 * an event with neither carries nothing to apply.
 * @throws {ValidationError}
 */
export function normalizeProviderAEvent(body) {
  const c = new Checker();
  if (!c.object(body, 'body')) c.throwIfInvalid('Invalid provider-a event');

  c.literal(body.provider, 'provider', PROVIDER_A);
  const deliveryId = c.string(body.deliveryId, 'deliveryId');
  const providerMatchId = c.string(body.providerMatchId, 'providerMatchId');
  const occurredAt = c.optionalTime(body.occurredAt, 'occurredAt');

  const hasSnapshot = body.snapshot !== undefined && body.snapshot !== null;
  const hasCommentary = body.commentary !== undefined && body.commentary !== null;
  if (!hasSnapshot && !hasCommentary) c.fail('body', 'must contain snapshot and/or commentary');

  // Provider A has one event-level timestamp; it is the sourceTime of both parts.
  const snap = hasSnapshot ? snapshot(c, body.snapshot, 'snapshot') : null;
  if (snap) snap.sourceTime = occurredAt;
  const item = hasCommentary ? commentaryItem(c, body.commentary, 'commentary', occurredAt) : null;

  c.throwIfInvalid('Invalid provider-a event');
  return {
    provider: PROVIDER_A,
    deliveryId,
    providerMatchId,
    occurredAt,
    snapshot: snap,
    commentary: item ? [item] : [],
  };
}

// --- Provider B (poll) ---------------------------------------------------------

/** @throws {ValidationError} */
export function normalizeProviderBScore(body) {
  const c = new Checker();
  if (!c.object(body, 'body')) c.throwIfInvalid('Invalid provider-b score response');

  c.literal(body.provider, 'provider', PROVIDER_B);
  const providerMatchId = c.string(body.providerMatchId, 'providerMatchId');
  const snap = snapshot(c, body.snapshot, 'snapshot', 'asOf');

  c.throwIfInvalid('Invalid provider-b score response');
  return { provider: PROVIDER_B, providerMatchId, snapshot: snap };
}

/**
 * Validate + normalize a Provider B commentary list.
 *
 * Envelope errors (wrong provider, missing match id, items not an array)
 * reject the whole response. Item errors do NOT: invalid items are dropped
 * and reported in `rejected`, valid ones are kept. One malformed ball must not
 * block every new ball of a live match until the provider fixes it.
 *
 * If the same ballId appears more than once, only its highest revision is
 * kept (one row per ball per write; also avoids Postgres' "ON CONFLICT DO
 * UPDATE command cannot affect row a second time" in a batched upsert).
 *
 * @throws {ValidationError} only for envelope errors
 */
export function normalizeProviderBCommentary(body) {
  const c = new Checker();
  if (!c.object(body, 'body')) c.throwIfInvalid('Invalid provider-b commentary response');

  c.literal(body.provider, 'provider', PROVIDER_B);
  const providerMatchId = c.string(body.providerMatchId, 'providerMatchId');
  if (!Array.isArray(body.items)) c.fail('items', 'must be an array');
  c.throwIfInvalid('Invalid provider-b commentary response');

  const byBall = new Map();
  const rejected = [];
  body.items.forEach((raw, i) => {
    const ic = new Checker();
    const path = `items[${i}]`;
    const time = raw && typeof raw === 'object' ? ic.optionalTime(raw.occurredAt, `${path}.occurredAt`) : null;
    const item = commentaryItem(ic, raw, path, time);
    if (ic.issues.length > 0) {
      rejected.push(...ic.issues);
      return;
    }
    const existing = byBall.get(item.ballId);
    if (!existing || item.revision > existing.revision) byBall.set(item.ballId, item);
  });

  return { provider: PROVIDER_B, providerMatchId, commentary: [...byBall.values()], rejected };
}
