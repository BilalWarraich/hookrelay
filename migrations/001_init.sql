-- hookrelay schema: tenants, API keys, endpoints, events, deliveries, attempts.
-- Tenant isolation is enforced by Postgres row-level security (RLS), not only by
-- WHERE clauses in application code. API requests run as the hookrelay_tenant
-- role with app.tenant_id set for the transaction; the worker runs as the table
-- owner, which is not subject to RLS, because it must deliver for every tenant.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hookrelay_tenant') THEN
    CREATE ROLE hookrelay_tenant NOLOGIN NOBYPASSRLS;
  END IF;
EXCEPTION
  -- roles are cluster-wide: two databases migrating at once can race here
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

GRANT hookrelay_tenant TO CURRENT_USER;

CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Keys look like hr_<id>_<secret>. Only a SHA-256 of the secret is stored.
CREATE TABLE api_keys (
  id          text PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  secret_hash bytea NOT NULL,
  scopes      text[] NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

CREATE TABLE endpoints (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  url                         text NOT NULL,
  description                 text,
  event_types                 text[],            -- NULL means "every event type"
  secret                      text NOT NULL,
  previous_secret             text,              -- still signed with during rotation
  previous_secret_expires_at  timestamptz,
  enabled                     boolean NOT NULL DEFAULT true,
  disabled_reason             text,
  -- circuit breaker state
  consecutive_failures        integer NOT NULL DEFAULT 0,
  circuit_open_until          timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX endpoints_tenant ON endpoints (tenant_id, created_at);

CREATE TABLE events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type       text NOT NULL,
  payload          jsonb NOT NULL,
  idempotency_key  text,
  request_hash     bytea,                -- detects a reused key with a different body
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE deliveries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id          uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  endpoint_id       uuid NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'delivering', 'succeeded', 'dead')),
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  lease_token       uuid,               -- fencing token for the current claim
  lease_expires_at  timestamptz,
  last_status_code  integer,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  UNIQUE (event_id, endpoint_id)
);
-- The two partial indexes the claim query relies on.
CREATE INDEX deliveries_due     ON deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX deliveries_expired ON deliveries (lease_expires_at) WHERE status = 'delivering';
CREATE INDEX deliveries_listing ON deliveries (tenant_id, created_at DESC, id DESC);
CREATE INDEX deliveries_endpoint ON deliveries (endpoint_id, status);

CREATE TABLE delivery_attempts (
  id                bigserial PRIMARY KEY,
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  delivery_id       uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt           integer NOT NULL,
  started_at        timestamptz NOT NULL,
  duration_ms       integer NOT NULL,
  status_code       integer,
  error             text,
  response_snippet  text
);
CREATE INDEX delivery_attempts_delivery ON delivery_attempts (delivery_id, attempt);

-- Row-level security on every tenant-owned table the API touches.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['endpoints', 'events', 'deliveries', 'delivery_attempts', 'api_keys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hookrelay_tenant', t);
  END LOOP;
END
$$;

GRANT USAGE, SELECT ON SEQUENCE delivery_attempts_id_seq TO hookrelay_tenant;
GRANT SELECT ON tenants TO hookrelay_tenant;
