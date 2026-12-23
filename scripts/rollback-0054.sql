-- 0054 自身回滚（仅移除 M15.5 新增字段/表；保留历史消息、兴趣、用量与连接配置数据）
DROP TABLE IF EXISTS conversation_turns;
DROP INDEX IF EXISTS messages_turn_idx;
ALTER TABLE messages DROP COLUMN IF EXISTS turn_id;
ALTER TABLE messages DROP COLUMN IF EXISTS turn_generation;
ALTER TABLE messages DROP COLUMN IF EXISTS cancelled_reason;
ALTER TABLE context_packages DROP COLUMN IF EXISTS meta;
ALTER TABLE context_packages DROP COLUMN IF EXISTS cognitive_tier;
ALTER TABLE context_packages DROP COLUMN IF EXISTS trace_id;
ALTER TABLE usage_records DROP COLUMN IF EXISTS cognitive_tier;
ALTER TABLE usage_records DROP COLUMN IF EXISTS task_purpose;
ALTER TABLE usage_records DROP COLUMN IF EXISTS trace_id;
ALTER TABLE usage_records DROP COLUMN IF EXISTS task_id;
ALTER TABLE usage_records DROP COLUMN IF EXISTS reason_code;
ALTER TABLE interest_profiles DROP CONSTRAINT IF EXISTS interest_profiles_owner_type_check;
ALTER TABLE interest_profiles DROP COLUMN IF EXISTS owner_user_id;
ALTER TABLE interest_profiles DROP COLUMN IF EXISTS owner_type;
ALTER TABLE connections DROP COLUMN IF EXISTS network_proxy_encrypted;
DELETE FROM schema_migrations WHERE version = '0054_m15_5_cognitive_autonomy.sql';
