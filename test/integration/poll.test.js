// Provider B poll path: mock B (real HTTP) -> poller -> ingest -> client API.
// Deterministic: the test sets the mock's frame explicitly and calls
// poller.pollOnce() itself; no timers decide what is observed.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildApp } from '../../src/app.js';
import { closePool } from '../../src/db/pool.js';
import { createPoller } from '../../src/ingest/poller.js';
import { createTestPool, resetData, silentLog } from '../helpers/testDb.js';
import { MATCH_ID } from '../helpers/fixtures.js';
import { createProviderB } from '../../mocks/provider-b/server.js';
import { EXPECTED_FINAL } from '../../mocks/provider-b/timeline.js';

// Frame indexes in mocks/provider-b/timeline.js
const F = { INITIAL: 0, UNCHANGED: 1, NEWER_SCORE: 2, NEW_BALL: 3, STALE: 4, ERROR: 5, RECOVERED: 6, CORRECTION: 7 };

let pool;
let app;
let mockB;
let mockServer;
let poller;

before(async () => {
  pool = await createTestPool();
  app = buildApp({ pool, log: silentLog });
  mockB = createProviderB();
  await new Promise((resolve) => {
    mockServer = mockB.app.listen(0, resolve);
  });
  poller = createPoller({
    pool,
    baseUrl: `http://127.0.0.1:${mockServer.address().port}`,
    intervalMs: 1000,
    timeoutMs: 500,
    log: silentLog,
  });
});
after(async () => {
  await new Promise((resolve) => mockServer.close(resolve));
  await closePool(pool);
});
beforeEach(async () => {
  await resetData(pool);
  mockB.control.reset();
});

/** Put the mock on `frame` and run one polling pass. */
async function pollAt(frame) {
  mockB.control.goTo(frame);
  return poller.pollOnce();
}
const score = async () => (await request(app).get(`/matches/${MATCH_ID}/score`).expect(200)).body;
const commentary = async () => (await request(app).get(`/matches/${MATCH_ID}/commentary`).expect(200)).body;
const count = async (sql) => (await pool.query(sql)).rows[0].n;

describe('poll ingestion', () => {
  it('first poll stores score and commentary from provider-b', async () => {
    const results = await pollAt(F.INITIAL);
    assert.ok(results.every((r) => r.ok));
    const s = await score();
    assert.deepEqual([s.source, s.runs, s.wickets, s.overs], ['provider-b', 50, 1, '8.0']);
    assert.equal(s.sourceTime, '2026-10-22T14:02:05.000Z', 'asOf is kept as sourceTime');
    const c = await commentary();
    assert.deepEqual(c.items.map((i) => i.ballId), ['inn1-7.4', 'inn1-7.5', 'inn1-7.6']);
  });

  it('[REQ 5] repeated identical polls change nothing and never duplicate a ball', async () => {
    await pollAt(F.INITIAL);
    const before = await pool.query('SELECT ball_id, revision, applied_at FROM commentary ORDER BY ball_id');
    const snapBefore = await pool.query('SELECT sequence, revision, applied_at FROM provider_snapshots');
    const rawBefore = await count('SELECT count(*)::int AS n FROM raw_events');

    for (let i = 0; i < 5; i++) await pollAt(F.INITIAL);
    await pollAt(F.UNCHANGED); // byte-identical frame

    assert.equal(await count('SELECT count(*)::int AS n FROM commentary'), 3, 'still one row per ball');
    assert.deepEqual((await pool.query('SELECT ball_id, revision, applied_at FROM commentary ORDER BY ball_id')).rows, before.rows,
      'rows not even rewritten (applied_at unchanged)');
    assert.deepEqual((await pool.query('SELECT sequence, revision, applied_at FROM provider_snapshots')).rows, snapBefore.rows);
    assert.equal(await count('SELECT count(*)::int AS n FROM raw_events'), rawBefore, 'unchanged polls are not archived');
  });

  it('newer score is applied', async () => {
    await pollAt(F.INITIAL);
    await pollAt(F.NEWER_SCORE);
    const s = await score();
    assert.deepEqual([s.runs, s.overs], [54, '8.1']);
  });

  it('new commentary item is inserted in sequence order; correction replaces text', async () => {
    await pollAt(F.INITIAL);
    await pollAt(F.NEW_BALL);
    const c = await commentary();
    assert.deepEqual(c.items.map((i) => i.ballId), ['inn1-7.4', 'inn1-7.5', 'inn1-7.6', 'inn1-8.1']);
    const corrected = c.items.find((i) => i.ballId === 'inn1-7.5');
    assert.equal(corrected.revision, 2);
    assert.match(corrected.text, /tough chance/);
  });

  it('[REQ 6] stale poll: older tuple with a NEWER asOf loses; older ball revision loses', async () => {
    await pollAt(F.NEW_BALL); // (16,1) 54/1, inn1-7.5 rev 2
    const results = await pollAt(F.STALE); // (14,1) 46/1 asOf 14:09:59, inn1-7.5 rev 1
    assert.equal(results.find((r) => r.resource === 'score').result.snapshot, 'stale');

    const s = await score();
    assert.deepEqual([s.runs, s.overs], [54, '8.1']);
    assert.equal(s.sourceTime, '2026-10-22T14:02:45.000Z', 'the newer-looking timestamp did not win');
    const c = await commentary();
    assert.equal(c.items.find((i) => i.ballId === 'inn1-7.5').revision, 2);
    assert.equal(c.items.length, 4, 'a ball missing from a stale list is not deleted');
  });
});

