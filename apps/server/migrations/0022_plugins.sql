-- v0.3 Phase 3（原 0018）：插件安装 / 实例 / 路由绑定（版本严格遵循 M7.1 v0 契约）
CREATE TABLE IF NOT EXISTS plugin_installations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_id text NOT NULL,
  version text NOT NULL,
  manifest jsonb NOT NULL,
  checksum text,
  source text NOT NULL DEFAULT 'upload' CHECK (source IN ('builtin','upload','local')),
  trust_level text NOT NULL DEFAULT 'third_party' CHECK (trust_level IN ('first_party','third_party')),
  approved_permissions jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (tenant_id, plugin_id, version)
);

CREATE TABLE IF NOT EXISTS plugin_instances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  installation_id uuid NOT NULL REFERENCES plugin_installations(id),
  instance_key text NOT NULL,
  display_name text NOT NULL,
  config jsonb NOT NULL DEFAULT '{}',
  platform_binding jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT false,
  health jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, instance_key)
);

CREATE TABLE IF NOT EXISTS plugin_route_bindings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  capability_key text NOT NULL,
  route_id uuid NOT NULL REFERENCES capability_routes(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plugin_instance_id, capability_key)
);

CREATE INDEX IF NOT EXISTS plugin_installations_tenant_idx ON plugin_installations (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS plugin_instances_tenant_idx ON plugin_instances (tenant_id, enabled);
CREATE INDEX IF NOT EXISTS plugin_route_bindings_route_idx ON plugin_route_bindings (route_id);