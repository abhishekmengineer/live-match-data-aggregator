# Live Match Data Aggregator

Ingests one live cricket match from two providers and serves a single read API:

- **Provider A (push):** webhook events, which may be retried, duplicated, reordered, delayed or corrected.
- **Provider B (poll):** HTTP endpoints that return the full current score and commentary.

Both providers go through the same ingest path into PostgreSQL. A configured precedence rule picks the provider whose data clients see.

Key design decisions and assumptions are summarized in sections 6 and 7. The full design, trade-offs and limits are in [DESIGN.md](DESIGN.md).

**Stack:** Node.js (≥ 20.12), Express 5, PostgreSQL (`pg`, raw SQL, no ORM), `node:test` and `supertest`. Everything runs with `docker compose up`.

---

## 1. Quick start with Docker (recommended)

You need only **Docker with Compose v2** (`docker compose version`). Node and Postgres run in containers.

```bash
docker compose up -d --build      # Postgres + Provider B mock + aggregator
docker compose ps                 # wait until aggregator shows "healthy" (about 10s)
curl -s localhost:3000/health     # {"status":"ok", ...}
```

| Service | Port | What it is |
|---|---|---|
| `db` | not published | PostgreSQL 16, reachable only inside Compose as `db:5432`, so it never conflicts with a Postgres on your machine. Creates `aggregator` and `aggregator_test` on first start. Data lives in the `pgdata` volume. |
| `provider-b` | 4000 | Provider B mock. The match only advances when you tell it to (manual stepping). |
| `aggregator` | 3000 | The service. Runs migrations and seed data on startup, then polls `provider-b` every 2s. |
| `provider-a` | — | Push generator, run on demand: `docker compose run --rm provider-a` |
| `tests` | — | Test suite, run on demand: `docker compose run --rm tests` |

```bash
docker compose run --rm tests                           # all 107 tests, against aggregator_test
docker compose run --rm tests npm run test:required     # only the tests for the 8 required cases
docker compose logs -f aggregator                       # follow the aggregator's log
docker compose down                                     # stop (data is kept)
docker compose down -v                                  # stop and delete the database volume
```

If port 3000 or 4000 is taken, move it: `AGGREGATOR_HOST_PORT=3001 PROVIDER_B_HOST_PORT=4001 docker compose up -d --build`, and use those ports in the curls. To open a SQL shell: `docker compose exec db psql -U sports aggregator`.

## 2. Local setup without Docker (alternative)

Needs **Node.js 20.12 or newer** and **PostgreSQL** (developed on 17; the compose file uses 16, and nothing version-specific is used).

```bash
npm install
cp .env.example .env
```

Create the role and both databases, either with `npm run db:up` (only the `db` container, published on host port 5432; use `PG_HOST_PORT=5433 npm run db:up` and port 5433 in `.env` if 5432 is taken) or in an existing Postgres:

```bash
sudo -u postgres psql \
  -c "CREATE ROLE sports LOGIN PASSWORD 'sports';" \
  -c "CREATE DATABASE aggregator OWNER sports;" \
  -c "CREATE DATABASE aggregator_test OWNER sports;"
```

The schema is never applied by hand: the aggregator runs migrations and seed data on startup (`npm run migrate` does the same on its own). Then use three terminals in the project root:

| Terminal | Command | What it does |
|---|---|---|
| 1 | `npm run mock:b` | Provider B mock on `:4000` |
| 2 | `npm start` | Aggregator on `:3000`, polling Provider B every 2s |
| 3 | `npm run mock:a` | Pushes the `worked-example` scenario to the webhook |

## 3. Guided demo

The client-facing match id is **`m-1001`**. It maps to `a-match-1001` (Provider A) and `b-match-1001` (Provider B), as defined in [db/seed.sql](db/seed.sql). The commands below are for Docker; the npm equivalents are in the table after them.

```bash
# 1. Only Provider B has data, so the API falls back to it ("source": "provider-b")
curl -s localhost:3000/matches/m-1001/score

# 2. Step Provider B through its timeline: unchanged, newer score, new ball, stale response, 503, recovered, correction
curl -s localhost:4000/control/state
curl -s -X POST localhost:4000/control/next      # repeat; watch the score and /health change
curl -s localhost:3000/health                    # "degraded" while B returns 503; last good data is still served

# 3. Push Provider A. It is the primary provider, so the API switches to it ("source": "provider-a")
docker compose run --rm provider-a
curl -s localhost:3000/matches/m-1001/score        # 10/1 in 1.1
curl -s localhost:3000/matches/m-1001/commentary   # b1, b2 (rev 2), b3, b4, in sequence order

# 4. Replay without a reset: every delivery is reported as a duplicate and nothing changes
docker compose run --rm provider-a

# 5. Restart the aggregator and repeat the curls. The state is unchanged.
docker compose restart aggregator
```

