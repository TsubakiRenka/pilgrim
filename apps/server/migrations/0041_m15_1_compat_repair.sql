-- M15.1 兼容迁移（0041）：修复已应用旧版 0040 的数据库升级链。
-- 背景：0040 曾在分支上被原地修订；已应用过旧 0040 的库会因 schema_migrations 跳过新版本 0040，
--       从而缺少请求台账/预算预留表/字段、旧会话与旧轮次未被结算、旧 processed 片段未完整回填。
-- 本迁移保留 0040 原文不动，只做幂等补建 + 兜底结算/回填/隔离，可安全地在“已应用旧 0040”或
-- “刚应用新 0040”的库上重复执行；不修改任何已有业务事实列（除升级结算/绑定外）。
-- 建议升级顺序：停采 → scripts/m15.1-upgrade-preflight.mjs --apply → 执行 0040 → 0041。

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

-- 旧会话/旧轮次兜底结算。兼容 preflight 在缺少 reason_code 列的旧 0040 库上先执行过的场景：
-- 此时轮次已是 failed/interrupted 但 reason_code 为空，这里补写 upgrade_interrupted。
UPDATE media_sessions
SET state = 'expired',
    end_reason = COALESCE(end_reason, 'upgrade_stop'),
    ended_at = COALESCE(ended_at, now()),
    updated_at = now()
WHERE state IN ('active', 'paused', 'disconnected');

UPDATE media_session_turns
SET state = 'failed',
    reason_code = COALESCE(reason_code, 'upgrade_interrupted'),
    completion_at = COALESCE(completion_at, now()),
    interrupted_at = COALESCE(interrupted_at, now())
WHERE state IN ('pending', 'generating')
   OR (state = 'failed' AND reason_code IS NULL AND interrupted_at IS NOT NULL);

-- 全状态历史轮次覆盖的 processed 片段回填 turn_id（重叠按最早轮次归属）。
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
  ORDER BY c2.id, t.created_at ASC, t.id ASC
) picked
WHERE c.id = picked.chunk_id AND c.turn_id IS NULL;

-- 未被任何旧轮次覆盖的 processed 片段隔离到 discarded 轮次，避免被新代码再次领取。
WITH uncovered AS (
  SELECT c.session_id, c.tenant_id, c.agent_id, c.user_id, c.epoch,
         min(c.seq) AS from_seq, max(c.seq) AS to_seq
  FROM media_session_chunks c
  WHERE c.turn_id IS NULL AND c.status = 'processed'
  GROUP BY c.session_id, c.tenant_id, c.agent_id, c.user_id, c.epoch
), ins AS (
  INSERT INTO media_session_turns(
    id, session_id, tenant_id, agent_id, user_id, epoch, state, from_seq, to_seq,
    completion_at, reason_code, input_kind
  )
  SELECT gen_random_uuid(), u.session_id, u.tenant_id, u.agent_id, u.user_id, u.epoch,
         'discarded', u.from_seq, u.to_seq, now(), 'legacy_consumed_quarantine', 'legacy_quarantine'
  FROM uncovered u
  RETURNING id, session_id, epoch
)
UPDATE media_session_chunks c
SET turn_id = ins.id
FROM ins
WHERE c.session_id = ins.session_id
  AND c.epoch = ins.epoch
  AND c.turn_id IS NULL
  AND c.status = 'processed';

CREATE TABLE IF NOT EXISTS media_session_turn_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  session_id uuid NOT NULL REFERENCES media_sessions(id) ON DELETE CASCADE,
  request_id text NOT NULL,
  request_fingerprint text NOT NULL DEFAULT '',
  epoch integer NOT NULL CHECK (epoch >= 1),
  through_seq integer,
  retry_turn_id uuid REFERENCES media_session_turns(id) ON DELETE SET NULL,
  turn_id uuid REFERENCES media_session_turns(id) ON DELETE SET NULL,
  result_kind text NOT NULL DEFAULT 'turn' CHECK (result_kind IN ('turn', 'empty')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, request_id)
);
CREATE INDEX IF NOT EXISTS media_session_turn_requests_session_idx
  ON media_session_turn_requests (tenant_id, session_id, created_at DESC);

INSERT INTO media_session_turn_requests(
  id, tenant_id, session_id, request_id, request_fingerprint, epoch, through_seq,
  retry_turn_id, turn_id, result_kind, created_at
)
SELECT gen_random_uuid(), t.tenant_id, t.session_id, t.request_id,
       COALESCE(t.request_fingerprint, ''), t.epoch, t.through_seq,
       NULL, t.id, 'turn', t.created_at
FROM media_session_turns t
WHERE t.request_id IS NOT NULL
ON CONFLICT (session_id, request_id) DO NOTHING;

ALTER TABLE media_claims
  ADD COLUMN IF NOT EXISTS claim_kind text NOT NULL DEFAULT 'statement'
    CHECK (claim_kind IN ('statement','confirmation','correction')),
  ADD COLUMN IF NOT EXISTS supersedes_observation_id uuid,
  ADD COLUMN IF NOT EXISTS assertion_observation_id uuid;
CREATE INDEX IF NOT EXISTS media_claims_supersedes_idx
  ON media_claims (tenant_id, supersedes_observation_id) WHERE supersedes_observation_id IS NOT NULL;

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS correlation_id text,
  ADD COLUMN IF NOT EXISTS budget_reservation_id uuid;
CREATE INDEX IF NOT EXISTS usage_records_correlation_idx
  ON usage_records (tenant_id, correlation_id) WHERE correlation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS usage_budget_reservations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  budget_day date NOT NULL,
  connection_id uuid,
  capability_key text NOT NULL,
  reserved_usd numeric(14,6) NOT NULL CHECK (reserved_usd >= 0),
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','settled','settled_unknown','released')),
  final_cost numeric(14,6),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS usage_budget_reservations_tenant_day_idx
  ON usage_budget_reservations (tenant_id, budget_day, status);
ALTER TABLE usage_records
  DROP CONSTRAINT IF EXISTS usage_records_budget_reservation_id_fkey;
ALTER TABLE usage_records
  ADD CONSTRAINT usage_records_budget_reservation_id_fkey
  FOREIGN KEY (budget_reservation_id) REFERENCES usage_budget_reservations(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS usage_records_budget_reservation_idx
  ON usage_records (tenant_id, budget_reservation_id) WHERE budget_reservation_id IS NOT NULL;

ALTER TABLE research_questions
  ADD COLUMN IF NOT EXISTS next_review_at timestamptz;
CREATE INDEX IF NOT EXISTS research_questions_next_review_idx
  ON research_questions (tenant_id, next_review_at)
  WHERE next_review_at IS NOT NULL;