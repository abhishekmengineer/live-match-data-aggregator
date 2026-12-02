// Client read API: shapes, unknown ids, empty state, ordering, precedence, caching.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildApp } from '../../src/app.js';
import { closePool } from '../../src/db/pool.js';
import { ingest } from '../../src/services/ingestService.js';
import { normalizeProviderBCommentary, normalizeProviderBScore } from '../../src/domain/normalize.js';
import { createTestPool, resetData, silentLog } from '../helpers/testDb.js';
import { aEvent, B_MATCH, MATCH_ID } from '../helpers/fixtures.js';

let pool;
let app; // primary = provider-a

before(async () => {
  pool = await createTestPool();
  app = buildApp({ pool, primaryProvider: 'provider-a', log: silentLog });
});
after(() => closePool(pool));
beforeEach(() => resetData(pool));

const push = (event) => request(app).post('/webhooks/provider-a').send(event).expect(200);

/** Store Provider B data the way the poller will (Phase 6). */
async function ingestB({ snap, balls = [] }) {
  if (snap) {
    const [sequence, revision, runs, wickets, overs, status = 'live'] = snap;
    const body = {
      provider: 'provider-b', providerMatchId: B_MATCH,
      snapshot: { sequence, revision, status, innings: 1, runs, wickets, overs, asOf: '2026-10-22T14:00:00.000Z' },
    };
    const n = normalizeProviderBScore(body);
    await ingest(pool, { ...n, commentary: [], source: 'poll_score', rawPayload: body }, { log: silentLog });
  }
  if (balls.length) {
    const body = {
      provider: 'provider-b', providerMatchId: B_MATCH,
      items: balls.map(([ballId, sequence, revision, text]) => ({
        ballId, sequence, revision, innings: 1, over: 0, ball: sequence, text,
      })),
    };
    const n = normalizeProviderBCommentary(body);
    await ingest(pool, { ...n, snapshot: null, source: 'poll_commentary', rawPayload: body }, { log: silentLog });
  }
}

describe('unknown match id is a client error', () => {
  for (const path of ['/matches/nope', '/matches/nope/score', '/matches/nope/commentary']) {
    it(`GET ${path} -> 404`, async () => {
      const res = await request(app).get(path);
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, 'not_found');
    });
  }
});

describe('before any provider data', () => {
  it('GET /matches lists the seeded match, scheduled, no score', async () => {
    const res = await request(app).get('/matches').expect(200);
    assert.deepEqual(res.body.matches, [{
      id: MATCH_ID, name: 'Northern Strikers vs Southern Kings', startTime: '2026-10-22T13:30:00.000Z',
      status: 'scheduled', score: null, source: null,
    }]);
  });

  it('GET /matches/:id/score has status and null score fields', async () => {
    const res = await request(app).get(`/matches/${MATCH_ID}/score`).expect(200);
    assert.equal(res.body.status, 'scheduled');
    assert.equal(res.body.runs, null);
    assert.equal(res.body.source, null);
  });

  it('GET /matches/:id/commentary is empty', async () => {
    const res = await request(app).get(`/matches/${MATCH_ID}/commentary`).expect(200);
    assert.deepEqual(res.body, { matchId: MATCH_ID, source: null, items: [] });
  });
});

describe('after ingestion', () => {
  it('score, match and list all show the same provider score', async () => {
    await push(aEvent('d1', { snap: [42, 1, 98, 2, '12.4'], occurredAt: '2026-10-22T14:03:11.000Z' }));

    const score = (await request(app).get(`/matches/${MATCH_ID}/score`).expect(200)).body;
    assert.equal(score.status, 'live');
    assert.deepEqual(
      { innings: score.innings, runs: score.runs, wickets: score.wickets, overs: score.overs, source: score.source },
      { innings: 1, runs: 98, wickets: 2, overs: '12.4', source: 'provider-a' },
    );
    assert.equal(score.sourceTime, '2026-10-22T14:03:11.000Z');
    assert.ok(score.updatedAt);
    assert.equal('sequence' in score, false, 'provider counters are not exposed on the score');

    const match = (await request(app).get(`/matches/${MATCH_ID}`).expect(200)).body;
    assert.deepEqual(match.score, { innings: 1, runs: 98, wickets: 2, overs: '12.4' });
    assert.equal(match.status, 'live');

    const list = (await request(app).get('/matches').expect(200)).body.matches;
    assert.deepEqual(list[0].score, match.score);
  });

  it('[REQ 3] [REQ 4] commentary: one entry per ball, sequence order (not arrival order), newest revision', async () => {
    await push(aEvent('d1', { ball: ['b1', 1, 1, 'four'] }));
    await push(aEvent('d4', { ball: ['b4', 4, 1, 'single'] })); // gap: b2, b3 missing
    let items = (await request(app).get(`/matches/${MATCH_ID}/commentary`)).body.items;
    assert.deepEqual(items.map((i) => i.ballId), ['b1', 'b4'], 'gap allowed; served immediately');

    await push(aEvent('d3', { ball: ['b3', 3, 1, 'dot'] })); // late
    await push(aEvent('d2', { ball: ['b2', 2, 1, 'out'] })); // later
    await push(aEvent('d5', { ball: ['b2', 2, 2, 'out, review stays out'] })); // correction

    const res = (await request(app).get(`/matches/${MATCH_ID}/commentary`).expect(200)).body;
    assert.equal(res.source, 'provider-a');
    assert.deepEqual(res.items.map((i) => i.ballId), ['b1', 'b2', 'b3', 'b4']);
    const b2 = res.items.find((i) => i.ballId === 'b2');
    assert.deepEqual(
      { revision: b2.revision, text: b2.text, over: b2.over, ball: b2.ball, innings: b2.innings },
      { revision: 2, text: 'out, review stays out', over: 0, ball: 2, innings: 1 },
    );
  });
});

