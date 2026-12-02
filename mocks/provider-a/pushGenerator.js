#!/usr/bin/env node
// Provider A mock — pushes a scripted scenario to the aggregator's webhook.
//
// Usage:
//   node mocks/provider-a/pushGenerator.js [--url URL] [--scenario NAME] [--delay-ms N]
//   node mocks/provider-a/pushGenerator.js --list
//   node mocks/provider-a/pushGenerator.js --scenario full-match --dry-run
//
// URL precedence: --url, then $PROVIDER_A_WEBHOOK_URL, then the local default.
//
// Delivery behaviour (what a well-behaved real provider would do):
//   2xx                        -> delivered; next step
//   4xx                        -> permanent rejection; log it, do NOT retry, continue
//   5xx / timeout / network    -> retry the SAME body (same deliveryId), backoff
//                                 200ms, 400ms, 800ms, 1600ms; give up after 5 attempts
// Backoff has no jitter on purpose: runs must be reproducible. A production
// sender would add jitter to avoid synchronized retry storms.

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { SCENARIOS } from './scenarios.js';

export const DEFAULT_URL = 'http://localhost:3000/webhooks/provider-a';
const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 200;
const REQUEST_TIMEOUT_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * POST one event, retrying transient failures with the same body.
 * @returns {Promise<{ ok: boolean, status: number | null, body: any, attempts: number, error?: string }>}
 */
export async function deliver(url, event, { fetchImpl = fetch, log = console.log, backoffMs = BASE_BACKOFF_MS } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await res.json().catch(() => null);
      if (res.status < 500) {
        return { ok: res.status < 300, status: res.status, body, attempts: attempt };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? 'timeout' : err.cause?.code ?? err.message;
    }
    if (attempt < MAX_ATTEMPTS) {
      const wait = backoffMs * 2 ** (attempt - 1);
      log(`    ! ${event.deliveryId}: ${lastError}, retry ${attempt}/${MAX_ATTEMPTS - 1} in ${wait}ms (same deliveryId)`);
      await sleep(wait);
    }
  }
  return { ok: false, status: null, body: null, attempts: MAX_ATTEMPTS, error: lastError };
}

/** One-line human summary of the aggregator's answer. */
function describe(result) {
  if (!result.status) return `FAILED after ${result.attempts} attempts (${result.error})`;
  const b = result.body ?? {};
  if (result.status >= 400) return `HTTP ${result.status} ${b.error?.code ?? ''}`.trim();
  if (b.status === 'duplicate') return `HTTP ${result.status} duplicate  (already processed; nothing changed)`;
  const balls = (b.commentary ?? []).map((c) => `${c.ballId}:${c.result}`).join(' ') || '-';
  const retried = result.attempts > 1 ? ` (after ${result.attempts} attempts)` : '';
  return `HTTP ${result.status} ${b.status}  snapshot:${b.snapshot}  commentary:${balls}${retried}`;
}

/**
 * Send every step of a scenario, in order, one at a time.
 * Sequential on purpose: the step order IS the scenario.
 */
export async function runScenario({ url, scenario, delayMs = 0, fetchImpl, log = console.log }) {
  const results = [];
  for (const [i, step] of scenario.steps.entries()) {
    const result = await deliver(url, step.event, { fetchImpl, log });
    results.push(result);
    log(`[${String(i + 1).padStart(2)}] ${step.event.deliveryId.padEnd(8)} ${step.label}\n     -> ${describe(result)}`);
    if (delayMs > 0 && i < scenario.steps.length - 1) await sleep(delayMs);
  }
  return results;
}

// --- CLI ---------------------------------------------------------------------
async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      scenario: { type: 'string', default: 'worked-example' },
      'delay-ms': { type: 'string', default: '300' },
      list: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help || values.list) {
    console.log('Scenarios:');
    for (const s of Object.values(SCENARIOS)) console.log(`  ${s.name.padEnd(16)} ${s.description}`);
    if (values.help) {
      console.log('\nOptions: --url URL  --scenario NAME  --delay-ms N  --list  --dry-run');
    }
    return 0;
  }

  const scenario = SCENARIOS[values.scenario];
  if (!scenario) {
    console.error(`Unknown scenario "${values.scenario}". Use --list.`);
    return 2;
  }
  const delayMs = Number(values['delay-ms']);
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    console.error('--delay-ms must be a non-negative integer');
    return 2;
  }

  if (values['dry-run']) {
    for (const step of scenario.steps) console.log(JSON.stringify(step.event));
    return 0;
  }

  const url = values.url ?? process.env.PROVIDER_A_WEBHOOK_URL ?? DEFAULT_URL;
  console.log(`Provider A mock: scenario "${scenario.name}" -> ${url}\n`);
  const results = await runScenario({ url, scenario, delayMs });

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nDone: ${results.length - failed}/${results.length} delivered.`);
  console.log('Expected client view:', JSON.stringify(scenario.expected));
  return failed === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
