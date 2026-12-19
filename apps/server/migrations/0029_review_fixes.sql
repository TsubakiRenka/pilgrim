-- 0029：v0.3 复核修复（仅 Expand/数据修复，不做 Contract 删除）
-- 1) observations / memory_records 补 owner_user_id 并回填（0019 漏列导致聊天/多模态/反馈真实库 42703）
ALTER TABLE observations ADD COLUMN IF NOT EXISTS owner_user_id uuid;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS owner_user_id uuid;

UPDATE observations SET owner_user_id = user_id WHERE owner_user_id IS NULL AND user_id IS NOT NULL;
UPDATE memory_records SET owner_user_id = user_id WHERE owner_user_id IS NULL AND user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS observations_owner_idx ON observations (tenant_id, owner_user_id);
CREATE INDEX IF NOT EXISTS memory_owner_idx ON memory_records (tenant_id, owner_user_id);

-- 2) 0025 的 messages.source_plugin_instance_id 在 0014 已存在导致 ADD COLUMN IF NOT EXISTS 跳过 REFERENCES：补外键
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'messages_source_plugin_instance_id_fkey'
  ) THEN
    ALTER TABLE messages
      ADD CONSTRAINT messages_source_plugin_instance_id_fkey
      FOREIGN KEY (source_plugin_instance_id) REFERENCES plugin_instances(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 3) 渠道外部消息唯一索引：对历史重复 external_message_id 保留首条原名，其余追加 :dup:<id> 防止 0025 建唯一索引失败
WITH ranked AS (
  SELECT id,
         row_number() OVER (PARTITION BY tenant_id, source_channel, external_message_id ORDER BY created_at, id) AS rn
  FROM messages
  WHERE external_message_id IS NOT NULL
)
UPDATE messages m
SET external_message_id = m.external_message_id || ':dup:' || m.id::text
FROM ranked r
WHERE m.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS messages_channel_external_uq
  ON messages (tenant_id, source_channel, external_message_id)
  WHERE external_message_id IS NOT NULL;

-- 4) external_sources.consent_ref 0023 为 text，与 0021/契约 uuid 不一致：清理非法值后转 uuid
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'external_sources' AND column_name = 'consent_ref' AND data_type = 'text'
  ) THEN
    UPDATE external_sources
    SET consent_ref = NULL
    WHERE consent_ref IS NOT NULL
      AND consent_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
    ALTER TABLE external_sources ALTER COLUMN consent_ref TYPE uuid USING consent_ref::uuid;
  END IF;
END $$;

-- 5) 删除/导出覆盖所需辅助索引
CREATE INDEX IF NOT EXISTS world_entries_conversation_idx ON world_entries (tenant_id, conversation_id);
CREATE INDEX IF NOT EXISTS world_entries_observation_idx ON world_entries (tenant_id, observation_id);
CREATE INDEX IF NOT EXISTS message_feedback_conversation_idx ON message_feedback (tenant_id, conversation_id);
CREATE INDEX IF NOT EXISTS attention_evaluations_user_idx ON attention_evaluations (tenant_id, user_id, created_at DESC);