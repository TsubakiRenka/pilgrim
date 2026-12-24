-- 回滚 0061：仅移除逐群用量归属列与索引；历史 usage_records 行与其他列保留。
DROP INDEX IF EXISTS usage_records_social_group_day_idx;
ALTER TABLE usage_records DROP COLUMN IF EXISTS social_group_id;