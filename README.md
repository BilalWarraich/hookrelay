# hookrelay

[![ci](https://github.com/BilalWarraich/hookrelay/actions/workflows/ci.yml/badge.svg)](https://github.com/BilalWarraich/hookrelay/actions/workflows/ci.yml)

A multi-tenant **webhook delivery service** in Node.js and TypeScript, the kind of
service that Stripe, GitHub and Shopify run so their customers get an HTTP call when
something happens. Your application posts an event once; hookrelay fans it out to
every subscribed endpoint, signs each request, retries failures with jittered
backoff, stops hammering receivers that are down, and keeps a full audit log of
every attempt.

It uses **only Postgres** as its queue, its lock manager and its tenant-isolation
boundary, and it is built to be run as several API and worker processes at once.

```
POST /v1/events  ──►  events + deliveries (one transaction)  ──►  workers  ──►  https://customer.example/hooks
   Idempotency-Key       NOTIFY wakes workers on commit         SKIP LOCKED     webhook-signature: v1,...
```

## Why this is a hard problem

Sending an HTTP request is easy. Sending millions of them, on behalf of many
customers, to servers you don't control, is not:

| Problem | What hookrelay does |
|---|---|
| A worker crashes mid-delivery | Every claim is a **lease** with an expiry; expired leases are reclaimed by any worker |
| A slow worker finishes after its lease was reclaimed | Results are **fenced** by a per-claim token, so the stale write is rejected |
| Two workers grab the same job | `FOR UPDATE SKIP LOCKED` claims, tested with 4 workers × 300 deliveries, each sent exactly once |
| The API crashes after saving the event but before queuing deliveries | Event and deliveries are written in **one transaction** |
| A client retries `POST /events` after a timeout | **Idempotency keys**, with a 409 if the key is reused for a different body |
| A receiver goes down and every queued delivery fails at once | **Full-jitter backoff** so retries don't come back as a thundering herd |
| A receiver stays down | Per-endpoint **circuit breaker** with a single half-open probe |
| A customer points an endpoint at `169.254.169.254` | **SSRF guard** checked at create time *and* on the socket's DNS lookup (DNS rebinding) |
| One tenant's bug reads another tenant's data | Postgres **row-level security**, so even a query with no `WHERE tenant_id` is safe |
| Receivers need to know a request is genuine | **Standard Webhooks** HMAC signatures, replay window, zero-downtime secret rotation |
| A producer sends a malformed payload to every customer | **Event type catalog** with JSON Schema validation on ingest, 422 with the exact issues |
| A database dump leaks every customer's signing secret | Secrets **encrypted at rest** (AES-256-GCM, key ids for rotation, bound to the tenant) |

## Architecture

```mermaid
flowchart LR
    subgraph Producers
      APP[Your application]
    end

    subgraph hookrelay
      API[API<br/>Fastify, N replicas]
      PG[(Postgres<br/>events · deliveries · attempts<br/>RLS per tenant)]
      W1[Worker 1]
      W2[Worker 2]
      WN[Worker N]
      PROM[Prometheus + Grafana]
    end

    subgraph Receivers
      R1[customer A endpoint]
      R2[customer B endpoint]
    end

    APP -- "POST /v1/events<br/>Idempotency-Key" --> API
    API -- "INSERT event + fan-out<br/>pg_notify on commit" --> PG
    PG -- "LISTEN wake-up" --> W1 & W2 & WN
    W1 & W2 & WN -- "claim: UPDATE … FOR UPDATE SKIP LOCKED<br/>complete: fenced by lease_token" --> PG
    W1 & W2 & WN -- "signed POST<br/>SSRF-guarded socket" --> R1 & R2
    API & W1 & W2 & WN -. /metrics .-> PROM
```

### Life of a delivery

```mermaid
stateDiagram-v2
    [*] --> pending: event fan-out
    pending --> delivering: claimed (lease + fencing token)
    delivering --> succeeded: 2xx
    delivering --> pending: failure, retry after full-jitter backoff<br/>(or Retry-After)
    delivering --> pending: circuit half-open and another probe is out<br/>(deferred, attempt not spent)
    delivering --> delivering: lease expired (worker died), reclaimed
    delivering --> dead: out of attempts, or 410 Gone
    dead --> pending: POST /deliveries/:id/retry<br/>or /endpoints/:id/recover
    succeeded --> [*]
```

### Circuit breaker per endpoint

```mermaid
stateDiagram-v2
    closed --> open: N consecutive failures (5xx, 408, 429, network)
    open --> half_open: cooldown passes (30s, doubling, capped)
    half_open --> closed: the single probe succeeds, backlog released at once
    half_open --> open: the probe fails, longer cooldown
    closed --> closed: 2xx or 4xx (receiver is up; the message was bad)
```

While the circuit is open, the claim query simply doesn't select that endpoint's
deliveries, so a dead receiver costs no worker time and burns no retry attempts.

## Quick start

```bash
docker compose up -d --build   # Postgres, API, 2 workers, a flaky demo receiver, Prometheus, Grafana
./scripts/smoke.sh             # creates a tenant + endpoint, sends 20 events, waits for delivery
```

Or by hand:

```bash
# 1. Create a tenant (admin token from docker-compose.yml). The key is shown once.
TOKEN=$(curl -s -X POST localhost:3000/admin/tenants \
  -H 'authorization: Bearer dev-admin-token-change-me' -H 'content-type: application/json' \
  -d '{"name":"acme"}' | jq -r .api_key.token)

# 2. Register an endpoint (the demo receiver fails 25% of requests on purpose)
curl -s -X POST localhost:3000/v1/endpoints -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url":"http://receiver:4000/hooks","event_types":["order.created"]}' | jq

# 3. Send an event
curl -s -X POST localhost:3000/v1/events -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H 'idempotency-key: order-1001' \
  -d '{"type":"order.created","payload":{"order_id":1001,"total":"249.00","currency":"SAR"}}' | jq

# 4. Watch it: retries, attempt log, dead letters
curl -s "localhost:3000/v1/deliveries?limit=5" -H "authorization: Bearer $TOKEN" | jq
docker compose logs -f receiver
```

Grafana is at http://localhost:3001 (dashboard "hookrelay"), Prometheus at :9090.

To encrypt endpoint secrets at rest, set `SECRETS_KEYS` (generate a key with
`openssl rand -base64 32`), then run `npm run secrets:reencrypt` once to encrypt
existing rows. To rotate, put a new key first in the list, run the command again,
and drop the old key afterwards.

Local development without Docker: `npm ci`, point `DATABASE_URL` at a Postgres 16,
then `npm run dev:api` and `npm run dev:worker`. Migrations run on start.

## API

All `/v1` routes take `Authorization: Bearer hr_<id>_<secret>`.

| Method | Path | Scope | |
|---|---|---|---|
| `POST` | `/admin/tenants` | admin token | Create a tenant and its first owner key |
| `POST` | `/v1/api-keys` | `keys:write` | Mint a key by `role` or explicit `scopes` (never more than you hold) |
| `GET` `DELETE` | `/v1/api-keys[/:id]` | `keys:write` | List, revoke |
| `POST` | `/v1/endpoints` | `endpoints:write` | Register a URL, optional `event_types` filter; returns the signing secret |
| `GET` `PATCH` `DELETE` | `/v1/endpoints[/:id]` | `endpoints:*` | `PATCH {enabled:true}` also resets the breaker |
| `POST` | `/v1/endpoints/:id/rotate-secret` | `endpoints:write` | New secret; the old one keeps signing for `grace_hours` |
| `POST` | `/v1/endpoints/:id/recover` | `deliveries:write` | Requeue all dead deliveries `since` a time |
| `POST` | `/v1/events` | `events:write` | Ingest; `Idempotency-Key` header supported; per-tenant rate limit when enabled |
| `GET` | `/v1/events/:id` | `events:read` | Event with its deliveries |
| `PUT` `GET` `DELETE` | `/v1/event-types[/:name]` | `endpoints:write` / `events:read` | Register a type with an optional JSON Schema; payloads are validated on ingest |
| `GET` `PUT` | `/v1/settings` | `events:read` / `keys:write` | `strict_event_types`: accept only registered types for events and subscriptions |
| `GET` | `/v1/deliveries` | `deliveries:read` | Filter by `status`, `endpoint_id`, `event_id`; keyset `cursor` pagination |
| `GET` | `/v1/deliveries/:id` | `deliveries:read` | Delivery with its full attempt log |
| `POST` | `/v1/deliveries/:id/retry` | `deliveries:write` | Replay a dead delivery |
| `GET` | `/healthz` `/readyz` `/metrics` | none | Liveness, readiness (checks Postgres), Prometheus |

Role presets: `owner` (everything), `publisher` (`events:write` only, for the
service that emits events), `operator`, `viewer`.

## Receiving webhooks

Requests follow the [Standard Webhooks](https://www.standardwebhooks.com) spec, so
any of its official libraries can verify them. The implementation here passes the
spec's published test vector (`test/unit/signing.test.ts`).

```
POST /hooks
webhook-id: msg_6f1c…            ← same on every retry: dedupe on this
webhook-timestamp: 1767000000
webhook-signature: v1,K5o… v1,9xP…   ← two signatures during a secret rotation
hookrelay-attempt: 3

{"type":"order.created","timestamp":"2026-12-27T06:30:00.000Z","data":{…}}
```

The receiver-side helper is in `src/lib/signing.ts` (`examples/receiver.ts` uses it):

```ts
verify(process.env.WEBHOOK_SECRET!, req.headers, rawBody); // throws on a bad signature or a replay older than 5 min
```

Delivery is **at-least-once**. Receivers should treat `webhook-id` as an
idempotency key, as the demo receiver does.

## Design decisions

**Postgres as the queue, not Redis or Kafka.** The event, its deliveries and the
idempotency record must commit together; with a separate broker you need an
outbox table and a relay process to get that guarantee, which is a second queue
anyway. `SELECT … FOR UPDATE SKIP LOCKED` gives contention-free claiming, partial
indexes (`WHERE status = 'pending'`) keep the hot path small as history grows, and
`LISTEN/NOTIFY` removes polling latency (tested: delivery starts in milliseconds
with a 60-second poll interval). The trade-off is a throughput ceiling set by one
primary; see limits.

**One claim statement.** A single `WITH due AS (SELECT … FOR UPDATE OF d SKIP
LOCKED) UPDATE … FROM due, events, endpoints RETURNING …` picks due work, skips
disabled endpoints and open circuits, takes expired leases back, increments the
attempt counter and stamps a fresh `lease_token`, in one round trip with no window
between "select" and "mark as taken". See `src/worker/worker.ts`.

**Leases and fencing tokens.** Locks die with connections, but an HTTP call can
outlive both, so claims are leases stored in the row. If a worker stalls past its
lease (GC pause, network partition), another worker reclaims the delivery. When
the first one finally reports back, its `UPDATE … WHERE lease_token = $mine`
matches nothing and is rolled back, so it cannot overwrite the newer result. The
config refuses a lease shorter than twice the request timeout.

**The attempt counter is spent at claim time.** A delivery whose payload crashes the
worker would otherwise be reclaimed forever. Counting the claim means it still
reaches `dead` after `MAX_ATTEMPTS`.

**Row-level security for multi-tenancy.** Each API request runs in a transaction
that does `SET LOCAL ROLE hookrelay_tenant` and sets `app.tenant_id`; policies on
every tenant table compare against it. Both settings are transaction-local, so
nothing leaks to the next request on a pooled connection (there is a test for
that). The worker connects as the table owner, which RLS doesn't apply to, because
delivering is a cross-tenant job by nature. The application code still filters by
tenant; RLS is the second wall, for the day someone forgets.

**Idempotency done properly.** `UNIQUE (tenant_id, idempotency_key)` plus
`ON CONFLICT DO NOTHING` makes concurrent duplicates safe (tested with 20 parallel
requests: exactly one event). A hash of the body is stored with the key, so reusing
a key for a different request returns 409 rather than silently returning the wrong
event, the same rule Stripe uses.

**Retry policy is a pure function.** `decide(result, attempt, policy)` in
`src/lib/outcome.ts` has no I/O and no clock, so every branch is unit tested:
2xx succeeds, 410 disables the endpoint, everything else retries with full jitter,
`Retry-After` is honoured but capped. Only outages (5xx, 408, 429, network errors)
count towards the circuit breaker; a 400 means the receiver is up and the message
was bad, so it resets the breaker instead.

**Half-open with exactly one probe.** When the cooldown passes, every pending
delivery for that endpoint becomes due at once. A conditional
`UPDATE endpoints SET circuit_open_until = now() + probe WHERE … <= now()` lets
only one of them through; the rest are put back without spending an attempt.
When the probe succeeds, the backlog is released immediately instead of waiting
out each delivery's own backoff.

**SSRF at the socket.** Checking the URL when an endpoint is saved is not enough,
because DNS can change between the check and the request. The outbound HTTP agent
uses a custom `lookup` that rejects loopback, RFC 1918, link-local (cloud
metadata), CGNAT, ULA and IPv4-mapped-IPv6 addresses on the exact address being
connected to. Redirects are not followed.

**Database clock is the source of truth.** All scheduling (`next_attempt_at`,
leases, circuit cooldowns) is computed with Postgres `now()`, so clock skew between
worker machines cannot make a delivery fire early or a lease look expired.

## Observability

**Tracing.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` (and optionally `OTEL_SERVICE_NAME`)
and both processes export OpenTelemetry traces over OTLP/HTTP. One trace covers an
event's whole life: the `hookrelay.ingest` span (which continues the producer's own
trace if it sent a `traceparent` header), then one `hookrelay.deliver` child span
per attempt, with status code, outcome and attempt number, even when the attempt
runs minutes later on another worker. The ingest span's context is stored on the
event row to make that possible. `OUTBOUND_TRACEPARENT=true` also sends
`traceparent` to receivers, so a customer's own tracing can join in.

**Metrics.** Prometheus metrics from the API (`/metrics`) and each worker (`:9464/metrics`):
attempts by outcome, attempt latency, ingest-to-success latency, queue depth by
status, circuit openings, deferred deliveries, stale-lease completions, in-flight
count, rate-limited requests. The provisioned Grafana dashboard plots all of them. Logs are structured
JSON (pino) with API keys redacted.

## Tests

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

127 tests. Unit tests cover signing (including the spec's test vector), secret encryption, backoff,
`Retry-After` parsing, the retry decision table, SSRF ranges and key handling.
Integration tests run against a real Postgres (a fresh database per file) and a
real local HTTP receiver:

- end-to-end signed delivery, event type filtering, retries with a stable `webhook-id`
- dead-lettering, single and bulk replay, 410 disabling and re-enabling, `Retry-After`
- secret rotation with dual signatures, network errors, SSRF refusal at connect time
- secrets at rest: only ciphertext stored, deliveries still verify, re-encryption of plaintext and old-key rows, a worker with the wrong key fails the attempt without tripping the breaker
- circuit breaker: opening, one probe while 5 others are deferred, backlog release, re-opening with longer cooldown, isolation from healthy endpoints
- per-tenant fairness: a 200-delivery burst from one tenant doesn't starve another's 5, in-flight deliveries count against the cap, round robin by age
- **4 concurrent workers deliver 300 events exactly once each**
- **a "crashed" worker's lease is reclaimed and its late result is fenced off**
- LISTEN/NOTIFY wake-up, RLS read and write isolation, no setting leaks across pooled connections
- RBAC scopes, no privilege escalation when minting keys, revocation, 20 concurrent idempotent requests
- event types: catalog CRUD, invalid schemas refused, payload validation with issue paths, no event or deliveries for a rejected payload, edited schemas picked up at once, strict mode for events and subscriptions
- tracing: ingest and every attempt in one trace, a producer's `traceparent` continued, errors recorded, outbound `traceparent` only when turned on
- rate limiting: burst then 429 with `Retry-After`, refill capped at the burst, tenants independent, exact under 20 concurrent requests

CI runs typecheck, build, the test suite against Postgres 16, a benchmark smoke
run, and a full `docker compose` end-to-end test (`scripts/smoke.sh`).

## Benchmark

`npm run bench` runs the API over real HTTP and workers against a local receiver,
in its own throwaway database. On a 4 vCPU cloud container with untuned Postgres 16
on the same machine:

| | |
|---|---|
| Ingest (50 concurrent clients, idempotency keys, 2-endpoint fan-out) | ~2,300 events/s, p50 ≈ 20 ms, p99 ≈ 60 ms |
| Delivery (4 workers × 32 concurrent requests) | ~3,000 deliveries/s |

Everything (load generator, API, workers, receiver, Postgres) shared those 4 cores,
so treat these as a lower bound and a regression check, not a capacity claim.
`bench/k6-ingest.js` is a k6 script for load testing the compose stack.

## Configuration

Environment variables (all optional, defaults in `src/config.ts`):

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | `postgres://…/hookrelay` | |
| `ADMIN_TOKEN` | dev value | Bootstrap token for `/admin`. Required with `NODE_ENV=production`: the service won't start on the dev default |
| `WORKER_CONCURRENCY` | 32 | In-flight requests per worker process |
| `WORKER_POLL_MS` | 1000 | Fallback poll when no NOTIFY arrives |
| `TENANT_MAX_IN_FLIGHT` | 0 (off) | Per-tenant cap on in-flight deliveries; also makes claims round robin across tenants |
| `LEASE_MS` / `REQUEST_TIMEOUT_MS` | 60000 / 10000 | Lease must be > 2× timeout |
| `MAX_ATTEMPTS` | 10 | Then the delivery is dead |
| `BACKOFF_BASE_MS` / `BACKOFF_CAP_MS` | 5 s / 1 h | Full-jitter exponential |
| `CIRCUIT_FAILURE_THRESHOLD` | 5 | Consecutive outages to open |
| `CIRCUIT_COOLDOWN_BASE_MS` / `_CAP_MS` | 30 s / 30 min | Doubles on each failed probe |
| `ALLOW_PRIVATE_TARGETS` / `ALLOW_INSECURE_URLS` | false | Local development only |
| `RETENTION_DAYS` | 30 | Settled events are pruned after this |
| `SECRETS_KEYS` | empty (off) | `id:base64,…` 32-byte keys that encrypt endpoint secrets at rest; first one writes, all can read |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset (off) | Standard OpenTelemetry variable; turns on trace export |
| `OUTBOUND_TRACEPARENT` | false | Send `traceparent` to receivers (exposes trace ids to them) |
| `RATE_LIMIT_PER_SEC` / `RATE_LIMIT_BURST` | 0 (off) / 100 | Per-tenant token bucket on `POST /v1/events`; 429 with `Retry-After` and `RateLimit-*` headers |

## Limits, honestly

- **Throughput is bounded by one Postgres primary.** Every attempt is a few writes.
  That is plenty for most companies, but beyond tens of thousands of deliveries a
  second you would partition the deliveries table by time or move the hot queue to
  a log such as Kafka, keeping Postgres for state and audit.
- **No ordering guarantee.** Two events for the same endpoint can arrive out of
  order, especially across retries. Per-endpoint FIFO would need a per-endpoint
  "one in flight" rule, which costs throughput; most webhook providers make the
  same choice and tell receivers to use the timestamp.
- **Per-tenant fairness is a soft cap.** With `TENANT_MAX_IN_FLIGHT` set, claims
  are round robin across tenants and capped per tenant, but two workers claiming at
  the same instant can each push a tenant up to one batch past its cap. Ranking also
  scans all due rows, which is fine at this scale and would want a pre-limit (or a
  per-tenant ready queue) at very large backlogs. With the cap off (the default),
  the oldest due work always wins and a burst from one tenant delays the others.
- **At-least-once, not exactly-once.** A worker that loses its lease mid-request
  may have already delivered; the receiver sees the message twice (the test asserts
  this). That is why `webhook-id` is stable.
- **Rate limiting serializes each tenant's ingest on one row.** The token bucket
  lives in Postgres so it is exact across API replicas, but every event from a
  tenant updates that tenant's bucket row. That is fine for thousands of events per
  second per tenant; beyond that I would move the bucket to Redis or shard it.
- **The queue-depth gauge uses `count(*)`**, which is fine at this scale but would
  become an estimate (`pg_class.reltuples` or a counter table) at large scale.
- **Schema validation trusts the tenant's own schemas.** Remote `$ref`s are never
  fetched and schemas are capped at 64 KB, but a tenant could still register a slow
  regular expression in a `pattern`, which runs on its own ingest path. A regex
  engine with linear-time guarantees (RE2) would close that.
- **Encryption keys come from the environment.** Endpoint secrets are encrypted at
  rest with AES-256-GCM when `SECRETS_KEYS` is set, but the keys themselves are
  plain environment variables. In production they would come from a KMS (envelope
  encryption), and without `SECRETS_KEYS` secrets are stored in plaintext.

## Project layout

```
src/
  api/            Fastify app, auth (API keys, scopes), routes
  worker/         claim / process / complete loop, circuit breaker, LISTEN/NOTIFY
  lib/            pure logic: signing, backoff, retry decisions, SSRF, API keys
  db/             pool, tenant-scoped transactions (RLS), migrations with an advisory lock
  dispatcher.ts   outbound HTTP (undici) with SSRF-guarded DNS lookup
migrations/       SQL schema and RLS policies
test/             unit and Postgres-backed integration tests
bench/            local throughput benchmark, k6 script
deploy/           Prometheus config, Grafana datasource and dashboard
examples/         demo receiver that verifies signatures and fails on purpose
docs/DESIGN.md    design notes: trade-offs, failure modes, scaling
```

## License

MIT
