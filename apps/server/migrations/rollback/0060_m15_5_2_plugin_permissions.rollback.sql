-- 0060 回滚：仅移除本迁移新增表/列，不删除既有群设置、好友目录外的历史数据或日记审批记录。
DROP INDEX IF EXISTS qq_friend_permissions_scope_idx;
DROP TABLE IF EXISTS qq_friend_permissions;
ALTER TABLE social_group_settings DROP CONSTRAINT IF EXISTS social_group_settings_proactive_rate_check;
ALTER TABLE social_group_settings
  DROP COLUMN IF EXISTS daily_token_budget,
  DROP COLUMN IF EXISTS proactive_cooldown_seconds,
  DROP COLUMN IF EXISTS proactive_max_per_day,
  DROP COLUMN IF EXISTS proactive_max_per_hour,
  DROP COLUMN IF EXISTS allow_audio,
  DROP COLUMN IF EXISTS allow_image,
  DROP COLUMN IF EXISTS allow_text;
ALTER TABLE growth_day_journal_publish_approvals
  DROP COLUMN IF EXISTS content_hash;