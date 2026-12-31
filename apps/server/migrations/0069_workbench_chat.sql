-- Explicit per-owner opt-in. A changed account or binding never inherits an old QQ grant.
CREATE TABLE workbench_chat_preferences (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  natural_enabled boolean NOT NULL DEFAULT false,
  qq_binding text,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id,user_id,agent_id),
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);

-- Only short-lived ciphertext. The scope covers account, partner, channel, conversation and grants.
CREATE TABLE workbench_chat_contexts (
  scope_key text PRIMARY KEY,
  revision uuid NOT NULL,
  payload text,
  busy_until timestamptz,
  expires_at timestamptz NOT NULL
);
CREATE INDEX workbench_chat_contexts_expiry ON workbench_chat_contexts(expires_at);

-- A duplicate OneBot event stays consumed even after a worker restart. Jobs only carry the opaque key.
CREATE TABLE workbench_qq_inbox (
  event_key text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  payload text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX workbench_qq_inbox_expiry ON workbench_qq_inbox(expires_at) WHERE payload IS NOT NULL;
