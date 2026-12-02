# Design

One Node.js process (Express 5) and one PostgreSQL database. Provider A pushes webhooks; Provider B is polled. Both are normalized into one internal model, stored **per provider**, and turned into a single client view at read time.

```
Provider A ──POST /webhooks/provider-a──┐
                                        ├─ normalize ─▶ ingest() ─▶ PostgreSQL ─▶ matchQueryService ─▶ GET /matches/...
Provider B ◀──GET every 2s── poller ────┘   (one transaction per message)        (precedence at read time)
```

## Database choice

PostgreSQL. Every correctness rule here comes down to "write this only if it is newer", "process this message once", or "do these writes all together". Postgres expresses each of those as a single atomic statement backed by a unique key (`INSERT … ON CONFLICT … DO UPDATE … WHERE`), inside an ACID transaction. Its row comparison `(a, b) < (c, d)` is lexicographic, which matches the snapshot ordering rule exactly.

The raw provider payloads that a document store might be chosen for are kept in a `JSONB` column. MongoDB alongside Postgres was considered and rejected: two databases can't share a transaction, so every write would risk leaving them disagreeing, for no benefit at this scale.

## Data model

| Table | Key | Purpose |
|---|---|---|
| `matches` | `id` | Client-facing ids (`m-1001`) |
| `provider_matches` | `(provider, provider_match_id)`, unique `(provider, match_id)` | Maps `a-match-1001` and `b-match-1001` to `m-1001` (seed data) |
| `provider_snapshots` | `(provider, match_id)` | Latest applied scoreboard **per provider**: sequence, revision, status, innings, runs, wickets, overs, source time |
| `commentary` | `(provider, match_id, ball_id)` | One row per logical ball per provider, holding its newest revision. Indexed on `(provider, match_id, sequence, ball_id)` for ordered reads. |
| `processed_deliveries` | `(provider, delivery_id)` | Push idempotency ledger: payload hash and the outcome of the first delivery |
| `raw_events` | serial | `JSONB` archive of accepted payloads, for audit and replay. Never read by the API. |
| `provider_poll_status` | `(provider, match_id, resource)` | Last success or error and the failure streak for each polled resource |

Provider data is never merged on write. Status and score are not copied onto `matches`; they are derived when read. `overs` is stored as the provider's string, and no cricket rules are applied anywhere. Tables have `CHECK`s and foreign keys, so invalid data is rejected at the boundary.

## Idempotency and version rules

- **Snapshots:** apply only if `(stored.sequence, stored.revision) < (incoming.sequence, incoming.revision)`. This comparison is the `WHERE` of the upsert. Timestamps (`occurredAt`, `asOf`) never take part, so a stale response with a recent timestamp still loses.
- **Commentary:** upsert by `(provider, match, ballId)` and replace only if `stored.revision < incoming.revision`. A higher revision replaces all of the ball's fields: it is the provider's latest statement about that ball.
- **Push duplicates:** the first statement of the transaction is `INSERT INTO processed_deliveries … ON CONFLICT DO NOTHING`. If no row is inserted, the delivery is a duplicate: nothing is applied, and the original outcome is returned. Because the ledger row commits together with the effects, a crash loses both or keeps both. The same `deliveryId` with different content is still treated as a duplicate, as the contract says, but it is logged using the payload hash.
- **Snapshot and commentary are independent.** A stale snapshot does not block new commentary in the same event (worked example, steps 5 and 6).
- **Polls have no `deliveryId`.** Idempotency comes from the version rules alone: an unchanged body fails every "is newer" check, so no row is even rewritten.

## Concurrency

Each message is processed in one `READ COMMITTED` transaction. No rule depends on reading a value in JavaScript and then writing based on it. Each decision is one statement, and Postgres locks the conflicting row and re-checks the `WHERE` against the latest committed version. So two concurrent updates cannot both "win", whatever order they commit in.

- **Same `deliveryId` at the same time:** the second insert waits on the first one's uncommitted row. If the first commits, the second becomes a duplicate. If the first rolls back, the second processes the event.
- **Deadlocks:** commentary rows are upserted in `ballId` order, so two large batches lock rows in the same order and can't deadlock.

Tests cover all of this: 10 parallel copies of one delivery are applied once, 24 shuffled parallel snapshots end at the highest tuple, and parallel ball revisions end at the highest revision.

**Single-process assumption:** correctness does **not** assume one process, because every rule is enforced by Postgres. What does assume one process is the poller. Two instances would both poll Provider B. That is harmless, since the extra polls are no-ops, but wasteful; see scaling.

## Push path compared with poll path

| | Push (A) | Poll (B) |
|---|---|---|
| Unit of work | One event (a snapshot, a ball, or both) | Full current score, and the full commentary list |
| Duplicates | `deliveryId` ledger, plus the version rules | Version rules only |
| Who retries | The provider, after a 5xx or timeout | We do: the next tick |
| Invalid input | Whole event rejected with 400 | Envelope invalid: whole response rejected. Item invalid: only that item is dropped, the rest are applied. |
| Archived in `raw_events` | Every accepted delivery | Only responses that changed state |
| Recovery after downtime | Depends on the provider retrying | Automatic: the next poll returns the full current state |

