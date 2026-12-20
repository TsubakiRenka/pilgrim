-- M14：联系控制（用户主动暂停/减少某类主动表达）与候选主题键。
-- 仅新增表/列/索引，不改旧迁移，不启用 0028 草稿，不回填旧候选。
CREATE TABLE IF NOT EXISTS contact_controls (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('pause_all','reduce_topic')),
  topic_key text,
  source_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','resumed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resumed_at timestamptz,
  CONSTRAINT contact_controls_topic_chk CHECK (
    (kind = 'pause_all' AND topic_key IS NULL)
    OR (kind = 'reduce_topic' AND topic_key IS NOT NULL AND char_length(topic_key) BETWEEN 1 AND 80)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS contact_controls_active_uidx
  ON contact_controls (tenant_id, agent_id, user_id, kind, COALESCE(topic_key, ''))
  WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS contact_controls_idem_uidx
  ON contact_controls (tenant_id, agent_id, user_id, idempotency_key);
CREATE INDEX IF NOT EXISTS contact_controls_owner_idx
  ON contact_controls (tenant_id, agent_id, user_id, state, created_at DESC);

ALTER TABLE behavior_candidates
  ADD COLUMN IF NOT EXISTS contact_topic_key text;
CREATE INDEX IF NOT EXISTS behavior_candidates_contact_topic_idx
  ON behavior_candidates (tenant_id, agent_id, user_id, purpose, state, contact_topic_key);