| Step | Docker | npm |
|---|---|---|
| Push Provider A | `docker compose run --rm provider-a [args]` | `npm run mock:a -- [args]` |
| Restart | `docker compose restart aggregator` | Ctrl+C, then `npm start` |
| Clear ingested data | `docker compose exec aggregator node scripts/reset-data.js` | `npm run db:reset` |

Clearing ingested data keeps the schema, the match and the id mappings. After it, also run `curl -s -X POST localhost:4000/control/reset` to rewind Provider B.

## 4. Mocks

### Provider A mock (push generator)

```bash
docker compose run --rm provider-a --list                  # list the scenarios
docker compose run --rm provider-a --scenario full-match   # worked-example (default) | score-correction | full-match
docker compose run --rm provider-a --delay-ms 0            # no pause between events
docker compose run --rm provider-a --dry-run               # print the exact bodies it would send
```

Without Docker the same arguments go after `npm run mock:a --`, for example `npm run mock:a -- --scenario full-match`.

The URL comes from `--url`, then `$PROVIDER_A_WEBHOOK_URL`, then `http://localhost:3000/webhooks/provider-a`.

Every scenario is a fixed, ordered list of events with fixed timestamps. `worked-example` reproduces the spec's table and covers all five required behaviours:

| Step | Event | Behaviour |
|---|---|---|
| 1, 2 | d1, d2 | Ordered delivery |
| 3 | d2 again | Repeated `deliveryId` |
| 4 | d4 (ball b4) | Out of order: a higher commentary sequence arrives before b3 |
| 5 | d3, snapshot (3,1) | Delayed older snapshot after (4,1), plus the late ball b3 |
| 6 | d5, ball b2 rev 2 | Correction of an earlier ball |

The generator retries 5xx responses, timeouts and network errors with the **same** body and `deliveryId`, waiting 200, 400, 800 and 1600ms between attempts. It never retries a 4xx. Run scenarios one at a time on a fresh match (clear ingested data in between; see the table in section 3), because they reuse sequence numbers.

### Provider B mock (polling provider)

In Docker it runs as the `provider-b` service with manual stepping. Without Docker:

```bash
npm run mock:b                                  # manual stepping (deterministic)
npm run mock:b -- --auto-advance-ms 5000        # walks the timeline on a timer, for a hands-off demo
npm run mock:b -- --port 4100
```

| Endpoint | Purpose |
|---|---|
| `GET /provider/matches/:id/score` | Provider API |
| `GET /provider/matches/:id/commentary` | Provider API (full list on every call) |
| `GET /control/state` | Current frame, its label, and request counts |
| `POST /control/next` | Advance one frame. Stays on the last frame. |
| `POST /control/frame/:n` | Jump to frame `n` |
| `POST /control/reset` | Back to frame 0 |

The timeline frames are defined in [mocks/provider-b/timeline.js](mocks/provider-b/timeline.js):

| Frame | Behaviour |
|---|---|
| 0 | Initial: (15,1) 50/1, three balls |
| 1 | Unchanged response |
| 2 | Newer score |
| 3 | New commentary item, plus a correction |
| 4 | Stale response: older tuple with a newer `asOf` |
| 5 | HTTP 503 on both endpoints |
| 6 | Recovered |
| 7 | Score correction (17,2) |

## 5. API

The routes follow the suggested design. Responses are JSON. Errors have the shape `{ "error": { "code", "message", "issues?" } }`.

### Client API

| Method and path | Response |
|---|---|
| `GET /matches` | `{ matches: [{ id, name, startTime, status, score \| null, source }] }` |
| `GET /matches/:id` | `{ id, name, startTime, status, score \| null, source, sourceTime, updatedAt }` |
| `GET /matches/:id/score` | `{ matchId, status, innings, runs, wickets, overs, source, sourceTime, updatedAt }` |
| `GET /matches/:id/commentary` | `{ matchId, source, items: [{ ballId, sequence, revision, innings, over, ball, text, occurredAt, updatedAt }] }` |
| `GET /health` | `{ status: ok \| degraded \| down, db, polling: [...] }` (operational; see DESIGN.md) |

