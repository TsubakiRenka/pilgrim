-- M5：数据导出任务
CREATE TABLE IF NOT EXISTS privacy_exports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  types text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','expired')),
  file_ref text,
  bytes integer,
  error text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exports_user_idx ON privacy_exports (tenant_id, user_id, created_at DESC);
