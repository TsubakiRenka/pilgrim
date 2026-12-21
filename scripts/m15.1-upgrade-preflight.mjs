#!/usr/bin/env node
/**
 * M15.1 升级前停采/结算脚本（0040 迁移前置步骤）。
 *
 * 使用方式：
 *   DATABASE_URL=postgres://... node scripts/m15.1-upgrade-preflight.mjs --apply
 *   DATABASE_URL=postgres://... node scripts/m15.1-upgrade-preflight.mjs --dry-run
 *
 * 前置条件（必须人工确认）：已停止 Web/API、Worker 与外部投递，在途请求已排空。
 * 本脚本在单个事务内锁表并执行：
 *   1) 将仍处于 active/paused/disconnected 的旧媒体会话结算为 expired（end_reason=upgrade_stop）；
 *   2) 将 pending/generating 的旧轮次结算为 failed（completion_at/interrupted_at=now()）；
 *   3) 输出结算计数。--dry-run 只统计并回滚，不落库。
 * 0040/0041 迁移内部仍会做同样的幂等兜底结算与 processed 片段完整回填/隔离；0041 负责兼容旧版 0040 库。
 */
import pg from 'pg';

const apply = process.argv.includes('--apply');
const dryRun = process.argv.includes('--dry-run') || !apply;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('缺少 DATABASE_URL 环境变量');
  process.exit(2);
}

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query('LOCK TABLE media_sessions, media_session_turns IN SHARE ROW EXCLUSIVE MODE');
  const sessions = await client.query(
    `SELECT count(*)::int AS cnt FROM media_sessions
     WHERE state IN ('active','paused','disconnected')`,
  );
  const turns = await client.query(
    `SELECT count(*)::int AS cnt FROM media_session_turns
     WHERE state IN ('pending','generating')`,
  );
  // 旧版 0040 可能尚未包含 reason_code 列；此时先结算状态，随后 0041 会补列并补写 upgrade_interrupted。
  const reasonCol = await client.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='media_session_turns' AND column_name='reason_code'`,
  );
  const hasReasonCode = (reasonCol.rowCount ?? 0) > 0;
  if (!dryRun) {
    await client.query(
      `UPDATE media_sessions
       SET state='expired', end_reason=COALESCE(end_reason,'upgrade_stop'),
           ended_at=COALESCE(ended_at,now()), updated_at=now()
       WHERE state IN ('active','paused','disconnected')`,
    );
    await client.query(
      hasReasonCode
        ? `UPDATE media_session_turns
           SET state='failed', reason_code=COALESCE(reason_code,'upgrade_interrupted'),
               completion_at=COALESCE(completion_at,now()),
               interrupted_at=COALESCE(interrupted_at,now())
           WHERE state IN ('pending','generating')`
        : `UPDATE media_session_turns
           SET state='failed', completion_at=COALESCE(completion_at,now()),
               interrupted_at=COALESCE(interrupted_at,now())
           WHERE state IN ('pending','generating')`,
    );
    await client.query('COMMIT');
  } else {
    await client.query('ROLLBACK');
  }
  console.log(
    JSON.stringify(
      {
        mode: dryRun ? 'dry-run' : 'apply',
        settledSessions: sessions.rows[0]?.cnt ?? 0,
        settledTurns: turns.rows[0]?.cnt ?? 0,
        next: dryRun ? '确认已停采后使用 --apply 执行，再运行数据库迁移（0040、0041）' : '现在可以执行 0040/0041 迁移',
      },
      null,
      2,
    ),
  );
} catch (err) {
  try {
    await client.query('ROLLBACK');
  } catch {
    // ignore
  }
  console.error('升级前结算失败：', err);
  process.exitCode = 1;
} finally {
  await client.end();
}