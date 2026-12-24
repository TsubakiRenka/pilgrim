-- 0057：M15.5.2 第一阶段后端基础（Expand-only；不删除历史数据，不自动扩大授权）
-- 范围：插件期望态/恢复、媒体理解状态、日记语义与发布审批、兴趣证据计数、
--       成长/共同经历、代理配置与订阅、Mihomo 可选控制、记忆污染审计。

-- 1) 插件实例：持久化期望态、恢复退避与最近原因（不改变 enabled 既有语义）
ALTER TABLE plugin_instances
  ADD COLUMN IF NOT EXISTS desired_enabled boolean,
  ADD COLUMN IF NOT EXISTS desired_state_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS recovery_state text NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS recovery_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS recovery_next_retry_at timestamptz,
  ADD COLUMN IF NOT EXISTS recovery_last_error text,
  ADD COLUMN IF NOT EXISTS recovery_updated_at timestamptz;

UPDATE plugin_instances
SET desired_enabled = enabled,
    desired_state_updated_at = COALESCE(desired_state_updated_at, updated_at, now())
WHERE desired_enabled IS NULL;

CREATE INDEX IF NOT EXISTS plugin_instances_desired_idx
  ON plugin_instances (tenant_id, desired_enabled, recovery_next_retry_at);

-- 2) 媒体：显式理解状态、用户说明与错误码（不覆盖原始文件或既有观察）
ALTER TABLE media_objects
  ADD COLUMN IF NOT EXISTS understanding_status text NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS understanding_error_code text,
  ADD COLUMN IF NOT EXISTS understanding_error_message text,
  ADD COLUMN IF NOT EXISTS understanding_model text,
  ADD COLUMN IF NOT EXISTS understanding_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS user_description text,
  ADD COLUMN IF NOT EXISTS description_updated_at timestamptz;

ALTER TABLE media_objects DROP CONSTRAINT IF EXISTS media_objects_understanding_status_check;
ALTER TABLE media_objects ADD CONSTRAINT media_objects_understanding_status_check
  CHECK (understanding_status IN ('not_started','processing','understood','failed','skipped'));

CREATE INDEX IF NOT EXISTS media_objects_understanding_idx
  ON media_objects (tenant_id, user_id, understanding_status, created_at DESC);

-- 3) 生活数据：日记语义、可见性与公开审批；仅本人/显式批准可公开
ALTER TABLE growth_day_journals
  ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'L0',
  ADD COLUMN IF NOT EXISTS generation_status text NOT NULL DEFAULT 'generated',
  ADD COLUMN IF NOT EXISTS degraded_reason text,
  ADD COLUMN IF NOT EXISTS model_calls integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS empty_reason text,
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS shared_at timestamptz,
  ADD COLUMN IF NOT EXISTS published_at timestamptz,
  ADD COLUMN IF NOT EXISTS publish_approval_id uuid,
  ADD COLUMN IF NOT EXISTS content_kind text NOT NULL DEFAULT 'diary';

ALTER TABLE growth_day_journals DROP CONSTRAINT IF EXISTS growth_day_journals_visibility_check;
ALTER TABLE growth_day_journals ADD CONSTRAINT growth_day_journals_visibility_check
  CHECK (visibility IN ('private','shared','public'));
ALTER TABLE growth_day_journals DROP CONSTRAINT IF EXISTS growth_day_journals_generation_status_check;
ALTER TABLE growth_day_journals ADD CONSTRAINT growth_day_journals_generation_status_check
  CHECK (generation_status IN ('generated','degraded','failed'));

CREATE INDEX IF NOT EXISTS growth_day_journals_visibility_idx
  ON growth_day_journals (tenant_id, agent_id, user_id, visibility, local_date DESC);

CREATE TABLE IF NOT EXISTS growth_day_journal_publish_approvals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  journal_id uuid NOT NULL REFERENCES growth_day_journals(id) ON DELETE CASCADE,
  journal_version integer NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','revoked')),
  requested_by_actor text NOT NULL DEFAULT 'agent',
  reason text,
  approver_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS growth_day_journal_publish_pending_idx
  ON growth_day_journal_publish_approvals (tenant_id, journal_id, status, created_at DESC);

