-- v0.3 数据迁移验收入口（Dual-write 后验证；返回所有计数应为 0）
-- 用法：psql "$DATABASE_URL" -f scripts/verify-data-migrations.sql
SELECT 'observations_missing_provenance' AS check_name, count(*) AS violations
  FROM observations WHERE provenance_source IS NULL OR epistemic_status IS NULL
UNION ALL
SELECT 'memory_records_missing_provenance', count(*)
  FROM memory_records WHERE provenance_source IS NULL OR epistemic_status IS NULL
UNION ALL
SELECT 'messages_owner_mismatch', count(*)
  FROM messages m JOIN conversations c ON c.id=m.conversation_id
  WHERE m.owner_user_id IS DISTINCT FROM c.user_id
UNION ALL
SELECT 'messages_invalid_visibility', count(*)
  FROM messages WHERE visibility_scope NOT IN ('private','group','public','shared','internal')
UNION ALL
SELECT 'goals_missing_v03_fields', count(*)
  FROM goals WHERE motivation IS NULL OR initiated_by IS NULL OR interest_refs IS NULL
UNION ALL
SELECT 'relationship_invalid_status', count(*)
  FROM relationship_states
  WHERE status NOT IN ('active','repair_pending','paused_by_user','ended_by_user','ended_by_system','archived');