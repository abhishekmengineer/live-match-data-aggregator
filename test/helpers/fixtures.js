// Builders for provider payloads used across tests.

export const MATCH_ID = 'm-1001';
export const A_MATCH = 'a-match-1001';
export const B_MATCH = 'b-match-1001';

/**
 * Provider A webhook event.
 * snap: [sequence, revision, runs, wickets, overs, status?]
 * ball: [ballId, sequence, revision, text, over?, ballNo?]
 */
export function aEvent(deliveryId, { snap, ball, occurredAt = '2026-10-22T14:00:00.000Z' } = {}) {
  const event = { provider: 'provider-a', deliveryId, occurredAt, providerMatchId: A_MATCH };
  if (snap) {
    const [sequence, revision, runs, wickets, overs, status = 'live'] = snap;
    event.snapshot = { sequence, revision, status, innings: 1, runs, wickets, overs };
  }
  if (ball) {
    const [ballId, sequence, revision, text, over = 0, ballNo = sequence] = ball;
    event.commentary = { ballId, sequence, revision, innings: 1, over, ball: ballNo, text };
  }
  return event;
}
