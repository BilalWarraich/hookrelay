-- Token bucket state for per-tenant ingest rate limiting. One row per tenant,
-- updated in a single statement per request, so the limit holds across any
-- number of API replicas without a separate store.
CREATE TABLE tenant_rate_limits (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  tokens      double precision NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
