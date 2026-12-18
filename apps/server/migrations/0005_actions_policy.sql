-- M4：策略决策、行动请求与结果
CREATE TABLE IF NOT EXISTS policy_decisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  agent_id uuid,
  user_id uuid,
  action_request_id uuid,
  decision text NOT NULL CHECK (decision IN ('allow','deny','require_confirmation','allow_with_constraints')),
  policy_version text NOT NULL,
  reasons jsonb NOT NULL DEFAULT '[]',
  constraints jsonb NOT NULL DEFAULT '[]',
  required_confirmations jsonb NOT NULL DEFAULT '[]',
  decided_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz
);
CREATE INDEX IF NOT EXISTS policy_action_idx ON policy_decisions (tenant_id, action_request_id);

CREATE TABLE IF NOT EXISTS action_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  proposal_id uuid,
  tool_name text NOT NULL,
  arguments jsonb NOT NULL,
  args_hash text NOT NULL,
  impact_level text NOT NULL CHECK (impact_level IN ('read_only','local_reversible','external_reversible','external_irreversible','physical')),
  rationale text NOT NULL DEFAULT '',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  policy_decision_id uuid,
  idempotency_key text NOT NULL,
  authorized_scope jsonb NOT NULL DEFAULT '[]',
  confirmed_by_user_id uuid,
  confirmed_at timestamptz,
  state text NOT NULL DEFAULT 'proposed'
    CHECK (state IN ('proposed','authorized','executing','succeeded','failed','timed_out','cancelled','unknown_external_outcome')),
  expires_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS actions_user_state_idx ON action_requests (tenant_id, user_id, state, created_at);

CREATE TABLE IF NOT EXISTS action_results (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  action_request_id uuid NOT NULL REFERENCES action_requests(id),
  status text NOT NULL CHECK (status IN ('succeeded','failed','timed_out','cancelled','unknown_external_outcome')),
  external_receipt_ref text,
  output_summary jsonb NOT NULL DEFAULT '{}',
  error_code text,
  retryable boolean NOT NULL DEFAULT false,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS action_results_req_idx ON action_results (action_request_id);
