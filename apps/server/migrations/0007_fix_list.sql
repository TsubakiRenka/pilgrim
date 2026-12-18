-- 0007：修复清单 FIX-02/03/09/13/15/16/17/22/24 所需的增量结构（只增不改旧迁移）

-- FIX-17：events 幂等键唯一（同一租户内同一幂等键只能产生一个事件）
CREATE UNIQUE INDEX IF NOT EXISTS events_tenant_idem_uq
  ON events (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- FIX-02：动作执行幂等键（同键同请求体返回原结果，不同请求体 409）
CREATE TABLE IF NOT EXISTS action_idempotency_keys (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  action_request_id uuid NOT NULL,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, idempotency_key)
);

-- FIX-03/18：action_requests 新增 denied 终态与执行租约字段
ALTER TABLE action_requests DROP CONSTRAINT IF EXISTS action_requests_state_check;
ALTER TABLE action_requests ADD CONSTRAINT action_requests_state_check
  CHECK (state IN (
    'proposed','authorized','executing','succeeded','failed','timed_out',
    'cancelled','denied','unknown_external_outcome'
  ));
ALTER TABLE action_requests ADD COLUMN IF NOT EXISTS executing_started_at timestamptz;
ALTER TABLE action_requests ADD COLUMN IF NOT EXISTS executing_by text;
CREATE INDEX IF NOT EXISTS actions_executing_idx
  ON action_requests (state, executing_started_at)
  WHERE state = 'executing';

-- FIX-13：memory_records 支持 conflicted 状态与去重键
ALTER TABLE memory_records DROP CONSTRAINT IF EXISTS memory_records_status_check;
ALTER TABLE memory_records ADD CONSTRAINT memory_records_status_check
  CHECK (status IN (
    'candidate','validated','active','superseded','retracted','conflicted','tombstoned'
  ));
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS dedupe_key text;
CREATE INDEX IF NOT EXISTS memory_dedupe_idx
  ON memory_records (tenant_id, agent_id, user_id, dedupe_key)
  WHERE deleted_at IS NULL;

-- FIX-15：同意可绑定特定 Provider
ALTER TABLE consent_grants ADD COLUMN IF NOT EXISTS provider_id text;

-- FIX-16/28：Provider 密钥提示与 baseUrl 绑定（不存明文）
ALTER TABLE provider_configs ADD COLUMN IF NOT EXISTS api_key_hint text;
ALTER TABLE provider_configs ADD COLUMN IF NOT EXISTS api_key_bound_base_url text;

-- FIX-09：死信与 outbox 查询索引
CREATE INDEX IF NOT EXISTS outbox_dead_idx ON outbox (tenant_id, status) WHERE status = 'dead';
CREATE INDEX IF NOT EXISTS dead_letters_job_idx ON dead_letters (tenant_id, job_id);

-- FIX-22：导出过期清理索引
CREATE INDEX IF NOT EXISTS exports_expiry_idx ON privacy_exports (status, expires_at);

-- FIX-24：用户名在实例内全局唯一（登录不再依赖租户推断顺序）
CREATE UNIQUE INDEX IF NOT EXISTS users_username_global_uq ON users (lower(username));