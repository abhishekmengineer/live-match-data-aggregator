// Provider A (push) — deterministic, scripted delivery timelines.
//
// A scenario is an ORDERED list of steps; each step is one webhook POST.
// "Out of order", "delayed" and "repeated" are expressed by the position of a
// step in the list, never by timers or randomness: the same scenario always
// sends the same bodies in the same order. Timestamps are fixed too
// (occurredAt is derived from a constant base time, not Date.now()).
//
// Each scenario also declares `expected`: the client-visible state the
// aggregator must end in. The e2e test asserts it; the CLI prints it.
//
// This file is part of the MOCK provider and deliberately shares no code with
// the aggregator (src/): a real provider wouldn't either.

const PROVIDER_MATCH_ID = 'a-match-1001';
const BASE_TIME = Date.parse('2026-10-22T14:00:00.000Z');

/**
 * Build one Provider A event.
 * @param {string} deliveryId
 * @param {object} opts
 * @param {number} opts.t                 seconds after BASE_TIME (occurredAt)
 * @param {Array}  [opts.snap]            [sequence, revision, status, innings, runs, wickets, overs]
 * @param {Array}  [opts.ball]            [ballId, sequence, revision, innings, over, ball, text]
 */
function event(deliveryId, { t, snap, ball }) {
  const e = {
    provider: 'provider-a',
    deliveryId,
    occurredAt: new Date(BASE_TIME + t * 1000).toISOString(),
    providerMatchId: PROVIDER_MATCH_ID,
  };
  if (snap) {
    const [sequence, revision, status, innings, runs, wickets, overs] = snap;
    e.snapshot = { sequence, revision, status, innings, runs, wickets, overs };
  }
  if (ball) {
    const [ballId, sequence, revision, innings, over, ballNo, text] = ball;
    e.commentary = { ballId, sequence, revision, innings, over, ball: ballNo, text };
  }
  return e;
}

// ---------------------------------------------------------------------------
// 1. worked-example — the spec's table, step for step.
// Covers ALL five required behaviours in six deliveries:
//   ordered delivery         steps 1, 2, 4
//   repeated deliveryId      step 3 (d2 again)
//   out-of-order commentary  step 4 (b4, seq 4) arrives before step 5 (b3, seq 3)
//   delayed older snapshot   step 5 ((3,1) arrives after (4,1))
//   correction of a ball     step 6 (b2 revision 2, new deliveryId)
// ---------------------------------------------------------------------------
const d1 = event('we-d1', { t: 0, snap: [1, 1, 'live', 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 1, 0, 4, 'four'] });
const d2 = event('we-d2', { t: 30, snap: [2, 1, 'live', 1, 4, 1, '0.5'], ball: ['b2', 2, 1, 1, 0, 5, 'out'] });
const d3 = event('we-d3', { t: 60, snap: [3, 1, 'live', 1, 8, 1, '1.0'], ball: ['b3', 3, 1, 1, 0, 6, 'b3: driven for four'] });
const d4 = event('we-d4', { t: 90, snap: [4, 1, 'live', 1, 10, 1, '1.1'], ball: ['b4', 4, 1, 1, 1, 1, 'b4: pulled for two'] });
const d5 = event('we-d5', { t: 120, snap: [4, 1, 'live', 1, 10, 1, '1.1'], ball: ['b2', 2, 2, 1, 0, 5, 'out, review stays out'] });

const workedExample = {
  name: 'worked-example',
  description: 'The spec worked example: ordered, duplicate, out-of-order, delayed snapshot, correction.',
  steps: [
    { label: '1 ordered: (1,1) 4/0, ball b1', event: d1 },
    { label: '2 ordered: (2,1) 4/1, ball b2', event: d2 },
    { label: '3 repeated deliveryId we-d2', event: d2 },
    { label: '4 (4,1) 10/1, ball b4 arrives before b3', event: d4 },
    { label: '5 delayed older snapshot (3,1) + late ball b3', event: d3 },
    { label: '6 correction: b2 rev 2; snapshot (4,1) repeated', event: d5 },
  ],
  expected: {
    status: 'live',
    score: { innings: 1, runs: 10, wickets: 1, overs: '1.1' },
    ballIds: ['b1', 'b2', 'b3', 'b4'],
    texts: { b2: 'out, review stays out' },
  },
};

// ---------------------------------------------------------------------------
// 2. score-correction — a genuine snapshot correction (same sequence, higher revision).
// ---------------------------------------------------------------------------
const scoreCorrection = {
  name: 'score-correction',
  description: 'Snapshot (4,1) then its correction (4,2), which must be applied.',
  steps: [
    { label: '(4,1) 10/1', event: event('sc-d1', { t: 0, snap: [4, 1, 'live', 1, 10, 1, '1.1'] }) },
    { label: '(4,2) correction 11/1 (missed wide)', event: event('sc-d2', { t: 10, snap: [4, 2, 'live', 1, 11, 1, '1.1'] }) },
    { label: '(4,1) redelivered late under a new deliveryId: stale', event: event('sc-d3', { t: 20, snap: [4, 1, 'live', 1, 10, 1, '1.1'] }) },
  ],
  expected: { status: 'live', score: { innings: 1, runs: 11, wickets: 1, overs: '1.1' }, ballIds: [], texts: {} },
};

