-- 历史缺陷夹具：e8baa26 版本的 0040 迁移（已应用到旧库，schema_migrations 会记录 0040）。
-- 该版本只含部分列/回填，不含 media_session_turn_requests、usage_budget_reservations、
-- budget_reservation_id、旧会话/旧轮次结算与完整隔离回填。仅用于升级兼容测试，不参与真实迁移排序。
ALTER TABLE media_session_turns
  ADD COLUMN IF NOT EXISTS request_id text,
  ADD COLUMN IF NOT EXISTS request_fingerprint text,
  ADD COLUMN IF NOT EXISTS through_seq integer,
  ADD COLUMN IF NOT EXISTS input_kind text,
  ADD COLUMN IF NOT EXISTS observation_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS reason_code text;

ALTER TABLE media_session_chunks
  ADD COLUMN IF NOT EXISTS turn_id uuid REFERENCES media_session_turns(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS media_session_turns_request_uidx
  ON media_session_turns (session_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_session_chunks_turn_idx
  ON media_session_chunks (turn_id) WHERE turn_id IS NOT NULL;

UPDATE media_session_chunks c
SET turn_id = picked.turn_id
FROM (
  SELECT DISTINCT ON (c2.id) c2.id AS chunk_id, t.id AS turn_id
  FROM media_session_chunks c2
  JOIN media_session_turns t
    ON t.session_id = c2.session_id
   AND t.epoch = c2.epoch
   AND t.from_seq IS NOT NULL
   AND t.to_seq IS NOT NULL
   AND c2.seq BETWEEN t.from_seq AND t.to_seq
  WHERE c2.turn_id IS NULL
    AND c2.status = 'processed'
    AND t.state IN ('generating','completed','failed')
  ORDER BY c2.id, t.created_at ASC, t.id ASC
) picked
WHERE c.id = picked.chunk_id AND c.turn_id IS NULL;

ALTER TABLE media_claims
  ADD COLUMN IF NOT EXISTS claim_kind text NOT NULL DEFAULT 'statement'
    CHECK (claim_kind IN ('statement','confirmation','correction')),
  ADD COLUMN IF NOT EXISTS supersedes_observation_id uuid,
  ADD COLUMN IF NOT EXISTS assertion_observation_id uuid;
CREATE INDEX IF NOT EXISTS media_claims_supersedes_idx
  ON media_claims (tenant_id, supersedes_observation_id) WHERE supersedes_observation_id IS NOT NULL;

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS correlation_id text;
CREATE INDEX IF NOT EXISTS usage_records_correlation_idx
  ON usage_records (tenant_id, correlation_id) WHERE correlation_id IS NOT NULL;

ALTER TABLE research_questions
  ADD COLUMN IF NOT EXISTS next_review_at timestamptz;