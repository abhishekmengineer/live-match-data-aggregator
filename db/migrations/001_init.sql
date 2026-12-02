-- 001_init.sql — core schema for the match aggregator.
--
-- Design rules this schema encodes:
--   * Provider data is stored PER PROVIDER, never merged on write. The client
--     view is picked at read time by a precedence rule. That way, provider
--     sequences are never compared across providers.
--   * Every "apply only if newer" / "process once" rule is backed by a primary
--     key, so Postgres (not application code) decides races.
--   * Correctness-relevant columns are NOT NULL with CHECKs: bad data is
--     rejected at the boundary, not discovered at read time.
--   * Cricket facts are stored as the provider stated them. No derived values
--     (no runs computed from commentary, overs kept as an opaque string).

-- ---------------------------------------------------------------------------
-- providers: the closed list of upstream providers we integrate with.
-- A lookup table + FK, rather than a Postgres ENUM, so adding a provider is an
-- INSERT, not an ALTER TYPE.
-- ---------------------------------------------------------------------------
CREATE TABLE providers (
  id    TEXT PRIMARY KEY,
  kind  TEXT NOT NULL CHECK (kind IN ('push', 'poll'))
);

-- Reference rows the code depends on, so they live with the schema
-- (not in seed data, which is about matches).
INSERT INTO providers (id, kind) VALUES
  ('provider-a', 'push'),
  ('provider-b', 'poll');

-- ---------------------------------------------------------------------------
-- matches: the ids CLIENTS see. Our own id space, independent of providers.
-- Status/score are NOT stored here: they come from provider snapshots and are
-- chosen at read time (precedence). Storing a copy here would be a second
-- source of truth that can drift.
-- ---------------------------------------------------------------------------
CREATE TABLE matches (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  start_time  TIMESTAMPTZ,                       -- informational, optional
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- provider_matches: provider match id -> client match id.
-- PK answers the ingest question "which match is a-match-1001?" in one lookup.
-- UNIQUE (provider, match_id): a provider maps to a client match at most once,
-- otherwise "the provider A snapshot for match X" would be ambiguous.
-- ---------------------------------------------------------------------------
CREATE TABLE provider_matches (
  provider           TEXT NOT NULL REFERENCES providers (id),
  provider_match_id  TEXT NOT NULL,
  match_id           TEXT NOT NULL REFERENCES matches (id),
  PRIMARY KEY (provider, provider_match_id),
  UNIQUE (provider, match_id)
);

-- ---------------------------------------------------------------------------
-- provider_snapshots: the LATEST applied scoreboard per (provider, match).
-- One row, overwritten in place only when (sequence, revision) is strictly
-- newer — the upsert's WHERE clause does that comparison using a row
-- comparison, which Postgres evaluates lexicographically:
--   (stored.sequence, stored.revision) < (incoming.sequence, incoming.revision)
-- History is not kept here; raw_events holds every accepted payload.
-- ---------------------------------------------------------------------------
CREATE TABLE provider_snapshots (
  provider     TEXT        NOT NULL REFERENCES providers (id),
  match_id     TEXT        NOT NULL REFERENCES matches (id),
  sequence     BIGINT      NOT NULL CHECK (sequence >= 0),
  revision     BIGINT      NOT NULL CHECK (revision >= 1),
  status       TEXT        NOT NULL
               CHECK (status IN ('scheduled', 'live', 'innings_break', 'completed', 'abandoned')),
  innings      INTEGER     NOT NULL CHECK (innings >= 1),
  runs         INTEGER     NOT NULL CHECK (runs >= 0),
  wickets      INTEGER     NOT NULL CHECK (wickets >= 0),
  overs        TEXT        NOT NULL,            -- opaque provider string, e.g. '12.4'
  source_time  TIMESTAMPTZ,                     -- A: occurredAt, B: asOf. Informational only; never decides ordering.
  applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(), -- when WE applied this version (staleness / lag)
  PRIMARY KEY (provider, match_id)
);

-- ---------------------------------------------------------------------------
-- commentary: one row per logical ball per provider.
-- PK (provider, match_id, ball_id) => a ball can never be stored twice, no
-- matter how often it is polled or redelivered. A higher revision replaces
-- the row; equal/lower is ignored (enforced in the upsert WHERE).
-- ---------------------------------------------------------------------------
CREATE TABLE commentary (
  provider           TEXT        NOT NULL REFERENCES providers (id),
  match_id           TEXT        NOT NULL REFERENCES matches (id),
  ball_id            TEXT        NOT NULL,
  sequence           BIGINT      NOT NULL CHECK (sequence >= 0),  -- display order
  revision           BIGINT      NOT NULL CHECK (revision >= 1),
  innings            INTEGER     NOT NULL CHECK (innings >= 1),   -- descriptive only
  over_number        INTEGER     NOT NULL CHECK (over_number >= 0), -- "over" is a reserved word in SQL
  ball_number        INTEGER     NOT NULL CHECK (ball_number >= 0), -- not validated against overs
  text               TEXT        NOT NULL,
  source_time        TIMESTAMPTZ,                -- provider occurredAt, informational
  first_received_at  TIMESTAMPTZ NOT NULL DEFAULT now(), -- when the ball first arrived (rev 1 or later)
  applied_at         TIMESTAMPTZ NOT NULL DEFAULT now(), -- when the current revision was applied
  PRIMARY KEY (provider, match_id, ball_id)
);

-- Serves GET /matches/:id/commentary as an index scan in display order.
-- ball_id is the tie-breaker so ordering is deterministic even if a provider
-- ever sends two balls with the same sequence.
CREATE INDEX commentary_display_order_idx
  ON commentary (provider, match_id, sequence, ball_id);

-- ---------------------------------------------------------------------------
-- processed_deliveries: push idempotency ledger.
-- Inserted in the SAME transaction as the state changes of that delivery:
--   INSERT ... ON CONFLICT DO NOTHING -> 0 rows means "already processed".
-- Commit => both the effects and the ledger row exist; crash => neither does,
-- so a provider retry is processed normally.
-- payload_hash detects a provider reusing a deliveryId for DIFFERENT content
-- (a provider bug). We still treat it as a duplicate per the contract, but log it.
-- ---------------------------------------------------------------------------
CREATE TABLE processed_deliveries (
  provider      TEXT        NOT NULL REFERENCES providers (id),
  delivery_id   TEXT        NOT NULL,
  match_id      TEXT        NOT NULL REFERENCES matches (id),
  payload_hash  TEXT        NOT NULL,           -- sha256 of the canonical payload
  outcome       JSONB       NOT NULL,           -- what was applied, e.g. {"snapshot":"applied","commentary":"stale"}
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, delivery_id)
);

