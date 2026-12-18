-- 0009：用户消息与助手回复一对一关联，用于幂等重试与停止后重生成（A2）
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_message_id uuid REFERENCES messages(id);
CREATE UNIQUE INDEX IF NOT EXISTS messages_reply_to_uq
  ON messages (reply_to_message_id)
  WHERE reply_to_message_id IS NOT NULL;