-- 0012_m6_proactive.sql
-- M6：受控自主性（预算用量、目标下次规划时间、调度状态、扫描索引）。
-- DDL 幂等；不改动既有列语义。

CREATE TABLE IF NOT EXISTS goal_usage (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  goal_id uuid NOT NULL REFERENCES goals(id),
  model_calls integer NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cost numeric(12,6) NOT NULL DEFAULT 0,
  duration_ms bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, goal_id)
);
CREATE INDEX IF NOT EXISTS goal_usage_agent_idx ON goal_usage (tenant_id, agent_id, goal_id);

ALTER TABLE goals
  ADD COLUMN IF NOT EXISTS next_plan_at timestamptz;

CREATE TABLE IF NOT EXISTS scheduler_state (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  last_tick_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS interest_review_due_idx
  ON interest_profiles (tenant_id, next_review_at)
  WHERE next_review_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS goals_plan_due_idx
  ON goals (tenant_id, state, next_plan_at);
CREATE INDEX IF NOT EXISTS goals_due_idx
  ON goals (tenant_id, state, due_at)
  WHERE due_at IS NOT NULL;

-- 主动消息未读/最新查询辅助索引（meta 内 proactive 标记）。
CREATE INDEX IF NOT EXISTS messages_proactive_idx
  ON messages (tenant_id, conversation_id, created_at DESC)
  WHERE (meta->>'proactive') = 'true' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS events_proactive_idx
  ON events (tenant_id, agent_id, user_id, event_type, occurred_at DESC);