Both paths call the same `ingest()` function, so the rules exist once. The poller uses a `setTimeout` chain that re-arms only after a tick finishes, so slow polls never overlap. Score and commentary are fetched in parallel and committed in separate transactions, so one failing endpoint doesn't block the other. Each request has a timeout.

## Provider precedence and conflicts

The rule uses a fixed order: `[PRIMARY_PROVIDER (default provider-a), then the other provider]`. For **each resource separately** (score, commentary), the first provider in that order that has data is served. Every response names its `source`.

- Sequences are never compared across providers, and numbers are never compared either. If A has 4/0 and B has 200/5, A is served.
- Fields from two providers are never mixed into one score, and commentary lists are never merged. Ball ids and sequences of different providers aren't comparable, and matching "the same ball" would mean interpreting cricket.
- Score and commentary may come from different providers, for example while A has sent only commentary and B has a score. Each response says which.
- Changing `PRIMARY_PROVIDER` takes effect at restart and needs no data migration, because both providers are always stored.

## Failure recovery

- **Crash during a webhook:** the reply is sent only after `COMMIT`.
  - Crash before the commit: Postgres rolls everything back, including the ledger row, and the provider's retry is processed normally.
  - Crash after the commit, before the reply: the retry is answered `duplicate`.

  So the provider delivers at least once and we apply each event's effects exactly once. Tested with an injected failure before commit and with a lost 200.
- **Crash during a poll:** the transaction rolls back, and the next poll after restart fetches the full state again.
- **Restart:** all state lives in Postgres, and migrations and seed are safe to rerun. Tested by killing a real process with `SIGKILL` mid-scenario and restarting it.
- **Provider B error** (5xx, timeout, connection refused, invalid JSON or shape): recorded in `provider_poll_status`. Match data is untouched, so the last good state keeps being served. `/health` reports `degraded` with the failure streak, and recovers on the next success.
- **Database down:** webhooks return 503, so the provider retries. Polls fail, are logged, and catch up later. The pool's connection timeout (5s) makes requests fail quickly instead of hanging.
- **Shutdown:** SIGINT or SIGTERM stops the poller (waiting for its current tick), then HTTP, then the pool.

## Caching

No server-side cache is used. Reads are indexed lookups on small tables. Match responses send `Cache-Control: no-cache` with an ETag: clients may store a response but must revalidate it, and an unchanged score costs a 304 with no body. A positive `max-age` is deliberately not sent, because a live score cached somewhere we cannot invalidate would stay wrong after a wicket. The limitation is that a 304 still runs the queries.

## The first bottleneck

1. **Commentary ingestion from polls.** Every poll upserts the provider's full list one ball at a time, so a 300-ball list means 300 statements every 2 seconds. That is fine for one match and the first thing to break at volume. Fixes: one batched upsert via `unnest`, skipping balls whose revision hasn't changed, or a cursor or ETag on the provider API.
2. **Read queries per request** under heavy read traffic, because there is no shared cache.

## Scaling to hundreds of live matches and heavy reads

- **Ingest:** move webhooks and polls onto a queue (Kafka or SQS) **partitioned by match**. One consumer per partition applies events for a match in order, which removes contention for the same rows. The database rules stay as the safety net. Run several stateless API instances.
- **Polling:** assign matches to poller workers (a lease table, or `SELECT … FOR UPDATE SKIP LOCKED`), so each match is polled by one worker. Add per-match backoff with jitter, a circuit breaker for a failing provider, and conditional requests.
- **Reads:** after each commit, write the computed client view (score plus recent commentary) into **Redis**, then serve reads from Redis and fall back to Postgres. Push changes to clients over SSE or WebSockets through Redis pub/sub, so they don't poll. A CDN can cache for about 1 second if that staleness is acceptable. Paginate commentary (`?afterSequence=`).
- **Database:** Postgres read replicas for the API fallback. Partition `raw_events` by time, and prune `processed_deliveries` for finished matches once providers have stopped retrying.
- **Failover:** switch to the secondary provider when the primary has been stale for N seconds (per resource, with hysteresis to avoid flapping), and switch back after M seconds of healthy data. Not implemented here; the spec allows serving the last good data.

## Assumptions

1. Before any snapshot, a match is reported as `scheduled` with a null score and a 200 response.
2. A higher commentary revision replaces every field of that ball, not only its text, and may move its sequence.
3. A ball missing from a later full poll list is **not** deleted, because a missing ball can't be told apart from a stale replica. Deletion would need an explicit provider signal.
4. `occurredAt` and `asOf` are optional and informational. If present, they must be ISO-8601. Strict types: `"42"` is not 42. Unknown fields are ignored.
5. An event for an unmapped provider match gets 422 and is not stored. A production system would park such events and replay them once a mapping exists.
6. A `deliveryId` is unique per provider. Reusing one with different content counts as a duplicate.
7. Provider A delivers at least once and retries 5xx responses with the same `deliveryId`. Order is not relied on.
8. `processed_deliveries` and `raw_events` are kept indefinitely; retention is a production concern.
9. Polling uses a fixed interval with no backoff, which is adequate for one match.
10. Mock scenarios are not designed to be combined on one match; reset between them.