// ---------------------------------------------------------------------------
// 3. full-match — a short but complete match lifecycle with every anomaly mixed in:
//    scheduled -> live -> innings_break -> live (innings 2) -> completed.
// ---------------------------------------------------------------------------
const m = (id, t, snap, ball) => event(`fm-${id}`, { t, snap, ball });
const fm04 = m('d04', 60, [4, 1, 'live', 1, 5, 0, '0.2'], ['i1-0.2', 2, 1, 1, 0, 2, 'Short and wide, cut away for FOUR.']);
const fullMatch = {
  name: 'full-match',
  description: 'Two short innings, status changes, and all anomalies interleaved.',
  steps: [
    { label: 'status only: scheduled', event: m('d01', 0, [1, 1, 'scheduled', 1, 0, 0, '0.0']) },
    { label: 'status only: live', event: m('d02', 20, [2, 1, 'live', 1, 0, 0, '0.0']) },
    { label: '0.1 single', event: m('d03', 40, [3, 1, 'live', 1, 1, 0, '0.1'], ['i1-0.1', 1, 1, 1, 0, 1, 'Pushed to cover, one run.']) },
    { label: '0.2 four', event: fm04 },
    { label: 'retry of fm-d04 (same deliveryId)', event: fm04 },
    { label: '0.4 wicket arrives BEFORE 0.3', event: m('d06', 100, [6, 1, 'live', 1, 5, 1, '0.4'], ['i1-0.4', 4, 1, 1, 0, 4, 'OUT! Bowled.']) },
    { label: '0.3 delayed: older snapshot (5,1) + late ball', event: m('d05', 80, [5, 1, 'live', 1, 5, 0, '0.3'], ['i1-0.3', 3, 1, 1, 0, 3, 'Defended, no run.']) },
    { label: 'commentary correction of 0.4 (rev 2)', event: m('d07', 110, undefined, ['i1-0.4', 4, 2, 1, 0, 4, 'OUT! Bowled through the gate, off stump cartwheeling.']) },
    { label: 'score correction (6,2): a leg-bye was missed', event: m('d08', 115, [6, 2, 'live', 1, 6, 1, '0.4']) },
    { label: '0.5 dot', event: m('d09', 120, [7, 1, 'live', 1, 6, 1, '0.5'], ['i1-0.5', 5, 1, 1, 0, 5, 'Beaten outside off.']) },
    { label: '0.6 six', event: m('d10', 140, [8, 1, 'live', 1, 12, 1, '1.0'], ['i1-0.6', 6, 1, 1, 0, 6, 'SIX! Over long-on.']) },
    { label: 'status only: innings_break', event: m('d11', 160, [9, 1, 'innings_break', 1, 12, 1, '1.0']) },
    { label: 'innings 2 starts', event: m('d12', 400, [10, 1, 'live', 2, 0, 0, '0.0']) },
    { label: 'i2 0.1 four', event: m('d13', 420, [11, 1, 'live', 2, 4, 0, '0.1'], ['i2-0.1', 7, 1, 2, 0, 1, 'Glanced fine for FOUR.']) },
    { label: 'i2 0.2 six', event: m('d14', 440, [12, 1, 'live', 2, 10, 0, '0.2'], ['i2-0.2', 8, 1, 2, 0, 2, 'SIX! Into the stands.']) },
    { label: 'i2 0.3 three, chase complete', event: m('d15', 460, [13, 1, 'live', 2, 13, 0, '0.3'], ['i2-0.3', 9, 1, 2, 0, 3, 'Driven, they run three. Target reached.']) },
    { label: 'status only: completed', event: m('d16', 480, [14, 1, 'completed', 2, 13, 0, '0.3']) },
  ],
  expected: {
    status: 'completed',
    score: { innings: 2, runs: 13, wickets: 0, overs: '0.3' },
    ballIds: ['i1-0.1', 'i1-0.2', 'i1-0.3', 'i1-0.4', 'i1-0.5', 'i1-0.6', 'i2-0.1', 'i2-0.2', 'i2-0.3'],
    texts: { 'i1-0.4': 'OUT! Bowled through the gate, off stump cartwheeling.' },
  },
};

export const SCENARIOS = Object.freeze({
  [workedExample.name]: workedExample,
  [scoreCorrection.name]: scoreCorrection,
  [fullMatch.name]: fullMatch,
});
