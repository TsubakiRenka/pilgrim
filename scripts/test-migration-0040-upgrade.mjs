#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级测试：
 * A) 全新旧库：0001–0039 → 0040 → 0041（完整旧片段回填/隔离/结算/台账/预算表）；
 * B) 已应用旧版 0040 的库（scripts/fixtures/legacy-0040.sql，schema_migrations 记录 0040）→ 0041：
 *    模拟旧 0040 缺少 request 台账/预算预留表/budget_reservation_id/完整结算与隔离，验证 0041 能补齐且不重复消费；
 * C) 真实先运行 scripts/m15.1-upgrade-preflight.mjs（--dry-run 与 --apply），模拟旧库缺少 reason_code 列时
 *    预检遗留 failed + reason_code IS NULL + interrupted_at IS NOT NULL，再运行 0041 验证接管为 upgrade_interrupted。
 *
 * 用法：DATABASE_URL=postgres://... node scripts/test-migration-0040-upgrade.mjs
 * 需要数据库用户具备 CREATEDB 权限（测试结束会删除临时库）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps', 'server', 'migrations');
const legacy0040Path = path.join(__dirname, 'fixtures', 'legacy-0040.sql');
const preflightPath = path.join(__dirname, 'm15.1-upgrade-preflight.mjs');
const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) {
  console.error('缺少 DATABASE_URL 环境变量');
  process.exit(2);
}

const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'))
  .sort();
const before = files.filter((f) => f < '0040');
const m0040 = files.find((f) => f.startsWith('0040'));
const m0041 = files.find((f) => f.startsWith('0041'));
if (!m0040 || !m0041) throw new Error('找不到 0040/0041 迁移文件');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

async function withTempDb(label, fn) {
  const dbName = `pilgrim_upgrade_${label}_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  let client = null;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const testUrl = new URL(adminUrl);
    testUrl.pathname = `/${dbName}`;
    client = new pg.Client({ connectionString: testUrl.toString() });
    await client.connect();
    const result = await fn(client, testUrl.toString());
    return { database: dbName, ...result };
  } finally {
    if (client) await client.end().catch(() => {});
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) {
      console.error(`清理临时升级测试库 ${dbName} 失败：`, err);
    }
    await admin.end().catch(() => {});
  }
}

async function applyBaseThrough0039(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  for (const file of before) {
    await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
  }
}

async function seedLegacyRows(client, ids) {
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'upgrade-test')`, [ids.tenant]);
  await client.query(
    `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
    [ids.user, ids.tenant],
  );
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [ids.agent, ids.tenant]);
  await client.query(
    `INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧会话')`,
    [ids.conversation, ids.tenant, ids.agent, ids.user],
  );
  const insertSession = async (id, state, epoch = 1) => {
    await client.query(
      `INSERT INTO media_sessions(id,tenant_id,agent_id,user_id,conversation_id,mode,state,epoch,
         audio_consent_ref,expires_at)
       VALUES ($1,$2,$3,$4,$5,'audio',$6,$7,$8, now() + interval '1 day')`,
      [id, ids.tenant, ids.agent, ids.user, ids.conversation, state, epoch, crypto.randomUUID()],
    );
  };
  await insertSession(ids.sessionLegacy, 'ended');
  await insertSession(ids.sessionActive, 'active');

  const turnStates = ['pending', 'generating', 'completed', 'failed', 'interrupted', 'discarded'];
  const turnRanges = {
    pending: [0, 0],
    generating: [1, 1],
    completed: [1, 2],
    failed: [3, 3],
    interrupted: [4, 4],
    discarded: [5, 5],
  };
  const turnIds = {};
  for (let i = 0; i < turnStates.length; i += 1) {
    const state = turnStates[i];
    const id = crypto.randomUUID();
    turnIds[state] = id;
    const [fromSeq, toSeq] = turnRanges[state];
    await client.query(
      `INSERT INTO media_session_turns(id,session_id,tenant_id,agent_id,user_id,epoch,state,from_seq,to_seq,created_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9)`,
      [
        id,
        ids.sessionLegacy,
        ids.tenant,
        ids.agent,
        ids.user,
        state,
        fromSeq,
        toSeq,
        state === 'completed' ? '2025-01-01T00:00:00Z' : new Date(Date.UTC(2025, 0, 2, 0, 0, i)).toISOString(),
      ],
    );
  }
  turnIds.activePending = crypto.randomUUID();
  await client.query(
    `INSERT INTO media_session_turns(id,session_id,tenant_id,agent_id,user_id,epoch,state,from_seq,to_seq)
     VALUES ($1,$2,$3,$4,$5,1,'pending',0,0)`,
    [turnIds.activePending, ids.sessionActive, ids.tenant, ids.agent, ids.user],
  );
  for (let s = 0; s <= 7; s += 1) {
    await client.query(
      `INSERT INTO media_session_chunks(id,session_id,tenant_id,agent_id,user_id,epoch,seq,kind,mime,size_bytes,sha256,status)
       VALUES ($1,$2,$3,$4,$5,1,$6,'audio','audio/webm',1024,$7,$8)`,
      [
        crypto.randomUUID(),
        ids.sessionLegacy,
        ids.tenant,
        ids.agent,
        ids.user,
        s,
        `sha-${s}`,
        s === 7 ? 'received' : 'processed',
      ],
    );
  }
  await client.query(
    `INSERT INTO media_session_chunks(id,session_id,tenant_id,agent_id,user_id,epoch,seq,kind,mime,size_bytes,sha256,status)
     VALUES ($1,$2,$3,$4,$5,1,0,'audio','audio/webm',1024,'sha-active-0','processed')`,
    [crypto.randomUUID(), ids.sessionActive, ids.tenant, ids.agent, ids.user],
  );
  return turnIds;
}

