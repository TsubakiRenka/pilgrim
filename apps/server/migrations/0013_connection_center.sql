-- 0013：连接中心（Connections）、能力路由（Capability Routes）与能力调用用量字段
-- 只新增，不改旧迁移；DDL 幂等。

CREATE TABLE IF NOT EXISTS connections (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  connection_key text NOT NULL,
  display_name text NOT NULL,
  kind text NOT NULL DEFAULT 'model_api',
  adapter text NOT NULL,
  base_url text,
  auth_type text NOT NULL DEFAULT 'none',
  auth_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret_encrypted text,
  secret_hint text,
  secret_bound_base_url text,
  declared_capabilities jsonb NOT NULL DEFAULT '[]'::jsonb,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  data_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS connections_tenant_key_uq
  ON connections (tenant_id, connection_key)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS connections_tenant_enabled_idx
  ON connections (tenant_id, enabled)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS capability_routes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  route_name text NOT NULL,
  capability_key text NOT NULL,
  task_type text,
  primary_connection_id uuid NOT NULL REFERENCES connections(id),
  primary_model text,
  primary_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  fallback_chain jsonb NOT NULL DEFAULT '[]'::jsonb,
  constraints jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS capability_routes_tenant_name_uq
  ON capability_routes (tenant_id, route_name)
  WHERE deleted_at IS NULL;

-- 同一租户同一能力、同一任务类型最多一条默认路由（NULL 任务类型视作通用默认）。
CREATE UNIQUE INDEX IF NOT EXISTS capability_routes_default_uq
  ON capability_routes (tenant_id, capability_key, COALESCE(task_type, ''))
  WHERE is_default = true AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS capability_routes_lookup_idx
  ON capability_routes (tenant_id, capability_key, task_type)
  WHERE deleted_at IS NULL AND enabled = true;

-- 用量记录补充连接维度；保留 provider_id（写入 connection_key）兼容旧报表。
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS connection_id uuid;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS capability_key text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS usage_estimated boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS usage_connection_time_idx
  ON usage_records (tenant_id, connection_id, created_at DESC)
  WHERE connection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_capability_time_idx
  ON usage_records (tenant_id, capability_key, created_at DESC)
  WHERE capability_key IS NOT NULL;