- `source` is the provider the data came from.
- `sourceTime` is the provider's own timestamp (`occurredAt` or `asOf`), for display only.
- `updatedAt` is when the aggregator applied the data.
- Before any data arrives, a match is `scheduled` with `score: null`, and its commentary is `[]`.
- An unknown match id returns **404**.
- Match responses send `Cache-Control: no-cache` plus an ETag, so a client can revalidate an unchanged score cheaply and get a 304.

```bash
curl -s localhost:3000/matches
curl -s localhost:3000/matches/m-1001
curl -s localhost:3000/matches/m-1001/score
curl -s localhost:3000/matches/m-1001/commentary
curl -s localhost:3000/health
curl -si localhost:3000/matches/nope               # 404
```

Example `GET /matches/m-1001/score`:

```json
{"matchId":"m-1001","status":"live","innings":1,"runs":10,"wickets":1,"overs":"1.1",
 "source":"provider-a","sourceTime":"2026-10-22T14:01:30.000Z","updatedAt":"2026-11-30T07:00:00.000Z"}
```

### Webhook (Provider A → aggregator)

`POST /webhooks/provider-a` with `Content-Type: application/json` and the Provider A event body.

```bash
curl -s -H 'content-type: application/json' localhost:3000/webhooks/provider-a -d '{
  "provider":"provider-a","deliveryId":"d-1042","occurredAt":"2026-10-22T14:03:11.000Z",
  "providerMatchId":"a-match-1001",
  "snapshot":{"sequence":42,"revision":1,"status":"live","innings":1,"runs":98,"wickets":2,"overs":"12.4"},
  "commentary":{"ballId":"inn1-12.4","sequence":42,"revision":1,"innings":1,"over":12,"ball":4,
                "text":"Full and straight, driven to long-on for four."}}'
```

**What the response means:**

| Response | Meaning | What the provider should do |
|---|---|---|
| `200 {"status":"processed", snapshot, commentary}` | The event's effects are **committed** to the database. The body reports what was applied or ignored as stale. | Stop |
| `200 {"status":"duplicate", originalOutcome}` | This `deliveryId` was committed earlier, and nothing changed now. | Stop |
| `400 invalid_payload` | The body is invalid; `issues` lists every problem. | Don't resend the same body |
| `422 unknown_provider_match` | `providerMatchId` isn't mapped to a match. | Don't resend until it's mapped |
| `5xx`, timeout, or connection error | Outcome unknown | **Retry with the same `deliveryId`** |

The aggregator replies only after `COMMIT`.

- **If the process crashes before the commit:** nothing is stored. The provider's retry is processed normally.
- **If it crashes after the commit, before the reply is sent:** the provider's retry is answered `duplicate`, and nothing is applied twice.

## 6. Key design decisions

Each decision is explained in more depth, with its trade-offs, in [DESIGN.md](DESIGN.md).

1. **PostgreSQL as the only store.** Every rule is "write only if newer", "process once", or "write these together". Each is one atomic `INSERT … ON CONFLICT … DO UPDATE … WHERE` statement inside a transaction. Raw payloads are kept in a `JSONB` column, so no second database is needed.
2. **One ingest path for both providers.** Webhooks and polls are normalized into one internal model and passed to the same `ingest()` function, one transaction per message. The rules exist in one place.
3. **Version rules are enforced by the database.** A snapshot is applied only if `(sequence, revision)` is strictly newer than the stored one; Postgres compares the pair lexicographically in the upsert's `WHERE`. A commentary row is replaced only by a higher revision of the same `ballId`. Timestamps never decide what wins.
4. **Idempotency through a delivery ledger.** The first statement of a webhook's transaction claims its `deliveryId`. A duplicate changes nothing and gets the original outcome back. The claim commits with the effects, so a crash keeps both or loses both.
5. **Acknowledge only after `COMMIT`.** A `200` means the data is durable. A `5xx` means "retry with the same `deliveryId`", which is safe because of decision 4.
6. **Concurrency without application locks.** No decision reads a value into JavaScript and writes based on it. Postgres row locks and the re-checked `WHERE` make concurrent updates safe. Commentary is upserted in `ballId` order, so batches can't deadlock.
7. **Data stored per provider, precedence applied when reading.** Provider A is primary and Provider B the fallback (`PRIMARY_PROVIDER`), chosen separately for score and commentary. Sequences are never compared across providers and fields are never mixed. Every response names its `source`.
8. **Polling that degrades safely.** The next poll starts only after the previous one finishes, so polls never overlap. Each request has a timeout. A failure keeps the last good data, is recorded, and shows as `degraded` in `/health`.
9. **Revalidation instead of a server cache.** Reads are indexed lookups. Responses send `Cache-Control: no-cache` with an ETag, so clients get a cheap 304 but never a stale live score.

