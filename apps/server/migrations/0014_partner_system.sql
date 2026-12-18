-- 0014：角色与伙伴系统（多伙伴、人设卡版本、记忆卡、单对话）
-- 设计依据：角色与伙伴系统设计.md（阶段 A–D）。只增不改旧迁移，向后兼容存量数据。

-- 1) agents：以软归档/软删除替代物理删除，增加头像与签名
ALTER TABLE agents ADD COLUMN IF NOT EXISTS avatar_url text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS tagline text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS agents_tenant_living_idx
  ON agents (tenant_id, created_at ASC)
  WHERE deleted_at IS NULL;

-- 2) identity_snapshots：人设卡扩展字段（不变量 invariants 保持只读）
ALTER TABLE identity_snapshots ADD COLUMN IF NOT EXISTS tagline text NOT NULL DEFAULT '';
ALTER TABLE identity_snapshots ADD COLUMN IF NOT EXISTS speaking_style jsonb NOT NULL DEFAULT '{}';
ALTER TABLE identity_snapshots ADD COLUMN IF NOT EXISTS scene_tones jsonb NOT NULL DEFAULT '{}';
ALTER TABLE identity_snapshots ADD COLUMN IF NOT EXISTS boundaries jsonb NOT NULL DEFAULT '[]';

-- 3) 用户级当前伙伴偏好
CREATE TABLE IF NOT EXISTS user_agent_preferences (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  settings jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

-- 4) memory_records：记忆卡字段（置顶、清晰度、分区、召回统计、遗忘时间）
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS clarity text NOT NULL DEFAULT 'vivid';
ALTER TABLE memory_records DROP CONSTRAINT IF EXISTS memory_records_clarity_check;
ALTER TABLE memory_records ADD CONSTRAINT memory_records_clarity_check
  CHECK (clarity IN ('vivid','clear','fuzzy','trace','forgotten'));
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS clarity_changed_at timestamptz;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS recall_count integer NOT NULL DEFAULT 0;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS card_section text NOT NULL DEFAULT 'other';
ALTER TABLE memory_records DROP CONSTRAINT IF EXISTS memory_records_card_section_check;
ALTER TABLE memory_records ADD CONSTRAINT memory_records_card_section_check
  CHECK (card_section IN ('about_user','about_us','commitments','recent','other'));
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS forgotten_at timestamptz;

UPDATE memory_records
   SET last_seen_at = COALESCE(last_seen_at, updated_at, created_at),
       clarity_changed_at = COALESCE(clarity_changed_at, updated_at, created_at),
       card_section = CASE
         WHEN card_section IS NOT NULL AND card_section <> 'other' THEN card_section
         WHEN memory_type = 'relationship' THEN 'about_us'
         WHEN memory_type = 'preference' THEN 'about_user'
         WHEN memory_type = 'semantic' THEN 'about_user'
         WHEN memory_type = 'procedural' THEN 'about_user'
         WHEN memory_type = 'episodic' THEN 'recent'
         ELSE 'other'
       END
 WHERE last_seen_at IS NULL OR clarity_changed_at IS NULL OR card_section = 'other';
ALTER TABLE memory_records ALTER COLUMN last_seen_at SET DEFAULT now();
ALTER TABLE memory_records ALTER COLUMN last_seen_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS memory_card_scope_idx
  ON memory_records (tenant_id, agent_id, user_id, card_section, pinned DESC, importance DESC, last_seen_at DESC)
  WHERE deleted_at IS NULL AND status <> 'tombstoned';

-- 5) 单对话：合并存量重复会话后建立部分唯一索引
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS merged_into_id uuid REFERENCES conversations(id);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_channel text NOT NULL DEFAULT 'web';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_plugin_instance_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_message_id text;
CREATE INDEX IF NOT EXISTS messages_external_idx
  ON messages (source_channel, external_message_id)
  WHERE external_message_id IS NOT NULL;

DO $$
DECLARE
  d RECORD;
  canonical uuid;
BEGIN
  FOR d IN
    SELECT id, tenant_id, agent_id, user_id
      FROM (
        SELECT c.id, c.tenant_id, c.agent_id, c.user_id,
               row_number() OVER (
                 PARTITION BY c.tenant_id, c.agent_id, c.user_id
                 ORDER BY c.created_at ASC, c.id ASC
               ) AS rn
          FROM conversations c
         WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL
      ) ranked
     WHERE rn > 1
     ORDER BY tenant_id, agent_id, user_id, id
  LOOP
    SELECT c.id INTO canonical
      FROM conversations c
     WHERE c.tenant_id = d.tenant_id AND c.agent_id = d.agent_id AND c.user_id = d.user_id
       AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
     ORDER BY c.created_at ASC, c.id ASC
     LIMIT 1;
    IF canonical IS NULL OR canonical = d.id THEN
      CONTINUE;
    END IF;

    -- 避免合并后同一会话 client_message_id 唯一索引冲突。
    UPDATE messages m
       SET client_message_id = NULL
     WHERE m.conversation_id = d.id AND m.client_message_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM messages c
          WHERE c.conversation_id = canonical
            AND c.client_message_id = m.client_message_id
       );
    UPDATE messages SET conversation_id = canonical WHERE conversation_id = d.id;
    UPDATE observations SET session_id = canonical WHERE session_id = d.id;
    UPDATE context_packages SET session_id = canonical WHERE session_id = d.id;
    UPDATE conversations
       SET merged_into_id = canonical, deleted_at = now(), updated_at = now()
     WHERE id = d.id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS conversations_canonical_uq
  ON conversations (tenant_id, agent_id, user_id)
  WHERE deleted_at IS NULL AND merged_into_id IS NULL;

-- 6) 渠道绑定占位表：阶段 E 接入渠道前即支持绑定计数与删除保护
CREATE TABLE IF NOT EXISTS channel_agent_bindings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  channel_key text NOT NULL,
  agent_id uuid NOT NULL REFERENCES agents(id),
  external_account_ref text,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel_key)
);
CREATE INDEX IF NOT EXISTS channel_agent_bindings_agent_idx
  ON channel_agent_bindings (tenant_id, agent_id);