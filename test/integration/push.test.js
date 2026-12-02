// Provider A push path against a real Postgres (test database).
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildApp } from '../../src/app.js';
import { closePool } from '../../src/db/pool.js';
import { createTestPool, resetData, silentLog } from '../helpers/testDb.js';
import { aEvent, MATCH_ID } from '../helpers/fixtures.js';

let pool;
let app;

before(async () => {
  pool = await createTestPool();
  app = buildApp({ pool, log: silentLog });
});
after(() => closePool(pool));
beforeEach(() => resetData(pool));

const push = (event) => request(app).post('/webhooks/provider-a').send(event);

async function storedScore() {
  const { rows } = await pool.query(
    "SELECT sequence, revision, runs, wickets, overs FROM provider_snapshots WHERE provider='provider-a' AND match_id=$1",
    [MATCH_ID],
  );
  return rows[0] ?? null;
}
async function storedBalls() {
  const { rows } = await pool.query(
    "SELECT ball_id, revision, text FROM commentary WHERE provider='provider-a' AND match_id=$1 ORDER BY sequence, ball_id",
    [MATCH_ID],
  );
  return rows;
}

describe('[REQ 1-4] worked push example (spec table, steps 1-6)', () => {
  it('produces exactly the expected score and commentary after every step', async () => {
    const d1 = aEvent('d1', { snap: [1, 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 'four'] });
    const d2 = aEvent('d2', { snap: [2, 1, 4, 1, '0.5'], ball: ['b2', 2, 1, 'out'] });
    const d4 = aEvent('d4', { snap: [4, 1, 10, 1, '1.1'], ball: ['b4', 4, 1, 'b4 text'] });
    const d3 = aEvent('d3', { snap: [3, 1, 8, 1, '1.0'], ball: ['b3', 3, 1, 'b3 text'] });
    const d5 = aEvent('d5', { snap: [4, 1, 10, 1, '1.1'], ball: ['b2', 2, 2, 'out, review stays out'] });

    // Step 1
    let res = await push(d1);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'processed');
    assert.deepEqual(await storedScore(), { sequence: 1, revision: 1, runs: 4, wickets: 0, overs: '0.4' });
    assert.deepEqual((await storedBalls()).map((b) => b.ball_id), ['b1']);

    // Step 2
    await push(d2);
    assert.equal((await storedScore()).wickets, 1);
    assert.deepEqual((await storedBalls()).map((b) => b.ball_id), ['b1', 'b2']);

    // Step 3: d2 again -> duplicate, state unchanged
    const before3 = { score: await storedScore(), balls: await storedBalls() };
    res = await push(d2);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'duplicate');
    assert.deepEqual({ score: await storedScore(), balls: await storedBalls() }, before3);

    // Step 4
    await push(d4);
    assert.deepEqual(await storedScore(), { sequence: 4, revision: 1, runs: 10, wickets: 1, overs: '1.1' });
    assert.deepEqual((await storedBalls()).map((b) => b.ball_id), ['b1', 'b2', 'b4']);

    // Step 5: delayed older snapshot (3,1) -> score stays 10/1, late ball b3 stored in order
    res = await push(d3);
    assert.equal(res.body.snapshot, 'stale');
    assert.deepEqual(res.body.commentary, [{ ballId: 'b3', result: 'inserted' }]);
    assert.deepEqual(await storedScore(), { sequence: 4, revision: 1, runs: 10, wickets: 1, overs: '1.1' });
    assert.deepEqual((await storedBalls()).map((b) => b.ball_id), ['b1', 'b2', 'b3', 'b4']);

    // Step 6: repeated (4,1) snapshot ignored; b2 rev 2 replaces text
    res = await push(d5);
    assert.equal(res.body.snapshot, 'stale');
    assert.deepEqual(res.body.commentary, [{ ballId: 'b2', result: 'updated' }]);
    assert.equal((await storedScore()).runs, 10);
    const balls = await storedBalls();
    assert.equal(balls.filter((b) => b.ball_id === 'b2').length, 1, 'one b2 only');
    assert.deepEqual(balls.find((b) => b.ball_id === 'b2'), { ball_id: 'b2', revision: 2, text: 'out, review stays out' });
  });

  it('a genuine score correction (4,2) IS applied', async () => {
    await push(aEvent('d4', { snap: [4, 1, 10, 1, '1.1'] }));
    const res = await push(aEvent('d6', { snap: [4, 2, 11, 1, '1.1'] }));
    assert.equal(res.body.snapshot, 'applied');
    assert.deepEqual(await storedScore(), { sequence: 4, revision: 2, runs: 11, wickets: 1, overs: '1.1' });
  });

  it('equal or lower commentary revision leaves text unchanged', async () => {
    await push(aEvent('d1', { ball: ['b1', 1, 2, 'corrected'] }));
    await push(aEvent('d2', { ball: ['b1', 1, 2, 'same rev, other text'] }));
    await push(aEvent('d3', { ball: ['b1', 1, 1, 'older rev'] }));
    assert.deepEqual(await storedBalls(), [{ ball_id: 'b1', revision: 2, text: 'corrected' }]);
  });
});

