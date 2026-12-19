-- 0025：渠道接入（Phase 5b）。不建立每渠道独立主对话：外部线程仅作为投递映射，最终落 canonical (tenant,agent,user) 会话。
ALTER TABLE channel_agent_bindings
  ADD COLUMN IF NOT EXISTS plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS channel_agent_bindings_plugin_idx
  ON channel_agent_bindings (tenant_id, plugin_instance_id);

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS source_plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_message_id text;

-- 历史重复 external_message_id 会让唯一索引创建失败：保留首条，其余追加 :dup:<id>（幂等，可重复执行）。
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

CREATE INDEX IF NOT EXISTS messages_channel_thread_idx
  ON messages (tenant_id, conversation_id, source_channel, external_thread_id);

CREATE TABLE IF NOT EXISTS external_conversation_refs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  external_conversation_id text NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, external_conversation_id)
);

CREATE INDEX IF NOT EXISTS external_conversation_refs_conversation_idx
  ON external_conversation_refs (tenant_id, conversation_id);

CREATE TABLE IF NOT EXISTS channel_identity_bindings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  external_user_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, external_user_id)
);

CREATE TABLE IF NOT EXISTS channel_delivery_receipts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  external_conversation_id text NOT NULL,
  external_message_id text,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','unknown')),
  error_code text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, message_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_delivery_receipts_idem_uq
  ON channel_delivery_receipts (tenant_id, idempotency_key);

CREATE INDEX IF NOT EXISTS channel_delivery_receipts_conv_idx
  ON channel_delivery_receipts (tenant_id, plugin_instance_id, external_conversation_id, created_at DESC);