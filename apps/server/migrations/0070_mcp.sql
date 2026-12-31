-- Service grants belong to a specific owner and companion. No session/secret in jobs.
CREATE TABLE mcp_services (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, agent_id uuid NOT NULL,
  name text NOT NULL, url text NOT NULL, local_only boolean NOT NULL, secret text NOT NULL,
  catalog jsonb NOT NULL, grants jsonb NOT NULL, active boolean NOT NULL,
  version integer NOT NULL DEFAULT 1, checked_at timestamptz NOT NULL DEFAULT now(), unavailable boolean NOT NULL DEFAULT false,
  UNIQUE(tenant_id,user_id,agent_id,url),
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);
-- Retain a tombstone, never automatically replay an ambiguous write, even after disconnect.
CREATE TABLE mcp_invocations (
  request_key text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope_key text NOT NULL, service_id uuid NOT NULL, version integer NOT NULL, digest text NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','sending','finished','cancelled','uncertain')),
  followup text, code text, payload text, expires_at timestamptz NOT NULL DEFAULT now()+interval '5 minutes',
  UNIQUE (scope_key,code)
);
CREATE INDEX mcp_expiry ON mcp_invocations(expires_at) WHERE payload IS NOT NULL;
CREATE TABLE mcp_inputs (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL, name text NOT NULL, chat boolean NOT NULL DEFAULT false, token_hash text NOT NULL UNIQUE,
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE mcp_upgrade (
  previous_source text,natural_enabled boolean,
  tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, agent_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,user_id,agent_id),
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);
-- Only remember that the owner had an earlier connection. Never forward an old token
-- to a different protocol, endpoint or service.
INSERT INTO mcp_upgrade(tenant_id,user_id,agent_id,previous_source,natural_enabled)
SELECT c.tenant_id,c.user_id,c.agent_id,p.qq_binding,p.natural_enabled
FROM (
 SELECT tenant_id,user_id,agent_id FROM workbench_connections
 UNION SELECT tenant_id,user_id,agent_id FROM workbench_filmcam WHERE token_cipher IS NOT NULL
 UNION SELECT tenant_id,user_id,agent_id FROM workbench_access WHERE token_cipher IS NOT NULL
) c JOIN users u ON u.tenant_id=c.tenant_id AND u.id=c.user_id
JOIN agents a ON a.tenant_id=c.tenant_id AND a.id=c.agent_id
LEFT JOIN workbench_chat_preferences p ON (p.tenant_id,p.user_id,p.agent_id)=(c.tenant_id,c.user_id,c.agent_id);
CREATE TABLE private_channel_inbox (
 event_key text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 payload text,expires_at timestamptz NOT NULL
);
CREATE INDEX private_inbox_expiry ON private_channel_inbox(expires_at) WHERE payload IS NOT NULL;
INSERT INTO private_channel_inbox SELECT event_key,tenant_id,NULL,expires_at FROM workbench_qq_inbox
WHERE EXISTS(SELECT 1 FROM tenants WHERE tenants.id=workbench_qq_inbox.tenant_id);
