-- 0051：M15.4 QQ / B站专项增量（仅 Expand；不修改既有表语义，保留旧配置/实例/预算）
-- QQ：群授权与模式、每账号每群状态机、短期群观察缓存（限量/过期，非长期记忆）、用户拉黑、
--     社交投递回执（第三方群聊无 canonical message_id 也可幂等对账）。
CREATE TABLE IF NOT EXISTS social_group_settings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  group_id text NOT NULL,
  display_name text,
  enabled boolean NOT NULL DEFAULT true,
  mode text NOT NULL DEFAULT 'natural' CHECK (mode IN ('close','mention','natural','active','listen')),
  allow_natural_continuation boolean NOT NULL DEFAULT true,
  allow_proactive_topic boolean NOT NULL DEFAULT false,
  allow_voice boolean NOT NULL DEFAULT false,
  allowed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, group_id)
);

CREATE TABLE IF NOT EXISTS social_group_states (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  account_ref text NOT NULL,
  group_id text NOT NULL,
  state text NOT NULL DEFAULT 'lurking' CHECK (state IN ('lurking','observing','participating','cooldown')),
  topic_ref text,
  participants jsonb NOT NULL DEFAULT '[]',
  last_effective_at timestamptz,
  last_observed_at timestamptz,
  cooldown_until timestamptz,
  expires_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, plugin_instance_id, account_ref, group_id)
);

CREATE TABLE IF NOT EXISTS social_group_context (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  account_ref text NOT NULL,
  group_id text NOT NULL,
  external_message_id text NOT NULL,
  actor_ref text NOT NULL,
  display_name text,
  segments jsonb NOT NULL DEFAULT '[]',
  text_content text NOT NULL DEFAULT '',
  address_kind text NOT NULL DEFAULT 'ambient'
    CHECK (address_kind IN ('directed','ambient','other_directed','continuation','unknown')),
  topic_ref text,
  reply_target_ref text,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 minutes'),
  UNIQUE (tenant_id, plugin_instance_id, account_ref, group_id, external_message_id)
);
CREATE INDEX IF NOT EXISTS social_group_context_recent_idx
  ON social_group_context (tenant_id, plugin_instance_id, account_ref, group_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS social_group_context_expiry_idx
  ON social_group_context (tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS social_user_blocks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('qq','bilibili')),
  account_ref text NOT NULL DEFAULT '',
  external_user_id text NOT NULL,
  reason text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, platform, account_ref, external_user_id)
);

CREATE TABLE IF NOT EXISTS social_delivery_receipts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  event_id uuid REFERENCES social_inbound_events(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL,
  account_ref text NOT NULL DEFAULT '',
  external_conversation_id text NOT NULL,
  external_message_id text,
  action text NOT NULL DEFAULT 'reply',
  content_hash text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','sent','failed','unknown')),
  error_code text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS social_delivery_receipts_conv_idx
  ON social_delivery_receipts (tenant_id, plugin_instance_id, external_conversation_id, created_at DESC);

-- B站：账号会话与扫码登录状态（Cookie 本身只存宿主 connections 密文，不存此表）、
--     结构化观看证据、通知/评论游标、写操作幂等账本。
CREATE TABLE IF NOT EXISTS bilibili_account_sessions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  account_key text NOT NULL DEFAULT 'main',
  login_state text NOT NULL DEFAULT 'anonymous'
    CHECK (login_state IN ('anonymous','qr_pending','valid','expired','verification_required','revoked')),
  uid text,
  uname text,
  credential_connection_id uuid REFERENCES connections(id) ON DELETE SET NULL,
  qr_key text,
  qr_url text,
  qr_expires_at timestamptz,
  last_verified_at timestamptz,
  error_code text,
  generation integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, account_key)
);

CREATE TABLE IF NOT EXISTS bilibili_evidence (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  video_ref text NOT NULL,
  cid text,
  part_ref text,
  source_type text NOT NULL CHECK (source_type IN ('metadata','subtitle','frame','audio','danmaku','comment')),
  start_ms integer NOT NULL CHECK (start_ms >= 0),
  end_ms integer NOT NULL CHECK (end_ms >= start_ms),
  actual_sample_timestamps jsonb NOT NULL DEFAULT '[]',
  media_ref text,
  content_hash text NOT NULL,
  model_route text,
  observed_at timestamptz NOT NULL DEFAULT now(),
  limitations jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bilibili_evidence_video_idx
  ON bilibili_evidence (tenant_id, video_ref, observed_at DESC);

CREATE TABLE IF NOT EXISTS bilibili_sync_state (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('comments','notifications','history','catalog')),
  cursor text,
  last_success_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, plugin_instance_id, kind)
);

CREATE TABLE IF NOT EXISTS bilibili_write_operations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  action text NOT NULL,
  target_ref jsonb NOT NULL DEFAULT '{}',
  content_hash text NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','publicly_visible','not_confirmed','rejected','unknown','failed','simulated')),
  external_id text,
  accepted_at timestamptz,
  verified_at timestamptz,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS bilibili_write_ops_action_idx
  ON bilibili_write_operations (tenant_id, plugin_instance_id, action, created_at DESC);