function makeIds() {
  return {
    tenant: crypto.randomUUID(),
    user: crypto.randomUUID(),
    agent: crypto.randomUUID(),
    conversation: crypto.randomUUID(),
    sessionLegacy: crypto.randomUUID(),
    sessionActive: crypto.randomUUID(),
  };
}

async function verifyUpgradedSchema(client, ids, turnIds, label) {
  const unbound = await client.query(
    `SELECT count(*)::int AS cnt FROM media_session_chunks
     WHERE session_id = ANY($1::uuid[]) AND status='processed' AND turn_id IS NULL`,
    [[ids.sessionLegacy, ids.sessionActive]],
  );
  assert(unbound.rows[0].cnt === 0, `${label}: 升级后仍有 processed 片段 turn_id IS NULL`);
  const chunkRows = await client.query(
    `SELECT seq, turn_id, status FROM media_session_chunks WHERE session_id=$1 ORDER BY seq`,
    [ids.sessionLegacy],
  );
  const bySeq = Object.fromEntries(chunkRows.rows.map((r) => [r.seq, r]));
  const expectedOwner = {
    0: turnIds.pending,
    1: turnIds.completed,
    2: turnIds.completed,
    3: turnIds.failed,
    4: turnIds.interrupted,
    5: turnIds.discarded,
  };
  for (const [seq, expected] of Object.entries(expectedOwner)) {
    assert(
      bySeq[seq].turn_id === expected,
      `${label}: seq=${seq} 应绑定到期望轮次 ${expected}，实际 ${bySeq[seq].turn_id}`,
    );
  }
  assert(bySeq[6].turn_id && bySeq[6].turn_id !== turnIds.completed, `${label}: 未覆盖 processed 应进入隔离轮次`);
  const quarantine = await client.query(`SELECT state, reason_code FROM media_session_turns WHERE id=$1`, [
    bySeq[6].turn_id,
  ]);
  assert(
    quarantine.rows[0]?.state === 'discarded' && quarantine.rows[0]?.reason_code === 'legacy_consumed_quarantine',
    `${label}: 隔离轮次状态/原因不符`,
  );
  assert(bySeq[7].status === 'received' && bySeq[7].turn_id === null, `${label}: received 片段不应被绑定`);

  const settledTurns = await client.query(
    `SELECT id, state, reason_code, completion_at, interrupted_at FROM media_session_turns
     WHERE id = ANY($1::uuid[])`,
    [[turnIds.pending, turnIds.generating, turnIds.activePending]],
  );
  for (const row of settledTurns.rows) {
    assert(row.state === 'failed', `${label}: 轮次 ${row.id} 应结算为 failed，实际 ${row.state}`);
    assert(row.reason_code === 'upgrade_interrupted', `${label}: 轮次 ${row.id} reason_code 应为 upgrade_interrupted，实际 ${row.reason_code}`);
    assert(row.completion_at != null && row.interrupted_at != null, `${label}: 轮次 ${row.id} 结算时间应写入`);
  }
  const activeSession = await client.query(`SELECT state, end_reason, ended_at FROM media_sessions WHERE id=$1`, [
    ids.sessionActive,
  ]);
  assert(
    activeSession.rows[0].state === 'expired' &&
      activeSession.rows[0].end_reason === 'upgrade_stop' &&
      activeSession.rows[0].ended_at != null,
    `${label}: active 会话应结算为 expired/upgrade_stop`,
  );

  await client.query(
    `INSERT INTO media_session_turn_requests(
       id,tenant_id,session_id,request_id,request_fingerprint,epoch,through_seq,result_kind)
     VALUES ($1,$2,$3,'req-ledger','fp',1,0,'empty')`,
    [crypto.randomUUID(), ids.tenant, ids.sessionLegacy],
  );
  let uniqueViolated = false;
  try {
    await client.query(
      `INSERT INTO media_session_turn_requests(
         id,tenant_id,session_id,request_id,request_fingerprint,epoch,through_seq,result_kind)
       VALUES ($1,$2,$3,'req-ledger','fp',1,0,'empty')`,
      [crypto.randomUUID(), ids.tenant, ids.sessionLegacy],
    );
  } catch (err) {
    uniqueViolated = err?.code === '23505';
  }
  assert(uniqueViolated, `${label}: 请求台账 (session_id, request_id) 唯一约束未生效`);
  const budget = await client.query(
    `INSERT INTO usage_budget_reservations(
       id,tenant_id,budget_day,capability_key,reserved_usd,status)
     VALUES ($1,$2,CURRENT_DATE,'llm.chat',0.05,'reserved') RETURNING id`,
    [crypto.randomUUID(), ids.tenant],
  );
  assert(budget.rows[0].id, `${label}: 预算预留表插入失败`);
  const usageCols = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name='usage_records' AND column_name IN ('correlation_id','budget_reservation_id')`,
  );
  assert(usageCols.rows.length === 2, `${label}: usage_records 缺少 correlation_id/budget_reservation_id`);
  const researchCols = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name='research_questions' AND column_name='next_review_at'`,
  );
  assert(researchCols.rows.length === 1, `${label}: research_questions 缺少 next_review_at`);
  return { processedBound: true, settled: settledTurns.rowCount, quarantine: 1 };
}

