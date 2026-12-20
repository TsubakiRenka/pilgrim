-- 0036：M13 反馈修正与偏好版本。
-- 保留旧 message_feedback/reflection_proposals 数据，不回填；新表均带 owner/agent 隔离与删除级联。

-- 1) 扩展消息反馈：保留旧字段，不重写旧数据
ALTER TABLE message_feedback
  ADD COLUMN IF NOT EXISTS category text
    CHECK (category IS NULL OR category IN ('tone','format','timing','topic','boundary','interaction','other')),
  ADD COLUMN IF NOT EXISTS scope_kind text
    CHECK (scope_kind IS NULL OR scope_kind IN ('global','conversation','occasion')),
  ADD COLUMN IF NOT EXISTS scope_key text,
  ADD COLUMN IF NOT EXISTS explicit_request boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS target_kind text
    CHECK (target_kind IS NULL OR target_kind IN ('preference','memory')),
  ADD COLUMN IF NOT EXISTS proposal_id uuid REFERENCES reflection_proposals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS target_memory_id uuid REFERENCES memory_records(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS client_request_id text;

-- status 需要支持“待确认提案”：awaiting_confirmation / rejected
ALTER TABLE message_feedback DROP CONSTRAINT IF EXISTS message_feedback_status_check;
ALTER TABLE message_feedback
  ADD CONSTRAINT message_feedback_status_check
  CHECK (status IN ('pending','awaiting_confirmation','applied','skipped','failed','rejected'));

CREATE UNIQUE INDEX IF NOT EXISTS message_feedback_client_req_uidx
  ON message_feedback (tenant_id, agent_id, user_id, client_request_id)
  WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_feedback_proposal_idx
  ON message_feedback (tenant_id, proposal_id)
  WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_feedback_owner_idx
  ON message_feedback (tenant_id, agent_id, user_id, created_at DESC);

-- 2) 提案目标扩展（0004 中为内联 CHECK，先按实际约束名核对并重建）
ALTER TABLE reflection_proposals DROP CONSTRAINT IF EXISTS reflection_proposals_target_type_check;
ALTER TABLE reflection_proposals
  ADD CONSTRAINT reflection_proposals_target_type_check
  CHECK (target_type IN ('identity','interest','relationship','memory','goal_strategy','world_state','preference'));

-- 3) 偏好主题链与不可变版本
CREATE TABLE IF NOT EXISTS preference_profiles (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_key text NOT NULL CHECK (char_length(profile_key) = 64),
  category text NOT NULL
    CHECK (category IN ('tone','format','timing','topic','boundary','interaction','other')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','retracted')),
  current_version_no integer NOT NULL DEFAULT 0 CHECK (current_version_no >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, user_id, profile_key)
);
CREATE INDEX IF NOT EXISTS preference_profiles_owner_idx
  ON preference_profiles (tenant_id, agent_id, user_id, state, updated_at DESC);

CREATE TABLE IF NOT EXISTS preference_versions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES preference_profiles(id) ON DELETE CASCADE,
  version_no integer NOT NULL CHECK (version_no >= 1),
  statement text NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 600),
  normalized_claims jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(normalized_claims) = 'array'),
  category text NOT NULL
    CHECK (category IN ('tone','format','timing','topic','boundary','interaction','other')),
  scope_kind text NOT NULL CHECK (scope_kind IN ('global','conversation','occasion')),
  scope_key text,
  explicit_request boolean NOT NULL DEFAULT false,
  source_kind text NOT NULL
    CHECK (source_kind IN ('feedback','explicit_request','manual','rollback')),
  source_feedback_id uuid REFERENCES message_feedback(id) ON DELETE SET NULL,
  source_proposal_id uuid REFERENCES reflection_proposals(id) ON DELETE SET NULL,
  confidence numeric(4,3) NOT NULL DEFAULT 0.7 CHECK (confidence >= 0 AND confidence <= 1),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','superseded','retracted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  UNIQUE (profile_id, version_no),
  CONSTRAINT preference_versions_scope_chk CHECK (
    (scope_kind = 'global' AND scope_key IS NULL)
    OR (scope_kind IN ('conversation','occasion') AND scope_key IS NOT NULL AND scope_key <> '')
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS preference_versions_active_uidx
  ON preference_versions (profile_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS preference_versions_owner_idx
  ON preference_versions (tenant_id, agent_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS preference_versions_feedback_idx
  ON preference_versions (source_feedback_id) WHERE source_feedback_id IS NOT NULL;

-- 4) 记忆纠正历史（仅存用户自己的旧/新快照，删除记忆时级联）
CREATE TABLE IF NOT EXISTS memory_corrections (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_id uuid NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  proposal_id uuid REFERENCES reflection_proposals(id) ON DELETE SET NULL,
  feedback_id uuid REFERENCES message_feedback(id) ON DELETE SET NULL,
  old_content text NOT NULL,
  new_content text NOT NULL CHECK (char_length(new_content) BETWEEN 1 AND 4000),
  old_normalized_claims jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(old_normalized_claims) = 'array'),
  new_normalized_claims jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(new_normalized_claims) = 'array'),
  memory_version_before integer NOT NULL CHECK (memory_version_before >= 1),
  memory_version_after integer NOT NULL CHECK (memory_version_after > memory_version_before),
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied','rolled_back')),
  created_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz
);
CREATE INDEX IF NOT EXISTS memory_corrections_memory_idx
  ON memory_corrections (tenant_id, memory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS memory_corrections_owner_idx
  ON memory_corrections (tenant_id, agent_id, user_id, created_at DESC);