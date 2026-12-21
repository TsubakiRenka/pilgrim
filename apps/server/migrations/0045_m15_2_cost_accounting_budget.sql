-- 0045：M15.2 B1/B2 全操作调用归属（callId/attemptId）、可配置多作用域预算与未知结果对账。
-- 只做增量列/表/索引/约束变更；不改写既有记录语义（旧用量行 call_id/attempt_id 保持 NULL）。
ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS call_id uuid,
  ADD COLUMN IF NOT EXISTS attempt_id uuid,
  ADD COLUMN IF NOT EXISTS goal_id uuid,
  ADD COLUMN IF NOT EXISTS media_session_id uuid,
  ADD COLUMN IF NOT EXISTS route_id uuid,
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS cache_input_tokens integer CHECK (cache_input_tokens IS NULL OR cache_input_tokens >= 0),
  ADD COLUMN IF NOT EXISTS image_count integer CHECK (image_count IS NULL OR image_count >= 0),
  ADD COLUMN IF NOT EXISTS audio_seconds numeric(12,3) CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  ADD COLUMN IF NOT EXISTS tts_characters integer CHECK (tts_characters IS NULL OR tts_characters >= 0),
  ADD COLUMN IF NOT EXISTS measurement_source text NOT NULL DEFAULT 'estimated'
    CHECK (measurement_source IN ('estimated','provider','reconciled')),
  ADD COLUMN IF NOT EXISTS result_status text NOT NULL DEFAULT 'succeeded'
    CHECK (result_status IN ('succeeded','failed','pending_reconcile'));

UPDATE usage_records
   SET measurement_source = CASE WHEN usage_estimated = false THEN 'provider' ELSE 'estimated' END
 WHERE measurement_source = 'estimated' AND usage_estimated = false;

-- 一次真实发出的供应商尝试只能结算一次（重复回执/重投不得生成第二笔费用）。
CREATE UNIQUE INDEX IF NOT EXISTS usage_records_attempt_unique
  ON usage_records (tenant_id, attempt_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_call_idx
  ON usage_records (tenant_id, call_id) WHERE call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_goal_idx
  ON usage_records (tenant_id, goal_id) WHERE goal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_plugin_instance_idx
  ON usage_records (tenant_id, plugin_instance_id) WHERE plugin_instance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_media_session_idx
  ON usage_records (tenant_id, media_session_id) WHERE media_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_records_user_task_idx
  ON usage_records (tenant_id, user_id, task_type, created_at DESC);

ALTER TABLE usage_budget_reservations
  ADD COLUMN IF NOT EXISTS attempt_id uuid,
  ADD COLUMN IF NOT EXISTS call_id uuid,
  ADD COLUMN IF NOT EXISTS correlation_id text,
  ADD COLUMN IF NOT EXISTS agent_id uuid,
  ADD COLUMN IF NOT EXISTS user_id uuid,
  ADD COLUMN IF NOT EXISTS goal_id uuid,
  ADD COLUMN IF NOT EXISTS plugin_instance_id uuid,
  ADD COLUMN IF NOT EXISTS media_session_id uuid,
  ADD COLUMN IF NOT EXISTS source text,
  ADD COLUMN IF NOT EXISTS task_type text,
  ADD COLUMN IF NOT EXISTS route_id uuid,
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS pricing_known boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS price_version text,
  ADD COLUMN IF NOT EXISTS currency text,
  ADD COLUMN IF NOT EXISTS period_start timestamptz,
  ADD COLUMN IF NOT EXISTS period_end timestamptz,
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS released_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

UPDATE usage_budget_reservations
   SET period_start = COALESCE(period_start, (budget_day::timestamp AT TIME ZONE 'UTC')),
       period_end = COALESCE(period_end, ((budget_day + 1)::timestamp AT TIME ZONE 'UTC'))
 WHERE period_start IS NULL OR period_end IS NULL;

ALTER TABLE usage_budget_reservations
  DROP CONSTRAINT IF EXISTS usage_budget_reservations_status_check;
ALTER TABLE usage_budget_reservations
  ADD CONSTRAINT usage_budget_reservations_status_check
  CHECK (status IN ('reserved','settled','settled_unknown','released','pending_reconcile'));
CREATE UNIQUE INDEX IF NOT EXISTS usage_budget_reservations_attempt_unique
  ON usage_budget_reservations (tenant_id, attempt_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_budget_reservations_scope_idx
  ON usage_budget_reservations (tenant_id, status, created_at DESC);

-- 多作用域预算限额：tenant / agent / user / task_category / goal / plugin_instance / media_session / call。
-- 周期按配置时区计算并保存 UTC 起止；未设置(NULL)不等于额度为零。
CREATE TABLE IF NOT EXISTS usage_budget_limits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  scope_type text NOT NULL CHECK (scope_type IN ('tenant','agent','user','task_category','goal','plugin_instance','media_session','call')),
  scope_id text NOT NULL,
  period text NOT NULL CHECK (period IN ('day','month','call')),
  limit_usd numeric(14,6) NOT NULL CHECK (limit_usd >= 0),
  currency text NOT NULL DEFAULT 'USD',
  timezone text NOT NULL DEFAULT 'UTC',
  hard_cap boolean NOT NULL DEFAULT true,
  reserve_for_foreground_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (reserve_for_foreground_usd >= 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, scope_type, scope_id, period, currency)
);
CREATE INDEX IF NOT EXISTS usage_budget_limits_tenant_idx
  ON usage_budget_limits (tenant_id, enabled);

-- 每次预留对应命中的每一条限额（含隐含租户日预算 config:tenant:day），用于按限额统计占用。
CREATE TABLE IF NOT EXISTS usage_budget_reservation_limits (
  reservation_id uuid NOT NULL REFERENCES usage_budget_reservations(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  limit_key text NOT NULL,
  limit_id uuid REFERENCES usage_budget_limits(id) ON DELETE SET NULL,
  scope_type text NOT NULL,
  scope_id text NOT NULL,
  period text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  limit_usd numeric(14,6) NOT NULL CHECK (limit_usd >= 0),
  reserved_usd numeric(14,6) NOT NULL CHECK (reserved_usd >= 0),
  PRIMARY KEY (reservation_id, limit_key)
);
CREATE INDEX IF NOT EXISTS usage_budget_reservation_limits_scope_idx
  ON usage_budget_reservation_limits (tenant_id, limit_key, period_start);

-- 核算差异/限额告警（保留原始账目，不覆盖已结算用量）。
CREATE TABLE IF NOT EXISTS usage_budget_incidents (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  reservation_id uuid REFERENCES usage_budget_reservations(id) ON DELETE SET NULL,
  attempt_id uuid,
  kind text NOT NULL CHECK (kind IN ('over_reserved','limit_exceeded','unknown_price','pending_reconcile','manual_reconcile')),
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_budget_incidents_tenant_idx
  ON usage_budget_incidents (tenant_id, created_at DESC);

-- Job 持久化关联根与自身根标识，进程重启后仍能按原记录接续归属。
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS correlation_id uuid,
  ADD COLUMN IF NOT EXISTS root_id uuid;
UPDATE jobs SET correlation_id = id WHERE correlation_id IS NULL;
UPDATE jobs SET root_id = COALESCE(root_id, correlation_id, id) WHERE root_id IS NULL;
CREATE INDEX IF NOT EXISTS jobs_correlation_idx
  ON jobs (tenant_id, correlation_id) WHERE correlation_id IS NOT NULL;