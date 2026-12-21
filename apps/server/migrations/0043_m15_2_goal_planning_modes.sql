-- M15.2 A2：目标规划时机（只记录 / 现在规划一次 / 指定时间规划）与执行结果摘要。
-- 仅新增列与约束，不改写 0001–0042 既有迁移。
ALTER TABLE goals ADD COLUMN IF NOT EXISTS planning_mode text NOT NULL DEFAULT 'legacy';
ALTER TABLE goals ADD COLUMN IF NOT EXISTS first_plan_at timestamptz;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS plan_version integer NOT NULL DEFAULT 1;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS plan_attempt integer NOT NULL DEFAULT 0;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS last_plan_at timestamptz;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS last_plan_status text;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS last_plan_reason text;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS last_plan_summary text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goals_planning_mode_check'
  ) THEN
    ALTER TABLE goals
      ADD CONSTRAINT goals_planning_mode_check
      CHECK (planning_mode IN ('legacy', 'record', 'now_once', 'scheduled_once'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_goals_tenant_due_plan
  ON goals (tenant_id, state, next_plan_at)
  WHERE deleted_at IS NULL;