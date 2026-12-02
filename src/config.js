// Central configuration: the ONLY module that reads process.env.
// Everything else receives a plain, validated, frozen config object.
//
// Why a function (loadConfig) instead of a module-level constant?
// Tests can build a config from an explicit env object without mutating
// process.env and without import-order surprises.

import { PROVIDERS } from './domain/providers.js';

/**
 * Load `.env` into process.env if the file exists.
 * Uses Node's built-in process.loadEnvFile (Node >= 20.12), so no dotenv dependency.
 * Existing environment variables are NOT overwritten, so a real env var
 * always beats the file.
 */
export function loadEnvFile(path = '.env') {
  try {
    process.loadEnvFile(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err; // a missing .env is fine; a broken one is not
  }
}

function required(env, key) {
  const value = env[key];
  if (value === undefined || value === '') {
    throw new Error(`Missing required config: ${key}`);
  }
  return value;
}

function int(env, key, fallback, { min = 0 } = {}) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new Error(`Config ${key} must be an integer >= ${min}, got "${raw}"`);
  }
  return n;
}

function bool(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Config ${key} must be "true" or "false", got "${raw}"`);
}

function url(env, key, fallback) {
  const raw = env[key] ?? fallback;
  try {
    new URL(raw);
  } catch {
    throw new Error(`Config ${key} is not a valid URL: "${raw}"`);
  }
  return raw;
}

/**
 * Build and validate config. Fails fast at startup: a bad value should crash
 * the process immediately, not surface later as a confusing runtime error.
 */
export function loadConfig(env = process.env) {
  const primaryProvider = env.PRIMARY_PROVIDER || 'provider-a';
  if (!PROVIDERS.includes(primaryProvider)) {
    throw new Error(
      `PRIMARY_PROVIDER must be one of ${PROVIDERS.join(', ')}, got "${primaryProvider}"`,
    );
  }

  const pollIntervalMs = int(env, 'POLL_INTERVAL_MS', 2000, { min: 100 });
  const pollTimeoutMs = int(env, 'POLL_TIMEOUT_MS', 1500, { min: 50 });
  if (pollTimeoutMs >= pollIntervalMs) {
    // The poller waits for one poll to finish before scheduling the next, so
    // overlap is impossible anyway; this just keeps the cadence predictable.
    throw new Error('POLL_TIMEOUT_MS must be lower than POLL_INTERVAL_MS');
  }

  return Object.freeze({
    port: int(env, 'PORT', 3000, { min: 0 }), // 0 = random free port (used by tests)
    databaseUrl: url(env, 'DATABASE_URL', required(env, 'DATABASE_URL')),
    pgPoolMax: int(env, 'PG_POOL_MAX', 10, { min: 1 }),
    primaryProvider,
    poll: Object.freeze({
      enabled: bool(env, 'POLL_ENABLED', true),
      providerBBaseUrl: url(env, 'PROVIDER_B_BASE_URL', 'http://localhost:4000'),
      intervalMs: pollIntervalMs,
      timeoutMs: pollTimeoutMs,
    }),
  });
}
