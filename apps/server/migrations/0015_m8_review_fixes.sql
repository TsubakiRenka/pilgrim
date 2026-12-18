-- 0015: M8 复核修复（记忆卡去重语义、人设头像版本化、agent_events、单对话兜底清理）

-- 1) 记忆去重唯一索引：仅约束“活跃类”状态的内容唯一。
--    superseded / retracted / tombstoned 历史记录不再占用 dedupe_key，
--    从而允许“A→B 后再添加 A”或“改回旧内容”生成新的 active 记录。
DROP INDEX IF EXISTS memory_dedupe_uq;
CREATE UNIQUE INDEX IF NOT EXISTS memory_dedupe_uq
  ON memory_records (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    dedupe_key
  )
  WHERE deleted_at IS NULL AND dedupe_key IS NOT NULL
    AND status IN ('candidate', 'validated', 'active', 'conflicted');

-- 2) 人设卡版本快照纳入头像 URL（头像属于版本内容，回滚一致恢复）。
ALTER TABLE identity_snapshots ADD COLUMN IF NOT EXISTS avatar_url text;
-- 存量最新快照回填当前头像；历史版本无记录则保持 NULL（不回填当前值以免伪造历史）。
UPDATE identity_snapshots s
SET avatar_url = a.avatar_url
FROM agents a
WHERE s.agent_id = a.id
  AND s.tenant_id = a.tenant_id
  AND s.deleted_at IS NULL
  AND s.avatar_url IS NULL
  AND s.version = (
    SELECT max(s2.version) FROM identity_snapshots s2
    WHERE s2.agent_id = s.agent_id AND s2.tenant_id = s.tenant_id AND s2.deleted_at IS NULL
  );

-- 3) 伙伴生命周期事件表（创建/更新/激活/归档/恢复等）。
CREATE TABLE IF NOT EXISTS agent_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  event_type text NOT NULL,
  actor_id uuid,
  correlation_id text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_events_agent_idx
  ON agent_events(tenant_id, agent_id, created_at DESC);

-- 4) 单对话兜底：合并清理存量重复 canonical 会话，并确保部分唯一索引存在。
DO $$
DECLARE
  dup RECORD;
  keep_id uuid;
BEGIN
  FOR dup IN
    SELECT id, tenant_id, agent_id, user_id
    FROM (
      SELECT c.id, c.tenant_id, c.agent_id, c.user_id,
             row_number() OVER (
               PARTITION BY c.tenant_id, c.agent_id, c.user_id
               ORDER BY c.created_at ASC, c.id ASC
             ) AS rn
      FROM conversations c
      WHERE c.deleted_at IS NULL AND c.merged_into_id IS NULL
    ) t
    WHERE t.rn > 1
  LOOP
    SELECT c2.id INTO keep_id
    FROM conversations c2
    WHERE c2.tenant_id = dup.tenant_id AND c2.agent_id = dup.agent_id
      AND c2.user_id = dup.user_id AND c2.deleted_at IS NULL
      AND c2.merged_into_id IS NULL AND c2.id <> dup.id
    ORDER BY c2.created_at ASC, c2.id ASC
    LIMIT 1;

    IF keep_id IS NOT NULL THEN
      -- 与 0014 合并语义一致：先清冲突的 client_message_id，再搬移消息与上下文引用。
      UPDATE messages m
      SET client_message_id = NULL
      WHERE m.conversation_id = dup.id AND m.client_message_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM messages k
          WHERE k.conversation_id = keep_id AND k.tenant_id = m.tenant_id
            AND k.client_message_id = m.client_message_id
        );
      UPDATE messages SET conversation_id = keep_id WHERE conversation_id = dup.id;
      UPDATE observations SET session_id = keep_id WHERE session_id = dup.id;
      UPDATE context_packages SET session_id = keep_id WHERE session_id = dup.id;
      UPDATE conversations
      SET merged_into_id = keep_id, deleted_at = now(), updated_at = now()
      WHERE id = dup.id;
    END IF;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS conversations_canonical_uq
  ON conversations (tenant_id, agent_id, user_id)
  WHERE deleted_at IS NULL AND merged_into_id IS NULL;