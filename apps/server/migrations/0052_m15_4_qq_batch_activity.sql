-- 0052：M15.4 QQ 有界批量窗口与话题摘要状态字段（仅 Expand，不重写 0051）
ALTER TABLE social_group_states
  ADD COLUMN IF NOT EXISTS topic_summary text,
  ADD COLUMN IF NOT EXISTS pending_items jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS last_batch_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_direct_at timestamptz,
  ADD COLUMN IF NOT EXISTS account_generation text;

-- B站自主活动：记录最近一次调度选择与结果（供跨进程恢复与成本观测；不复制核心活动表）
CREATE TABLE IF NOT EXISTS bilibili_autonomy_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  trigger_source text NOT NULL DEFAULT 'scheduler',
  mode text NOT NULL DEFAULT 'popular',
  status text NOT NULL CHECK (status IN ('planned','skipped','blocked','failed','completed')),
  reason_code text,
  candidate jsonb NOT NULL DEFAULT '{}',
  growth_activity_id uuid REFERENCES growth_activities(id) ON DELETE SET NULL,
  model_calls integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bilibili_autonomy_runs_idx
  ON bilibili_autonomy_runs (tenant_id, plugin_instance_id, created_at DESC);
