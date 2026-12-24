-- 0058 回滚：仅撤销 0058 新增的索引、约束和列；不恢复/不删除任何历史记忆正文。
DROP INDEX IF EXISTS memory_records_relation_refs_gin;
DROP INDEX IF EXISTS memory_records_semantic_kind_idx;
ALTER TABLE memory_records DROP CONSTRAINT IF EXISTS memory_records_evidence_count_check;
ALTER TABLE memory_records DROP CONSTRAINT IF EXISTS memory_records_semantic_kind_check;
ALTER TABLE memory_records DROP COLUMN IF EXISTS evidence_count;
ALTER TABLE memory_records DROP COLUMN IF EXISTS semantic_kind;
