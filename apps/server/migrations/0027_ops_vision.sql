-- v0.3 Phase 6（0027）：运维加固、感知注意力与评估回放所需字段/索引。
-- 可重复执行；不修改 0001–0026 已编号迁移。

-- 1) 感知注意力（旧指引 §10.1）：观察显著度与评估时间。
ALTER TABLE observations ADD COLUMN IF NOT EXISTS attention_score numeric(4,3);
ALTER TABLE observations ADD COLUMN IF NOT EXISTS attention_reason text;
ALTER TABLE observations ADD COLUMN IF NOT EXISTS attention_evaluated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'observations_attention_score_check'
  ) THEN
    ALTER TABLE observations
      ADD CONSTRAINT observations_attention_score_check
      CHECK (attention_score IS NULL OR (attention_score >= 0 AND attention_score <= 1));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS observations_attention_idx
  ON observations (tenant_id, agent_id, attention_evaluated_at DESC)
  WHERE attention_score IS NOT NULL;

-- 2) 运维/保留期/清理任务所需索引（IF NOT EXISTS）。
CREATE INDEX IF NOT EXISTS outbox_status_available_idx ON outbox (status, available_at);
CREATE INDEX IF NOT EXISTS jobs_status_available_idx ON jobs (status, available_at);
CREATE INDEX IF NOT EXISTS jobs_type_created_idx ON jobs (tenant_id, job_type, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_records_tenant_created_idx ON audit_records (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_tenant_created_idx ON usage_records (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS dead_letters_tenant_created_idx ON dead_letters (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_tenant_created_idx ON messages (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS observations_tenant_created_idx ON observations (tenant_id, created_at DESC);

-- 3) 保留期执行回执（到期清理演练/执行都可追溯）。
CREATE TABLE IF NOT EXISTS retention_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  dry_run boolean NOT NULL DEFAULT true,
  rules jsonb NOT NULL DEFAULT '[]'::jsonb,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_deleted integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS retention_runs_tenant_idx
  ON retention_runs (tenant_id, created_at DESC);

-- 4) 审计/用量/备份演练的最小补充：
-- 这里只加列，不删除旧兼容列（Phase 7 的 0028 仅草稿，绝不执行）。
ALTER TABLE privacy_exports ADD COLUMN IF NOT EXISTS expires_at timestamptz;