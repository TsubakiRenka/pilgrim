-- M12 从疑问到可引用知识：研究问题、问题证据、研究步骤、消息引用
-- 仅新增四表与索引/约束；不改旧表结构与数据；不启用 0028 草稿。

CREATE TABLE IF NOT EXISTS research_questions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  visibility_scope text NOT NULL DEFAULT 'private' CHECK (visibility_scope = 'private'),
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 500),
  question_key text NOT NULL CHECK (char_length(question_key) = 64),
  stop_condition text NOT NULL CHECK (char_length(stop_condition) BETWEEN 1 AND 500),
  state text NOT NULL DEFAULT 'open' CHECK (state IN (
    'open','researching','answered','conflicted','insufficient','stale','expired','cancelled'
  )),
  reason_code text,
  conclusion text CHECK (conclusion IS NULL OR char_length(conclusion) BETWEEN 1 AND 4000),
  missing_evidence text CHECK (missing_evidence IS NULL OR char_length(missing_evidence) BETWEEN 1 AND 1000),
  remaining_questions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(remaining_questions) = 'array'),
  max_rounds integer NOT NULL DEFAULT 3 CHECK (max_rounds BETWEEN 1 AND 10),
  rounds_used integer NOT NULL DEFAULT 0 CHECK (rounds_used >= 0 AND rounds_used <= max_rounds),
  max_model_calls integer NOT NULL DEFAULT 1 CHECK (max_model_calls BETWEEN 0 AND 5),
  model_calls_used integer NOT NULL DEFAULT 0 CHECK (model_calls_used >= 0 AND model_calls_used <= max_model_calls),
  deadline_at timestamptz NOT NULL,
  answered_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS research_questions_active_uidx
  ON research_questions (tenant_id, agent_id, user_id, question_key)
  WHERE state IN ('open','researching','answered','conflicted','insufficient','stale');

CREATE INDEX IF NOT EXISTS research_questions_owner_idx
  ON research_questions (tenant_id, agent_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS research_questions_state_idx
  ON research_questions (tenant_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS research_question_evidence (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES research_questions(id) ON DELETE CASCADE,
  knowledge_item_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  knowledge_evidence_id uuid NOT NULL REFERENCES knowledge_evidence(id) ON DELETE CASCADE,
  external_source_id uuid NOT NULL REFERENCES external_sources(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('support','refute')),
  knowledge_status text NOT NULL CHECK (knowledge_status IN ('supported','validated','conflicted')),
  citation_index integer NOT NULL CHECK (citation_index BETWEEN 1 AND 20),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (question_id, citation_index),
  UNIQUE (question_id, knowledge_evidence_id, role)
);
CREATE INDEX IF NOT EXISTS research_question_evidence_question_idx
  ON research_question_evidence (question_id, citation_index);

CREATE TABLE IF NOT EXISTS research_steps (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES research_questions(id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  step_no smallint NOT NULL CHECK (step_no BETWEEN 1 AND 20),
  step_kind text NOT NULL CHECK (step_kind IN (
    'search_knowledge','search_sources','evaluate_evidence','generate_answer'
  )),
  outcome text NOT NULL CHECK (outcome IN (
    'found','missing','sufficient','conflict','no_evidence','skipped','failed'
  )),
  reason_code text,
  evidence_count integer NOT NULL DEFAULT 0 CHECK (evidence_count >= 0),
  independent_support_count integer NOT NULL DEFAULT 0 CHECK (independent_support_count >= 0),
  independent_refute_count integer NOT NULL DEFAULT 0 CHECK (independent_refute_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_no)
);
CREATE INDEX IF NOT EXISTS research_steps_question_idx
  ON research_steps (question_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_citations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  question_id uuid REFERENCES research_questions(id) ON DELETE SET NULL,
  knowledge_item_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  knowledge_evidence_id uuid NOT NULL REFERENCES knowledge_evidence(id) ON DELETE CASCADE,
  external_source_id uuid NOT NULL REFERENCES external_sources(id) ON DELETE CASCADE,
  citation_index integer NOT NULL CHECK (citation_index BETWEEN 1 AND 20),
  evidence_role text NOT NULL CHECK (evidence_role IN ('support','refute')),
  knowledge_status text NOT NULL CHECK (knowledge_status IN ('supported','validated','conflicted')),
  invalidated_at timestamptz,
  invalid_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, citation_index),
  UNIQUE (message_id, knowledge_evidence_id)
);
CREATE INDEX IF NOT EXISTS message_citations_message_idx
  ON message_citations (message_id, citation_index) WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS message_citations_knowledge_idx
  ON message_citations (tenant_id, knowledge_item_id) WHERE invalidated_at IS NULL;