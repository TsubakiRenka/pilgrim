-- One explicit grant per owner/companion. Receipts survive disconnects.
CREATE TABLE workbench_connections (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, agent_id uuid NOT NULL,
  origin text NOT NULL, client_id text NOT NULL, token_cipher text NOT NULL,
  PRIMARY KEY (tenant_id,user_id,agent_id)
);
CREATE TABLE workbench_expenses (
  request_key text PRIMARY KEY, digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('running','recorded','rejected','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now()
);
