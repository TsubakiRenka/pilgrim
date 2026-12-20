-- M11：行为选择与结果验证基础表（纯新增；不修改 0001–0033，不依赖 0028 草稿）。
CREATE TABLE IF NOT EXISTS behavior_candidates (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  visibility_scope text NOT NULL DEFAULT 'private'
    CHECK (visibility_scope IN ('private','group','internal')),
  group_id text,
  purpose text NOT NULL CHECK (purpose IN ('contact','read','external_action','internal_change')),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('event','schedule','attention','manual')),
  trigger_type text NOT NULL CHECK (char_length(trigger_type) BETWEEN 1 AND 120),
  trigger_event_id uuid,
  trigger_ref jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(trigger_ref) = 'object'),
  subject_type text CHECK (subject_type IN ('goal','interest','knowledge','relationship','observation','none')),
  subject_id uuid,
  goal_id uuid REFERENCES goals(id) ON DELETE SET NULL,
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 240),
  event_depth integer NOT NULL DEFAULT 0 CHECK (event_depth BETWEEN 0 AND 16),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','deferred','dispatched','awaiting_user','closed','expired')),
  reason_code text,
  next_review_at timestamptz,
  expires_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT behavior_candidates_scope_chk CHECK (
    (visibility_scope = 'group' AND group_id IS NOT NULL AND group_id <> '')
    OR (visibility_scope <> 'group' AND group_id IS NULL)
  ),
  CONSTRAINT behavior_candidates_audience_chk CHECK (
    purpose NOT IN ('contact','read','external_action')
    OR (user_id IS NOT NULL AND visibility_scope = 'private')
  ),
  CONSTRAINT behavior_candidates_review_chk CHECK (
    state NOT IN ('deferred','awaiting_user') OR next_review_at IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS behavior_candidates_active_uidx
  ON behavior_candidates (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    visibility_scope, COALESCE(group_id, ''), purpose, dedupe_key
  )
  WHERE state IN ('pending','deferred','dispatched','awaiting_user');

CREATE INDEX IF NOT EXISTS behavior_candidates_due_idx
  ON behavior_candidates (tenant_id, state, next_review_at)
  WHERE state IN ('pending','deferred');

CREATE INDEX IF NOT EXISTS behavior_candidates_lookup_idx
  ON behavior_candidates (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    purpose, dedupe_key, created_at DESC
  );
CREATE INDEX IF NOT EXISTS behavior_candidates_goal_idx
  ON behavior_candidates (tenant_id, goal_id);

CREATE TABLE IF NOT EXISTS behavior_decisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES behavior_candidates(id) ON DELETE CASCADE,
  decision_key text NOT NULL,
  candidate_version integer NOT NULL CHECK (candidate_version >= 1),
  outcome text NOT NULL CHECK (outcome IN ('idle','defer','propose','read','contact')),
  reason_code text NOT NULL CHECK (char_length(reason_code) BETWEEN 1 AND 100),
  policy_version text NOT NULL,
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(evidence_refs) = 'array'),
  constraint_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(constraint_snapshot) = 'object'),
  budget_bucket text,
  budget_units integer NOT NULL DEFAULT 0 CHECK (budget_units >= 0),
  next_review_at timestamptz,
  expires_at timestamptz,
  correlation_id uuid,
  decided_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, decision_key),
  UNIQUE (candidate_id, candidate_version)
);
CREATE INDEX IF NOT EXISTS behavior_decisions_candidate_idx
  ON behavior_decisions (tenant_id, candidate_id, decided_at);
CREATE INDEX IF NOT EXISTS behavior_decisions_outcome_idx
  ON behavior_decisions (tenant_id, outcome, decided_at);

CREATE TABLE IF NOT EXISTS behavior_reservations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES behavior_candidates(id) ON DELETE CASCADE,
  decision_id uuid NOT NULL REFERENCES behavior_decisions(id) ON DELETE CASCADE,
  bucket text NOT NULL CHECK (char_length(bucket) BETWEEN 1 AND 200),
  units integer NOT NULL CHECK (units > 0),
  state text NOT NULL DEFAULT 'reserved'
    CHECK (state IN ('reserved','consumed','released')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, decision_id, bucket)
);
CREATE INDEX IF NOT EXISTS behavior_reservations_bucket_idx
  ON behavior_reservations (tenant_id, bucket, state);

CREATE TABLE IF NOT EXISTS behavior_executions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES behavior_candidates(id) ON DELETE CASCADE,
  decision_id uuid NOT NULL REFERENCES behavior_decisions(id) ON DELETE CASCADE,
  executor text NOT NULL CHECK (executor IN ('proactive_message','readonly_exploration','action_propose')),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued','running','awaiting_user','succeeded','skipped','failed','unknown_external_outcome')),
  reason_code text,
  action_request_id uuid REFERENCES action_requests(id) ON DELETE SET NULL,
  message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  proposal_id uuid REFERENCES reflection_proposals(id) ON DELETE SET NULL,
  result_ref jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(result_ref) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, decision_id)
);
CREATE INDEX IF NOT EXISTS behavior_executions_state_idx
  ON behavior_executions (tenant_id, state, created_at);
CREATE INDEX IF NOT EXISTS behavior_executions_action_idx
  ON behavior_executions (tenant_id, action_request_id);