-- 4) 兴趣：尝试、有效探索、证据计数与推荐状态解耦；保留 exploration_count 兼容旧接口
ALTER TABLE interest_profiles
  ADD COLUMN IF NOT EXISTS recommendation_state text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS last_recommended_at timestamptz,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS effective_exploration_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS evidence_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_evidence_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_schedule_reason text;

ALTER TABLE interest_profiles DROP CONSTRAINT IF EXISTS interest_profiles_recommendation_state_check;
ALTER TABLE interest_profiles ADD CONSTRAINT interest_profiles_recommendation_state_check
  CHECK (recommendation_state IN ('none','recommended','accepted','dismissed'));

UPDATE interest_profiles
SET attempt_count = CASE WHEN attempt_count = 0 THEN COALESCE(exploration_count, 0) ELSE attempt_count END,
    effective_exploration_count = CASE WHEN effective_exploration_count = 0 AND COALESCE(exploration_count, 0) > 0 THEN exploration_count ELSE effective_exploration_count END,
    evidence_count = CASE WHEN evidence_count = 0 AND jsonb_typeof(COALESCE(evidence_refs,'[]'::jsonb)) = 'array'
                          THEN jsonb_array_length(COALESCE(evidence_refs,'[]'::jsonb)) ELSE evidence_count END,
    review_schedule_reason = COALESCE(review_schedule_reason, 'legacy_backfill')
WHERE attempt_count = 0 OR effective_exploration_count = 0 OR evidence_count = 0 OR review_schedule_reason IS NULL;

CREATE TABLE IF NOT EXISTS interest_review_attempts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  interest_id uuid NOT NULL REFERENCES interest_profiles(id) ON DELETE CASCADE,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  produced_goal boolean NOT NULL DEFAULT false,
  effective boolean NOT NULL DEFAULT false,
  evidence_count_delta integer NOT NULL DEFAULT 0,
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  next_review_at timestamptz,
  schedule_reason text,
  reason text
);
CREATE INDEX IF NOT EXISTS interest_review_attempts_interest_idx
  ON interest_review_attempts (tenant_id, interest_id, attempted_at DESC);

-- 5) 成长瞬间与共同经历：共享真实事件引用、去重与语义筛选，允许为空
CREATE TABLE IF NOT EXISTS growth_moments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  event_refs jsonb NOT NULL DEFAULT '[]',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual','derived','model')),
  source_ref text,
  dedupe_key text NOT NULL,
  semantic_score numeric(5,4) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','dismissed')),
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS growth_moments_active_dedupe_uq
  ON growth_moments (tenant_id, agent_id, user_id, dedupe_key) WHERE status='active';