let failed = false;
try {
  const fresh = await withTempDb('fresh', async (client) => {
    await applyBaseThrough0039(client);
    const ids = makeIds();
    const turnIds = await seedLegacyRows(client, ids);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0040), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0040]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0041), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0041]);
    return verifyUpgradedSchema(client, ids, turnIds, 'fresh-0001-0039');
  });

  const legacy = await withTempDb('legacy0040', async (client) => {
    await applyBaseThrough0039(client);
    const ids = makeIds();
    const turnIds = await seedLegacyRows(client, ids);
    // 模拟：环境已应用旧版 0040（schema_migrations 已有 0040），升级时只会执行 0041。
    await client.query(fs.readFileSync(legacy0040Path, 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0040]);
    const pendingBefore = await client.query(
      `SELECT version FROM schema_migrations WHERE version LIKE '004%' ORDER BY version`,
    );
    assert(
      pendingBefore.rows.length === 1 && pendingBefore.rows[0].version === m0040,
      'legacy0040: schema_migrations 应只记录 0040',
    );
    let ledgerMissingBefore = false;
    try {
      await client.query(`SELECT 1 FROM media_session_turn_requests LIMIT 1`);
    } catch (err) {
      ledgerMissingBefore = err?.code === '42P01';
    }
    assert(ledgerMissingBefore, 'legacy0040: 夹具应缺少 media_session_turn_requests');
    await client.query(fs.readFileSync(path.join(migrationsDir, m0041), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0041]);
    const appliedAfter = await client.query(
      `SELECT version FROM schema_migrations WHERE version LIKE '004%' ORDER BY version`,
    );
    assert(
      appliedAfter.rows.length === 2 && appliedAfter.rows[1].version === m0041,
      'legacy0040: 迁移台账应保留 0040 并新增 0041',
    );
    const result = await verifyUpgradedSchema(client, ids, turnIds, 'legacy-0040-applied');
    return { ...result, legacyLedgerMissingBefore: true };
  });

  const preflight = await withTempDb('preflight', async (client, testUrl) => {
    await applyBaseThrough0039(client);
    const ids = makeIds();
    const turnIds = await seedLegacyRows(client, ids);
    await client.query(fs.readFileSync(legacy0040Path, 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0040]);
    // 模拟更早的旧版 0040 库：缺少 reason_code 列，预检只能先写 failed + interrupted_at。
    await client.query(`ALTER TABLE media_session_turns DROP COLUMN reason_code`);

    const runPreflight = (mode) =>
      JSON.parse(
        execFileSync(process.execPath, [preflightPath, mode], {
          cwd: repoRoot,
          env: { ...process.env, DATABASE_URL: testUrl },
          encoding: 'utf8',
        }).trim(),
      );

    const dryRunResult = runPreflight('--dry-run');
    assert(
      dryRunResult.mode === 'dry-run' && dryRunResult.settledSessions === 1 && dryRunResult.settledTurns === 3,
      `preflight: --dry-run 计数不符：${JSON.stringify(dryRunResult)}`,
    );
    const afterDryRun = await client.query(
      `SELECT
         (SELECT count(*)::int FROM media_sessions WHERE id=$1 AND state='active') AS active_sessions,
         (SELECT count(*)::int FROM media_session_turns WHERE id=ANY($2::uuid[]) AND state IN ('pending','generating')) AS open_turns`,
      [ids.sessionActive, [turnIds.pending, turnIds.generating, turnIds.activePending]],
    );
    assert(
      afterDryRun.rows[0].active_sessions === 1 && afterDryRun.rows[0].open_turns === 3,
      `preflight: --dry-run 不应落库：${JSON.stringify(afterDryRun.rows[0])}`,
    );

    const applyResult = runPreflight('--apply');
    assert(
      applyResult.mode === 'apply' && applyResult.settledSessions === 1 && applyResult.settledTurns === 3,
      `preflight: --apply 计数不符：${JSON.stringify(applyResult)}`,
    );
    const reasonCol = await client.query(
      `SELECT count(*)::int AS cnt FROM information_schema.columns
       WHERE table_schema=current_schema() AND table_name='media_session_turns' AND column_name='reason_code'`,
    );
    assert(reasonCol.rows[0].cnt === 0, 'preflight: 旧库预检前应缺少 reason_code 列');
    const preflightTurns = await client.query(
      `SELECT id, state, completion_at, interrupted_at FROM media_session_turns WHERE id=ANY($1::uuid[])`,
      [[turnIds.pending, turnIds.generating, turnIds.activePending]],
    );
    for (const row of preflightTurns.rows) {
      assert(
        row.state === 'failed' && row.completion_at != null && row.interrupted_at != null,
        `preflight: 预检后轮次 ${row.id} 应为 failed 且写入结算时间：${JSON.stringify(row)}`,
      );
    }
    const preflightSession = await client.query(
      `SELECT state, end_reason, ended_at FROM media_sessions WHERE id=$1`,
      [ids.sessionActive],
    );
    assert(
      preflightSession.rows[0].state === 'expired' &&
        preflightSession.rows[0].end_reason === 'upgrade_stop' &&
        preflightSession.rows[0].ended_at != null,
      `preflight: 预检后 active 会话应结算为 expired/upgrade_stop：${JSON.stringify(preflightSession.rows[0])}`,
    );

    // 0041 会先 ADD COLUMN reason_code；此处仅提前补列以观测迁移前的真实遗留形态。
    await client.query(`ALTER TABLE media_session_turns ADD COLUMN reason_code text`);
    const legacyNullRows = await client.query(
      `SELECT count(*)::int AS cnt FROM media_session_turns
       WHERE state='failed' AND reason_code IS NULL AND interrupted_at IS NOT NULL`,
    );
    assert(
      legacyNullRows.rows[0].cnt === 3,
      `preflight: 应观测到 3 条 failed + reason_code IS NULL + interrupted_at IS NOT NULL，实际 ${JSON.stringify(legacyNullRows.rows[0])}`,
    );

    await client.query(fs.readFileSync(path.join(migrationsDir, m0041), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0041]);
    const result = await verifyUpgradedSchema(client, ids, turnIds, 'preflight-legacy-0041');
    return {
      ...result,
      dryRunSettledSessions: dryRunResult.settledSessions,
      dryRunSettledTurns: dryRunResult.settledTurns,
      preflightSettledSessions: applyResult.settledSessions,
      preflightSettledTurns: applyResult.settledTurns,
      legacyNullReasonRows: legacyNullRows.rows[0].cnt,
    };
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        migrationsApplied: before.length + 2,
        fresh,
        legacy0040: legacy,
        preflight,
        checks: [
          'fresh 0001-0039 -> 0040 -> 0041',
          'legacy applied 0040 -> 0041 compatible tables/columns/settlement',
          'real preflight --dry-run/--apply -> 0041',
          'failed + reason_code IS NULL + interrupted_at IS NOT NULL -> upgrade_interrupted by 0041',
          'processed chunks all bound / uncovered quarantined (all cases)',
          'pending + preflight-settled turns reason_code=upgrade_interrupted',
          'active session expired/upgrade_stop',
          'request ledger unique + budget reservation table + next_review_at',
        ],
      },
      null,
      2,
    ),
  );
} catch (err) {
  failed = true;
  console.error('0040/0041 升级测试失败：', err);
} finally {
  if (failed) process.exitCode = 1;
}