## 7. Assumptions

1. Before any snapshot arrives, a match is reported as `scheduled` with `score: null`.
2. A higher commentary revision replaces every field of that ball, not only its text.
3. A ball missing from a later poll response is not deleted, because it can't be told apart from a stale response.
4. `occurredAt` and `asOf` are optional and only for display. Types are strict: `"42"` is not `42`. Unknown fields are ignored.
5. An event for an unmapped provider match gets a 422 and is not stored.
6. A `deliveryId` is unique per provider. Reusing one with different content still counts as a duplicate, and is logged.
7. Provider A delivers at least once and retries 5xx responses with the same `deliveryId`. Delivery order is not relied on.
8. Delivery records and raw payloads are kept indefinitely. Retention is a production concern.
9. Polling uses a fixed interval with no backoff, which is enough for one match.
10. One aggregator process runs the poller. Correctness does not depend on this, but two pollers would do duplicate work.
11. Mock scenarios are not meant to be combined on one match. Clear the data between them.

## 8. Configuration

All settings come from environment variables, or from `.env` when running without Docker. Real environment variables override `.env`. In Docker they are set in [docker-compose.yml](docker-compose.yml).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Aggregator HTTP port |
| `DATABASE_URL` | required | App database |
| `TEST_DATABASE_URL` | required for tests | Separate database. Tests truncate its tables and refuse to run if it equals `DATABASE_URL`. |
| `PG_POOL_MAX` | `10` | Maximum number of database connections |
| `PRIMARY_PROVIDER` | `provider-a` | Precedence: `provider-a` or `provider-b` |
| `PROVIDER_B_BASE_URL` | `http://localhost:4000` | Polling target |
| `POLL_INTERVAL_MS` | `2000` | Delay between the end of one poll and the start of the next |
| `POLL_TIMEOUT_MS` | `1500` | Timeout for each request. Must be below the interval. |
| `POLL_ENABLED` | `true` | `false` runs the aggregator without the poller |

## 9. Tests

The tests use the separate `aggregator_test` database, which both setups create. Nothing else needs to be running: the tests start their own mock servers on free ports.

```bash
docker compose run --rm tests                          # Docker: everything
docker compose run --rm tests npm run test:required    # Docker: only the [REQ n] tests

npm test                  # everything: 54 unit + 53 integration
npm run test:unit         # pure logic, no database
npm run test:integration  # against Postgres
npm run test:required     # only the tests tagged [REQ n] below
```

| # | Required case | Where |
|---|---|---|
| 1 | Ordered ingestion | `test/integration/push.test.js` (worked example, steps 1, 2 and 4), `providerA.e2e.test.js` |
| 2 | Duplicate push delivery | `push.test.js` (step 3, `[REQ 2] duplicate deliveryId`, 10 parallel copies applied once) |
| 3 | Older snapshot after a newer one, late ball still in order | `push.test.js` (step 5), `api.test.js` (through the client API) |
| 4 | Commentary correction | `push.test.js` (step 6), `api.test.js` |
| 5 | Repeated identical polls | `poll.test.js` |
| 6 | Stale poll | `poll.test.js` (older tuple with a newer `asOf`) |
| 7 | Provider error keeps the last good state | `poll.test.js` (503, connection refused, timeout, malformed body) |
| 8 | Restart against the same database | `restart.test.js` (in-process, and a real child process killed with `SIGKILL`) |

Also covered: concurrent snapshot and revision races, a simulated crash before commit, lost acknowledgements, precedence and fallback, ETag and 304 behaviour, poller scheduling, and every scenario of both mocks end to end.

## 10. Project layout

```
src/
  server.js, app.js, config.js    entry point, Express app factory, validated config
  db/                             pool, transaction helper, migration runner
  domain/                         pure logic: version rules, payload normalization, precedence
  repositories/                   all SQL
  services/                       ingestService (the one write path), matchQueryService (reads)
  ingest/                         Provider A webhook route, Provider B poller
  api/                            client routes, /health
db/migrations/, db/seed.sql       schema; default match and provider id mappings
mocks/provider-a/                 push generator and scenarios
mocks/provider-b/                 polling mock server and timeline
test/unit/, test/integration/     tests (see section 9)
Dockerfile, docker-compose*.yml   one image (targets: app, test); full stack in Compose; db-port override
```
