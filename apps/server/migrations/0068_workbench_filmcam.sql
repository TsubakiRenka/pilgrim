-- Independent, optional, owner-scoped connection. Disconnect never erases receipts.
CREATE TABLE workbench_filmcam (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  origin text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  credential_hash text UNIQUE,
  token_cipher text,
  actions text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id,user_id,agent_id),
  FOREIGN KEY (tenant_id,agent_id) REFERENCES agents(tenant_id,id) ON DELETE CASCADE
);

-- No chat text, model name, serial number, tokens, or financial figures.
CREATE TABLE workbench_filmcam_receipts (
  request_key text PRIMARY KEY,
  digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('running','recorded','rejected','uncertain')),
  item_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
