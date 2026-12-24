-- 0058：M15.5.2 FIX-050~056 记忆语义类型、证据强度与合并追踪（Expand-only）
-- 仅新增列/约束/索引与保守回填，不清空、不重写历史记忆正文，不修改既有 0057 及更早迁移。
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS semantic_kind text;
ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS evidence_count integer NOT NULL DEFAULT 0;

-- 保守回填：只根据已有 provenance/type/显式文本线索填充；无可靠线索统一 unknown，不臆测事实。
UPDATE memory_records
SET semantic_kind = CASE
  WHEN provenance_type IN ('agent_inference','inference','model_generated') THEN 'agent_inference'
  WHEN memory_type = 'diary' THEN 'shared_experience'
  WHEN memory_type = 'preference' AND provenance_type IN ('user_assertion','user_confirmed') THEN 'user_preference'
  WHEN memory_type = 'preference' AND provenance_type = 'agent_experience' THEN 'agent_preference'
  WHEN provenance_type = 'agent_experience' THEN 'agent_experience'
  WHEN content ~ '(约定|说好|以后一起|以后每周|双方同意)' AND content ~ '(我们|一起|每周)' THEN 'mutual_agreement'
  WHEN content ~ '^(我们|我们俩|我和)' AND provenance_type IN ('direct_observation','user_assertion','user_confirmed') THEN 'shared_experience'
  WHEN memory_type = 'relationship' AND provenance_type IN ('user_assertion','user_confirmed') THEN 'user_statement'
  WHEN memory_type = 'procedural' THEN 'objective_fact'
  WHEN provenance_type IN ('user_assertion','user_confirmed') THEN 'user_statement'
  WHEN provenance_type = 'direct_observation' THEN 'behavior_observation'
  WHEN provenance_type IN ('external_source','tool_result') THEN 'objective_fact'
  ELSE 'unknown'
END
WHERE semantic_kind IS NULL;

UPDATE memory_records SET semantic_kind = 'unknown' WHERE semantic_kind IS NULL;
UPDATE memory_records SET evidence_count = GREATEST(evidence_count, COALESCE(jsonb_array_length(evidence_refs), 0)) WHERE semantic_kind IS NOT NULL AND evidence_count = 0;

ALTER TABLE memory_records ALTER COLUMN semantic_kind SET DEFAULT 'unknown';
ALTER TABLE memory_records ALTER COLUMN semantic_kind SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_records_semantic_kind_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_records_semantic_kind_check
      CHECK (semantic_kind IN (
        'objective_fact','user_statement','behavior_observation','agent_inference',
        'user_preference','agent_preference','mutual_agreement','shared_experience',
        'agent_experience','unknown'
      ));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_records_evidence_count_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_records_evidence_count_check
      CHECK (evidence_count >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS memory_records_semantic_kind_idx
  ON memory_records (tenant_id, agent_id, user_id, semantic_kind)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS memory_records_relation_refs_gin
  ON memory_records USING gin (relation_refs jsonb_path_ops);
