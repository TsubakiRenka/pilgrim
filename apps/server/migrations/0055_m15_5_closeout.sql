-- M15.5 收尾增量（只增不改历史数据/已应用结构，可回滚，保持 M15.5 版本号）
-- 1) 混合认知调用链追踪：只保存结构化步骤、路由/用量/原因码，不保存原始提示词或消息正文。
CREATE TABLE IF NOT EXISTS cognitive_traces (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  conversation_id uuid,
  turn_id uuid,
  trigger_message_id uuid,
  trace_id uuid NOT NULL,
  task_id uuid NOT NULL,
  mode text NOT NULL,
  decision jsonb NOT NULL DEFAULT '{}'::jsonb,
  steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  final_tier text,
  status text NOT NULL CHECK (status IN ('completed','degraded','cancelled','failed','budget_stopped')),
  result_message_id uuid,
  duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cognitive_traces_scope_idx ON cognitive_traces (tenant_id, agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cognitive_traces_trace_idx ON cognitive_traces (tenant_id, trace_id);

-- 2) 后台任务暂停/取消控制（running 任务的取消通过 cancel_requested_at + worker 租约/模型信号生效）。
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS paused_at timestamptz;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_status_check') THEN
    ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
  END IF;
  ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
    CHECK (status IN ('pending','running','paused','succeeded','failed','retrying','dead','cancelled','expired'));
END $$;

-- 3) 兴趣来源细分：区分用户兴趣/用户委托/共同兴趣/主体自身兴趣/临时好奇；历史行按 owner_type 兼容回填。
ALTER TABLE interest_profiles ADD COLUMN IF NOT EXISTS source_kind text NOT NULL DEFAULT 'unknown';
UPDATE interest_profiles
   SET source_kind = CASE owner_type
     WHEN 'user' THEN 'user_interest'
     WHEN 'agent' THEN 'self_interest'
     WHEN 'joint' THEN 'joint_interest'
     ELSE 'unknown' END
 WHERE source_kind = 'unknown';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'interest_profiles_source_kind_check') THEN
    ALTER TABLE interest_profiles ADD CONSTRAINT interest_profiles_source_kind_check
      CHECK (source_kind IN ('unknown','user_interest','user_delegation','joint_interest','self_interest','temporary_curiosity'));
  END IF;
END $$;

-- 4) 本地模型独立并发/时长槽位（与云端货币预算无关；不消耗云端预算）。
CREATE TABLE IF NOT EXISTS local_model_inflight (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  connection_id uuid NOT NULL,
  attempt_id text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (tenant_id, attempt_id)
);
CREATE INDEX IF NOT EXISTS local_model_inflight_conn_idx ON local_model_inflight (tenant_id, connection_id, expires_at);
