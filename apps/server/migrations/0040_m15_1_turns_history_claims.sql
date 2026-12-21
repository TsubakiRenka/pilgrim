-- M15.1 增量迁移（0040）：在 0001–0039 之上追加列/索引/表，并包含一次性的旧库升级结算与回填。
-- 注意：本迁移不是纯 DDL，包含数据回填与旧会话结算；升级前必须先停止 API/Worker 写入并执行停采/结算步骤
-- （见 scripts/m15.1-upgrade-preflight.mjs 与 docs/progress/M15.1.md 的升级说明）：
--   1) 停止 Web/Worker 与外部投递，等待在途请求结束；
--   2) 将仍处于 active/paused/disconnected 的旧会话结束为 expired，将 pending/generating 旧轮次结算为 failed；
--   3) 再执行迁移，迁移内同样做幂等兜底结算与旧 processed 片段的完整隔离回填。
-- 本次新增：
--   1) 媒体会话轮次冻结边界、归属分片、请求台账；
--   2) 媒体声明确认/纠正字段；
--   3) 用量关联 ID 与原子预算预留表；
--   4) 研究问题下次复审时间。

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

-- 升级兜底结算：旧库允许 pending/generating 轮次与 active 系列会话；升级时统一结算，避免新代码继续处理旧代次。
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
WHERE state IN ('pending', 'generating');

-- 升级兼容（完整回填）：旧库所有状态的历史轮次（pending/generating/completed/failed/interrupted/discarded）
-- 覆盖范围内的 processed 片段都要绑定 turn_id，避免升级后被新代码再次作为输入领取（重复回答/重复计费）。
-- 重叠范围按最早轮次确定性归属。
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

-- 隔离策略：旧库中已 processed 但不在任何旧轮次 seq 范围内的片段（旧会话没有可覆盖轮次/边界缺失）
-- 归入一个确定性的隔离轮次（state=discarded），保留来源轨迹且不会被新轮次再次领取。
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

-- 请求幂等台账：同一 (session_id, request_id) 只允许一条回执；包含空提交回执，重试映射到原轮次。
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

-- 原子预算预留：预算检查与记账通过短事务 + advisory lock 串行化，避免并发越过日预算。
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