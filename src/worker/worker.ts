import type pg from 'pg';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Metrics } from '../metrics.js';
import { Dispatcher } from '../dispatcher.js';
import { backoffMs } from '../lib/backoff.js';
import { decide, isEndpointFailure, type AttemptResult, type Decision, type RetryPolicy } from '../lib/outcome.js';
import { signHeaders } from '../lib/signing.js';
import { parseKeys, SecretBox } from '../lib/secretbox.js';
import { tx } from '../db/pool.js';
import { SpanKind, context, type Span } from '@opentelemetry/api';
import { fromTraceparent, inSpan, toTraceparent } from '../tracing.js';

export const WAKE_CHANNEL = 'hookrelay_wake';

interface Claimed {
  id: string;
  tenant_id: string;
  event_id: string;
  endpoint_id: string;
  attempts: number;
  lease_token: string;
  event_type: string;
  payload: string;
  event_created_at: Date;
  trace_context: string | null;
  url: string;
  secret: string;
  previous_secret: string | null;
  previous_valid: boolean;
  consecutive_failures: number;
}

const DUE_FILTER = `
  e.enabled
  AND (e.circuit_open_until IS NULL OR e.circuit_open_until <= now())
  AND (
    (d.status = 'pending' AND d.next_attempt_at <= now())
    OR (d.status = 'delivering' AND d.lease_expires_at <= now())
  )`;

const CLAIM_UPDATE = `
UPDATE deliveries d
SET status = 'delivering',
    attempts = d.attempts + 1,
    lease_token = gen_random_uuid(),
    lease_expires_at = now() + make_interval(secs => $2::double precision / 1000),
    updated_at = now()
FROM due, events ev, endpoints e
WHERE d.id = due.id AND ev.id = d.event_id AND e.id = d.endpoint_id
RETURNING d.id, d.tenant_id, d.event_id, d.endpoint_id, d.attempts, d.lease_token,
          ev.event_type, ev.payload::text AS payload, ev.created_at AS event_created_at, ev.trace_context,
          e.url, e.secret, e.previous_secret,
          COALESCE(e.previous_secret_expires_at > now(), false) AS previous_valid,
          e.consecutive_failures`;

/**
 * Claim up to $1 due deliveries. One statement does it all:
 *   - picks pending deliveries whose next_attempt_at has passed, plus
 *     "delivering" ones whose lease expired (their worker died);
 *   - skips endpoints that are disabled or whose circuit is open;
 *   - FOR UPDATE ... SKIP LOCKED, so concurrent workers never block on or
 *     double-claim the same rows;
 *   - stamps a fresh lease_token (a fencing token) on each row.
 */
const CLAIM_SQL = `
WITH due AS (
  SELECT d.id
  FROM deliveries d
  JOIN endpoints e ON e.id = d.endpoint_id
  WHERE ${DUE_FILTER}
  ORDER BY d.next_attempt_at
  LIMIT $1
  FOR UPDATE OF d SKIP LOCKED
)${CLAIM_UPDATE}`;

/**
 * The fair variant, used when TENANT_MAX_IN_FLIGHT ($3) is set. Due work is
 * ranked within each tenant, each tenant gets at most its cap minus what it
 * already has in flight, and the batch is filled round robin by rank (every
 * tenant's oldest, then every tenant's second oldest, ...). The cap is soft:
 * two workers claiming at the same instant can each see the same in-flight
 * count, so a tenant can briefly exceed it by up to one batch per worker.
 */
const FAIR_CLAIM_SQL = `
WITH busy AS (
  SELECT tenant_id, count(*) AS n
  FROM deliveries
  WHERE status = 'delivering' AND lease_expires_at > now()
  GROUP BY tenant_id
),
ranked AS (
  SELECT d.id, d.next_attempt_at,
         row_number() OVER (PARTITION BY d.tenant_id ORDER BY d.next_attempt_at) AS rn,
         $3 - COALESCE(b.n, 0) AS room
  FROM deliveries d
  JOIN endpoints e ON e.id = d.endpoint_id
  LEFT JOIN busy b ON b.tenant_id = d.tenant_id
  WHERE ${DUE_FILTER}
),
due AS (
  SELECT d.id
  FROM deliveries d
  JOIN ranked r ON r.id = d.id
  WHERE r.rn <= r.room
  ORDER BY r.rn, r.next_attempt_at
  LIMIT $1
  FOR UPDATE OF d SKIP LOCKED
)${CLAIM_UPDATE}`;