-- ---------------------------------------------------------------------------
-- raw_events: append-only archive of accepted provider payloads (JSONB).
-- For debugging, audit and replay. Not read by the client API.
-- (This is the "schemaless document" need, covered without a second database.)
-- ---------------------------------------------------------------------------
CREATE TABLE raw_events (
  id           BIGSERIAL   PRIMARY KEY,
  provider     TEXT        NOT NULL REFERENCES providers (id),
  match_id     TEXT        REFERENCES matches (id),
  source       TEXT        NOT NULL CHECK (source IN ('webhook', 'poll_score', 'poll_commentary')),
  delivery_id  TEXT,                            -- webhooks only
  payload      JSONB       NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX raw_events_match_time_idx ON raw_events (match_id, received_at);

-- ---------------------------------------------------------------------------
-- provider_poll_status: health of each polled resource.
-- Lets the API say "provider B has been failing since T, serving last good
-- data" and backs GET /health. Errors never touch snapshot/commentary rows,
-- which is why the last good state survives a provider outage.
-- ---------------------------------------------------------------------------
CREATE TABLE provider_poll_status (
  provider              TEXT        NOT NULL REFERENCES providers (id),
  match_id              TEXT        NOT NULL REFERENCES matches (id),
  resource              TEXT        NOT NULL CHECK (resource IN ('score', 'commentary')),
  last_attempt_at       TIMESTAMPTZ,
  last_success_at       TIMESTAMPTZ,
  last_error_at         TIMESTAMPTZ,
  last_error            TEXT,
  consecutive_failures  INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, match_id, resource)
);
