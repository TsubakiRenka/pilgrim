-- M15.2 D：角色形象包 v1（与人格/身份分离的纯资源包、版本资产、伙伴外观绑定、本地显示偏好）
-- 仅追加；不改写 0001-0046 既有迁移。

CREATE UNIQUE INDEX IF NOT EXISTS agents_tenant_id_id_unique ON agents(tenant_id, id);

CREATE TABLE IF NOT EXISTS character_packs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pack_key text NOT NULL,
  version text NOT NULL,
  name text NOT NULL,
  renderer text NOT NULL CHECK (renderer IN ('static','sprite')),
  manifest jsonb NOT NULL,
  zip_sha256 text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (tenant_id, pack_key, version)
);
CREATE INDEX IF NOT EXISTS character_packs_tenant_idx ON character_packs (tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS character_packs_tenant_id_id_unique ON character_packs (tenant_id, id);

CREATE TABLE IF NOT EXISTS character_pack_assets (
  pack_id uuid NOT NULL REFERENCES character_packs(id) ON DELETE CASCADE,
  path text NOT NULL,
  mime text NOT NULL CHECK (mime IN ('image/png','image/webp','application/json','text/plain')),
  width integer,
  height integer,
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  content bytea NOT NULL,
  PRIMARY KEY (pack_id, path)
);

CREATE TABLE IF NOT EXISTS agent_appearance_bindings (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  pack_id uuid NOT NULL,
  previous_pack_id uuid,
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, pack_id) REFERENCES character_packs(tenant_id, id),
  FOREIGN KEY (tenant_id, previous_pack_id) REFERENCES character_packs(tenant_id, id),
  visible boolean NOT NULL DEFAULT true,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id)
);
CREATE INDEX IF NOT EXISTS agent_appearance_bindings_pack_idx ON agent_appearance_bindings (pack_id);

CREATE TABLE IF NOT EXISTS user_character_display_prefs (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  hidden boolean NOT NULL DEFAULT false,
  scale numeric(4,2) NOT NULL DEFAULT 1 CHECK (scale >= 0.5 AND scale <= 2),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, agent_id)
);