-- 0008：补齐 Outbox 分发器使用的错误明细与更新时间列（0002 建表时仅有 last_error_code）。
-- 真实 PG 集成测试首次运行发现：dispatchOutbox 更新 last_error/updated_at 会报列不存在。

ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- 兼容 0007 之前已创建但未写入该列的旧行，并加速 dead 状态重放入口。
UPDATE outbox SET updated_at = COALESCE(published_at, created_at) WHERE updated_at IS NULL;