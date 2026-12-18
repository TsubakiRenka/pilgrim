-- v0.3 Phase 3（原 0017）：媒体对象元数据（文件只落 DATA_DIR/media，不落库）
CREATE TABLE IF NOT EXISTS media_objects (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  conversation_id uuid REFERENCES conversations(id),
  kind text NOT NULL CHECK (kind IN ('image','audio','video','file')),
  mime text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL,
  storage_path text NOT NULL,
  retention_class text NOT NULL CHECK (retention_class IN ('ephemeral','session','standard','user_managed')),
  consent_ref uuid,
  source_channel text,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS media_objects_owner_idx
  ON media_objects (tenant_id, agent_id, user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_objects_conversation_idx ON media_objects (conversation_id);
CREATE INDEX IF NOT EXISTS media_objects_retention_idx
  ON media_objects (tenant_id, retention_class, created_at) WHERE deleted_at IS NULL;

-- 多模态消息来源渠道（Phase 5 的 0025 会以 IF NOT EXISTS 再次声明并扩展外部消息字段）
ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_channel text NOT NULL DEFAULT 'web';