describe('[REQ 7] provider errors', () => {
  it('503 leaves the last good state served and is visible in /health', async () => {
    await pollAt(F.NEW_BALL);
    const goodScore = await score();
    const goodCommentary = await commentary();

    const results = await pollAt(F.ERROR);
    assert.ok(results.every((r) => !r.ok && r.error === 'HTTP 503'));
    await pollAt(F.ERROR); // still failing

    assert.deepEqual(await score(), goodScore);
    assert.deepEqual(await commentary(), goodCommentary);

    const health = (await request(app).get('/health').expect(200)).body;
    assert.equal(health.status, 'degraded');
    for (const p of health.polling) {
      assert.equal(p.consecutiveFailures, 2);
      assert.equal(p.lastError, 'HTTP 503');
    }

    // Recovery: data moves on, failure streak resets.
    await pollAt(F.RECOVERED);
    assert.equal((await score()).overs, '8.2');
    const healed = (await request(app).get('/health').expect(200)).body;
    assert.equal(healed.status, 'ok');
    assert.ok(healed.polling.every((p) => p.consecutiveFailures === 0));
  });

  it('provider unreachable (connection refused) keeps last good state', async () => {
    await pollAt(F.INITIAL);
    const deadPoller = createPoller({
      pool, baseUrl: 'http://127.0.0.1:1', intervalMs: 1000, timeoutMs: 500, log: silentLog,
    });
    const results = await deadPoller.pollOnce();
    assert.ok(results.every((r) => !r.ok && /network error/.test(r.error)));
    assert.equal((await score()).runs, 50);
  });

  it('timeout keeps last good state', async () => {
    await pollAt(F.INITIAL);
    const hangingFetch = (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const slowPoller = createPoller({
      pool, baseUrl: 'http://unused', intervalMs: 1000, timeoutMs: 50, fetchImpl: hangingFetch, log: silentLog,
    });
    const results = await slowPoller.pollOnce();
    assert.ok(results.every((r) => r.error === 'timeout after 50ms'));
    assert.equal((await score()).runs, 50);
  });

  it('malformed or invalid body keeps last good state', async () => {
    await pollAt(F.INITIAL);
    const badFetch = async (url) =>
      String(url).endsWith('/score')
        ? new Response('<html>oops</html>', { status: 200 })
        : Response.json({ provider: 'provider-b', providerMatchId: 'b-match-1001', items: 'nope' });
    const badPoller = createPoller({
      pool, baseUrl: 'http://unused', intervalMs: 1000, timeoutMs: 500, fetchImpl: badFetch, log: silentLog,
    });
    const results = await badPoller.pollOnce();
    assert.equal(results.find((r) => r.resource === 'score').error, 'response is not valid JSON');
    assert.match(results.find((r) => r.resource === 'commentary').error, /Invalid provider-b commentary/);
    assert.equal((await score()).runs, 50);
    assert.equal((await commentary()).items.length, 3);
  });
});

describe('whole timeline', () => {
  it('polling every frame in order ends in the declared client view', async () => {
    for (let f = 0; f < mockB.frames.length; f++) await pollAt(f);
    const s = await score();
    assert.equal(s.status, EXPECTED_FINAL.status);
    assert.deepEqual({ innings: s.innings, runs: s.runs, wickets: s.wickets, overs: s.overs }, EXPECTED_FINAL.score);
    const c = await commentary();
    assert.deepEqual(c.items.map((i) => i.ballId), EXPECTED_FINAL.ballIds);
    for (const [ballId, text] of Object.entries(EXPECTED_FINAL.texts)) {
      assert.equal(c.items.find((i) => i.ballId === ballId).text, text);
    }
  });
});

describe('scheduling', () => {
  it('start() polls immediately, ticks never overlap, stop() waits for the in-flight tick', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let calls = 0;
    const slowFetch = async (url, init) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      calls += 1;
      await new Promise((r) => setTimeout(r, 40)); // slower than the interval
      concurrent -= 1;
      return fetch(url, init);
    };
    const p = createPoller({
      pool, baseUrl: `http://127.0.0.1:${mockServer.address().port}`,
      intervalMs: 10, timeoutMs: 1000, fetchImpl: slowFetch, log: silentLog,
    });
    p.start();
    await new Promise((r) => setTimeout(r, 250));
    await p.stop();
    const callsAtStop = calls;
    await new Promise((r) => setTimeout(r, 100));

    assert.ok(callsAtStop >= 4, `several ticks ran (${callsAtStop} requests)`);
    assert.equal(maxConcurrent, 2, 'only score+commentary of ONE tick in flight at once');
    assert.equal(calls, callsAtStop, 'no request after stop()');
  });
});
