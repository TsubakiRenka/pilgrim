-- 0057 手工回滚脚本（仅用于验证/紧急回退；会删除本阶段新增表与列，不修改已有业务数据行）
-- 注意：执行前请先备份；回滚后新增的代理、订阅、共同经历、成长瞬间、发布审批与污染隔离审计将被删除。
-- 旧连接级 networkProxy 配置在迁移过程中从未被修改，回滚后运行时自动恢复使用旧配置。

DROP TABLE IF EXISTS memory_contamination_findings;
DROP TABLE IF EXISTS mihomo_configs;
DROP TABLE IF EXISTS network_proxy_migrations;
DROP TABLE IF EXISTS network_proxy_assignments;
DROP TABLE IF EXISTS network_proxies;
DROP TABLE IF EXISTS network_proxy_subscription_revisions;
DROP TABLE IF EXISTS network_proxy_subscriptions;
DROP TABLE IF EXISTS shared_experiences;
DROP TABLE IF EXISTS growth_moments;
DROP TABLE IF EXISTS interest_review_attempts;
DROP TABLE IF EXISTS growth_day_journal_publish_approvals;

DROP INDEX IF EXISTS plugin_instances_desired_idx;
DROP INDEX IF EXISTS media_objects_understanding_idx;
DROP INDEX IF EXISTS growth_day_journals_visibility_idx;

ALTER TABLE plugin_instances
  DROP COLUMN IF EXISTS desired_enabled,
  DROP COLUMN IF EXISTS desired_state_updated_at,
  DROP COLUMN IF EXISTS recovery_state,
  DROP COLUMN IF EXISTS recovery_attempts,
  DROP COLUMN IF EXISTS recovery_next_retry_at,
  DROP COLUMN IF EXISTS recovery_last_error,
  DROP COLUMN IF EXISTS recovery_updated_at;

ALTER TABLE media_objects DROP CONSTRAINT IF EXISTS media_objects_understanding_status_check;
ALTER TABLE media_objects
  DROP COLUMN IF EXISTS understanding_status,
  DROP COLUMN IF EXISTS understanding_error_code,
  DROP COLUMN IF EXISTS understanding_error_message,
  DROP COLUMN IF EXISTS understanding_model,
  DROP COLUMN IF EXISTS understanding_updated_at,
  DROP COLUMN IF EXISTS user_description,
  DROP COLUMN IF EXISTS description_updated_at;

ALTER TABLE growth_day_journals DROP CONSTRAINT IF EXISTS growth_day_journals_visibility_check;
ALTER TABLE growth_day_journals DROP CONSTRAINT IF EXISTS growth_day_journals_generation_status_check;
ALTER TABLE growth_day_journals
  DROP COLUMN IF EXISTS tier,
  DROP COLUMN IF EXISTS generation_status,
  DROP COLUMN IF EXISTS degraded_reason,
  DROP COLUMN IF EXISTS model_calls,
  DROP COLUMN IF EXISTS empty_reason,
  DROP COLUMN IF EXISTS visibility,
  DROP COLUMN IF EXISTS shared_at,
  DROP COLUMN IF EXISTS published_at,
  DROP COLUMN IF EXISTS publish_approval_id,
  DROP COLUMN IF EXISTS content_kind;

ALTER TABLE interest_profiles DROP CONSTRAINT IF EXISTS interest_profiles_recommendation_state_check;
ALTER TABLE interest_profiles
  DROP COLUMN IF EXISTS recommendation_state,
  DROP COLUMN IF EXISTS last_recommended_at,
  DROP COLUMN IF EXISTS attempt_count,
  DROP COLUMN IF EXISTS effective_exploration_count,
  DROP COLUMN IF EXISTS evidence_count,
  DROP COLUMN IF EXISTS last_evidence_at,
  DROP COLUMN IF EXISTS review_schedule_reason;