describe('precedence (primary provider-a, fallback provider-b)', () => {
  it('only B has data -> B is served, labelled as such', async () => {
    await ingestB({ snap: [15, 1, 50, 1, '8.0'], balls: [['x1', 76, 1, 'B ball']] });
    const score = (await request(app).get(`/matches/${MATCH_ID}/score`)).body;
    assert.equal(score.source, 'provider-b');
    assert.equal(score.runs, 50);
    const com = (await request(app).get(`/matches/${MATCH_ID}/commentary`)).body;
    assert.equal(com.source, 'provider-b');
    assert.deepEqual(com.items.map((i) => i.ballId), ['x1']);
  });

  it('both have data -> A wins, even when B has bigger numbers (no cross-provider comparison)', async () => {
    await ingestB({ snap: [999, 1, 200, 5, '30.0'], balls: [['x1', 500, 1, 'B ball']] });
    await push(aEvent('d1', { snap: [1, 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 'A ball'] }));
    const score = (await request(app).get(`/matches/${MATCH_ID}/score`)).body;
    assert.equal(score.source, 'provider-a');
    assert.equal(score.runs, 4);
    const com = (await request(app).get(`/matches/${MATCH_ID}/commentary`)).body;
    assert.equal(com.source, 'provider-a');
    assert.deepEqual(com.items.map((i) => i.ballId), ['b1'], 'lists are never merged');
  });

  it('score and commentary are selected independently', async () => {
    await ingestB({ snap: [15, 1, 50, 1, '8.0'] }); // B: score only
    await push(aEvent('d1', { ball: ['b1', 1, 1, 'A ball'] })); // A: commentary only
    assert.equal((await request(app).get(`/matches/${MATCH_ID}/score`)).body.source, 'provider-b');
    assert.equal((await request(app).get(`/matches/${MATCH_ID}/commentary`)).body.source, 'provider-a');
  });

  it('PRIMARY_PROVIDER=provider-b flips the rule without touching data', async () => {
    await ingestB({ snap: [15, 1, 50, 1, '8.0'] });
    await push(aEvent('d1', { snap: [1, 1, 4, 0, '0.4'] }));
    const appB = buildApp({ pool, primaryProvider: 'provider-b', log: silentLog });
    assert.equal((await request(appB).get(`/matches/${MATCH_ID}/score`)).body.source, 'provider-b');
    assert.equal((await request(app).get(`/matches/${MATCH_ID}/score`)).body.source, 'provider-a');
  });
});

describe('caching headers', () => {
  it('no-cache + ETag; unchanged score revalidates to 304; a change gives 200', async () => {
    await push(aEvent('d1', { snap: [1, 1, 4, 0, '0.4'] }));
    const first = await request(app).get(`/matches/${MATCH_ID}/score`).expect(200);
    assert.equal(first.headers['cache-control'], 'no-cache');
    const etag = first.headers.etag;
    assert.ok(etag);

    await request(app).get(`/matches/${MATCH_ID}/score`).set('If-None-Match', etag).expect(304);

    await push(aEvent('d2', { snap: [2, 1, 5, 0, '0.5'] }));
    const changed = await request(app).get(`/matches/${MATCH_ID}/score`).set('If-None-Match', etag).expect(200);
    assert.equal(changed.body.runs, 5);
  });
});

describe('GET /health', () => {
  it('ok when DB is up and nothing is failing', async () => {
    const res = await request(app).get('/health').expect(200);
    assert.deepEqual(res.body, { status: 'ok', db: 'up', polling: [] });
  });

  it('degraded (still 200) when a polled resource is failing', async () => {
    await pool.query(
      `INSERT INTO provider_poll_status (provider, match_id, resource, last_error_at, last_error, consecutive_failures)
       VALUES ('provider-b', $1, 'score', now(), 'HTTP 503', 3)`,
      [MATCH_ID],
    );
    const res = await request(app).get('/health').expect(200);
    assert.equal(res.body.status, 'degraded');
    assert.equal(res.body.polling[0].consecutiveFailures, 3);
  });
});
