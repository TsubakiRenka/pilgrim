-- 仅回滚 0055 增量结构；不删除任何既有消息/记忆/兴趣/任务历史业务数据。
-- 暂停任务先回到 pending，避免恢复旧状态约束时失败；不丢失任务载荷。
UPDATE jobs SET status='pending', locked_by=NULL, locked_until=NULL, available_at=now() WHERE status='paused';
DROP TABLE IF EXISTS local_model_inflight;
DROP INDEX IF EXISTS cognitive_traces_trace_idx;
DROP INDEX IF EXISTS cognitive_traces_scope_idx;
DROP TABLE IF EXISTS cognitive_traces;
ALTER TABLE jobs DROP COLUMN IF EXISTS cancel_requested_at;
ALTER TABLE jobs DROP COLUMN IF EXISTS paused_at;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_status_check') THEN
    ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_status_check') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
      CHECK (status IN ('pending','running','succeeded','failed','dead','cancelled','expired'));
  END IF;
END $$;
ALTER TABLE interest_profiles DROP CONSTRAINT IF EXISTS interest_profiles_source_kind_check;
ALTER TABLE interest_profiles DROP COLUMN IF EXISTS source_kind;
DELETE FROM schema_migrations WHERE version = '0055_m15_5_closeout.sql';
