-- Encrypted private operations. Keep tombstones even after plugin removal.
CREATE TABLE private_plugin_operations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL, agent_id uuid NOT NULL, user_id uuid NOT NULL,
  instance_id uuid NOT NULL, installation_id uuid NOT NULL, action text NOT NULL,
  request_key text NOT NULL, digest text NOT NULL, binding text NOT NULL,
  payload_cipher text, result_cipher text,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN
    ('pending','cancelled','running','succeeded','failed','unknown_external_outcome')),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',
  decided_at timestamptz, dispatched_at timestamptz, finished_at timestamptz,
  UNIQUE (tenant_id, agent_id, user_id, request_key)
);
CREATE INDEX private_plugin_pending ON private_plugin_operations(tenant_id,agent_id,user_id,expires_at)
  WHERE state='pending';
