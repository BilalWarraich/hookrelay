# hookrelay design notes

Why hookrelay is built the way it is: the failure modes I designed for, the
trade-offs I took, and what I would change at larger scale. The README covers
what it does and how to run it; this file covers why.

## Postgres as the queue

The event, its deliveries and the idempotency record have to commit atomically.
With Redis/BullMQ or Kafka in the middle, getting that guarantee means the outbox
pattern: write to an outbox table in the same transaction, then relay it to the
broker. At that point the outbox already is a queue in Postgres, so I made it the
queue.

- `FOR UPDATE SKIP LOCKED` gives competing consumers without lock contention.
- One fewer system to run, back up, secure and debug during an incident.
- When it stops being enough (see "Scaling" below), the outbox shape keeps a move of
  the hot path to Kafka a contained change.

## Claiming work without double sends

Claiming is a single statement: `UPDATE … FROM (SELECT … FOR UPDATE SKIP LOCKED)`.
There is no gap between choosing a row and marking it taken, so two workers can
never pick the same delivery. The integration suite runs four workers against 300
deliveries and asserts 300 distinct requests.

## Worker crashes: leases and fencing tokens

1. A claim sets `status = 'delivering'`, `lease_expires_at = now() + 60s` and a fresh
   `lease_token`, and counts the attempt.
2. If the worker dies, the row stays `delivering` until the lease passes.
3. Every claim also selects `delivering` rows whose lease expired, and stamps a new
   token on them.
4. If the original worker was only paused and comes back, its completion is
   `UPDATE … WHERE id = $1 AND lease_token = $old`. That matches nothing, the
   transaction rolls back, and a `stale_lease` metric is counted.

See `CLAIM_SQL` and `complete()` in `src/worker/worker.ts`, and the "reclaims a
delivery whose worker died" test in `test/integration/reliability.test.ts`.

This is at-least-once delivery: a receiver can see the same message twice, which is
why `webhook-id` is stable across retries. Exactly-once delivery over HTTP to a
system you don't control isn't achievable; exactly-once processing is the
receiver's job, using that id.

The attempt counter is spent at claim time, not at completion. A poison message
that crashes the worker would never reach completion and would be reclaimed
forever; counting on claim bounds it by `MAX_ATTEMPTS`.

## Tenant isolation

Defence in depth:

1. Application code always scopes by tenant.
2. Postgres row-level security: `withTenant()` in `src/db/pool.ts` runs
   `SET LOCAL ROLE hookrelay_tenant` and sets `app.tenant_id` for the transaction.
   Policies on every tenant table compare against it, `USING` for reads and
   `WITH CHECK` for writes.
3. `SET LOCAL` and `set_config(…, true)` are transaction-scoped, so a pooled
   connection never carries one tenant's context into the next request. A test
   checks exactly that.

The worker connects as the table owner and is not subject to RLS, because delivery
is cross-tenant by nature. The API never does.

If `app.tenant_id` is unset, the policy evaluates
`NULLIF(current_setting('app.tenant_id', true), '')::uuid` to NULL, and
`tenant_id = NULL` is never true: the query sees no rows instead of erroring or
seeing everything. It fails closed.

## API keys and scopes

Keys look like `hr_<id>_<secret>`. Only the SHA-256 of the secret is stored; lookup
is by id, then a constant-time compare. A plain hash is enough because the secret is
256 random bits; slow hashes like bcrypt exist for low-entropy human passwords.

Each key carries scopes, with role presets on top. A key can only mint keys with
scopes it already holds, which closes the obvious privilege-escalation hole
(`POST /v1/api-keys`, tested).

## Idempotent ingestion

`UNIQUE (tenant_id, idempotency_key)` with `INSERT … ON CONFLICT DO NOTHING
RETURNING`. If nothing comes back, the key exists and the stored body hash is
compared: the same body returns the original event with 200, a different body is a
client bug and gets 409. Under concurrency the second insert waits on the first
transaction's unique index entry, then sees the conflict; the test fires 20
identical requests in parallel and gets exactly one 202.

## Retries: full jitter

When a receiver has an outage, thousands of deliveries fail within the same second.
Plain exponential backoff brings them all back at the same instants. Full jitter,
`random(0, min(cap, base·2^n))`, spreads them out and does the least total work
against a contended resource. `Retry-After` is respected but capped, so a receiver
can't park a delivery forever.

