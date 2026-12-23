BEGIN;
-- 0051 回退（仅撤销新增表；旧表/旧数据不受影响）
DROP TABLE IF EXISTS bilibili_write_operations;
DROP TABLE IF EXISTS bilibili_sync_state;
DROP TABLE IF EXISTS bilibili_evidence;
DROP TABLE IF EXISTS bilibili_account_sessions;
DROP TABLE IF EXISTS social_delivery_receipts;
DROP TABLE IF EXISTS social_user_blocks;
DROP TABLE IF EXISTS social_group_context;
DROP TABLE IF EXISTS social_group_states;
DROP TABLE IF EXISTS social_group_settings;
DELETE FROM schema_migrations WHERE version = '0051_m15_4_plugin_special.sql';
COMMIT;
