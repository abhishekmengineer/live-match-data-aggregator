// End-to-end: Provider A mock -> real HTTP -> aggregator -> client API.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../../src/app.js';
import { closePool } from '../../src/db/pool.js';
import { createTestPool, resetData, silentLog } from '../helpers/testDb.js';
import { MATCH_ID } from '../helpers/fixtures.js';
import { SCENARIOS } from '../../mocks/provider-a/scenarios.js';
import { deliver, runScenario } from '../../mocks/provider-a/pushGenerator.js';

let pool;
let server;
let baseUrl;

before(async () => {
  pool = await createTestPool();
  const app = buildApp({ pool, log: silentLog });
  await new Promise((resolve) => {
    server = app.listen(0, resolve); // port 0 = any free port
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closePool(pool);
});
beforeEach(() => resetData(pool));

const webhookUrl = () => `${baseUrl}/webhooks/provider-a`;
const getJson = async (path) => (await fetch(baseUrl + path)).json();

async function assertClientView(expected) {
  const score = await getJson(`/matches/${MATCH_ID}/score`);
  assert.equal(score.status, expected.status);
  assert.deepEqual(
    { innings: score.innings, runs: score.runs, wickets: score.wickets, overs: score.overs },
    expected.score,
  );
  const { items } = await getJson(`/matches/${MATCH_ID}/commentary`);
  assert.deepEqual(items.map((i) => i.ballId), expected.ballIds);
  for (const [ballId, text] of Object.entries(expected.texts)) {
    assert.equal(items.find((i) => i.ballId === ballId).text, text);
  }
}

describe('[REQ 1-4] every scenario ends in its declared client view', () => {
  for (const scenario of Object.values(SCENARIOS)) {
    it(scenario.name, async () => {
      const results = await runScenario({ url: webhookUrl(), scenario, log() {} });
      assert.ok(results.every((r) => r.ok), 'every step acknowledged with 2xx');
      await assertClientView(scenario.expected);
    });
  }

  it('worked-example: the repeated delivery is acknowledged as a duplicate', async () => {
    const results = await runScenario({ url: webhookUrl(), scenario: SCENARIOS['worked-example'], log() {} });
    assert.deepEqual(
      results.map((r) => r.body.status),
      ['processed', 'processed', 'duplicate', 'processed', 'processed', 'processed'],
    );
    assert.equal(results[4].body.snapshot, 'stale', 'delayed (3,1) loses to (4,1)');
    assert.equal(results[5].body.snapshot, 'stale', 'repeated (4,1) is not strictly newer');
  });

  it('replaying a whole scenario changes nothing (every step is a duplicate)', async () => {
    const scenario = SCENARIOS['full-match'];
    await runScenario({ url: webhookUrl(), scenario, log() {} });
    const replay = await runScenario({ url: webhookUrl(), scenario, log() {} });
    assert.ok(replay.every((r) => r.body.status === 'duplicate'));
    await assertClientView(scenario.expected);
  });

  it('scenarios are deterministic: a fresh module instance builds identical bodies', async () => {
    // A different URL (query string) forces ESM to evaluate the module again,
    // so any Date.now()/Math.random() in it would produce different output.
    const fresh = await import('../../mocks/provider-a/scenarios.js?fresh-instance');
    assert.notEqual(fresh.SCENARIOS, SCENARIOS, 'really a second instance');
    assert.equal(JSON.stringify(fresh.SCENARIOS), JSON.stringify(SCENARIOS));
    for (const s of Object.values(SCENARIOS)) {
      for (const step of s.steps) assert.match(step.event.occurredAt, /^2026-10-22T/);
    }
  });
});

describe('generator retry behaviour', () => {
  const event = SCENARIOS['worked-example'].steps[0].event;

  it('retries a 503 with the SAME body, then succeeds', async () => {
    const sentBodies = [];
    let calls = 0;
    const flakyFetch = async (url, init) => {
      sentBodies.push(init.body);
      calls += 1;
      if (calls <= 2) return new Response('{}', { status: 503 });
      return fetch(url, init);
    };
    const r = await deliver(webhookUrl(), event, { fetchImpl: flakyFetch, log() {}, backoffMs: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.attempts, 3);
    assert.equal(new Set(sentBodies).size, 1, 'every attempt carried the same deliveryId and body');
  });

  it('retries a network error (connection refused)', async () => {
    let calls = 0;
    const brokenThenOk = async (url, init) => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return fetch(url, init);
    };
    const r = await deliver(webhookUrl(), event, { fetchImpl: brokenThenOk, log() {}, backoffMs: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.attempts, 2);
  });

  it('does NOT retry a 4xx', async () => {
    let calls = 0;
    const counting = async (url, init) => {
      calls += 1;
      return fetch(url, init);
    };
    const bad = { ...event, deliveryId: '' };
    const r = await deliver(webhookUrl(), bad, { fetchImpl: counting, log() {}, backoffMs: 1 });
    assert.equal(r.status, 400);
    assert.equal(r.ok, false);
    assert.equal(calls, 1);
  });

  it('gives up after 5 attempts on a persistent 5xx', async () => {
    const always503 = async () => new Response('{}', { status: 503 });
    const r = await deliver(webhookUrl(), event, { fetchImpl: always503, log() {}, backoffMs: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.attempts, 5);
  });

  it('a retry after a lost 200 is answered as a duplicate', async () => {
    // First attempt reaches the aggregator and commits, but the "network" loses the response.
    let calls = 0;
    const loseFirstResponse = async (url, init) => {
      calls += 1;
      const res = await fetch(url, init);
      if (calls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      return res;
    };
    const r = await deliver(webhookUrl(), event, { fetchImpl: loseFirstResponse, log() {}, backoffMs: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.body.status, 'duplicate', 'committed on attempt 1; attempt 2 is a no-op');
    const score = await getJson(`/matches/${MATCH_ID}/score`);
    assert.equal(score.runs, 4);
  });
});
