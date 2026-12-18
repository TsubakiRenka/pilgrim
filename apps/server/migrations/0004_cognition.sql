-- M3：记忆、兴趣、目标、关系、认知提案、删除任务
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS relationship_states (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','repair_pending','paused_by_user','ended_by_user','archived')),
  communication_preferences jsonb NOT NULL DEFAULT '{}',
  boundaries jsonb NOT NULL DEFAULT '[]',
  shared_context_refs jsonb NOT NULL DEFAULT '[]',
  commitments jsonb NOT NULL DEFAULT '[]',
  interaction_summary_ref uuid,
  last_interaction_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, user_id)
);

CREATE TABLE IF NOT EXISTS memory_records (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  memory_type text NOT NULL
    CHECK (memory_type IN ('episodic','semantic','procedural','preference','relationship','diary')),
  status text NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('candidate','validated','active','superseded','retracted','tombstoned')),
  content text NOT NULL,
  normalized_claims jsonb NOT NULL DEFAULT '[]',
  provenance_type text NOT NULL,
  source_refs jsonb NOT NULL DEFAULT '[]',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  derived_from jsonb NOT NULL DEFAULT '[]',
  relation_refs jsonb NOT NULL DEFAULT '[]',
  confidence numeric(4,3) NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
  importance numeric(4,3) NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
  valid_from timestamptz,
  valid_until timestamptz,
  retention_class text NOT NULL DEFAULT 'standard',
  privacy_scope text NOT NULL DEFAULT 'agent_local'
    CHECK (privacy_scope IN ('local_only','agent_local','user_shared','tenant_shared')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS memory_scope_idx ON memory_records (tenant_id, agent_id, status);
CREATE INDEX IF NOT EXISTS memory_user_idx ON memory_records (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS memory_type_idx ON memory_records (tenant_id, memory_type, status);

CREATE TABLE IF NOT EXISTS memory_embeddings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  memory_id uuid NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  provider_id text,
  model text NOT NULL,
  dim integer NOT NULL,
  embedding vector(1536) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (memory_id, model)
);

CREATE TABLE IF NOT EXISTS interest_profiles (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  topic_key text NOT NULL,
  display_name text NOT NULL,
  state text NOT NULL DEFAULT 'discovered'
    CHECK (state IN ('discovered','exploring','established','dormant','archived')),
  affinity numeric(4,3) NOT NULL DEFAULT 0.5 CHECK (affinity >= 0 AND affinity <= 1),
  curiosity numeric(4,3) NOT NULL DEFAULT 0.5 CHECK (curiosity >= 0 AND curiosity <= 1),
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  exploration_count integer NOT NULL DEFAULT 0,
  last_explored_at timestamptz,
  next_review_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, topic_key)
);

CREATE TABLE IF NOT EXISTS goals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  origin text NOT NULL CHECK (origin IN ('curiosity','identity','user_request','relationship','maintenance')),
  state text NOT NULL DEFAULT 'proposed',
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  success_criteria jsonb NOT NULL DEFAULT '[]',
  constraints jsonb NOT NULL DEFAULT '[]',
  priority integer NOT NULL DEFAULT 0,
  resource_budget jsonb NOT NULL DEFAULT '{}',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  dependency_goal_ids uuid[] NOT NULL DEFAULT '{}',
  due_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS goals_state_idx ON goals (tenant_id, agent_id, state);

CREATE TABLE IF NOT EXISTS world_states (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  scope_key text NOT NULL,
  facts jsonb NOT NULL DEFAULT '[]',
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, scope_key)
);

CREATE TABLE IF NOT EXISTS reflection_proposals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  target_type text NOT NULL
    CHECK (target_type IN ('identity','interest','relationship','memory','goal_strategy','world_state')),
  operation text NOT NULL CHECK (operation IN ('add','modify','retract','supersede','recompute')),
  proposed_patch jsonb NOT NULL,
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  confidence numeric(4,3) NOT NULL DEFAULT 0.5,
  rationale text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'proposed'
    CHECK (state IN ('proposed','validating','approved','rejected','applied','superseded','rolled_back')),
  expected_target_version integer,
  policy_decision_id uuid,
  result_ref uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  applied_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proposals_state_idx ON reflection_proposals (tenant_id, state, target_type);

CREATE TABLE IF NOT EXISTS deletion_jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  user_id uuid,
  scope jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  receipt jsonb NOT NULL DEFAULT '{}',
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