describe('[REQ 2] duplicate deliveryId', () => {
  it('returns the original outcome and changes nothing, even with different content', async () => {
    const first = await push(aEvent('d1', { snap: [1, 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 'four'] }));
    const res = await push(aEvent('d1', { snap: [9, 1, 99, 9, '9.9'], ball: ['b1', 1, 5, 'tampered'] }));
    assert.equal(res.body.status, 'duplicate');
    assert.equal('snapshot' in res.body, false, 'no top-level outcome: nothing applied now');
    assert.deepEqual(res.body.originalOutcome, { snapshot: first.body.snapshot, commentary: first.body.commentary });
    assert.ok(res.body.warning, 'payload mismatch is flagged');
    assert.equal((await storedScore()).runs, 4);
    assert.equal((await storedBalls())[0].text, 'four');
  });

  it('archives each accepted delivery once', async () => {
    const e = aEvent('d1', { snap: [1, 1, 4, 0, '0.4'] });
    await push(e);
    await push(e);
    await push(e);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM raw_events WHERE delivery_id='d1'");
    assert.equal(rows[0].n, 1);
  });
});

describe('HTTP acknowledgement contract', () => {
  it('400 with every issue listed for an invalid payload', async () => {
    const res = await push({ provider: 'provider-a', deliveryId: '', providerMatchId: 'a-match-1001', snapshot: { sequence: '1' } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'invalid_payload');
    assert.ok(res.body.error.issues.length > 3);
  });

  it('400 for malformed JSON', async () => {
    const res = await request(app)
      .post('/webhooks/provider-a')
      .set('content-type', 'application/json')
      .send('{"provider": ');
    assert.equal(res.status, 400);
  });

  it('400 for a non-JSON content type', async () => {
    const res = await request(app).post('/webhooks/provider-a').set('content-type', 'text/plain').send('hello');
    assert.equal(res.status, 400);
  });

  it('422 for an unmapped provider match id, and nothing is stored', async () => {
    const res = await push({ ...aEvent('d1', { snap: [1, 1, 4, 0, '0.4'] }), providerMatchId: 'a-match-9999' });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'unknown_provider_match');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM processed_deliveries');
    assert.equal(rows[0].n, 0);
  });

  it('JSON 404 for unknown routes', async () => {
    const res = await request(app).get('/nope');
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'not_found');
  });
});

describe('concurrency', () => {
  it('the same deliveryId sent 10x in parallel is applied exactly once', async () => {
    const e = aEvent('d1', { snap: [1, 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 'four'] });
    const results = await Promise.all(Array.from({ length: 10 }, () => push(e)));
    const statuses = results.map((r) => r.body.status).sort();
    assert.equal(statuses.filter((s) => s === 'processed').length, 1);
    assert.equal(statuses.filter((s) => s === 'duplicate').length, 9);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM raw_events");
    assert.equal(rows[0].n, 1);
  });

  it('parallel snapshots in random order always end at the highest (sequence, revision)', async () => {
    const versions = [];
    for (let seq = 1; seq <= 8; seq++) for (let rev = 1; rev <= 3; rev++) versions.push([seq, rev]);
    // Fisher-Yates with a fixed seed: deterministic shuffle, so the test never flakes.
    let seed = 42;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = versions.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [versions[i], versions[j]] = [versions[j], versions[i]];
    }
    await Promise.all(
      versions.map(([seq, rev], i) => push(aEvent(`c${i}`, { snap: [seq, rev, seq * 10 + rev, 0, `${seq}.${rev}`] }))),
    );
    assert.deepEqual(await storedScore(), { sequence: 8, revision: 3, runs: 83, wickets: 0, overs: '8.3' });
  });

  it('parallel revisions of one ball end at the highest revision', async () => {
    await Promise.all(
      [3, 1, 5, 2, 4].map((rev) => push(aEvent(`r${rev}`, { ball: ['b1', 1, rev, `rev ${rev}`] }))),
    );
    assert.deepEqual(await storedBalls(), [{ ball_id: 'b1', revision: 5, text: 'rev 5' }]);
  });
});

describe('crash before COMMIT', () => {
  it('rolls back everything, including the dedup claim, so the retry is processed', async () => {
    // Pool wrapper whose clients fail on the LAST statement of the transaction
    // (the raw archive insert), once. Simulates the process dying mid-transaction.
    let failNext = true;
    const flakyPool = {
      connect: async () => {
        const client = await pool.connect();
        const realQuery = client.query;
        const realRelease = client.release;
        client.query = function (text, ...rest) {
          if (failNext && typeof text === 'string' && text.includes('INSERT INTO raw_events')) {
            failNext = false;
            return Promise.reject(new Error('simulated crash'));
          }
          return realQuery.call(this, text, ...rest); // forward ALL args (pool.query passes a callback)
        };
        // Un-patch before the connection goes back to the shared pool.
        client.release = function (...args) {
          client.query = realQuery;
          client.release = realRelease;
          return realRelease.apply(this, args);
        };
        return client;
      },
    };
    const flakyApp = buildApp({ pool: flakyPool, log: silentLog });
    const e = aEvent('d1', { snap: [1, 1, 4, 0, '0.4'], ball: ['b1', 1, 1, 'four'] });

    const res1 = await request(flakyApp).post('/webhooks/provider-a').send(e);
    assert.equal(res1.status, 500, 'provider is told to retry');
    assert.equal(await storedScore(), null, 'snapshot rolled back');
    assert.deepEqual(await storedBalls(), [], 'commentary rolled back');

    const res2 = await request(flakyApp).post('/webhooks/provider-a').send(e);
    assert.equal(res2.status, 200);
    assert.equal(res2.body.status, 'processed', 'retry is NOT treated as a duplicate');
    assert.equal((await storedScore()).runs, 4);
  });
});
