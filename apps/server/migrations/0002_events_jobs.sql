-- M1：事件、Outbox/Inbox、Job、死信、审计
CREATE TABLE IF NOT EXISTS events (
  event_id uuid PRIMARY KEY,
  schema_version integer NOT NULL DEFAULT 1,
  event_type text NOT NULL,
  tenant_id uuid NOT NULL,
  agent_id uuid,
  user_id uuid,
  device_id uuid,
  session_id uuid,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL,
  partition_key text NOT NULL,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  producer text NOT NULL,
  correlation_id uuid,
  causation_id uuid,
  idempotency_key text,
  privacy jsonb NOT NULL DEFAULT '{}',
  payload jsonb NOT NULL,
  UNIQUE (tenant_id, event_id)
);
CREATE INDEX IF NOT EXISTS events_agg_idx ON events (tenant_id, aggregate_type, aggregate_id, aggregate_version);
CREATE INDEX IF NOT EXISTS events_time_idx ON events (tenant_id, occurred_at);
CREATE INDEX IF NOT EXISTS events_type_idx ON events (tenant_id, event_type);

CREATE TABLE IF NOT EXISTS outbox (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  topic text NOT NULL,
  partition_key text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','dead')),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  locked_by text,
  locked_until timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (tenant_id, event_id, topic)
);
CREATE INDEX IF NOT EXISTS outbox_due_idx ON outbox (status, available_at);

CREATE TABLE IF NOT EXISTS inbox (
  consumer_name text NOT NULL,
  event_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  result_ref text,
  PRIMARY KEY (consumer_name, event_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  job_type text NOT NULL,
  aggregate_id uuid,
  partition_key text,
  idempotency_key text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','succeeded','failed','dead','cancelled','expired')),
  priority integer NOT NULL DEFAULT 100,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8,
  available_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  locked_by text,
  locked_until timestamptz,
  last_error_code text,
  last_error_detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS jobs_due_idx ON jobs (status, available_at, priority);
CREATE INDEX IF NOT EXISTS jobs_type_idx ON jobs (tenant_id, job_type, status);

CREATE TABLE IF NOT EXISTS dead_letters (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid,
  job_id uuid,
  consumer_name text,
  error_code text NOT NULL,
  error_detail text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  requeued_at timestamptz
);
CREATE INDEX IF NOT EXISTS dead_letters_time_idx ON dead_letters (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_records (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user','agent_runtime','worker','admin','system')),
  actor_id text NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  decision_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('success','denied','failure')),
  reason_code text,
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  metadata_redacted jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS audit_tenant_time_idx ON audit_records (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_action_idx ON audit_records (tenant_id, action);
