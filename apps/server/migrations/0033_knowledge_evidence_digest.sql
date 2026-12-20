-- 0033：保存知识项上一次有效证据摘要，用于严格判断证据集合变化（不修改 0001–0032）。
-- 仅新增可空列；旧行为 NULL，首次有效验证会写入基线摘要。
ALTER TABLE knowledge_items ADD COLUMN IF NOT EXISTS evidence_digest text;