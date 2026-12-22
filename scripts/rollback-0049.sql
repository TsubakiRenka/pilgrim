-- 0049 自身回滚（仅当 0050 未应用时直接执行；若已应用 0050，需先按 0050 部分回退处理）
BEGIN;
DROP TABLE IF EXISTS social_drafts;
DROP TABLE IF EXISTS growth_day_journal_settings;
DROP TABLE IF EXISTS growth_day_journals;
DROP TABLE IF EXISTS growth_activities;
DROP TABLE IF EXISTS plugin_social_policies;
DROP TABLE IF EXISTS social_inbound_events;
DROP TABLE IF EXISTS external_participants;
DROP INDEX IF EXISTS plugin_quota_res_state_idx;
DELETE FROM schema_migrations WHERE version = '0049_m15_3_social_growth.sql';
COMMIT;
