#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级测试：0001–0042（旧库）→ 0043 目标规划时机迁移。
 * 验证：
 *  - 既有 goals 行默认迁为 planning_mode='legacy'、plan_version=1、plan_attempt=0；
 *  - 既有 due_at / next_plan_at 不被改写，legacy 调度兼容基础仍在；
 *  - planning_mode CHECK 拒绝非法值；
 *  - 0043 可重复执行（幂等）。
 *
 * 用法：DATABASE_URL=postgres://... node scripts/test-migration-0043-upgrade.mjs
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
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'))
  .sort();
const before = files.filter((f) => f < '0043');
const m0043 = files.find((f) => f.startsWith('0043'));
if (!m0043) throw new Error('找不到 0043 迁移文件');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade43_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  let client = null;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return await fn(client);
  } finally {
    if (client) await client.end().catch(() => {});
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) {
      console.error(`清理临时迁移测试库 ${dbName} 失败：`, err);
    }
    await admin.end().catch(() => {});
  }
}

async function main() {
  const result = await withTempDb(async (client) => {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const file of before) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }
    const tenant = crypto.randomUUID();
    const user = crypto.randomUUID();
    const agent = crypto.randomUUID();
    const legacyGoal = crypto.randomUUID();
    const scheduledGoal = crypto.randomUUID();
    const futureDue = new Date(Date.now() + 3 * 24 * 3600 * 1000);
    const futureNext = new Date(Date.now() + 6 * 3600 * 1000);
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade43')`, [tenant]);
    await client.query(
      `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
      [user, tenant],
    );
    await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'M15.2 目标迁移伙伴')`, [agent, tenant]);
    await client.query(
      `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,due_at,next_plan_at)
       VALUES ($1,$2,$3,$4,'user_request','active','旧版按 due_at 规划的目标',$5,NULL)`,
      [legacyGoal, tenant, agent, user, futureDue],
    );
    await client.query(
      `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,due_at,next_plan_at)
       VALUES ($1,$2,$3,$4,'user_request','active','旧版已排 next_plan_at 的目标',$5,$6)`,
      [scheduledGoal, tenant, agent, user, futureDue, futureNext],
    );

    await client.query(fs.readFileSync(path.join(migrationsDir, m0043), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0043]);
    // 幂等：同一迁移脚本再执行一次不得失败。
    await client.query(fs.readFileSync(path.join(migrationsDir, m0043), 'utf8'));

    const cols = (await client.query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_name='goals' AND column_name IN (
         'planning_mode','first_plan_at','plan_version','plan_attempt',
         'last_plan_at','last_plan_status','last_plan_reason','last_plan_summary'
       ) ORDER BY column_name`,
    )).rows;
    const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));
    assert(byName.planning_mode?.is_nullable === 'NO' && byName.planning_mode?.column_default?.includes('legacy'), `planning_mode 列异常：${JSON.stringify(byName.planning_mode)}`);
    assert(byName.plan_version?.is_nullable === 'NO' && byName.plan_version?.column_default?.includes('1'), `plan_version 列异常：${JSON.stringify(byName.plan_version)}`);
    assert(byName.plan_attempt?.is_nullable === 'NO' && byName.plan_attempt?.column_default?.includes('0'), `plan_attempt 列异常：${JSON.stringify(byName.plan_attempt)}`);
    assert(byName.first_plan_at?.is_nullable === 'YES', `first_plan_at 应可空：${JSON.stringify(byName.first_plan_at)}`);
    assert(byName.last_plan_status?.is_nullable === 'YES', `last_plan_status 应可空：${JSON.stringify(byName.last_plan_status)}`);

    const goalRows = (await client.query(
      `SELECT id, planning_mode, plan_version, plan_attempt, due_at, next_plan_at,
              first_plan_at, last_plan_at, last_plan_status, last_plan_reason, last_plan_summary
       FROM goals WHERE tenant_id=$1`,
      [tenant],
    )).rows;
    const legacy = goalRows.find((r) => r.id === legacyGoal);
    const scheduled = goalRows.find((r) => r.id === scheduledGoal);
    assert(legacy?.planning_mode === 'legacy' && Number(legacy.plan_version) === 1 && Number(legacy.plan_attempt) === 0, `旧目标默认状态异常：${JSON.stringify(legacy)}`);
    assert(new Date(legacy.due_at).getTime() === futureDue.getTime(), '旧目标 due_at 被改写');
    assert(legacy.next_plan_at === null, '旧目标 next_plan_at 不应被迁移凭空写入');
    assert(scheduled?.planning_mode === 'legacy' && new Date(scheduled.next_plan_at).getTime() === futureNext.getTime(), `旧目标 next_plan_at 未保留：${JSON.stringify(scheduled)}`);
    assert(legacy.first_plan_at === null && legacy.last_plan_at === null && legacy.last_plan_status === null, '旧目标不应写入新的规划结果字段');

    const idx = (await client.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename='goals' AND indexname='idx_goals_tenant_due_plan'`,
    )).rows[0];
    assert(idx && /next_plan_at/.test(idx.indexdef) && /deleted_at IS NULL/i.test(idx.indexdef), `索引 idx_goals_tenant_due_plan 异常：${JSON.stringify(idx)}`);

    let invalidModeRejected = false;
    await client.query(`BEGIN`);
    await client.query(`SAVEPOINT sp_mode`);
    try {
      await client.query(`UPDATE goals SET planning_mode='bogus' WHERE id=$1`, [legacyGoal]);
      await client.query(`ROLLBACK TO SAVEPOINT sp_mode`);
    } catch {
      invalidModeRejected = true;
      await client.query(`ROLLBACK TO SAVEPOINT sp_mode`);
    }
    await client.query(`ROLLBACK`);
    assert(invalidModeRejected, 'planning_mode CHECK 未拒绝非法值');

    const migrationCount = Number((await client.query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n);
    assert(migrationCount === before.length + 1, `schema_migrations 记录数异常：${migrationCount} != ${before.length + 1}`);
    return {
      ok: true,
      migrationsApplied: before.length + 1,
      migration: m0043,
      legacyRows: goalRows.filter((r) => r.planning_mode === 'legacy').length,
      preservedDueAt: true,
      preservedNextPlanAt: true,
      indexVerified: true,
      constraintsVerified: { invalidPlanningModeRejected: invalidModeRejected },
      idempotentReapply: true,
    };
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('0043 升级测试失败：', err);
  process.exit(1);
});