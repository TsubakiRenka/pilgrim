-- 0020：目标关系扩展（motivation / initiated_by / interest_refs）与 relationship_states 增加 ended_by_system
ALTER TABLE goals ADD COLUMN IF NOT EXISTS motivation text;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS initiated_by text;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS interest_refs jsonb NOT NULL DEFAULT '[]';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'goals_motivation_check') THEN
    ALTER TABLE goals ADD CONSTRAINT goals_motivation_check
      CHECK (motivation IS NULL OR motivation IN ('curiosity','identity','user_request','relationship','maintenance'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'goals_initiated_by_check') THEN
    ALTER TABLE goals ADD CONSTRAINT goals_initiated_by_check
      CHECK (initiated_by IS NULL OR initiated_by IN ('agent','user','system'));
  END IF;
END $$;

DO $$
DECLARE
  cname text;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'relationship_states'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%paused_by_user%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE relationship_states DROP CONSTRAINT %I', cname);
  END IF;
  ALTER TABLE relationship_states ADD CONSTRAINT relationship_states_status_check
    CHECK (status IN ('active','repair_pending','paused_by_user','ended_by_user','ended_by_system','archived'));
END $$;

CREATE INDEX IF NOT EXISTS goals_motivation_idx ON goals (tenant_id, agent_id, motivation);
CREATE INDEX IF NOT EXISTS relationship_status_idx ON relationship_states (tenant_id, agent_id, status);

-- Dual-write 兼容层：根据旧 origin 自动补齐新字段（即使用户代码尚未显式写入）。
CREATE OR REPLACE FUNCTION v03_fill_goal_fields()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.motivation IS NULL THEN NEW.motivation := NEW.origin; END IF;
  IF NEW.initiated_by IS NULL THEN
    NEW.initiated_by := CASE NEW.origin
      WHEN 'curiosity' THEN 'agent'
      WHEN 'identity' THEN 'agent'
      WHEN 'user_request' THEN 'user'
      ELSE 'system'
    END;
  END IF;
  IF NEW.interest_refs IS NULL THEN NEW.interest_refs := '[]'::jsonb; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS goals_fill_fields ON goals;
CREATE TRIGGER goals_fill_fields
  BEFORE INSERT ON goals
  FOR EACH ROW EXECUTE FUNCTION v03_fill_goal_fields();