export interface WorkerDeps {
  pool: pg.Pool;
  config: Config;
  metrics: Metrics;
  logger: Logger;
  dispatcher?: Dispatcher;
  /** Overridable for tests. */
  rand?: () => number;
}

export class Worker {
  private readonly pool: pg.Pool;
  private readonly cfg: Config;
  private readonly metrics: Metrics;
  private readonly log: Logger;
  private readonly dispatcher: Dispatcher;
  private readonly policy: RetryPolicy;
  private readonly box: SecretBox;
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private wakeUp: (() => void) | null = null;
  private wokenWhileBusy = false;
  private loopDone: Promise<void> | null = null;
  private dropListener: (() => void) | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(deps: WorkerDeps) {
    this.pool = deps.pool;
    this.cfg = deps.config;
    this.metrics = deps.metrics;
    this.log = deps.logger;
    this.dispatcher =
      deps.dispatcher ??
      new Dispatcher({ timeoutMs: this.cfg.REQUEST_TIMEOUT_MS, allowPrivate: this.cfg.ALLOW_PRIVATE_TARGETS });
    this.box = new SecretBox(parseKeys(this.cfg.SECRETS_KEYS));
    const rand = deps.rand ?? Math.random;
    this.policy = {
      maxAttempts: this.cfg.MAX_ATTEMPTS,
      backoff: (attempt) => backoffMs(attempt, this.cfg.BACKOFF_BASE_MS, this.cfg.BACKOFF_CAP_MS, rand),
      retryAfterCapMs: this.cfg.RETRY_AFTER_CAP_MS,
    };
  }

  /** Claim one batch and process it to completion. Returns how many were claimed. */
  async tick(limit = this.cfg.WORKER_CONCURRENCY): Promise<number> {
    const rows = await this.claim(limit);
    await Promise.all(rows.map((r) => this.process(r)));
    return rows.length;
  }

  async claim(limit: number): Promise<Claimed[]> {
    if (limit <= 0) return [];
    // Claims are their own root spans: one claim serves many traces.
    return inSpan('hookrelay.claim', { kind: SpanKind.INTERNAL }, context.active(), async (span) => {
      const rows = await this.claimRows(limit);
      span.setAttributes({ 'hookrelay.claim.limit': limit, 'hookrelay.claim.claimed': rows.length });
      return rows;
    });
  }

  private async claimRows(limit: number): Promise<Claimed[]> {
    const cap = this.cfg.TENANT_MAX_IN_FLIGHT;
    const res =
      cap > 0
        ? await this.pool.query<Claimed>(FAIR_CLAIM_SQL, [limit, this.cfg.LEASE_MS, cap])
        : await this.pool.query<Claimed>(CLAIM_SQL, [limit, this.cfg.LEASE_MS]);
    return res.rows;
  }

