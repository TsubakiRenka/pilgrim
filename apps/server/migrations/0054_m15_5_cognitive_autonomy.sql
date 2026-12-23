-- M15.5：认知协调与自主成长基础系统（仅增量，不改写历史数据）
-- 连接级模型代理：仅密文保存代理 URL（可能含认证），配置仅存脱敏元数据。
ALTER TABLE connections ADD COLUMN IF NOT EXISTS network_proxy_encrypted text;

ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS cognitive_tier text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS task_purpose text;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS trace_id uuid;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS task_id uuid;
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS reason_code text;

ALTER TABLE context_packages ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE context_packages ADD COLUMN IF NOT EXISTS cognitive_tier text;
ALTER TABLE context_packages ADD COLUMN IF NOT EXISTS trace_id uuid;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_generation integer;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS cancelled_reason text;
CREATE INDEX IF NOT EXISTS messages_turn_idx ON messages (tenant_id, turn_id) WHERE turn_id IS NOT NULL;

-- 连续对话/多进程协调：一个会话同一 scope 的输入收集、运行、取消，数据库为跨进程真实来源。
CREATE TABLE IF NOT EXISTS conversation_turns (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  scope_key text NOT NULL,
  generation integer NOT NULL,
  status text NOT NULL CHECK (status IN ('collecting','running','completed','cancelled','failed','interrupted')),
  input_message_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  owner_message_id uuid,
  owner_token text,
  merged_content text NOT NULL DEFAULT '',
  due_at timestamptz NOT NULL DEFAULT now(),
  max_due_at timestamptz NOT NULL DEFAULT now(),
  reason text,
  assistant_message_id uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, conversation_id, generation)
);
CREATE INDEX IF NOT EXISTS conversation_turns_scope_idx
  ON conversation_turns (tenant_id, conversation_id, scope_key, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS conversation_turns_active_idx
  ON conversation_turns (tenant_id, status, lease_until) WHERE status IN ('collecting','running');

-- 兴趣来源区分：用户自述/伙伴自主探索/共同约定/未知历史，不把单次委托直接写成长期兴趣。
ALTER TABLE interest_profiles ADD COLUMN IF NOT EXISTS owner_type text NOT NULL DEFAULT 'unknown';
ALTER TABLE interest_profiles ADD COLUMN IF NOT EXISTS owner_user_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'interest_profiles_owner_type_check') THEN
    ALTER TABLE interest_profiles ADD CONSTRAINT interest_profiles_owner_type_check
      CHECK (owner_type IN ('unknown','user','agent','joint'));
  END IF;
END $$;
