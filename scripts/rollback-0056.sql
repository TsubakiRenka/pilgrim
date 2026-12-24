-- 回滚 0056：保留业务数据；扩展状态收敛为旧约束允许的状态，删除 0056 新增结构。
-- 警告：回滚会丢失生命周期/证据验证字段；旧字幕证据隔离状态无法保留在列中，但 remediation 原始审计在删除前保留于快照日志（运维备份）。

UPDATE growth_activities
SET state = CASE
      WHEN state IN ('failed','unsupported') THEN 'completed'
      WHEN state = 'superseded' THEN 'cancelled'
      ELSE state
    END
WHERE state IN ('failed','unsupported','superseded');

ALTER TABLE growth_activities DROP CONSTRAINT IF EXISTS growth_activities_state_check;
ALTER TABLE growth_activities ADD CONSTRAINT growth_activities_state_check
  CHECK (state IN ('active','paused','completed','cancelled','expired'));

DROP INDEX IF EXISTS growth_activities_active_content_uq;
DROP INDEX IF EXISTS bilibili_evidence_verified_uq;
DROP TABLE IF EXISTS growth_activity_events;
DROP TABLE IF EXISTS bilibili_evidence_remediations;

ALTER TABLE growth_activities
  DROP COLUMN IF EXISTS plugin_instance_id,
  DROP COLUMN IF EXISTS content_key,
  DROP COLUMN IF EXISTS session_key,
  DROP COLUMN IF EXISTS lifecycle_state,
  DROP COLUMN IF EXISTS activity_generation,
  DROP COLUMN IF EXISTS cancel_intent,
  DROP COLUMN IF EXISTS cancel_requested_at,
  DROP COLUMN IF EXISTS completed_at;

ALTER TABLE bilibili_evidence
  DROP COLUMN IF EXISTS activity_id,
  DROP COLUMN IF EXISTS subtitle_track_id,
  DROP COLUMN IF EXISTS track_id,
  DROP COLUMN IF EXISTS language,
  DROP COLUMN IF EXISTS source_version,
  DROP COLUMN IF EXISTS request_id,
  DROP COLUMN IF EXISTS verification_state,
  DROP COLUMN IF EXISTS verification_reason;
ALTER TABLE bilibili_evidence DROP CONSTRAINT IF EXISTS bilibili_evidence_verification_state_check;
DROP TABLE IF EXISTS bilibili_subtitle_tracks;

ALTER TABLE bilibili_sync_state DROP COLUMN IF EXISTS cooldown_until;

ALTER TABLE bilibili_autonomy_runs
  DROP COLUMN IF EXISTS decision_id,
  DROP COLUMN IF EXISTS correlation_id,
  DROP COLUMN IF EXISTS lifecycle_state,
  DROP COLUMN IF EXISTS usage_summary,
  DROP COLUMN IF EXISTS trigger_meta;

ALTER TABLE memory_records
  DROP CONSTRAINT IF EXISTS memory_records_embedding_status_check,
  DROP COLUMN IF EXISTS embedding_status,
  DROP COLUMN IF EXISTS embedding_error,
  DROP COLUMN IF EXISTS embedding_updated_at;

DELETE FROM schema_migrations WHERE version LIKE '0056%';