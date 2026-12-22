-- 0049：M15.3 社交身份、活动恢复点、成长日记投影与公开草稿授权绑定（仅 Expand，可回退）

-- H2/H3：外部参与者（可选指向已验证本地用户；未验证私信永不共用私域）
CREATE TABLE IF NOT EXISTS external_participants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  platform text NOT NULL,
  account_ref text NOT NULL,
  external_user_id text NOT NULL,
  display_name text,
  verified_local_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS external_participants_scope_uq
  ON external_participants (tenant_id, agent_id, platform, account_ref, external_user_id);
CREATE INDEX IF NOT EXISTS external_participants_local_idx
  ON external_participants (tenant_id, verified_local_user_id) WHERE verified_local_user_id IS NOT NULL;

-- H3：社交入站事件；统一作用域去重键覆盖平台账号、会话、受众与原生事件 ID
CREATE TABLE IF NOT EXISTS social_inbound_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  platform text NOT NULL,
  account_ref text NOT NULL,
  dedupe_key text NOT NULL,
  external_event_id text NOT NULL,
  external_message_id text,
  conversation_ref text NOT NULL,
  actor_ref text NOT NULL,
  audience jsonb NOT NULL DEFAULT '{}',
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  reply_to text,
  root_id text,
  segments jsonb NOT NULL DEFAULT '[]',
  source_version text NOT NULL DEFAULT 'v1',
  consent_version text,
  correlation_id uuid,
  state text NOT NULL DEFAULT 'received'
    CHECK (state IN ('received','dropped','observed','batched','replied','failed','expired')),
  decision jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS social_inbound_events_dedupe_uq
  ON social_inbound_events (
    tenant_id, agent_id, COALESCE(plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
    platform, account_ref, dedupe_key
  );
CREATE INDEX IF NOT EXISTS social_inbound_events_audience_idx
  ON social_inbound_events (tenant_id, agent_id, conversation_ref, occurred_at DESC);

-- H4：按实例/对象/动作保存的社交策略（带版本，旧版本冲突）
CREATE TABLE IF NOT EXISTS plugin_social_policies (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('account','group','contact','object','global')),
  subject_ref text NOT NULL,
  action text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('deny','draft','confirm','allow_simulated','allow')),
  config jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  updated_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS plugin_social_policies_uq
  ON plugin_social_policies (tenant_id, plugin_instance_id, subject_type, subject_ref, action);

-- S2/B2：活动恢复点（不另建第二目标系统，goal_id / interest_id 仅关联已有对象）
CREATE TABLE IF NOT EXISTS growth_activities (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  goal_id uuid REFERENCES goals(id) ON DELETE SET NULL,
  interest_id uuid,
  kind text NOT NULL CHECK (kind IN ('photo_select','photo_study','video_watch','other')),
  title text NOT NULL,
  step text NOT NULL DEFAULT 'planned',
  progress jsonb NOT NULL DEFAULT '{}',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  input_version text NOT NULL DEFAULT 'v1',
  state text NOT NULL DEFAULT 'paused'
    CHECK (state IN ('active','paused','completed','cancelled','expired')),
  pause_reason text,
  resume_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS growth_activities_resume_idx
  ON growth_activities (tenant_id, agent_id, user_id, state, resume_after);

-- S1：按日日记投影（事实带出处，感受/推测单列；同一日期可修订版本）
CREATE TABLE IF NOT EXISTS growth_day_journals (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  local_date date NOT NULL,
  time_zone text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'generated' CHECK (state IN ('generated','paused','deleted')),
  content text NOT NULL DEFAULT '',
  facts jsonb NOT NULL DEFAULT '[]',
  feelings jsonb NOT NULL DEFAULT '[]',
  speculation jsonb NOT NULL DEFAULT '[]',
  evidence_refs jsonb NOT NULL DEFAULT '[]',
  source_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS growth_day_journal_settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  paused boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, agent_id, user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS growth_day_journals_uq
  ON growth_day_journals (tenant_id, agent_id, user_id, local_date, version);

-- S6：公开草稿（版本 + 审批动作绑定；无直接外发权限）
CREATE TABLE IF NOT EXISTS social_drafts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  user_id uuid NOT NULL REFERENCES users(id),
  plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  platform text NOT NULL CHECK (platform IN ('qq','bilibili')),
  action text NOT NULL,
  audience jsonb NOT NULL DEFAULT '{}',
  target_ref jsonb NOT NULL DEFAULT '{}',
  content text NOT NULL DEFAULT '',
  content_hash text NOT NULL DEFAULT '',
  media_refs jsonb NOT NULL DEFAULT '[]',
  risk_summary jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft','pending_confirmation','approved','rejected','expired','invalid','queued','sent','failed','unknown')),
  version integer NOT NULL DEFAULT 1,
  approval_action_id uuid REFERENCES action_requests(id) ON DELETE SET NULL,
  approval_snapshot jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_drafts_state_idx
  ON social_drafts (tenant_id, agent_id, user_id, state, updated_at DESC);

-- 0048 已引入插件额度预留表；此处仅补状态查询索引，保证升级幂等。
DO $$
BEGIN
  IF to_regclass('public.plugin_instance_quota_reservations') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS plugin_quota_res_state_idx
      ON plugin_instance_quota_reservations (tenant_id, plugin_instance_id, status, created_at DESC);
  END IF;
END $$;