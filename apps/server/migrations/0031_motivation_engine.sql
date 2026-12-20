-- M10 动机引擎（Motivation Engine）
-- 只保存短问题模板、可失效引用与状态机；不保存对话正文、提示词或密钥。
CREATE TABLE IF NOT EXISTS motivation_candidates (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  visibility_scope text NOT NULL DEFAULT 'private'
    CHECK (visibility_scope IN ('private','group','internal')),
  group_id text,
  motivation text NOT NULL
    CHECK (motivation IN ('user_request','uncertainty_reduction','interest_exploration','commitment','strategy_improvement')),
  initiated_by text NOT NULL
    CHECK (initiated_by IN ('user','agent','system')),
  question text NOT NULL CHECK (char_length(question) >= 1 AND char_length(question) <= 300),
  question_key text NOT NULL,
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence_refs) = 'array'),
  evidence_version text NOT NULL,
  stop_condition text NOT NULL CHECK (char_length(stop_condition) >= 1 AND char_length(stop_condition) <= 300),
  state text NOT NULL DEFAULT 'candidate'
    CHECK (state IN ('candidate','linked','deferred','revoked','expired')),
  priority integer NOT NULL DEFAULT 50 CHECK (priority >= 0 AND priority <= 100),
  goal_id uuid REFERENCES goals(id) ON DELETE SET NULL,
  trigger_event_id uuid,
  trigger_event_type text,
  next_review_at timestamptz NOT NULL,
  review_deadline timestamptz NOT NULL,
  reason_code text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (visibility_scope = 'group' AND group_id IS NOT NULL AND char_length(group_id) > 0)
    OR (visibility_scope IN ('private','internal') AND group_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS motivation_candidates_active_uidx
  ON motivation_candidates (
    tenant_id, agent_id, user_id, visibility_scope, COALESCE(group_id, ''), motivation, question_key
  )
  WHERE state IN ('candidate','linked','deferred');

CREATE INDEX IF NOT EXISTS motivation_candidates_due_idx
  ON motivation_candidates (tenant_id, agent_id, user_id, state, next_review_at);

CREATE INDEX IF NOT EXISTS motivation_candidates_goal_idx
  ON motivation_candidates (tenant_id, goal_id);

-- 扩展目标动机枚举：保留 0020 旧五值，新增 M10 四值；保留 v03_fill_goal_fields() 触发器。
ALTER TABLE goals DROP CONSTRAINT IF EXISTS goals_motivation_check;
ALTER TABLE goals ADD CONSTRAINT goals_motivation_check
  CHECK (
    motivation IS NULL OR motivation IN (
      'curiosity','identity','user_request','relationship','maintenance',
      'uncertainty_reduction','interest_exploration','commitment','strategy_improvement'
    )
  );

-- 回滚：DROP TABLE IF EXISTS motivation_candidates; 并把 goals_motivation_check 恢复为 0020 的旧五值枚举。