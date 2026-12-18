-- 0011_m56_feedback.sql
-- M5.6：action_requests 增加可选 goal_id，用于反馈闭环把 ActionResult / 外部回执追加到关联 Goal 的 evidence_refs。
-- DDL 幂等；不改动既有列语义。

ALTER TABLE action_requests
  ADD COLUMN IF NOT EXISTS goal_id uuid REFERENCES goals(id);

CREATE INDEX IF NOT EXISTS action_requests_goal_id_idx
  ON action_requests (tenant_id, goal_id)
  WHERE goal_id IS NOT NULL;