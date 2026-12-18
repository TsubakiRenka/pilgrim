-- 0016：用量价格/成本字段（M7.1 R-05）。旧记录默认 cost_known=false（未知成本）。
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS cost numeric(18,6);
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS cost_currency text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS price_version text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS cost_known boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS usage_cost_unknown_idx
  ON usage_records (tenant_id, agent_id, created_at DESC)
  WHERE cost_known = false;