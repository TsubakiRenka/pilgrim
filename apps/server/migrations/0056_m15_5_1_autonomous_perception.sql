-- 0056：M15.5.1 自主行动闭环、可信字幕证据、轻量非实时视频感知与嵌入状态（仅本地开发迁移，未授权部署）
-- 原则：Expand-only 保留历史数据；旧字幕证据不删除，统一隔离为 quarantined 并记录修复审计。

-- 1) 成长活动生命周期 / 幂等 / 取消 / 重试元数据
ALTER TABLE growth_activities
  ADD COLUMN IF NOT EXISTS plugin_instance_id uuid REFERENCES plugin_instances(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS content_key text,
  ADD COLUMN IF NOT EXISTS session_key text NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS lifecycle_state text,
  ADD COLUMN IF NOT EXISTS activity_generation bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS cancel_intent boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz;

ALTER TABLE growth_activities DROP CONSTRAINT IF EXISTS growth_activities_state_check;
ALTER TABLE growth_activities ADD CONSTRAINT growth_activities_state_check
  CHECK (state IN ('active','paused','completed','cancelled','expired','failed','unsupported','superseded'));

CREATE TABLE IF NOT EXISTS growth_activity_reconciliations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  activity_id uuid NOT NULL,
  canonical_activity_id uuid,
  action text NOT NULL,
  reason text,
  snapshot jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS growth_activity_reconciliations_activity_idx
  ON growth_activity_reconciliations (tenant_id, activity_id, created_at DESC);

-- 旧数据：从 progress 中恢复内容身份；未终止的重复 video_watch 仅保留一条规范记录，其余标记 superseded（不删除、保留快照）。
UPDATE growth_activities
SET content_key = COALESCE(
      NULLIF(progress->>'contentKey', ''),
      CASE WHEN COALESCE(progress->>'videoRef', progress->>'bvid', '') <> '' THEN
        COALESCE(progress->>'videoRef', progress->>'bvid') || ':' ||
        COALESCE(progress->>'cid', '') || ':' || COALESCE(progress->>'partRef', 'p1')
      ELSE NULL END
    ),
    lifecycle_state = COALESCE(lifecycle_state,
      CASE
        WHEN state='paused' THEN 'paused'
        WHEN state='cancelled' THEN 'cancelled'
        WHEN state='expired' THEN 'failed'
        WHEN state='completed' THEN 'completed'
        WHEN step IN ('selected','queued','acquiring','interpreting','reflecting') THEN step
        ELSE 'selected'
      END),
    completed_at = CASE WHEN state='completed' AND completed_at IS NULL THEN updated_at ELSE completed_at END
WHERE kind='video_watch' OR lifecycle_state IS NULL;

-- 先备份重复 active/paused 视频活动（相同租户/主体/插件/内容/会话），保留时间最早且证据最多的那条。
WITH ranked AS (
  SELECT a.id, a.tenant_id, a.agent_id, a.plugin_instance_id, a.content_key, a.session_key,
         a.state, a.step, a.title, a.progress, a.evidence_refs, a.created_at, a.updated_at,
         row_number() OVER (
           PARTITION BY a.tenant_id, a.agent_id, COALESCE(a.plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid), a.content_key, a.session_key
           ORDER BY jsonb_array_length(COALESCE(a.evidence_refs,'[]'::jsonb)) DESC, a.created_at ASC, a.id ASC
         ) AS rn,
         first_value(a.id) OVER (
           PARTITION BY a.tenant_id, a.agent_id, COALESCE(a.plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid), a.content_key, a.session_key
           ORDER BY jsonb_array_length(COALESCE(a.evidence_refs,'[]'::jsonb)) DESC, a.created_at ASC, a.id ASC
         ) AS canonical_id
  FROM growth_activities a
  WHERE a.kind='video_watch' AND a.state IN ('active','paused')
    AND a.content_key IS NOT NULL
),
dups AS (
  SELECT * FROM ranked WHERE rn > 1
)
INSERT INTO growth_activity_reconciliations(id, tenant_id, activity_id, canonical_activity_id, action, reason, snapshot)
SELECT gen_random_uuid(), tenant_id, id, canonical_id, 'superseded_duplicate', 'M15.5.1 唯一未终止活动治理（保留证据/历史，不删除）',
       jsonb_build_object('state', state, 'step', step, 'title', title, 'progress', progress, 'evidenceRefs', evidence_refs, 'createdAt', created_at, 'updatedAt', updated_at)
FROM dups
ON CONFLICT DO NOTHING;

UPDATE growth_activities a
SET state='superseded',
    lifecycle_state='superseded',
    pause_reason='duplicate_superseded',
    progress = COALESCE(a.progress,'{}'::jsonb) || jsonb_build_object(
      'supersededBy', r.canonical_activity_id,
      'supersededAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'supersededReason', 'duplicate_unterminated_activity'
    ),
    updated_at=now()
FROM growth_activity_reconciliations r
WHERE r.activity_id = a.id AND r.action='superseded_duplicate' AND a.state IN ('active','paused');

CREATE UNIQUE INDEX IF NOT EXISTS growth_activities_active_content_uq
  ON growth_activities (tenant_id, agent_id, plugin_instance_id, content_key, session_key)
  WHERE kind='video_watch' AND state IN ('active','paused') AND content_key IS NOT NULL AND plugin_instance_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS growth_activity_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  activity_id uuid NOT NULL REFERENCES growth_activities(id) ON DELETE CASCADE,
  generation bigint NOT NULL DEFAULT 1,
  event_type text NOT NULL,
  lifecycle_state text,
  idempotency_key text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS growth_activity_events_activity_idx
  ON growth_activity_events (activity_id, created_at ASC);

-- 2) 可信字幕轨（服务端验证后签发；只读预览不写任何证据）
CREATE TABLE IF NOT EXISTS bilibili_subtitle_tracks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bvid text NOT NULL,
  cid text NOT NULL,
  part_ref text NOT NULL DEFAULT 'p1',
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  track_id text NOT NULL,
  language text,
  source_version text,
  request_id text,
  raw_hash text,
  normalized_hash text NOT NULL,
  lines jsonb NOT NULL DEFAULT '[]',
  line_count integer NOT NULL DEFAULT 0,
  coverage_ms integer NOT NULL DEFAULT 0,
  truncated boolean NOT NULL DEFAULT false,
  verification_state text NOT NULL DEFAULT 'verified'
    CHECK (verification_state IN ('verified','quarantined')),
  verification_reason text,
  fetched_at timestamptz NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, bvid, cid, track_id, normalized_hash)
);
CREATE INDEX IF NOT EXISTS bilibili_subtitle_tracks_lookup_idx
  ON bilibili_subtitle_tracks (tenant_id, plugin_instance_id, bvid, cid, fetched_at DESC);