  /** Long-running mode: claim as slots free up, woken by NOTIFY or by polling. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.listen();
    this.timers.push(setInterval(() => void this.sampleQueueDepth(), 15_000));
    this.timers.push(setInterval(() => void this.prune(), 3_600_000));
    this.loopDone = this.loop();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const free = this.cfg.WORKER_CONCURRENCY - this.inFlight.size;
      let claimed = 0;
      if (free > 0) {
        try {
          const rows = await this.claim(free);
          claimed = rows.length;
          for (const row of rows) this.track(this.process(row));
        } catch (err) {
          this.log.error({ err }, 'claim failed');
        }
      }
      // A full batch means there is probably more work: go straight round.
      if (free > 0 && claimed === free) continue;
      await this.sleep(this.cfg.WORKER_POLL_MS);
    }
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    this.metrics.inFlight.set(this.inFlight.size);
    void p.finally(() => {
      this.inFlight.delete(p);
      this.metrics.inFlight.set(this.inFlight.size);
      this.wake(); // a slot opened up
    });
  }

  private sleep(ms: number): Promise<void> {
    // A wake-up that arrived while we were busy claiming must not be lost,
    // or new work would wait a full poll interval.
    if (this.wokenWhileBusy) {
      this.wokenWhileBusy = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(t);
        self.wakeUp = null;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  private wake(): void {
    const w = this.wakeUp;
    if (!w) {
      this.wokenWhileBusy = true;
      return;
    }
    this.wakeUp = null;
    w();
  }

  private async listen(): Promise<void> {
    if (!this.running) return;
    try {
      const client = await this.pool.connect();
      let released = false;
      // Destroy (not just return) the client: a pooled connection that is
      // still LISTENing would keep receiving notifications for someone else.
      const drop = (err?: Error) => {
        if (released) return;
        released = true;
        client.removeAllListeners('notification');
        client.release(err ?? true);
      };
      client.on('notification', () => this.wake());
      client.on('error', (err) => {
        if (released) return;
        this.log.warn({ err }, 'LISTEN connection lost; polling until it is back');
        this.dropListener = null;
        drop(err);
        if (this.running) setTimeout(() => void this.listen(), 5_000);
      });
      await client.query(`LISTEN ${WAKE_CHANNEL}`);
      if (!this.running) return drop();
      this.dropListener = () => drop();
    } catch (err) {
      this.log.warn({ err }, 'could not LISTEN; relying on polling');
      if (this.running) setTimeout(() => void this.listen(), 5_000);
    }
  }

  /**
   * Graceful shutdown: stop claiming, let in-flight attempts finish (they are
   * bounded by REQUEST_TIMEOUT_MS), then close. Anything not finished keeps its
   * lease and is reclaimed by another worker when the lease expires.
   */
  async stop(): Promise<void> {
    this.running = false;
    this.wake();
    for (const t of this.timers) clearInterval(t);
    await this.loopDone;
    await Promise.allSettled([...this.inFlight]);
    this.dropListener?.();
    this.dropListener = null;
    await this.dispatcher.close();
  }

  /**
   * One attempt, traced as a child of the ingest span so a single trace shows
   * the event arriving, fanning out and every delivery attempt.
   */
  async process(row: Claimed): Promise<void> {
    const parent = fromTraceparent(row.trace_context);
    const attrs = {
      'hookrelay.tenant_id': row.tenant_id,
      'hookrelay.event_id': row.event_id,
      'hookrelay.event_type': row.event_type,
      'hookrelay.delivery_id': row.id,
      'hookrelay.endpoint_id': row.endpoint_id,
      'hookrelay.attempt': row.attempts,
      'server.address': safeHost(row.url),
    };
    await inSpan('hookrelay.deliver', { kind: SpanKind.CLIENT, attributes: attrs }, parent, (span) =>
      this.processInSpan(row, span),
    );
  }

