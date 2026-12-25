-- 回滚 0062：仅移除新增索引、频率预留表与 jobs 围栏列；历史 jobs 行与其他数据完整保留。
DROP INDEX IF EXISTS plugin_action_rate_res_active_exp_idx;
DROP INDEX IF EXISTS plugin_action_rate_res_subj_time_idx;
DROP INDEX IF EXISTS plugin_action_rate_res_cap_time_idx;
DROP INDEX IF EXISTS plugin_action_rate_res_inst_time_idx;
DROP TABLE IF EXISTS plugin_action_rate_reservations;

DROP INDEX IF EXISTS jobs_running_lease_idx;
DROP INDEX IF EXISTS jobs_partition_status_idx;
DROP INDEX IF EXISTS jobs_active_partition_uq;

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_external_outcome_state_check;
ALTER TABLE jobs
  DROP COLUMN IF EXISTS terminated_reason,
  DROP COLUMN IF EXISTS external_outcome_state,
  DROP COLUMN IF EXISTS lease_generation,
  DROP COLUMN IF EXISTS lease_token;
