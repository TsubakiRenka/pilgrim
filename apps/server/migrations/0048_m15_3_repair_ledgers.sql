-- M15.3 R03/R05：统一预算分类、插件实例额度并发预留与计价币种快照。
-- 迁移只做向后兼容扩列/建表；旧记录保持可用，不修改历史用量数值。

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS budget_category TEXT;

UPDATE usage_records
   SET budget_category = task_type
 WHERE budget_category IS NULL;

CREATE INDEX IF NOT EXISTS idx_usage_records_budget_category_period
  ON usage_records (tenant_id, budget_category, created_at);

ALTER TABLE usage_budget_reservations
  ADD COLUMN IF NOT EXISTS budget_category TEXT;

UPDATE usage_budget_reservations
   SET budget_category = task_type
 WHERE budget_category IS NULL;

-- 插件实例额度预留：次数、后台频率与金额共享一次消费，不重复扣减。
CREATE TABLE IF NOT EXISTS plugin_instance_quota_reservations (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  plugin_instance_id UUID NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('plugin', 'background')),
  reserved_calls INTEGER NOT NULL DEFAULT 1 CHECK (reserved_calls > 0),
  reserved_usd NUMERIC(14, 8) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'released', 'pending_reconcile', 'settled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_plugin_quota_reservations_active
  ON plugin_instance_quota_reservations (tenant_id, plugin_instance_id, status, created_at);

-- 统一用量分类回填后，兼容旧代码按 task_type 写入的记录仍可通过 COALESCE 读取。
CREATE INDEX IF NOT EXISTS idx_usage_records_plugin_period
  ON usage_records (tenant_id, plugin_instance_id, created_at)
  WHERE plugin_instance_id IS NOT NULL;