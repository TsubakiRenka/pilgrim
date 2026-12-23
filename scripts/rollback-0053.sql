-- 0053 自身回滚（仅移除归档列；不影响人设卡正文、当前版本与其他历史版本；归档状态会丢失）
ALTER TABLE identity_snapshots DROP COLUMN IF EXISTS archived_at;
DELETE FROM schema_migrations WHERE version = '0053_m15_4_1_persona_version_archive.sql';
