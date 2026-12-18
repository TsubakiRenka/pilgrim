-- 0019：可见域扩展（Expand 阶段；旧 privacy_scope 保留）
ALTER TABLE messages ADD COLUMN IF NOT EXISTS visibility_scope text NOT NULL DEFAULT 'private';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS owner_user_id uuid;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS group_id text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS audience_user_ids jsonb NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_thread_id text;

ALTER TABLE observations ADD COLUMN IF NOT EXISTS visibility_scope text NOT NULL DEFAULT 'private';
ALTER TABLE observations ADD COLUMN IF NOT EXISTS group_id text;

ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS visibility_scope text NOT NULL DEFAULT 'private';
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS group_id text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_visibility_scope_check') THEN
    ALTER TABLE messages ADD CONSTRAINT messages_visibility_scope_check
      CHECK (visibility_scope IN ('private','group','public','shared','internal'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'observations_visibility_scope_check') THEN
    ALTER TABLE observations ADD CONSTRAINT observations_visibility_scope_check
      CHECK (visibility_scope IN ('private','group','public','shared','internal'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_visibility_scope_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_visibility_scope_check
      CHECK (visibility_scope IN ('private','group','public','shared','internal'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS messages_visibility_idx ON messages (tenant_id, visibility_scope, conversation_id);
CREATE INDEX IF NOT EXISTS messages_owner_idx ON messages (tenant_id, owner_user_id);
CREATE INDEX IF NOT EXISTS observations_visibility_idx ON observations (tenant_id, visibility_scope);
CREATE INDEX IF NOT EXISTS memory_visibility_idx ON memory_records (tenant_id, visibility_scope);

-- Dual-write 兼容层：消息 owner_user_id 从所属会话派生。
CREATE OR REPLACE FUNCTION v03_fill_message_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.owner_user_id IS NULL THEN
    SELECT user_id INTO NEW.owner_user_id FROM conversations WHERE id = NEW.conversation_id;
  END IF;
  IF NEW.visibility_scope IS NULL THEN NEW.visibility_scope := 'private'; END IF;
  IF NEW.audience_user_ids IS NULL THEN NEW.audience_user_ids := '[]'::jsonb; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS messages_fill_owner ON messages;
CREATE TRIGGER messages_fill_owner
  BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION v03_fill_message_owner();