  private async processInSpan(row: Claimed, span: Span): Promise<void> {
    try {
      if (row.consecutive_failures >= this.cfg.CIRCUIT_FAILURE_THRESHOLD) {
        // Half-open: exactly one delivery may probe a tripped endpoint. The
        // conditional UPDATE is the arbiter; losers go back to the queue.
        const probe = await this.pool.query(
          `UPDATE endpoints SET circuit_open_until = now() + make_interval(secs => $2::double precision / 1000)
           WHERE id = $1 AND (circuit_open_until IS NULL OR circuit_open_until <= now())
           RETURNING id`,
          [row.endpoint_id, this.cfg.CIRCUIT_PROBE_MS],
        );
        if (probe.rowCount === 0) {
          span.setAttribute('hookrelay.outcome', 'deferred');
          return this.defer(row);
        }
      }

      const body = `{"type":${JSON.stringify(row.event_type)},"timestamp":${JSON.stringify(
        row.event_created_at.toISOString(),
      )},"data":${row.payload}}`;

      let secrets: string[];
      try {
        secrets = [this.box.decrypt(row.secret, row.tenant_id)];
        if (row.previous_secret && row.previous_valid) {
          secrets.push(this.box.decrypt(row.previous_secret, row.tenant_id));
        }
      } catch (err) {
        // A missing or wrong key is an operator problem, not the receiver's.
        // Record it as a failed attempt so the delivery still retries and,
        // if it never gets fixed, ends up dead instead of looping forever.
        const result: AttemptResult = { kind: 'error', message: `cannot decrypt endpoint secret: ${(err as Error).message}` };
        const decision = decide(result, row.attempts, this.policy);
        if (await this.complete(row, result, decision, new Date(), 0, undefined, false)) {
          this.metrics.attempts.inc({ outcome: decision.action === 'dead' ? 'dead' : 'retry' });
        }
        this.log.error({ delivery: row.id, err }, 'cannot decrypt endpoint secret');
        span.setAttributes({ 'hookrelay.outcome': decision.action, 'error.type': 'secret_decrypt' });
        return;
      }
      const headers = signHeaders(secrets, `msg_${row.event_id}`, Math.floor(Date.now() / 1000), body);

      const startedAt = new Date();
      const traceparent = this.cfg.OUTBOUND_TRACEPARENT ? toTraceparent() : null;
      const { result, durationMs, snippet } = await this.dispatcher.send({
        url: row.url,
        body,
        headers: {
          ...headers,
          'hookrelay-attempt': String(row.attempts),
          ...(traceparent ? { traceparent } : {}),
        },
      });
      this.metrics.attemptDuration.observe(durationMs / 1000);

      const decision = decide(result, row.attempts, this.policy);
      if (result.kind === 'response') span.setAttribute('http.response.status_code', result.status);
      else span.setAttribute('error.type', result.message.split(':')[0] ?? 'error');
      const committed = await this.complete(row, result, decision, startedAt, durationMs, snippet);
      span.setAttribute('hookrelay.outcome', committed ? decision.action : 'stale_lease');
      if (!committed) return;

      this.metrics.attempts.inc({ outcome: decision.action === 'disable_endpoint' ? 'endpoint_disabled' : decision.action });
      if (decision.action === 'succeed') {
        this.metrics.endToEnd.observe((Date.now() - row.event_created_at.getTime()) / 1000);
      }
      this.log.debug({ delivery: row.id, attempt: row.attempts, decision: decision.action }, 'attempt finished');
    } catch (err) {
      // Leave the lease in place: the delivery is retried when it expires.
      span.recordException(err as Error);
      this.log.error({ err, delivery: row.id }, 'processing failed');
    }
  }

  /** Put a claimed delivery back without spending an attempt. */
  private async defer(row: Claimed): Promise<void> {
    await this.pool.query(
      `UPDATE deliveries d
       SET status = 'pending', attempts = d.attempts - 1, lease_token = NULL, lease_expires_at = NULL,
           next_attempt_at = GREATEST(now(), COALESCE((SELECT circuit_open_until FROM endpoints WHERE id = d.endpoint_id), now())),
           updated_at = now()
       WHERE d.id = $1 AND d.lease_token = $2`,
      [row.id, row.lease_token],
    );
    this.metrics.deferred.inc();
  }

