import client from 'prom-client';

export class Metrics {
  readonly registry = new client.Registry();

  readonly eventsIngested = new client.Counter({
    name: 'hookrelay_events_ingested_total',
    help: 'Events accepted by the API',
    labelNames: ['result'] as const, // created | idempotent_replay
    registers: [this.registry],
  });

  readonly rateLimited = new client.Counter({
    name: 'hookrelay_events_rate_limited_total',
    help: 'Event ingest requests refused by the per-tenant rate limit',
    registers: [this.registry],
  });

  readonly deliveriesFannedOut = new client.Counter({
    name: 'hookrelay_deliveries_created_total',
    help: 'Deliveries created by event fan-out',
    registers: [this.registry],
  });

  readonly attempts = new client.Counter({
    name: 'hookrelay_delivery_attempts_total',
    help: 'Delivery attempts by outcome',
    labelNames: ['outcome'] as const, // success | retry | dead | endpoint_disabled
    registers: [this.registry],
  });

  readonly attemptDuration = new client.Histogram({
    name: 'hookrelay_delivery_attempt_duration_seconds',
    help: 'Wall time of one outbound HTTP attempt',
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly endToEnd = new client.Histogram({
    name: 'hookrelay_delivery_end_to_end_seconds',
    help: 'Time from event ingestion to successful delivery',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 1800],
    registers: [this.registry],
  });

  readonly deferred = new client.Counter({
    name: 'hookrelay_deliveries_deferred_total',
    help: 'Claimed deliveries put back because the endpoint circuit is open',
    registers: [this.registry],
  });

  readonly circuitOpened = new client.Counter({
    name: 'hookrelay_circuit_opened_total',
    help: 'Times an endpoint circuit breaker opened',
    registers: [this.registry],
  });

  readonly staleLeases = new client.Counter({
    name: 'hookrelay_stale_lease_completions_total',
    help: 'Results discarded because another worker had taken over the lease',
    registers: [this.registry],
  });

  readonly inFlight = new client.Gauge({
    name: 'hookrelay_worker_in_flight',
    help: 'Deliveries currently being attempted by this worker',
    registers: [this.registry],
  });

  readonly queueDepth = new client.Gauge({
    name: 'hookrelay_queue_depth',
    help: 'Deliveries by status (sampled)',
    labelNames: ['status'] as const,
    registers: [this.registry],
  });

  constructor(collectDefaults = false) {
    if (collectDefaults) client.collectDefaultMetrics({ register: this.registry });
  }
}
