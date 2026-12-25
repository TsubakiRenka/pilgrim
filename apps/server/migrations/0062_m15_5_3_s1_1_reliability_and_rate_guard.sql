-- 0062：M15.5.3 S1.1 运行可靠性与多层频率原子守卫
-- 仅增量扩展，不修改 0001–0061 旧迁移，不删除历史记录，不扩大任何历史权限。
-- 1) jobs 租约代次围栏、执行令牌、外部副作用状态与分区强原子互斥部分唯一索引（F052/F054/F055）。
-- 2) plugin_action_rate_reservations 多层行动频率原子预留/消费/释放表（F039）。

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS lease_generation integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS external_outcome_state text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS terminated_reason text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_external_outcome_state_check') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_external_outcome_state_check
      CHECK (external_outcome_state IN ('none','unknown','confirmed_after_cancel'));
  END IF;
END $$;

-- 创建分区部分唯一索引前，先对历史陈旧失租 running 行做安全对账（不删除任何历史行）：
--   - 已过期且失租 -> expired
--   - 已请求取消且失租 -> cancelled
--   - 其余失租且存在同分区重复 running -> 回到 pending 等待安全重领
DO $$
DECLARE
  live_dup_count integer;
BEGIN
  UPDATE jobs
     SET status = CASE
           WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 'expired'
           WHEN cancel_requested_at IS NOT NULL THEN 'cancelled'
           ELSE status
         END,
         locked_by = NULL,
         locked_until = NULL,
         lease_token = NULL,
         terminated_reason = COALESCE(terminated_reason, 'migration_0062_stale_running_reconciled'),
         updated_at = now()
   WHERE status = 'running'
     AND locked_until IS NOT NULL
     AND locked_until < now()
     AND ((expires_at IS NOT NULL AND expires_at <= now()) OR cancel_requested_at IS NOT NULL);

  -- 若同分区仍有多个失租 running，只保留最新一条，其余陈旧失租行回退 pending（不删历史）。
  WITH ranked AS (
    SELECT id,
           row_number() OVER (PARTITION BY tenant_id, partition_key ORDER BY updated_at DESC, id DESC) AS rn
      FROM jobs
     WHERE status = 'running' AND partition_key IS NOT NULL
  )
  UPDATE jobs j
     SET status = 'pending',
         locked_by = NULL,
         locked_until = NULL,
         lease_token = NULL,
         terminated_reason = COALESCE(j.terminated_reason, 'migration_0062_duplicate_partition_reconciled'),
         updated_at = now()
    FROM ranked r
   WHERE j.id = r.id
     AND r.rn > 1
     AND (j.locked_until IS NULL OR j.locked_until < now());

  SELECT count(*) INTO live_dup_count FROM (
    SELECT tenant_id, partition_key
      FROM jobs
     WHERE status = 'running' AND partition_key IS NOT NULL
     GROUP BY tenant_id, partition_key
    HAVING count(*) > 1
  ) dup;

  IF live_dup_count > 0 THEN
    RAISE EXCEPTION 'migration 0062 中止：检测到 % 个分区存在多个有效租约中的并发 running 任务，请待其结束或人工排查后重试', live_dup_count;
  END IF;
END $$;

-- 存储层强原子分区互斥：同 (tenant_id, partition_key) 最多同时 1 条 running；
-- partition_key IS NULL 与不同分区完全并行，不全局串行化。
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_partition_uq
  ON jobs (tenant_id, partition_key)
  WHERE status = 'running' AND partition_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS jobs_partition_status_idx
  ON jobs (tenant_id, partition_key, status, available_at)
  WHERE partition_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS jobs_running_lease_idx
  ON jobs (locked_until, expires_at)
  WHERE status = 'running';

-- F039：多层行动频率原子预留/消费/释放/未知对账表（按逻辑操作键幂等，重试不重复计费）。
CREATE TABLE IF NOT EXISTS plugin_action_rate_reservations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  capability_key text NOT NULL,
  subject_key text NOT NULL DEFAULT '',
  logical_operation_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved','consumed','released','unknown_outcome')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, logical_operation_key)
);

CREATE INDEX IF NOT EXISTS plugin_action_rate_res_inst_time_idx
  ON plugin_action_rate_reservations (tenant_id, plugin_instance_id, created_at DESC);

CREATE INDEX IF NOT EXISTS plugin_action_rate_res_cap_time_idx
  ON plugin_action_rate_reservations (tenant_id, plugin_instance_id, capability_key, created_at DESC);

CREATE INDEX IF NOT EXISTS plugin_action_rate_res_subj_time_idx
  ON plugin_action_rate_reservations (tenant_id, plugin_instance_id, capability_key, subject_key, created_at DESC);

CREATE INDEX IF NOT EXISTS plugin_action_rate_res_active_exp_idx
  ON plugin_action_rate_reservations (status, expires_at)
  WHERE status = 'reserved';
