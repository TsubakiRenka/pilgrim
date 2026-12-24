-- M15.5.2 第一阶段收尾：仅追加列/表，不改动 0057/0058 已提交迁移。
-- 1) 生活数据自动闭环：日记 L1 素材留痕、成长/共同经历合并来源与派生元数据。
ALTER TABLE growth_day_journals
  ADD COLUMN IF NOT EXISTS l1_material jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE growth_moments
  ADD COLUMN IF NOT EXISTS merged_from jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS derivation jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE shared_experiences
  ADD COLUMN IF NOT EXISTS merged_from jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS derivation jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 2) 订阅自动更新调度与失败退避状态（旧 active revision 仍保留）。
ALTER TABLE network_proxy_subscriptions
  ADD COLUMN IF NOT EXISTS refresh_interval_minutes integer NOT NULL DEFAULT 360,
  ADD COLUMN IF NOT EXISTS next_refresh_at timestamptz,
  ADD COLUMN IF NOT EXISTS consecutive_failures integer NOT NULL DEFAULT 0;

-- 旧行补一个保守的下次刷新时间，避免升级后立刻批量抓取。
UPDATE network_proxy_subscriptions
SET next_refresh_at = COALESCE(next_refresh_at, updated_at + interval '360 minutes')
WHERE next_refresh_at IS NULL;

CREATE INDEX IF NOT EXISTS network_proxy_subscriptions_next_refresh_idx
  ON network_proxy_subscriptions (tenant_id, next_refresh_at)
  WHERE deleted_at IS NULL;

-- 3) Mihomo 节点延迟/故障状态（仅元数据，不保存节点凭据）。
CREATE TABLE IF NOT EXISTS mihomo_node_health (
  tenant_id uuid NOT NULL,
  group_name text NOT NULL,
  node_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('healthy', 'unhealthy', 'unknown')),
  latency_ms integer,
  last_error_code text,
  last_error_message text,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_checked_at timestamptz NOT NULL DEFAULT now(),
  last_ok_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_name, node_name)
);

CREATE INDEX IF NOT EXISTS mihomo_node_health_status_idx
  ON mihomo_node_health (tenant_id, group_name, status, updated_at DESC);
