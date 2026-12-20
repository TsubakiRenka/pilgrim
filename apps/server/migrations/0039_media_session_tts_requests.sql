-- M15 返工：会话按需语音（TTS）绑定与迟到结果门禁。
-- 不保存回复正文或合成文本；仅保存 session/turn/epoch 绑定、状态、媒体引用与丢弃原因。
CREATE TABLE IF NOT EXISTS media_session_tts_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  user_id uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES media_sessions(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL REFERENCES media_session_turns(id) ON DELETE CASCADE,
  epoch integer NOT NULL CHECK (epoch >= 1),
  assistant_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  state text NOT NULL DEFAULT 'generating' CHECK (state IN ('generating', 'ready', 'discarded', 'failed')),
  media_id uuid REFERENCES media_objects(id) ON DELETE SET NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  discarded_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_session_tts_session_idx
  ON media_session_tts_requests(session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS media_session_tts_turn_idx
  ON media_session_tts_requests(turn_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS media_session_tts_turn_active_uidx
  ON media_session_tts_requests(session_id, turn_id)
  WHERE state IN ('generating', 'ready');