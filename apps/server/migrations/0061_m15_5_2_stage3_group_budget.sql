-- M15.5.2 第三阶段：QQ 逐群独立 Token 预算统计所需的用量归属字段。
-- 仅追加可空列与部分索引，不修改历史用量数据，不扩大任何既有授权。
ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS social_group_id text;

CREATE INDEX IF NOT EXISTS usage_records_social_group_day_idx
  ON usage_records (tenant_id, plugin_instance_id, social_group_id, created_at DESC)
  WHERE social_group_id IS NOT NULL;