  /**
   * Record the attempt and apply the decision atomically. The UPDATE is fenced
   * on lease_token: if this worker stalled past its lease and another worker
   * reclaimed the delivery, this write matches no row and is rolled back, so a
   * slow worker can never overwrite a newer result.
   */
  private async complete(
    row: Claimed,
    result: AttemptResult,
    decision: Decision,
    startedAt: Date,
    durationMs: number,
    snippet: string | undefined,
    countTowardsEndpoint = true,
  ): Promise<boolean> {
    const statusCode = result.kind === 'response' ? result.status : null;
    const error =
      result.kind === 'error' ? result.message : decision.action === 'succeed' ? null : `HTTP ${result.status}`;

    const ok = await tx(this.pool, async (c) => {
      let update: { sql: string; params: unknown[] };
      switch (decision.action) {
        case 'succeed':
          update = {
            sql: `status = 'succeeded', completed_at = now()`,
            params: [],
          };
          break;
        case 'retry':
          update = {
            sql: `status = 'pending', next_attempt_at = now() + make_interval(secs => $5::double precision / 1000)`,
            params: [decision.delayMs],
          };
          break;
        case 'dead':
        case 'disable_endpoint':
          update = { sql: `status = 'dead', completed_at = now()`, params: [] };
          break;
      }
      const fenced = await c.query(
        `UPDATE deliveries SET ${update.sql}, lease_token = NULL, lease_expires_at = NULL,
           last_status_code = $3, last_error = $4, updated_at = now()
         WHERE id = $1 AND lease_token = $2 AND status = 'delivering'`,
        [row.id, row.lease_token, statusCode, decision.action === 'dead' ? decision.reason : error, ...update.params],
      );
      if (fenced.rowCount === 0) return false;

      await c.query(
        `INSERT INTO delivery_attempts (tenant_id, delivery_id, attempt, started_at, duration_ms, status_code, error, response_snippet)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [row.tenant_id, row.id, row.attempts, startedAt, durationMs, statusCode, error, snippet ?? null],
      );

      if (!countTowardsEndpoint) {
        // The failure was ours (e.g. a missing key): leave the breaker alone.
      } else if (decision.action === 'disable_endpoint') {
        await c.query(
          `UPDATE endpoints SET enabled = false, disabled_reason = $2, updated_at = now() WHERE id = $1`,
          [row.endpoint_id, decision.reason],
        );
      } else if (isEndpointFailure(result)) {
        const t = this.cfg.CIRCUIT_FAILURE_THRESHOLD;
        const r = await c.query<{ just_opened: boolean }>(
          `UPDATE endpoints
           SET consecutive_failures = consecutive_failures + 1,
               circuit_open_until = CASE WHEN consecutive_failures + 1 >= $2
                 THEN now() + make_interval(secs => LEAST($4::double precision,
                        $3::double precision * power(2, LEAST(consecutive_failures + 1 - $2, 20))) / 1000)
                 ELSE circuit_open_until END,
               updated_at = now()
           WHERE id = $1
           RETURNING consecutive_failures = $2 AS just_opened`,
          [row.endpoint_id, t, this.cfg.CIRCUIT_COOLDOWN_BASE_MS, this.cfg.CIRCUIT_COOLDOWN_CAP_MS],
        );
        if (r.rows[0]?.just_opened) this.metrics.circuitOpened.inc();
      } else {
        // The receiver answered (2xx, or a 4xx about this message): it is up.
        await c.query(
          `UPDATE endpoints SET consecutive_failures = 0, circuit_open_until = NULL
           WHERE id = $1 AND (consecutive_failures <> 0 OR circuit_open_until IS NOT NULL)`,
          [row.endpoint_id],
        );
        if (row.consecutive_failures >= this.cfg.CIRCUIT_FAILURE_THRESHOLD) {
          // This was the half-open probe and the receiver is back: release the
          // backlog that piled up while the circuit was open, instead of
          // leaving it parked until each delivery's own backoff runs out.
          await c.query(
            `UPDATE deliveries SET next_attempt_at = now()
             WHERE endpoint_id = $1 AND status = 'pending' AND next_attempt_at > now()`,
            [row.endpoint_id],
          );
          await c.query('SELECT pg_notify($1, $2)', [WAKE_CHANNEL, row.endpoint_id]);
        }
      }
      return true;
    });

    if (!ok) {
      this.metrics.staleLeases.inc();
      this.log.warn({ delivery: row.id }, 'lease was taken over by another worker; result discarded');
    }
    return ok;
  }

  async sampleQueueDepth(): Promise<void> {
    try {
      const res = await this.pool.query<{ status: string; n: string }>(
        `SELECT status, count(*)::text AS n FROM deliveries WHERE status IN ('pending', 'delivering') GROUP BY status`,
      );
      this.metrics.queueDepth.reset();
      for (const s of ['pending', 'delivering']) this.metrics.queueDepth.set({ status: s }, 0);
      for (const r of res.rows) this.metrics.queueDepth.set({ status: r.status }, Number(r.n));
    } catch (err) {
      this.log.warn({ err }, 'queue depth sample failed');
    }
  }

  /** Delete events (and, by cascade, their deliveries) past retention once settled. */
  async prune(): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM events WHERE id IN (
         SELECT ev.id FROM events ev
         WHERE ev.created_at < now() - make_interval(days => $1)
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.event_id = ev.id AND d.status IN ('pending', 'delivering'))
         LIMIT 1000)`,
      [this.cfg.RETENTION_DAYS],
    );
    return res.rowCount ?? 0;
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid';
  }
}
