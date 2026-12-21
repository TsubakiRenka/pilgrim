#!/usr/bin/env node
/**
 * 在真实 PostgreSQL 临时库上从 0001–0039 旧 schema 升级到 0040，验证：
 * - 旧轮次所有状态（pending/generating/completed/failed/interrupted/discarded）覆盖的 processed 片段均绑定 turn_id；
 * - 无轮次覆盖的旧 processed 片段被隔离到 quarantine 轮次，升级后不会被新代码再次领取；
 * - 旧 pending/generating 轮次结算为 failed，旧 active 会话结算为 expired；
 * - 请求台账、预算预留表、usage_records 新列、research_questions.next_review_at 存在且约束生效。
 *
 * 用法：DATABASE_URL=postgres://... node scripts/test-migration-0040-upgrade.mjs
 * 需要数据库用户具备 CREATEDB 权限（测试结束会删除临时库）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps', 'server', 'migrations');
const adminUrl = process.env.DATABASE_URL;
if (!adminUrl) {
  console.error('缺少 DATABASE_URL 环境变量');
  process.exit(2);
}

const testDbName = `pilgrim_upgrade_test_${crypto.randomBytes(5).toString('hex')}`;
const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
let testClient = null;
let failed = false;

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

try {
  await admin.query(`CREATE DATABASE "${testDbName}"`);
  const testUrl = new URL(adminUrl);
  testUrl.pathname = `/${testDbName}`;
  testClient = new pg.Client({ connectionString: testUrl.toString() });
  await testClient.connect();

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const before = files.filter((f) => f < '0040');
  const m0040 = files.find((f) => f.startsWith('0040'));
  assert(m0040, '找不到 0040 迁移文件');
  for (const file of before) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    await testClient.query(sql);
  }

  const ids = {
    tenant: crypto.randomUUID(),
    user: crypto.randomUUID(),
    agent: crypto.randomUUID(),
    conversation: crypto.randomUUID(),
    sessionLegacy: crypto.randomUUID(),
    sessionActive: crypto.randomUUID(),
  };
  await testClient.query(`INSERT INTO tenants(id,name) VALUES ($1,'upgrade-test')`, [ids.tenant]);
  await testClient.query(
    `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
    [ids.user, ids.tenant],
  );
  await testClient.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [
    ids.agent,
    ids.tenant,
  ]);
  await testClient.query(
    `INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧会话')`,
    [ids.conversation, ids.tenant, ids.agent, ids.user],
  );

  const insertSession = async (id, state, epoch = 1) => {
    await testClient.query(
      `INSERT INTO media_sessions(id,tenant_id,agent_id,user_id,conversation_id,mode,state,epoch,
         audio_consent_ref,expires_at)
       VALUES ($1,$2,$3,$4,$5,'audio',$6,$7,$8, now() + interval '1 day')`,
      [id, ids.tenant, ids.agent, ids.user, ids.conversation, state, epoch, crypto.randomUUID()],
    );
  };
  await insertSession(ids.sessionLegacy, 'ended');
  await insertSession(ids.sessionActive, 'active');

  const turnStates = ['pending', 'generating', 'completed', 'failed', 'interrupted', 'discarded'];
  // completed 轮次覆盖 seq 1..2，与 generating 的 seq 1 重叠；其 created_at 更早，应确定性赢得重叠片段。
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
    await testClient.query(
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
  const activeTurn = crypto.randomUUID();
  turnIds.activePending = activeTurn;
  await testClient.query(
    `INSERT INTO media_session_turns(id,session_id,tenant_id,agent_id,user_id,epoch,state,from_seq,to_seq)
     VALUES ($1,$2,$3,$4,$5,1,'pending',0,0)`,
    [activeTurn, ids.sessionActive, ids.tenant, ids.agent, ids.user],
  );
  for (let s = 0; s <= 7; s += 1) {
    await testClient.query(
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
  await testClient.query(
    `INSERT INTO media_session_chunks(id,session_id,tenant_id,agent_id,user_id,epoch,seq,kind,mime,size_bytes,sha256,status)
     VALUES ($1,$2,$3,$4,$5,1,0,'audio','audio/webm',1024,'sha-active-0','processed')`,
    [crypto.randomUUID(), ids.sessionActive, ids.tenant, ids.agent, ids.user],
  );

  await testClient.query(fs.readFileSync(path.join(migrationsDir, m0040), 'utf8'));

  const unbound = await testClient.query(
    `SELECT count(*)::int AS cnt FROM media_session_chunks
     WHERE session_id = ANY($1::uuid[]) AND status='processed' AND turn_id IS NULL`,
    [[ids.sessionLegacy, ids.sessionActive]],
  );
  assert(unbound.rows[0].cnt === 0, '升级后仍有 processed 片段 turn_id IS NULL');

  const chunkRows = await testClient.query(
    `SELECT seq, turn_id, status FROM media_session_chunks
     WHERE session_id=$1 ORDER BY seq`,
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
      `seq=${seq} 应绑定到期望轮次 ${expected}，实际 ${bySeq[seq].turn_id}`,
    );
  }
  assert(bySeq[1].turn_id === turnIds.completed, '重叠片段应确定性归属最早 completed 轮次');
  assert(bySeq[6].turn_id && bySeq[6].turn_id !== turnIds.completed, '未覆盖 processed 应进入隔离轮次');
  const quarantine = await testClient.query(
    `SELECT state, reason_code FROM media_session_turns WHERE id=$1`,
    [bySeq[6].turn_id],
  );
  assert(
    quarantine.rows[0]?.state === 'discarded' &&
      quarantine.rows[0]?.reason_code === 'legacy_consumed_quarantine',
    '隔离轮次状态/原因不符',
  );
  assert(bySeq[7].status === 'received' && bySeq[7].turn_id === null, 'received 片段不应被绑定');

  const settledTurns = await testClient.query(
    `SELECT id, state, reason_code, completion_at FROM media_session_turns
     WHERE id = ANY($1::uuid[])`,
    [[turnIds.pending, turnIds.generating, activeTurn]],
  );
  for (const row of settledTurns.rows) {
    assert(row.state === 'failed', `轮次 ${row.id} 应结算为 failed，实际 ${row.state}`);
    assert(row.reason_code === 'upgrade_interrupted', `轮次 ${row.id} reason_code 应为 upgrade_interrupted`);
    assert(row.completion_at != null, `轮次 ${row.id} completion_at 应写入`);
  }
  const activeSession = await testClient.query(
    `SELECT state, end_reason, ended_at FROM media_sessions WHERE id=$1`,
    [ids.sessionActive],
  );
  assert(
    activeSession.rows[0].state === 'expired' &&
      activeSession.rows[0].end_reason === 'upgrade_stop' &&
      activeSession.rows[0].ended_at != null,
    'active 会话应结算为 expired/upgrade_stop',
  );

  await testClient.query(
    `INSERT INTO media_session_turn_requests(
       id,tenant_id,session_id,request_id,request_fingerprint,epoch,through_seq,result_kind)
     VALUES ($1,$2,$3,'req-ledger','fp',1,0,'empty')`,
    [crypto.randomUUID(), ids.tenant, ids.sessionLegacy],
  );
  let uniqueViolated = false;
  try {
    await testClient.query(
      `INSERT INTO media_session_turn_requests(
         id,tenant_id,session_id,request_id,request_fingerprint,epoch,through_seq,result_kind)
       VALUES ($1,$2,$3,'req-ledger','fp',1,0,'empty')`,
      [crypto.randomUUID(), ids.tenant, ids.sessionLegacy],
    );
  } catch (err) {
    uniqueViolated = err?.code === '23505';
  }
  assert(uniqueViolated, '请求台账 (session_id, request_id) 唯一约束未生效');

  const budget = await testClient.query(
    `INSERT INTO usage_budget_reservations(
       id,tenant_id,budget_day,capability_key,reserved_usd,status)
     VALUES ($1,$2,CURRENT_DATE,'llm.chat',0.05,'reserved') RETURNING id`,
    [crypto.randomUUID(), ids.tenant],
  );
  const usageCols = await testClient.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name='usage_records' AND column_name IN ('correlation_id','budget_reservation_id')`,
  );
  assert(usageCols.rows.length === 2, 'usage_records 缺少 correlation_id/budget_reservation_id');
  const researchCols = await testClient.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name='research_questions' AND column_name='next_review_at'`,
  );
  assert(researchCols.rows.length === 1, 'research_questions 缺少 next_review_at');
  assert(budget.rows[0].id, '预算预留表插入失败');

  console.log(
    JSON.stringify(
      {
        ok: true,
        database: testDbName,
        migrationsApplied: before.length + 1,
        legacyTurnsChecked: turnStates.length,
        quarantinedChunks: 1,
        checks: [
          'processed chunks all bound',
          'pending/generating settled to failed/upgrade_interrupted',
          'active session expired/upgrade_stop',
          'request ledger unique constraint',
          'budget reservation table + usage_records columns',
          'research_questions.next_review_at',
        ],
      },
      null,
      2,
    ),
  );
} catch (err) {
  failed = true;
  console.error('0040 升级测试失败：', err);
  process.exitCode = 1;
} finally {
  if (testClient) await testClient.end().catch(() => {});
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
      [testDbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS "${testDbName}"`);
  } catch (err) {
    console.error('清理临时升级测试库失败：', err);
  }
  await admin.end().catch(() => {});
  if (failed) process.exitCode = 1;
}