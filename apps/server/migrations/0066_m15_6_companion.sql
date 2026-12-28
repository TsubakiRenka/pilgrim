-- Existing sprite packs, direct-expense grants and Q-R2 accounts keep their original semantics.
ALTER TABLE character_packs DROP CONSTRAINT IF EXISTS character_packs_renderer_check;
ALTER TABLE character_packs ADD CONSTRAINT character_packs_renderer_check
  CHECK (renderer IN ('static', 'sprite', 'live2d'));
ALTER TABLE character_pack_assets DROP CONSTRAINT IF EXISTS character_pack_assets_mime_check;
ALTER TABLE character_pack_assets ADD CONSTRAINT character_pack_assets_mime_check
  CHECK (mime IN ('image/png','image/webp','application/json','text/plain','application/octet-stream'));

CREATE TABLE IF NOT EXISTS workbench_access (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL, version integer NOT NULL DEFAULT 1,
  origin text NOT NULL, token_cipher text, credential_hash text UNIQUE,
  grants text[] NOT NULL DEFAULT '{}', event_cursor bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, user_id, agent_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);
-- Only opaque references are kept here. The Workbench owns proposal bodies and decisions.
CREATE TABLE IF NOT EXISTS workbench_requests (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, agent_id uuid NOT NULL,
  credential_hash text NOT NULL, request_key text NOT NULL, digest text NOT NULL,
  module_id text NOT NULL, action text NOT NULL, pending_id text, payload_hash text, client_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,user_id,agent_id,request_key),
  UNIQUE (tenant_id,user_id,agent_id,credential_hash,pending_id),
  FOREIGN KEY (tenant_id,user_id,agent_id) REFERENCES workbench_access ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS qzone_watches (
  id uuid NOT NULL UNIQUE,
  tenant_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL, instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  author text NOT NULL, version integer NOT NULL DEFAULT 1,
  mode text NOT NULL CHECK (mode IN ('off','like','comment')),
  binding text NOT NULL, next_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz, state text NOT NULL DEFAULT 'waiting',
  seen text[] NOT NULL DEFAULT '{}', proposed_at timestamptz, last_op uuid,
  PRIMARY KEY (tenant_id,user_id,agent_id,instance_id,author),
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS qzone_watches_due ON qzone_watches(tenant_id,next_at) WHERE mode <> 'off';
