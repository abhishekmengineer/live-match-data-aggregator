// Domain constants shared by ingest, read API and config.
// Must stay in sync with the CHECK constraints / reference rows in 001_init.sql.

export const PROVIDER_A = 'provider-a'; // push (webhooks)
export const PROVIDER_B = 'provider-b'; // poll (HTTP)
export const PROVIDERS = Object.freeze([PROVIDER_A, PROVIDER_B]);

export const MATCH_STATUSES = Object.freeze([
  'scheduled',
  'live',
  'innings_break',
  'completed',
  'abandoned',
]);
