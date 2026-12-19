-- 0026：注意力/世界模型候选与消息级反馈（Phase 5c）。
CREATE TABLE IF NOT EXISTS attention_evaluations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  event_type text NOT NULL,
  dedupe_key text NOT NULL,
  causation_id uuid,
  event_depth integer NOT NULL DEFAULT 0 CHECK (event_depth >= 0 AND event_depth <= 20),
  decision text NOT NULL CHECK (decision IN ('accepted','skipped')),
  reason text,
  proposal_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS attention_evaluations_cooldown_idx
  ON attention_evaluations (tenant_id, agent_id, event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS message_feedback (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  signal text NOT NULL CHECK (signal IN ('positive','negative','correction','preference')),
  note_redacted text,
  confidence numeric(4,3) NOT NULL DEFAULT 0.35 CHECK (confidence >= 0 AND confidence <= 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','skipped','failed')),
  applied_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);

CREATE INDEX IF NOT EXISTS message_feedback_message_idx
  ON message_feedback (tenant_id, message_id, created_at DESC);

CREATE TABLE IF NOT EXISTS world_entries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  observation_id uuid REFERENCES observations(id) ON DELETE SET NULL,
  statement text NOT NULL,
  confidence numeric(4,3) NOT NULL DEFAULT 0.4 CHECK (confidence >= 0 AND confidence <= 1),
  source_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','dismissed','confirmed')),
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS world_entries_agent_idx
  ON world_entries (tenant_id, agent_id, created_at DESC);