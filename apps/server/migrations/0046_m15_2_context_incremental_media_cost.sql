-- M15.2 B3-B6：上下文分区/增量提取进度、感知降频指纹、TTS 复用键与权限隔离缓存
-- 仅追加；不改写 0001-0045 既有迁移。

CREATE TABLE IF NOT EXISTS memory_extraction_progress (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  visibility_scope text NOT NULL DEFAULT 'private',
  group_key text NOT NULL DEFAULT '',
  agent_id uuid NOT NULL,
  user_id uuid NOT NULL,
  last_message_id uuid,
  last_created_at timestamptz,
  processed_count integer NOT NULL DEFAULT 0,
  last_outcome text,
  last_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id, visibility_scope, group_key)
);

CREATE TABLE IF NOT EXISTS memory_extraction_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id uuid,
  conversation_id uuid NOT NULL,
  assistant_message_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('extracted','skipped','no_candidates','duplicate','failed')),
  reason text,
  from_message_id uuid,
  to_message_id uuid,
  extracted_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_extraction_runs_job_uq
  ON memory_extraction_runs (job_id) WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_extraction_runs_conv_idx
  ON memory_extraction_runs (tenant_id, conversation_id, created_at DESC);

ALTER TABLE media_session_chunks ADD COLUMN IF NOT EXISTS perception_fingerprint text;
ALTER TABLE media_session_chunks ADD COLUMN IF NOT EXISTS perception_reason text;
ALTER TABLE media_sessions ADD COLUMN IF NOT EXISTS last_processed_frame_fingerprint text;
ALTER TABLE media_sessions ADD COLUMN IF NOT EXISTS last_processed_frame_at timestamptz;
ALTER TABLE media_sessions ADD COLUMN IF NOT EXISTS last_processed_audio_fingerprint text;
ALTER TABLE media_sessions ADD COLUMN IF NOT EXISTS last_processed_audio_at timestamptz;

ALTER TABLE media_session_tts_requests ADD COLUMN IF NOT EXISTS text_hash text;
CREATE INDEX IF NOT EXISTS media_session_tts_requests_text_hash_idx
  ON media_session_tts_requests (tenant_id, session_id, text_hash, state);

CREATE TABLE IF NOT EXISTS context_reuse_cache (
  cache_key text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid,
  agent_id uuid,
  audience text NOT NULL,
  authorization_version text NOT NULL,
  source_version text NOT NULL,
  task_type text NOT NULL,
  model text NOT NULL,
  template_version text NOT NULL,
  payload jsonb NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS context_reuse_cache_scope_idx
  ON context_reuse_cache (tenant_id, user_id, agent_id, audience);