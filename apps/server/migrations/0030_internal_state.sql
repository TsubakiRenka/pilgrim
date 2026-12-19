-- M9 持续内部状态（independent bounded internal state）
-- 只保存可失效引用、计数、短期表达情绪与下一次复审时间；不保存人格/关系/记忆/知识原文。
-- 使用普通表，不使用永久对象扩展（M9 方案明确避免 polymorphic JSONB）。
CREATE TABLE IF NOT EXISTS internal_states (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  visibility_scope text NOT NULL CHECK (visibility_scope IN ('private','group','internal')),
  group_id text,
  current_focus_ref jsonb,
  open_question_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  recent_experience_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  activity_level double precision NOT NULL DEFAULT 0.2 CHECK (activity_level >= 0 AND activity_level <= 1),
  cognitive_load double precision NOT NULL DEFAULT 0 CHECK (cognitive_load >= 0 AND cognitive_load <= 1),
  expressive_mood jsonb,
  next_review_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_event_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (visibility_scope = 'group' AND group_id IS NOT NULL AND length(group_id) > 0)
    OR (visibility_scope IN ('private','internal') AND group_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS internal_states_scope_uq
  ON internal_states (tenant_id, agent_id, user_id, visibility_scope, COALESCE(group_id, ''));

CREATE INDEX IF NOT EXISTS internal_states_due_idx
  ON internal_states (next_review_at)
  WHERE next_review_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS internal_states_tenant_user_idx
  ON internal_states (tenant_id, user_id, visibility_scope);

CREATE INDEX IF NOT EXISTS internal_states_tenant_agent_idx
  ON internal_states (tenant_id, agent_id, updated_at DESC);

-- 回滚：本迁移只新增 internal_states 表与索引，不修改既有表；回滚可执行
-- DROP TABLE IF EXISTS internal_states;