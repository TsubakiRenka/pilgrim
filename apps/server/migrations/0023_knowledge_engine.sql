-- v0.3 Phase 4：Knowledge Engine（外部来源 / 知识项 / 证据 / 关系 / 嵌入）
CREATE TABLE IF NOT EXISTS external_sources (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  owner_user_id uuid REFERENCES users(id),
  initiated_by text NOT NULL CHECK (initiated_by IN ('agent','user','system')),
  source_type text NOT NULL CHECK (source_type IN ('xiaohongshu','web','document','video','book','api','other')),
  canonical_url text,
  platform_source_id text,
  title text,
  author_public_ref text,
  published_at timestamptz,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  content_hash text,
  permitted_excerpt text,
  summary text,
  raw_object_ref text,
  provenance_source text NOT NULL DEFAULT 'external_web',
  provenance_processing jsonb NOT NULL DEFAULT '["parsed"]'::jsonb,
  visibility_scope text NOT NULL DEFAULT 'user' CHECK (visibility_scope IN ('user','agent','tenant','public')),
  retention_class text NOT NULL DEFAULT 'standard' CHECK (retention_class IN ('ephemeral','session','standard','user_managed')),
  consent_ref text,
  source_status text NOT NULL DEFAULT 'available' CHECK (source_status IN ('available','unavailable','restricted','deleted','collecting','failed')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK (visibility_scope <> 'user' OR owner_user_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS external_sources_agent_idx ON external_sources(tenant_id, agent_id, deleted_at);
CREATE INDEX IF NOT EXISTS external_sources_vis_idx ON external_sources(tenant_id, agent_id, visibility_scope, owner_user_id);
CREATE INDEX IF NOT EXISTS external_sources_hash_idx ON external_sources(tenant_id, content_hash);

CREATE TABLE IF NOT EXISTS knowledge_items (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid REFERENCES users(id),
  owner_user_id uuid REFERENCES users(id),
  version integer NOT NULL DEFAULT 1,
  knowledge_type text NOT NULL CHECK (knowledge_type IN ('fact','concept','method','procedure','opinion','hypothesis')),
  subject text,
  predicate text,
  object jsonb,
  statement text NOT NULL,
  summary text,
  conditions jsonb NOT NULL DEFAULT '[]'::jsonb,
  limitations jsonb NOT NULL DEFAULT '[]'::jsonb,
  domain_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  epistemic_status text NOT NULL DEFAULT 'candidate'
    CHECK (epistemic_status IN ('candidate','supported','validated','conflicted','superseded','retracted','archived')),
  confidence numeric(5,4) CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  relation_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  valid_from timestamptz,
  valid_until timestamptz,
  visibility_scope text NOT NULL DEFAULT 'user' CHECK (visibility_scope IN ('user','agent','tenant','public')),
  retention_class text NOT NULL DEFAULT 'standard' CHECK (retention_class IN ('ephemeral','session','standard','user_managed')),
  provenance_source text NOT NULL DEFAULT 'external_web',
  provenance_processing jsonb NOT NULL DEFAULT '["parsed"]'::jsonb,
  dedupe_key text,
  last_validated_at timestamptz,
  validation_rule_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK (visibility_scope <> 'user' OR owner_user_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS knowledge_items_agent_idx ON knowledge_items(tenant_id, agent_id, epistemic_status, deleted_at);
CREATE INDEX IF NOT EXISTS knowledge_items_vis_idx ON knowledge_items(tenant_id, agent_id, visibility_scope, owner_user_id);
CREATE INDEX IF NOT EXISTS knowledge_items_dedupe_idx ON knowledge_items(tenant_id, agent_id, dedupe_key) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS knowledge_evidence (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  knowledge_item_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  external_source_id uuid NOT NULL REFERENCES external_sources(id),
  evidence_role text NOT NULL CHECK (evidence_role IN ('supports','refutes','qualifies','context')),
  excerpt_ref text,
  excerpt_hash text,
  locator text,
  independence_group text,
  source_reliability numeric(5,4) CHECK (source_reliability IS NULL OR (source_reliability >= 0 AND source_reliability <= 1)),
  extracted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS knowledge_evidence_item_idx ON knowledge_evidence(knowledge_item_id);
CREATE INDEX IF NOT EXISTS knowledge_evidence_source_idx ON knowledge_evidence(external_source_id);
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_evidence_uq
  ON knowledge_evidence(knowledge_item_id, external_source_id, evidence_role,
    COALESCE(excerpt_hash,''), COALESCE(locator,''));

CREATE TABLE IF NOT EXISTS knowledge_relations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  from_knowledge_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  to_knowledge_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  relation_type text NOT NULL CHECK (relation_type IN ('supports','contradicts','refines','supersedes','duplicate_of','derived_from')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (from_knowledge_id, to_knowledge_id, relation_type)
);

CREATE TABLE IF NOT EXISTS knowledge_embeddings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  knowledge_item_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  provider_id text NOT NULL,
  model text NOT NULL,
  embedding_version text NOT NULL DEFAULT '1',
  dimension integer NOT NULL DEFAULT 1536,
  embedding vector(1536) NOT NULL,
  content_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (knowledge_item_id, model, embedding_version)
);
CREATE INDEX IF NOT EXISTS knowledge_embeddings_item_idx ON knowledge_embeddings(knowledge_item_id);