-- 3) 证据治理：旧字幕证据全部隔离（保留原始记录与可审计修复记录）
ALTER TABLE bilibili_evidence
  ADD COLUMN IF NOT EXISTS activity_id uuid REFERENCES growth_activities(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subtitle_track_id uuid REFERENCES bilibili_subtitle_tracks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS track_id text,
  ADD COLUMN IF NOT EXISTS language text,
  ADD COLUMN IF NOT EXISTS source_version text,
  ADD COLUMN IF NOT EXISTS request_id text,
  ADD COLUMN IF NOT EXISTS verification_state text NOT NULL DEFAULT 'quarantined',
  ADD COLUMN IF NOT EXISTS verification_reason text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bilibili_evidence_verification_state_check') THEN
    ALTER TABLE bilibili_evidence ADD CONSTRAINT bilibili_evidence_verification_state_check
      CHECK (verification_state IN ('verified','quarantined'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS bilibili_evidence_remediations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  evidence_id uuid NOT NULL,
  previous_state text,
  new_state text NOT NULL,
  reason text NOT NULL,
  snapshot jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bilibili_evidence_remediations_evidence_idx
  ON bilibili_evidence_remediations (tenant_id, evidence_id);
CREATE UNIQUE INDEX IF NOT EXISTS bilibili_evidence_remediations_uq
  ON bilibili_evidence_remediations (tenant_id, evidence_id, new_state);

-- 历史 subtitle 证据（没有服务端 track 验证关联）一律隔离，不删除、不进入有效经历；保留修复审计快照。
INSERT INTO bilibili_evidence_remediations(id, tenant_id, evidence_id, previous_state, new_state, reason, snapshot)
SELECT gen_random_uuid(), e.tenant_id, e.id, 'legacy_unverified', 'quarantined',
       '历史字幕证据缺失服务端 WBI 字幕轨/视频身份关联校验；M15.5.1 隔离保留',
       jsonb_build_object('videoRef', e.video_ref, 'cid', e.cid, 'startMs', e.start_ms, 'endMs', e.end_ms, 'contentHash', e.content_hash)
FROM bilibili_evidence e
WHERE e.source_type='subtitle' AND e.subtitle_track_id IS NULL
ON CONFLICT DO NOTHING;

UPDATE bilibili_evidence e
SET verification_state='quarantined',
    verification_reason=COALESCE(e.verification_reason, 'legacy_subtitle_without_verified_track'),
    limitations = CASE
      WHEN COALESCE(e.limitations,'[]'::jsonb) @> '["历史证据未经过服务端WBI字幕轨关联校验，已隔离，不进入有效经历"]'::jsonb THEN e.limitations
      ELSE COALESCE(e.limitations,'[]'::jsonb) || '["历史证据未经过服务端WBI字幕轨关联校验，已隔离，不进入有效经历"]'::jsonb
    END
WHERE e.source_type='subtitle' AND e.subtitle_track_id IS NULL;

-- 引用被隔离证据的派生记忆保留但停止生效（superseded，可逆审计）。
UPDATE memory_records m
SET status='superseded',
    normalized_claims = COALESCE(m.normalized_claims,'[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'type', 'M15_5_1_evidence_quarantine', 'reason', 'derived_from_quarantined_bilibili_evidence')),
    updated_at=now()
WHERE m.deleted_at IS NULL AND m.status IN ('active','validated','candidate','conflicted')
  AND EXISTS (
    SELECT 1 FROM bilibili_evidence e
    WHERE e.verification_state='quarantined' AND e.source_type='subtitle'
      AND e.id::text = ANY(SELECT jsonb_array_elements_text(COALESCE(m.evidence_refs,'[]'::jsonb)))
  );

CREATE UNIQUE INDEX IF NOT EXISTS bilibili_evidence_verified_uq
  ON bilibili_evidence (
    tenant_id, plugin_instance_id, video_ref, COALESCE(cid,''), COALESCE(part_ref,''),
    source_type, start_ms, end_ms, content_hash
  )
  WHERE verification_state='verified' AND plugin_instance_id IS NOT NULL;

ALTER TABLE bilibili_sync_state ADD COLUMN IF NOT EXISTS cooldown_until timestamptz;

-- 4) 自主运行观测字段
ALTER TABLE bilibili_autonomy_runs
  ADD COLUMN IF NOT EXISTS decision_id uuid,
  ADD COLUMN IF NOT EXISTS correlation_id uuid,
  ADD COLUMN IF NOT EXISTS lifecycle_state text,
  ADD COLUMN IF NOT EXISTS usage_summary jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS trigger_meta jsonb NOT NULL DEFAULT '{}';

-- 5) 记忆嵌入状态可见化（不把未知/失败当作正常）
ALTER TABLE memory_records
  ADD COLUMN IF NOT EXISTS embedding_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS embedding_error text,
  ADD COLUMN IF NOT EXISTS embedding_updated_at timestamptz;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_records_embedding_status_check') THEN
    ALTER TABLE memory_records ADD CONSTRAINT memory_records_embedding_status_check
      CHECK (embedding_status IN ('pending','ready','failed','blocked','skipped'));
  END IF;
END $$;