import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeProviderAEvent,
  normalizeProviderBScore,
  normalizeProviderBCommentary,
} from '../../src/domain/normalize.js';
import { ValidationError } from '../../src/errors.js';

const aEvent = (overrides = {}) => ({
  provider: 'provider-a',
  deliveryId: 'd-1042',
  occurredAt: '2026-10-22T14:03:11.000Z',
  providerMatchId: 'a-match-1001',
  snapshot: { sequence: 42, revision: 1, status: 'live', innings: 1, runs: 98, wickets: 2, overs: '12.4' },
  commentary: {
    ballId: 'inn1-12.4', sequence: 42, revision: 1, innings: 1, over: 12, ball: 4,
    text: 'Full and straight, driven to long-on for four.',
  },
  ...overrides,
});

/** Assert fn throws a ValidationError whose issues include `path`. */
function assertInvalid(fn, path) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ValidationError, `expected ValidationError, got ${err}`);
    assert.ok(
      err.issues.some((i) => i.path === path),
      `expected an issue at "${path}", got ${JSON.stringify(err.issues)}`,
    );
    return true;
  });
}

describe('normalizeProviderAEvent', () => {
  it('maps the representative event to the internal model', () => {
    const e = normalizeProviderAEvent(aEvent());
    assert.equal(e.provider, 'provider-a');
    assert.equal(e.deliveryId, 'd-1042');
    assert.equal(e.providerMatchId, 'a-match-1001');
    assert.deepEqual(e.snapshot, {
      sequence: 42, revision: 1, status: 'live', innings: 1, runs: 98, wickets: 2,
      overs: '12.4', sourceTime: new Date('2026-10-22T14:03:11.000Z'),
    });
    assert.equal(e.commentary.length, 1);
    assert.equal(e.commentary[0].ballId, 'inn1-12.4');
    assert.equal(e.commentary[0].over, 12);
    assert.equal(e.commentary[0].ball, 4);
  });

  it('snapshot-only event (status change) is valid', () => {
    const e = normalizeProviderAEvent(aEvent({ commentary: undefined }));
    assert.ok(e.snapshot);
    assert.deepEqual(e.commentary, []);
  });

  it('commentary-only event (correction) is valid', () => {
    const e = normalizeProviderAEvent(aEvent({ snapshot: undefined }));
    assert.equal(e.snapshot, null);
    assert.equal(e.commentary.length, 1);
  });

  it('event with neither snapshot nor commentary is rejected', () => {
    assertInvalid(() => normalizeProviderAEvent(aEvent({ snapshot: null, commentary: null })), 'body');
  });

  it('overs is kept as the exact provider string', () => {
    const e = normalizeProviderAEvent(aEvent({ snapshot: { ...aEvent().snapshot, overs: '12.10' } }));
    assert.equal(e.snapshot.overs, '12.10');
  });

  it('occurredAt is optional (informational only)', () => {
    const e = normalizeProviderAEvent(aEvent({ occurredAt: undefined }));
    assert.equal(e.occurredAt, null);
    assert.equal(e.snapshot.sourceTime, null);
  });

  it('commentary text is stored as given, even empty', () => {
    const e = normalizeProviderAEvent(aEvent({ commentary: { ...aEvent().commentary, text: '' } }));
    assert.equal(e.commentary[0].text, '');
  });

  it('extra unknown fields are ignored', () => {
    const e = normalizeProviderAEvent(aEvent({ futureField: 1 }));
    assert.equal('futureField' in e, false);
  });

  it('cricket facts are not cross-validated (over/ball vs overs)', () => {
    const e = normalizeProviderAEvent(aEvent({ commentary: { ...aEvent().commentary, over: 99, ball: 9 } }));
    assert.equal(e.commentary[0].over, 99);
  });

  describe('rejections', () => {
    const snap = aEvent().snapshot;
    const com = aEvent().commentary;
    const cases = [
      ['wrong provider', aEvent({ provider: 'provider-b' }), 'provider'],
      ['missing deliveryId', aEvent({ deliveryId: undefined }), 'deliveryId'],
      ['blank deliveryId', aEvent({ deliveryId: '  ' }), 'deliveryId'],
      ['missing providerMatchId', aEvent({ providerMatchId: undefined }), 'providerMatchId'],
      ['bad occurredAt', aEvent({ occurredAt: 'yesterday' }), 'occurredAt'],
      ['date-only occurredAt', aEvent({ occurredAt: '2026-10-22' }), 'occurredAt'],
      ['sequence as string (no coercion)', aEvent({ snapshot: { ...snap, sequence: '42' } }), 'snapshot.sequence'],
      ['negative sequence', aEvent({ snapshot: { ...snap, sequence: -1 } }), 'snapshot.sequence'],
      ['fractional sequence', aEvent({ snapshot: { ...snap, sequence: 4.5 } }), 'snapshot.sequence'],
      ['revision 0', aEvent({ snapshot: { ...snap, revision: 0 } }), 'snapshot.revision'],
      ['unknown status', aEvent({ snapshot: { ...snap, status: 'paused' } }), 'snapshot.status'],
      ['innings 0', aEvent({ snapshot: { ...snap, innings: 0 } }), 'snapshot.innings'],
      ['overs as number', aEvent({ snapshot: { ...snap, overs: 12.4 } }), 'snapshot.overs'],
      ['snapshot not an object', aEvent({ snapshot: [] }), 'snapshot'],
      ['missing ballId', aEvent({ commentary: { ...com, ballId: undefined } }), 'commentary.ballId'],
      ['commentary revision 0', aEvent({ commentary: { ...com, revision: 0 } }), 'commentary.revision'],
      ['text not a string', aEvent({ commentary: { ...com, text: 4 } }), 'commentary.text'],
    ];
    for (const [name, body, path] of cases) {
      it(name, () => assertInvalid(() => normalizeProviderAEvent(body), path));
    }

    it('non-object body', () => assertInvalid(() => normalizeProviderAEvent('x'), 'body'));

    it('reports every issue at once', () => {
      try {
        normalizeProviderAEvent(aEvent({ deliveryId: '', snapshot: { ...snap, runs: -1 } }));
        assert.fail('should throw');
      } catch (err) {
        const paths = err.issues.map((i) => i.path);
        assert.deepEqual(paths.sort(), ['deliveryId', 'snapshot.runs']);
      }
    });
  });
});

