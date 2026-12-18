-- M2：对话、上下文、身份快照、Provider 配置、授权同意、用量记录
CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL DEFAULT '新对话',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS conversations_user_idx ON conversations (tenant_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  role text NOT NULL CHECK (role IN ('user','assistant','system','tool')),
  content text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}',
  client_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_uq ON messages (conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_conv_time_idx ON messages (tenant_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS context_packages (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid REFERENCES users(id),
  session_id uuid,
  task_type text NOT NULL,
  policy_version text NOT NULL,
  package jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS identity_snapshots (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  version integer NOT NULL,
  display_name text NOT NULL,
  background text NOT NULL DEFAULT '',
  core_values jsonb NOT NULL DEFAULT '[]',
  personality_traits jsonb NOT NULL DEFAULT '[]',
  self_concept jsonb NOT NULL DEFAULT '[]',
  invariants jsonb NOT NULL DEFAULT '[]',
  source_proposal_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (agent_id, version)
);
CREATE INDEX IF NOT EXISTS identity_agent_version_idx ON identity_snapshots (tenant_id, agent_id, version DESC);

CREATE TABLE IF NOT EXISTS provider_configs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider_id text NOT NULL,
  display_name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fake','openai_compatible')),
  base_url text,
  chat_model text,
  embedding_model text,
  api_key_encrypted text,
  config jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider_id)
);

CREATE TABLE IF NOT EXISTS consent_grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  device_id uuid,
  scopes text[] NOT NULL,
  purpose text NOT NULL,
  data_categories text[] NOT NULL DEFAULT '{}',
  processing_location text NOT NULL CHECK (processing_location IN ('local_only','approved_cloud','either')),
  retention_class text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS consent_user_idx ON consent_grants (tenant_id, user_id, revoked_at);

CREATE TABLE IF NOT EXISTS usage_records (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  agent_id uuid,
  user_id uuid,
  provider_id text,
  model text,
  task_type text NOT NULL DEFAULT 'conversation',
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  estimated_cost numeric(12,6),
  latency_ms integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_tenant_time_idx ON usage_records (tenant_id, created_at DESC);

-- M2：用户输入形成的观察记录
CREATE TABLE IF NOT EXISTS observations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid,
  device_id uuid,
  session_id uuid,
  modality text NOT NULL CHECK (modality IN ('text','image','audio','video','web','device')),
  observation_type text NOT NULL,
  content jsonb NOT NULL,
  provenance_type text NOT NULL,
  source_ref text,
  confidence numeric(4,3) NOT NULL DEFAULT 0.8 CHECK (confidence >= 0 AND confidence <= 1),
  observed_at timestamptz NOT NULL,
  privacy_scope text NOT NULL DEFAULT 'agent_local'
    CHECK (privacy_scope IN ('local_only','agent_local','user_shared','tenant_shared')),
  sensitivity text NOT NULL DEFAULT 'personal'
    CHECK (sensitivity IN ('public','internal','personal','sensitive')),
  retention_class text NOT NULL DEFAULT 'standard',
  consent_ref uuid,
  raw_object_ref text,
  event_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS observations_tenant_time_idx ON observations (tenant_id, observed_at DESC);

-- M2：为迁移时已存在的 agent 回填默认身份快照（新 agent 由应用层幂等创建）。
INSERT INTO identity_snapshots(id, tenant_id, agent_id, version, display_name, invariants)
SELECT gen_random_uuid(), a.tenant_id, a.id, 1, a.name,
  '["尊重用户自主权与可退出权","区分事实、用户陈述、推断与模型生成","不绕过权限与安全策略","不泄露用户隐私与系统秘密"]'::jsonb
FROM agents a
WHERE NOT EXISTS (
  SELECT 1 FROM identity_snapshots s WHERE s.agent_id = a.id AND s.version = 1
);