CREATE INDEX IF NOT EXISTS growth_moments_time_idx
  ON growth_moments (tenant_id, agent_id, user_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS shared_experiences (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  occurred_at timestamptz NOT NULL,
  event_refs jsonb NOT NULL DEFAULT '[]',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  participants jsonb NOT NULL DEFAULT '[]',
  source_type text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual','derived','model')),
  source_ref text,
  dedupe_key text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','dismissed','retracted')),
  visibility text NOT NULL DEFAULT 'shared' CHECK (visibility IN ('private','shared')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS shared_experiences_active_dedupe_uq
  ON shared_experiences (tenant_id, agent_id, user_id, dedupe_key) WHERE status='active';
CREATE INDEX IF NOT EXISTS shared_experiences_time_idx
  ON shared_experiences (tenant_id, agent_id, user_id, occurred_at DESC);

-- 6) 网络代理：独立配置（稳定 ID）、连接/模型分配、订阅原子版本与可选 Mihomo
CREATE TABLE IF NOT EXISTS network_proxies (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  protocol text NOT NULL CHECK (protocol IN ('http','socks5')),
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  credential_encrypted text,
  credential_key_version integer NOT NULL DEFAULT 1,
  has_credential boolean NOT NULL DEFAULT false,
  endpoint_label text NOT NULL,
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown','healthy','unhealthy','disabled')),
  last_test_at timestamptz,
  last_test_ok boolean,
  latency_ms integer,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS network_proxies_tenant_idx
  ON network_proxies (tenant_id, deleted_at, created_at DESC);

CREATE TABLE IF NOT EXISTS network_proxy_assignments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('connection','model_route')),
  target_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('direct','proxy')),
  proxy_id uuid REFERENCES network_proxies(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((mode='direct' AND proxy_id IS NULL) OR (mode='proxy' AND proxy_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS network_proxy_assignments_target_uq
  ON network_proxy_assignments (tenant_id, target_type, target_id);
CREATE INDEX IF NOT EXISTS network_proxy_assignments_proxy_idx
  ON network_proxy_assignments (tenant_id, proxy_id);

CREATE TABLE IF NOT EXISTS network_proxy_migrations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  proxy_id uuid REFERENCES network_proxies(id) ON DELETE SET NULL,
  legacy_metadata jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','rolled_back','failed','skipped')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  rolled_back_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS network_proxy_migrations_conn_uq
  ON network_proxy_migrations (tenant_id, connection_id);

CREATE TABLE IF NOT EXISTS network_proxy_subscriptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  url_encrypted text NOT NULL,
  url_hint text NOT NULL,
  format text NOT NULL DEFAULT 'auto' CHECK (format IN ('auto','clash_yaml','vmess_base64','nodes_json')),
  status text NOT NULL DEFAULT 'never_updated' CHECK (status IN ('never_updated','ok','failed','disabled')),
  active_revision_id uuid,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  last_error_message text,
  etag text,
  last_modified text,
  node_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS network_proxy_subscriptions_tenant_idx
  ON network_proxy_subscriptions (tenant_id, deleted_at);

CREATE TABLE IF NOT EXISTS network_proxy_subscription_revisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES network_proxy_subscriptions(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  content_hash text NOT NULL,
  format text NOT NULL,
  node_summaries jsonb NOT NULL DEFAULT '[]',
  profile_encrypted text NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS network_proxy_sub_rev_uq
  ON network_proxy_subscription_revisions (tenant_id, subscription_id, revision);
CREATE INDEX IF NOT EXISTS network_proxy_sub_rev_latest_idx
  ON network_proxy_subscription_revisions (tenant_id, subscription_id, revision DESC);

CREATE TABLE IF NOT EXISTS mihomo_configs (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  controller_url text NOT NULL DEFAULT 'http://mihomo:9090',
  secret_encrypted text,
  allowed_groups jsonb NOT NULL DEFAULT '[]',
  auto_failover boolean NOT NULL DEFAULT false,
  failover_interval_sec integer NOT NULL DEFAULT 60 CHECK (failover_interval_sec BETWEEN 10 AND 3600),
  last_status text NOT NULL DEFAULT 'unknown',
  last_error_code text,
  last_error_message text,
  last_checked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 6b) 订阅导入的代理节点幂等来源（不改已有 network_proxies 行语义）
ALTER TABLE network_proxies ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
ALTER TABLE network_proxies ADD COLUMN IF NOT EXISTS source_subscription_id uuid REFERENCES network_proxy_subscriptions(id) ON DELETE SET NULL;
ALTER TABLE network_proxies ADD COLUMN IF NOT EXISTS source_node_key text;
CREATE UNIQUE INDEX IF NOT EXISTS network_proxies_source_node_uq
  ON network_proxies (tenant_id, source_subscription_id, source_node_key)
  WHERE source_subscription_id IS NOT NULL AND source_node_key IS NOT NULL;

-- 7) 记忆污染隔离审计（仅记录发现/隔离动作，不删除原始记忆；不自动批量清理）
CREATE TABLE IF NOT EXISTS memory_contamination_findings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_id uuid NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('failed_voice_action','technical_action','state_transition','other')),
  reason text NOT NULL,
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','quarantined','dismissed')),
  dry_run boolean NOT NULL DEFAULT true,
  backup jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  UNIQUE (tenant_id, agent_id, user_id, memory_id, kind)
);
CREATE INDEX IF NOT EXISTS memory_contamination_findings_status_idx
  ON memory_contamination_findings (tenant_id, agent_id, user_id, status, created_at DESC);

-- 8) 主体工具调用审计补充索引（复用 plugin_call_logs，不新增平行计费表）
CREATE INDEX IF NOT EXISTS plugin_call_logs_subject_idx
  ON plugin_call_logs (tenant_id, capability_key, created_at DESC);