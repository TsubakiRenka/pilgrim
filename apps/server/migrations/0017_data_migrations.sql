-- 0017：数据迁移台账（可 dry-run、可续跑、幂等）
CREATE TABLE IF NOT EXISTS data_migrations (
  id text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','completed','failed','needs_review')),
  dry_run boolean NOT NULL DEFAULT false,
  total_items integer NOT NULL DEFAULT 0,
  processed_items integer NOT NULL DEFAULT 0,
  failed_items integer NOT NULL DEFAULT 0,
  needs_review_items integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  completed_at timestamptz,
  last_error text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, tenant_id)
);
CREATE INDEX IF NOT EXISTS data_migrations_status_idx ON data_migrations (status, updated_at DESC);

CREATE TABLE IF NOT EXISTS data_migration_items (
  id uuid PRIMARY KEY,
  migration_id text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  item_type text NOT NULL,
  item_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','completed','failed','skipped','needs_review')),
  attempts integer NOT NULL DEFAULT 0,
  error text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (migration_id, tenant_id, item_type, item_id)
);
CREATE INDEX IF NOT EXISTS data_migration_items_status_idx
  ON data_migration_items (migration_id, tenant_id, status);