The policy itself, `decide()` in `src/lib/outcome.ts`, is a pure function with no
I/O or clock, so every branch is unit tested.

## Circuit breaker

State lives on the endpoint row (`consecutive_failures`, `circuit_open_until`), so
every worker shares it. Only outages count: 5xx, 408, 429 and network errors. A 400
means the receiver is up and the message was wrong, so it resets the count. While
the circuit is open the claim query excludes the endpoint, so a dead receiver uses
no worker capacity and burns no attempts.

Half-open is the subtle part. When the cooldown ends, the endpoint's whole backlog
is due at once. A conditional `UPDATE endpoints SET circuit_open_until = now() +
probe WHERE circuit_open_until <= now()` works as a compare-and-set, so exactly one
delivery probes and the others go back to `pending` without spending an attempt. A
successful probe releases the backlog immediately; a failed one reopens the circuit
with a doubled cooldown.

## Per-tenant fairness

By default the claim takes the oldest due work. That is simple and fast, but one
tenant that publishes 100,000 events in a burst pushes every other tenant's
deliveries to the back of the line.

With `TENANT_MAX_IN_FLIGHT` set, the worker uses a second claim query. It counts
each tenant's live leases, ranks due deliveries within each tenant by age with
`row_number() OVER (PARTITION BY tenant_id …)`, keeps only the ranks that fit in
the tenant's remaining room, and orders the batch by rank. The batch fills round
robin: every tenant's oldest delivery, then every tenant's second oldest, and so on.

I made it a soft cap on purpose. A hard cap needs a lock or a counter row per
tenant that every claim must update, which turns the claim into a serialization
point. As it is, two workers claiming at the same moment can each see the same
in-flight count, so a tenant can go over by one batch per worker for a moment.
That is acceptable for fairness, which is about not starving anyone, not about an
exact quota.

## Per-tenant ingest rate limiting

`POST /v1/events` can be limited per tenant with a token bucket
(`RATE_LIMIT_PER_SEC`, `RATE_LIMIT_BURST`). The bucket is a row in
`tenant_rate_limits`, and one upsert does the whole job: it tops the bucket up by
the elapsed time multiplied by the rate, caps it at the burst size, and takes a token
only if one is there (`ON CONFLICT … DO UPDATE … WHERE tokens >= 1`). If no row
comes back, the request gets 429 with `Retry-After` and `RateLimit-*` headers.

Keeping it in Postgres means the limit is exact across any number of API replicas
without adding Redis, and it uses the database clock like everything else. The
cost is that one tenant's requests serialize on that tenant's row, which a test
with 20 concurrent requests relies on (exactly 5 get through with a burst of 5).

## Event type catalog and payload validation

A webhook service multiplies a producer's mistakes: one malformed event goes to
every subscribed customer, and each of them breaks in its own way. So tenants can
register their event types (`PUT /v1/event-types/:name`), optionally with a JSON
Schema. On ingest, a payload for a registered type is validated with ajv before
anything is written, and a mismatch is a 422 that lists each failing path, so the
bad event never exists and never fans out.

- Schemas are compiled when they are saved, so an invalid schema is refused up
  front rather than failing on the first event. Unknown keywords are refused too;
  they are almost always typos that would silently validate nothing.
- Compiled validators are cached by tenant, type and the row's `updated_at`. An
  edited schema has a new version, so every API replica picks it up on its next
  event with no cache invalidation messages.
- Remote `$ref`s are never fetched, and schemas are capped at 64 KB.
- **Strict mode** (`PUT /v1/settings {"strict_event_types": true}`) makes the
  catalog the contract: unregistered types are refused on ingest, and endpoints can
  only subscribe to registered types, which catches a typo like `invoce.paid` that
  would otherwise just never match anything. It is off by default, so a new tenant
  can start sending before writing schemas.
- The catalog and settings tables have the same row-level security as the rest.

## Tracing across the queue

