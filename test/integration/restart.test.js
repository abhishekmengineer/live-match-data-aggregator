// Restart against the same database: previously stored score, status and
// commentary must be served by the read API after the process comes back.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { buildApp } from '../../src/app.js';
import { closePool } from '../../src/db/pool.js';
import { createTestPool, resetData, silentLog, testDatabaseUrl } from '../helpers/testDb.js';
import { aEvent, MATCH_ID } from '../helpers/fixtures.js';
import { SCENARIOS } from '../../mocks/provider-a/scenarios.js';
import { runScenario } from '../../mocks/provider-a/pushGenerator.js';
import { createProviderB } from '../../mocks/provider-b/server.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

let adminPool; // used only for reset and direct DB checks
before(async () => {
  adminPool = await createTestPool();
});
after(() => closePool(adminPool));
beforeEach(() => resetData(adminPool));

describe('[REQ 8] restart against the same database', () => {
  it('in-process: a fresh pool + app serve the state written by the previous one', async () => {
    // "Process" 1
    const pool1 = await createTestPool();
    const app1 = buildApp({ pool: pool1, log: silentLog });
    await request(app1).post('/webhooks/provider-a')
      .send(aEvent('d1', { snap: [1, 1, 4, 0, '0.4', 'live'], ball: ['b1', 1, 1, 'four'] })).expect(200);
    await request(app1).post('/webhooks/provider-a')
      .send(aEvent('d2', { snap: [2, 1, 4, 1, '0.5', 'innings_break'], ball: ['b2', 2, 1, 'out'] })).expect(200);
    const before1 = {
      score: (await request(app1).get(`/matches/${MATCH_ID}/score`)).body,
      commentary: (await request(app1).get(`/matches/${MATCH_ID}/commentary`)).body,
    };
    await closePool(pool1); // all connections gone: nothing can survive in memory

    // "Process" 2
    const pool2 = await createTestPool();
    const app2 = buildApp({ pool: pool2, log: silentLog });
    try {
      const score = (await request(app2).get(`/matches/${MATCH_ID}/score`).expect(200)).body;
      const commentary = (await request(app2).get(`/matches/${MATCH_ID}/commentary`).expect(200)).body;
      assert.deepEqual(score, before1.score);
      assert.deepEqual(commentary, before1.commentary);
      assert.equal(score.status, 'innings_break');
      assert.deepEqual(commentary.items.map((i) => i.ballId), ['b1', 'b2']);

      // Idempotency state survived too: a retry after the restart is a duplicate.
      const retry = await request(app2).post('/webhooks/provider-a')
        .send(aEvent('d2', { snap: [2, 1, 4, 1, '0.5', 'innings_break'], ball: ['b2', 2, 1, 'out'] })).expect(200);
      assert.equal(retry.body.status, 'duplicate');
    } finally {
      await closePool(pool2);
    }
  });

  describe('real process, killed with SIGKILL', () => {
    let mockB;
    let mockServer;
    before(async () => {
      mockB = createProviderB();
      await new Promise((resolve) => {
        mockServer = mockB.app.listen(0, resolve);
      });
    });
    after(() => new Promise((resolve) => mockServer.close(resolve)));

    it('state from both providers survives a crash; the scenario resumes correctly', async () => {
      const port = await freePort();
      const env = {
        DATABASE_URL: testDatabaseUrl(),
        PORT: String(port),
        PRIMARY_PROVIDER: 'provider-a',
        PROVIDER_B_BASE_URL: `http://127.0.0.1:${mockServer.address().port}`,
        POLL_INTERVAL_MS: '200',
        POLL_TIMEOUT_MS: '150',
      };
      const base = `http://127.0.0.1:${port}`;
      const scenario = SCENARIOS['worked-example'];
      const firstHalf = { ...scenario, steps: scenario.steps.slice(0, 3) };
      const secondHalf = { ...scenario, steps: scenario.steps.slice(2) }; // re-sends step 3

      // --- run 1: push half the scenario, let the poller store provider-b data
      mockB.control.goTo(3); // B: (16,1) 54/1, four balls
      let proc = await startAggregator(env, base);
      await runScenario({ url: `${base}/webhooks/provider-a`, scenario: firstHalf, log() {} });
      await waitFor(async () => (await countRows("SELECT count(*)::int AS n FROM commentary WHERE provider='provider-b'")) === 4);
      const scoreBeforeCrash = await getJson(`${base}/matches/${MATCH_ID}/score`);
      const commentaryBeforeCrash = await getJson(`${base}/matches/${MATCH_ID}/commentary`);

      await kill(proc, 'SIGKILL'); // no graceful shutdown, no chance to flush anything

      // Provider B is now down: whatever B data is served after restart must come from the DB.
      mockB.control.goTo(5); // 503

      // --- run 2: same DB, new process
      proc = await startAggregator(env, base);
      try {
        assert.deepEqual(await getJson(`${base}/matches/${MATCH_ID}/score`), scoreBeforeCrash);
        assert.deepEqual(await getJson(`${base}/matches/${MATCH_ID}/commentary`), commentaryBeforeCrash);
        assert.equal(
          await countRows("SELECT count(*)::int AS n FROM provider_snapshots WHERE provider='provider-b' AND runs=54"),
          1,
          'provider-b snapshot survived while B is returning 503',
        );

        // Resume the scenario: step 3 is re-sent (as a provider would after a crash) -> duplicate.
        const results = await runScenario({ url: `${base}/webhooks/provider-a`, scenario: secondHalf, log() {} });
        assert.equal(results[0].body.status, 'duplicate');

        const score = await getJson(`${base}/matches/${MATCH_ID}/score`);
        assert.deepEqual(
          { status: score.status, innings: score.innings, runs: score.runs, wickets: score.wickets, overs: score.overs },
          { status: scenario.expected.status, ...scenario.expected.score },
        );
        const { items } = await getJson(`${base}/matches/${MATCH_ID}/commentary`);
        assert.deepEqual(items.map((i) => i.ballId), scenario.expected.ballIds);

        const health = await waitFor(async () => {
          const h = await getJson(`${base}/health`);
          return h.status === 'degraded' ? h : null;
        });
        assert.ok(health.polling.every((p) => p.lastError === 'HTTP 503'));
      } finally {
        await kill(proc, 'SIGTERM');
      }
    });
  });
});

// --- helpers ---------------------------------------------------------------

async function countRows(sql) {
  return (await adminPool.query(sql)).rows[0].n;
}

async function getJson(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, `GET ${url}`);
  return res.json();
}

/** Ask the OS for a free port. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Poll `fn` until it returns a truthy value (or time out). */
async function waitFor(fn, { timeoutMs = 8000, everyMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`waitFor timed out (last value: ${JSON.stringify(last)})`);
}

/** Spawn `node src/server.js` and wait until /health answers. */
async function startAggregator(env, base) {
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (d) => { output += d; });
  proc.stderr.on('data', (d) => { output += d; });
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  try {
    await Promise.race([
      waitFor(async () => (await fetch(`${base}/health`)).ok),
      exited.then((code) => { throw new Error(`aggregator exited early (${code}):\n${output}`); }),
    ]);
  } catch (err) {
    proc.kill('SIGKILL');
    throw err;
  }
  return proc;
}

function kill(proc, signal) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill(signal);
  });
}
