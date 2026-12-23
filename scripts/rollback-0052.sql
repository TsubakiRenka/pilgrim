-- 0052 回退：仅移除 0052 新增列与自主活动运行记录（会丢失批量待处理事件与自主运行记录）
BEGIN;
DROP TABLE IF EXISTS bilibili_autonomy_runs;
ALTER TABLE social_group_states
  DROP COLUMN IF EXISTS topic_summary,
  DROP COLUMN IF EXISTS pending_items,
  DROP COLUMN IF EXISTS last_batch_at,
  DROP COLUMN IF EXISTS last_direct_at,
  DROP COLUMN IF EXISTS account_generation;
DELETE FROM schema_migrations WHERE version = '0052_m15_4_qq_batch_activity.sql';
COMMIT;
