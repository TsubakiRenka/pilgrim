-- M15.5.2 收尾迁移回滚：仅移除新增列/表，不删除原有日记、成长、共同经历或订阅数据。
DROP INDEX IF EXISTS mihomo_node_health_status_idx;
DROP TABLE IF EXISTS mihomo_node_health;
DROP INDEX IF EXISTS network_proxy_subscriptions_next_refresh_idx;
ALTER TABLE network_proxy_subscriptions
  DROP COLUMN IF EXISTS consecutive_failures,
  DROP COLUMN IF EXISTS next_refresh_at,
  DROP COLUMN IF EXISTS refresh_interval_minutes;
ALTER TABLE shared_experiences
  DROP COLUMN IF EXISTS derivation,
  DROP COLUMN IF EXISTS merged_from;
ALTER TABLE growth_moments
  DROP COLUMN IF EXISTS derivation,
  DROP COLUMN IF EXISTS merged_from;
ALTER TABLE growth_day_journals
  DROP COLUMN IF EXISTS l1_material;
