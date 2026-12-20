-- M15（0038）：单次采集元数据、媒体声明、实时会话、设备模拟器（只追加，不改旧迁移）
ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS capture_source text NOT NULL DEFAULT 'file';
ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS capture_purpose text NOT NULL DEFAULT 'chat';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_objects_capture_source_chk') THEN
    ALTER TABLE media_objects
      ADD CONSTRAINT media_objects_capture_source_chk
      CHECK (capture_source IN ('file','camera','screen','microphone'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'media_objects_capture_purpose_chk') THEN
    ALTER TABLE media_objects
      ADD CONSTRAINT media_objects_capture_purpose_chk
      CHECK (capture_purpose IN ('chat','research','record','other'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS media_claims (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  media_id uuid NOT NULL REFERENCES media_objects(id) ON DELETE CASCADE,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  source_kind text NOT NULL DEFAULT 'user_statement' CHECK (source_kind = 'user_statement'),
  observation_id uuid,
  provenance_source text NOT NULL DEFAULT 'user_input' CHECK (provenance_source = 'user_input'),
  epistemic_status text NOT NULL DEFAULT 'asserted' CHECK (epistemic_status = 'asserted'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS media_claims_media_idx ON media_claims (tenant_id, media_id, created_at);
CREATE INDEX IF NOT EXISTS media_claims_owner_idx ON media_claims (tenant_id, user_id, agent_id);

CREATE TABLE IF NOT EXISTS media_sessions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  mode text NOT NULL CHECK (mode IN ('audio','video')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','disconnected','ended','revoked','expired')),
  epoch integer NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  audio_consent_ref uuid NOT NULL,
  visual_consent_ref uuid,
  max_duration_ms integer NOT NULL DEFAULT 600000 CHECK (max_duration_ms > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  paused_at timestamptz,
  disconnected_at timestamptz,
  ended_at timestamptz,
  expires_at timestamptz NOT NULL,
  end_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (mode <> 'video' OR visual_consent_ref IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS media_sessions_one_active_uidx
  ON media_sessions (tenant_id, user_id) WHERE state IN ('active','paused','disconnected');
CREATE INDEX IF NOT EXISTS media_sessions_owner_idx ON media_sessions (tenant_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS media_sessions_state_idx ON media_sessions (tenant_id, state);

CREATE TABLE IF NOT EXISTS media_session_chunks (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES media_sessions(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  epoch integer NOT NULL CHECK (epoch >= 1),
  seq integer NOT NULL CHECK (seq >= 0),
  kind text NOT NULL CHECK (kind IN ('audio','frame')),
  mime text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  sha256 text NOT NULL,
  storage_path text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processing','processed','discarded','failed')),
  observation_id uuid,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  discarded_at timestamptz,
  UNIQUE (session_id, epoch, seq)
);
CREATE INDEX IF NOT EXISTS media_session_chunks_session_idx ON media_session_chunks (session_id, epoch, seq);
CREATE INDEX IF NOT EXISTS media_session_chunks_status_idx ON media_session_chunks (tenant_id, status);

CREATE TABLE IF NOT EXISTS media_session_turns (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES media_sessions(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  epoch integer NOT NULL CHECK (epoch >= 1),
  user_message_id uuid,
  assistant_message_id uuid,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','generating','completed','interrupted','discarded','failed')),
  from_seq integer,
  to_seq integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  completion_at timestamptz,
  interrupted_at timestamptz
);
CREATE INDEX IF NOT EXISTS media_session_turns_session_idx ON media_session_turns (session_id, epoch, created_at);

CREATE TABLE IF NOT EXISTS device_simulators (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  device_type text NOT NULL CHECK (device_type IN ('light','speaker','thermostat','display','generic')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  capabilities jsonb NOT NULL DEFAULT '["set_power","set_volume","set_channel","set_led","noop"]'::jsonb,
  state jsonb NOT NULL DEFAULT '{"power":false,"volume":30,"channel":"main","led":"off"}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_simulators_owner_idx ON device_simulators (tenant_id, user_id, agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS device_simulator_commands (
  id uuid PRIMARY KEY,
  simulator_id uuid NOT NULL REFERENCES device_simulators(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  action text NOT NULL CHECK (action IN ('set_power','set_volume','set_channel','set_led','noop')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 120),
  status text NOT NULL CHECK (status IN ('simulated_succeeded','rejected','failed')),
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (simulator_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS device_simulator_commands_sim_idx ON device_simulator_commands (simulator_id, created_at DESC);