The hard part of tracing a queue is that the work happens later and somewhere
else. When an event is ingested, the `hookrelay.ingest` span's W3C traceparent is
stored on the event row. Each delivery attempt, whichever worker picks it up and
however much later, starts its `hookrelay.deliver` span with that context as the
parent. So one trace shows the event arriving, the fan-out, and every attempt with
its status code and outcome (`succeed`, `retry`, `dead`, `deferred`,
`stale_lease`), which is exactly what you want when a customer asks "why did my
webhook arrive 20 minutes late?".

- If the producer sends a `traceparent`, ingest continues that trace, so the
  producer's request and our deliveries line up end to end.
- Claim queries get their own root spans. One claim serves many traces, so making
  it the parent of each delivery would be misleading.
- Trace ids are sent to receivers only with `OUTBOUND_TRACEPARENT=true`, because
  they are internal identifiers going to third parties.
- With no OTLP endpoint configured nothing is registered and the API calls are
  no-ops. Tests register an in-memory exporter and assert the span tree.

A trace that runs for hours (a delivery retried over a long outage) is unusual
for tracing backends, and some would show it awkwardly; span links instead of
parent-child would be the alternative if that became a problem.

## Security specific to webhooks

- **SSRF.** Customers choose the URL, so without a guard they could make the service
  call `http://169.254.169.254/` (cloud credentials) or internal admin services.
  Checking the URL when it's saved isn't enough because of DNS rebinding, so the
  check also runs in the socket's DNS `lookup`, on the actual address. Node skips
  `lookup` for IP literals, so those are checked statically. Redirects aren't
  followed, and IPv4-mapped IPv6 (`::ffff:10.0.0.1`) is unwrapped before checking.
- **Authenticity.** HMAC-SHA256 over `id.timestamp.body`, per the Standard Webhooks
  spec, checked against the spec's published test vector.
- **Replay.** Receivers reject timestamps outside ±5 minutes.
- **Rotation.** During a grace period both the old and new secrets sign each request
  (space-separated), so receivers can switch with zero downtime.
- **Response bodies.** Only the first 1 KB is read and stored.
- **Admin token.** The service refuses to start with `NODE_ENV=production` while the
  admin token is the development default.

## Endpoint secrets at rest

Signing secrets can't be hashed like API keys, because computing an HMAC needs the
key itself. So with `SECRETS_KEYS` set they are encrypted with AES-256-GCM before
they reach the database, stored as `enc:v1:<key id>:<iv | ciphertext | tag>`.

- **Key ids** make rotation routine: the first key in the list encrypts, every key
  in the list decrypts. `npm run secrets:reencrypt` moves all rows to the newest
  key in batches with `SKIP LOCKED`, so it runs safely next to live traffic, and the
  old key can be removed afterwards.
- **The tenant id is authenticated data.** A ciphertext copied onto another
  tenant's row fails authentication instead of quietly signing that tenant's
  webhooks.
- **Legacy plaintext still works**, so turning encryption on needs no downtime:
  set the key, deploy, run the re-encryption command.
- **A missing key is treated as our failure, not the receiver's.** The worker
  records the attempt as failed so the delivery retries (and eventually goes dead
  rather than looping), but it doesn't count towards the endpoint's circuit breaker.

The keys themselves are environment variables here. In production I would use
envelope encryption: a KMS holds the key-encryption key, and the service only keeps
data keys in memory.

## Scaling

- **10x:** more workers scale linearly until Postgres write IOPS is the limit. Tune
  `WORKER_CONCURRENCY`, keep the partial indexes small with retention pruning, and
  put PgBouncer in transaction mode in front of the API. `LISTEN` needs a session
  connection, so the worker's listener connects directly.
- **100x:** partition `deliveries` and `delivery_attempts` by time so pruning is
  `DROP PARTITION` instead of `DELETE`, shard tenants across databases, or keep
  Postgres for state and move the ready queue to Kafka keyed by endpoint, which also
  gives per-endpoint ordering.
- Per-tenant fairness is in place as a soft cap (see below); at very large backlogs
  the ranking step would move to per-tenant ready queues.

## Next for production

Move the encryption keys behind a KMS, add a customer-facing portal for delivery
logs and replays, and alerts on dead-letter growth and circuit openings.

## Defaults

10 attempts, 5 s backoff base with a 1 h cap, breaker opens after 5 outages with a
30 s cooldown doubling to 30 min, 60 s lease, 10 s request timeout.
