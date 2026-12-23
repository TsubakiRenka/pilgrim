-- 0053：M15.4.1 人设卡版本归档（仅 Expand；不重写既有快照、不迁移或删除历史数据）
ALTER TABLE identity_snapshots
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS identity_agent_archive_idx
  ON identity_snapshots (tenant_id, agent_id, archived_at)
  WHERE deleted_at IS NULL;
