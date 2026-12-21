-- M15.2 A3：插件实例生命周期、幂等创建、样例运行/用量与实例额度。
-- 迁移递增：不改写既有迁移；可在旧库 0043 上直接升级，并可重复执行。

-- 创建实例幂等键（仅同租户唯一；空值不参与唯一约束，兼容旧实例）。
ALTER TABLE plugin_instances ADD COLUMN IF NOT EXISTS client_request_id text;
CREATE UNIQUE INDEX IF NOT EXISTS plugin_instances_tenant_client_request_idx
  ON plugin_instances (tenant_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

-- 实例额度：NULL 表示“未设置”，0 表示“额度为零”，不可混用。
CREATE TABLE IF NOT EXISTS plugin_instance_quotas (
  instance_id uuid PRIMARY KEY REFERENCES plugin_instances(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  max_calls_per_day integer CHECK (max_calls_per_day IS NULL OR max_calls_per_day >= 0),
  max_background_per_hour integer CHECK (max_background_per_hour IS NULL OR max_background_per_hour >= 0),
  max_cost_usd_per_day numeric(14,6) CHECK (max_cost_usd_per_day IS NULL OR max_cost_usd_per_day >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 插件调用/样例运行流水：服务端记录，插件不可自报账单归属；重启后仍用于额度与用量展示。
CREATE TABLE IF NOT EXISTS plugin_call_logs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  capability_key text,
  source text NOT NULL DEFAULT 'host'
    CHECK (source IN ('host', 'plugin', 'trial', 'background')),
  status text NOT NULL CHECK (status IN ('succeeded', 'failed', 'denied')),
  error_code text,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plugin_call_logs_instance_time_idx
  ON plugin_call_logs (tenant_id, plugin_instance_id, created_at DESC);

-- 插件经宿主调用模型只记在所属实例下，用于实例费用额度核算（不由插件自报）。
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS plugin_instance_id uuid;
CREATE INDEX IF NOT EXISTS usage_records_plugin_instance_time_idx
  ON usage_records (tenant_id, plugin_instance_id, created_at DESC)
  WHERE plugin_instance_id IS NOT NULL;