describe('normalizeProviderBScore', () => {
  const body = {
    provider: 'provider-b',
    providerMatchId: 'b-match-1001',
    snapshot: {
      sequence: 15, revision: 1, status: 'live', innings: 1, runs: 98, wickets: 2,
      overs: '12.4', asOf: '2026-10-22T14:03:11.000Z',
    },
  };

  it('maps asOf to sourceTime', () => {
    const r = normalizeProviderBScore(body);
    assert.equal(r.providerMatchId, 'b-match-1001');
    assert.equal(r.snapshot.sequence, 15);
    assert.deepEqual(r.snapshot.sourceTime, new Date('2026-10-22T14:03:11.000Z'));
  });

  it('snapshot is required for a score response', () => {
    assertInvalid(() => normalizeProviderBScore({ ...body, snapshot: undefined }), 'snapshot');
  });

  it('rejects a provider-a payload', () => {
    assertInvalid(() => normalizeProviderBScore({ ...body, provider: 'provider-a' }), 'provider');
  });
});

describe('normalizeProviderBCommentary', () => {
  const item = (o = {}) => ({
    ballId: 'inn1-12.4', sequence: 76, revision: 1, innings: 1, over: 12, ball: 4,
    text: 'four', occurredAt: '2026-10-22T14:03:11.000Z', ...o,
  });
  const body = (items) => ({ provider: 'provider-b', providerMatchId: 'b-match-1001', items });

  it('maps items, occurredAt to sourceTime', () => {
    const r = normalizeProviderBCommentary(body([item()]));
    assert.equal(r.commentary.length, 1);
    assert.deepEqual(r.commentary[0].sourceTime, new Date('2026-10-22T14:03:11.000Z'));
    assert.deepEqual(r.rejected, []);
  });

  it('empty list is valid', () => {
    assert.deepEqual(normalizeProviderBCommentary(body([])).commentary, []);
  });

  it('drops invalid items but keeps valid ones', () => {
    const r = normalizeProviderBCommentary(body([item(), item({ ballId: 'b2', revision: 0 }), null]));
    assert.deepEqual(r.commentary.map((i) => i.ballId), ['inn1-12.4']);
    assert.deepEqual(r.rejected.map((i) => i.path), ['items[1].revision', 'items[2]']);
  });

  it('duplicate ballId in one response keeps the highest revision', () => {
    const r = normalizeProviderBCommentary(
      body([item({ revision: 1, text: 'old' }), item({ revision: 3, text: 'new' }), item({ revision: 2, text: 'mid' })]),
    );
    assert.equal(r.commentary.length, 1);
    assert.equal(r.commentary[0].text, 'new');
  });

  it('items must be an array (envelope error rejects the whole response)', () => {
    assertInvalid(() => normalizeProviderBCommentary(body({})), 'items');
  });
});
