-- 0024：操作能力登记（Phase 5a）。操作只保存受限的 HTTP 模板与 JSON Schema，不接受任意 URL/请求头。
CREATE TABLE IF NOT EXISTS operation_capabilities (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  capability_key text NOT NULL CHECK (capability_key ~ '^op\.[a-z0-9][a-z0-9_.-]{0,115}$'),
  schema_version integer NOT NULL DEFAULT 1,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  input_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  risk_level text NOT NULL CHECK (risk_level IN ('R0','R1','R2','R3','R4')),
  method text NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  path_template text NOT NULL CHECK (path_template LIKE '/%' AND path_template NOT LIKE '%..%' AND path_template NOT LIKE '//%'),
  query_template jsonb NOT NULL DEFAULT '{}'::jsonb,
  body_template jsonb,
  body_mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
  response_mapping jsonb,
  consent_scope text,
  data_categories jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_hosts jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, capability_key)
);

CREATE INDEX IF NOT EXISTS operation_capabilities_tenant_enabled_idx
  ON operation_capabilities (tenant_id, enabled);

-- 连接中心允许保存受信任渠道的平台凭据（adapter='platform_credential'）；密钥仍走 secret_encrypted + 连接 key AAD。
ALTER TABLE connections ADD COLUMN IF NOT EXISTS ws_url text;