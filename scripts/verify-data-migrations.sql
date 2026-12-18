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
  WHERE status NOT IN ('active','repair_pending','paused_by_user','ended_by_user','ended_by_system','archived')
UNION ALL
SELECT 'knowledge_unexpected_validated', count(*)
  FROM knowledge_items WHERE epistemic_status='validated' AND deleted_at IS NULL
UNION ALL
SELECT 'knowledge_evidence_missing_excerpt_hash', count(*)
  FROM knowledge_evidence WHERE excerpt_hash IS NULL OR excerpt_hash=''
UNION ALL
SELECT 'knowledge_invalid_visibility_or_owner', count(*)
  FROM knowledge_items WHERE visibility_scope NOT IN ('user','agent','tenant','public')
     OR (visibility_scope='user' AND owner_user_id IS NULL)
UNION ALL
SELECT 'external_sources_invalid_visibility_or_owner', count(*)
  FROM external_sources WHERE visibility_scope NOT IN ('user','agent','tenant','public')
     OR (visibility_scope='user' AND owner_user_id IS NULL)
UNION ALL
SELECT 'semantic_external_memory_not_reclassified', count(*)
  FROM memory_records
  WHERE memory_type='semantic' AND status IN ('candidate','validated','active') AND deleted_at IS NULL
    AND (provenance_type='external_source' OR provenance_source IN ('external_web','external_file'));