-- 0050：M15.3 H2/H5/S2 兼容补丁
-- 1) H5：渠道外部消息唯一索引必须按“平台账号 + 插件实例 + 对端/群 + 事件类型 + 原生 ID”收敛，
--    不能只用 (tenant, channel, external_message_id) 阻止同号不同账号/群/事件类型的合法消息。
-- 2) H2：记录外部发言人快照，供群聊第三方发言隔离与审计使用。
-- 3) S2：成长活动保留组作用域、约束和媒体引用，支持隔天续接与过期媒体检查。

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS external_account_ref text,
  ADD COLUMN IF NOT EXISTS external_event_type text NOT NULL DEFAULT 'message';

UPDATE messages
SET external_account_ref = COALESCE(external_account_ref, meta->>'accountKey')
WHERE external_account_ref IS NULL
  AND meta ? 'accountKey';

-- 只在替换索引时清理真正同作用域的重复旧行；旧 0025 已把跨作用域冲突改名为 :dup:<id>。
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY tenant_id, source_channel,
                        COALESCE(external_account_ref, ''),
                        COALESCE(source_plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
                        COALESCE(external_thread_id, ''),
                        COALESCE(external_event_type, 'message'),
                        external_message_id
           ORDER BY created_at, id
         ) AS rn
  FROM messages
  WHERE external_message_id IS NOT NULL
)
UPDATE messages m
SET external_message_id = m.external_message_id || ':scope_dup:' || m.id::text
FROM ranked r
WHERE m.id = r.id AND r.rn > 1;

DROP INDEX IF EXISTS messages_channel_external_uq;
CREATE UNIQUE INDEX messages_channel_external_uq
  ON messages (
    tenant_id, source_channel,
    COALESCE(external_account_ref, ''),
    COALESCE(source_plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(external_thread_id, ''),
    COALESCE(external_event_type, 'message'),
    external_message_id
  )
  WHERE external_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_channel_scoped_external_idx
  ON messages (tenant_id, source_channel, external_account_ref, external_thread_id, external_message_id);

ALTER TABLE growth_activities
  ADD COLUMN IF NOT EXISTS group_key text,
  ADD COLUMN IF NOT EXISTS constraints jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS media_refs jsonb NOT NULL DEFAULT '[]';

CREATE INDEX IF NOT EXISTS growth_activities_group_idx
  ON growth_activities (tenant_id, agent_id, user_id, group_key, state);

-- S5：同一插件能力可按 taskPurpose 精确绑定（如 group.triage / video.segment_summary），
-- 缺省空字符串继承实例原绑定；不改变旧绑定语义。
ALTER TABLE plugin_route_bindings
  ADD COLUMN IF NOT EXISTS task_purpose text NOT NULL DEFAULT '';
ALTER TABLE plugin_route_bindings
  DROP CONSTRAINT IF EXISTS plugin_route_bindings_plugin_instance_id_capability_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS plugin_route_bindings_scope_uq
  ON plugin_route_bindings (plugin_instance_id, capability_key, task_purpose);


-- H3：社交收发流水（received → selected → decided → dispatched → reconciled），幂等键防重复。
CREATE TABLE IF NOT EXISTS social_outbox_jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  agent_id uuid NOT NULL REFERENCES agents(id),
  plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  event_id uuid REFERENCES social_inbound_events(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  direction text NOT NULL DEFAULT 'outbound' CHECK (direction IN ('inbound','outbound')),
  stage text NOT NULL DEFAULT 'received'
    CHECK (stage IN ('received','selected','decided','dispatched','reconciled','failed','dropped')),
  payload jsonb NOT NULL DEFAULT '{}',
  receipt jsonb NOT NULL DEFAULT '{}',
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS social_outbox_jobs_stage_idx
  ON social_outbox_jobs (tenant_id, stage, updated_at DESC);
CREATE INDEX IF NOT EXISTS social_outbox_jobs_event_idx
  ON social_outbox_jobs (tenant_id, event_id);
