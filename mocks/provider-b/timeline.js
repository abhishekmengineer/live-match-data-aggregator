// Provider B (poll) — deterministic match timeline.
//
// The mock serves ONE frame at a time. A frame is the full answer both
// endpoints give while it is current. Frames only change when told to
// (POST /control/next, or the optional --auto-advance-ms timer for demos), so
// any test can put the provider in an exact state and poll it.
//
// Per resource a frame has either { body } (HTTP 200) or { error: 503 }.
// Bodies are full snapshots/lists, as the real provider would return.
//
// This file is part of the MOCK provider and shares no code with src/.

const PROVIDER_MATCH_ID = 'b-match-1001';
const at = (hhmmss) => `2026-10-22T${hhmmss}.000Z`;

const score = (sequence, revision, status, innings, runs, wickets, overs, asOf) => ({
  body: {
    provider: 'provider-b',
    providerMatchId: PROVIDER_MATCH_ID,
    snapshot: { sequence, revision, status, innings, runs, wickets, overs, asOf },
  },
});

const ball = (ballId, sequence, revision, over, ballNo, text, occurredAt) => ({
  ballId, sequence, revision, innings: 1, over, ball: ballNo, text, occurredAt,
});
const commentary = (...items) => ({
  body: { provider: 'provider-b', providerMatchId: PROVIDER_MATCH_ID, items },
});
const unavailable = { error: 503 };

// Balls, by version, reused across frames (the list is cumulative).
const x1 = ball('inn1-7.4', 74, 1, 7, 4, 'Tucked off the pads for a single.', at('14:01:00'));
const x2 = ball('inn1-7.5', 75, 1, 7, 5, 'Edged... dropped at slip!', at('14:01:30'));
const x2r2 = { ...x2, revision: 2, text: 'Edged, dropped at slip! A tough chance to his left.' };
const x3 = ball('inn1-7.6', 76, 1, 7, 6, 'Full and straight, driven to long-on for four.', at('14:02:00'));
const x4 = ball('inn1-8.1', 81, 1, 8, 1, 'Short, pulled away for FOUR.', at('14:02:40'));
const x5 = ball('inn1-8.2', 82, 1, 8, 2, 'Yorker, dug out. No run.', at('14:03:10'));

export const FRAMES = Object.freeze([
  {
    label: 'initial: (15,1) 50/1 in 8.0, three balls',
    score: score(15, 1, 'live', 1, 50, 1, '8.0', at('14:02:05')),
    commentary: commentary(x1, x2, x3),
  },
  {
    label: 'unchanged: identical bodies',
    score: score(15, 1, 'live', 1, 50, 1, '8.0', at('14:02:05')),
    commentary: commentary(x1, x2, x3),
  },
  {
    label: 'newer score: (16,1) 54/1 in 8.1',
    score: score(16, 1, 'live', 1, 54, 1, '8.1', at('14:02:45')),
    commentary: commentary(x1, x2, x3),
  },
  {
    label: 'new commentary item inn1-8.1 + correction of inn1-7.5 (rev 2)',
    score: score(16, 1, 'live', 1, 54, 1, '8.1', at('14:02:45')),
    commentary: commentary(x1, x2r2, x3, x4),
  },
  {
    // A lagging replica / cache answered: older tuple, but a RECENT timestamp.
    label: 'stale response: (14,1) 46/1 with a newer asOf; inn1-7.5 back at rev 1',
    score: score(14, 1, 'live', 1, 46, 1, '7.6', at('14:09:59')),
    commentary: commentary(x1, x2, x3),
  },
  {
    label: 'temporary error: both endpoints 503',
    score: unavailable,
    commentary: unavailable,
  },
  {
    label: 'recovered: (17,1) 54/1 in 8.2, new ball inn1-8.2',
    score: score(17, 1, 'live', 1, 54, 1, '8.2', at('14:03:15')),
    commentary: commentary(x1, x2r2, x3, x4, x5),
  },
  {
    label: 'score correction: (17,2) 55/1 (a leg-bye was missed)',
    score: score(17, 2, 'live', 1, 55, 1, '8.2', at('14:03:20')),
    commentary: commentary(x1, x2r2, x3, x4, x5),
  },
]);

/** Client view the aggregator must end with after polling every frame (B as the only source). */
export const EXPECTED_FINAL = Object.freeze({
  status: 'live',
  score: { innings: 1, runs: 55, wickets: 1, overs: '8.2' },
  ballIds: ['inn1-7.4', 'inn1-7.5', 'inn1-7.6', 'inn1-8.1', 'inn1-8.2'],
  texts: { 'inn1-7.5': 'Edged, dropped at slip! A tough chance to his left.' },
});
