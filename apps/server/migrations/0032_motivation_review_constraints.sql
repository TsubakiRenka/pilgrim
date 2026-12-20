-- M10 补充修复：复核时间与最终截止约束的独立迁移（不修改已存在的 0031，也不改迁移台账）。
-- 背景：旧版 0031（b14201a 及更早）曾允许 motivation_candidates.next_review_at / review_deadline 为空。
-- 本迁移在收紧 NOT NULL 之前先做只读检查；存在空值时整文件事务回滚，不写入 schema_migrations，不修改任何空值行。
-- 处理方式：先备份，再按 docs/progress/M10.md 的升级/修复步骤补值（或清理未使用的测试库重建），然后重新执行 npm run db:migrate。

DO $$
DECLARE
  null_rows integer;
  detail text;
BEGIN
  SELECT count(*) INTO null_rows
  FROM motivation_candidates
  WHERE next_review_at IS NULL OR review_deadline IS NULL;

  IF null_rows > 0 THEN
    SELECT string_agg(
      format('%s: rows=%s no_review_at=%s no_deadline=%s', state, rows_total, no_review, no_deadline),
      '; ' ORDER BY state
    )
    INTO detail
    FROM (
      SELECT state,
             count(*) AS rows_total,
             count(*) FILTER (WHERE next_review_at IS NULL) AS no_review,
             count(*) FILTER (WHERE review_deadline IS NULL) AS no_deadline
      FROM motivation_candidates
      WHERE next_review_at IS NULL OR review_deadline IS NULL
      GROUP BY state
      ORDER BY state
    ) s;

    RAISE EXCEPTION '0032 无法收紧 motivation_candidates 时间约束：存在 % 行空值（%）。请先备份并按 docs/progress/M10.md 回填或清理后再重跑迁移；本次未修改任何数据、未写入迁移台账。', null_rows, detail;
  END IF;
END $$;

ALTER TABLE motivation_candidates
  ALTER COLUMN next_review_at SET NOT NULL,
  ALTER COLUMN review_deadline SET NOT NULL;