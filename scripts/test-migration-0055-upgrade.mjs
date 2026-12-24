#!/usr/bin/env node
/** 真实 PostgreSQL 0055 收尾增量升级 + 回滚 + 历史数据保留 + 回滚后重升级。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0055 = files.find((f) => f.startsWith('0055'));
assert.ok(m0055, '缺少 0055 迁移');
const before = files.filter((f) => f < m0055);

async function withTempDb(fn) {
  const dbName = `pilgrim_m155_closeout55_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  let client = null;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(adminUrl); url.pathname = `/${dbName}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return await fn(client);
  } finally {
    if (client) await client.end().catch(() => {});
    try {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) { console.error('清理临时库失败：', err); }
    await admin.end().catch(() => {});
  }
}

const out = await withTempDb(async (client) => {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  for (const file of before) {
    await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
  }
  const tenant = crypto.randomUUID(), user = crypto.randomUUID(), agent = crypto.randomUUID();
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m155-upgrade55')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner55','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const conv = crypto.randomUUID(), msg = crypto.randomUUID();
  const userInterest = crypto.randomUUID(), agentInterest = crypto.randomUUID();
  const pendingJob = crypto.randomUUID(), legacyPausedJob = crypto.randomUUID();
  const activity = crypto.randomUUID();
  await client.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧对话')`, [conv, tenant, agent, user]);
  await client.query(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'user','旧消息保留')`, [msg, tenant, conv]);
  await client.query(`INSERT INTO interest_profiles(id,tenant_id,agent_id,topic_key,display_name,owner_type) VALUES ($1,$2,$3,'user-film','用户胶片','user')`, [userInterest, tenant, agent]);
  await client.query(`INSERT INTO interest_profiles(id,tenant_id,agent_id,topic_key,display_name,owner_type) VALUES ($1,$2,$3,'agent-radio','她的电台','agent')`, [agentInterest, tenant, agent]);
  await client.query(`INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status,priority) VALUES ($1,$2,'growth.daily','k1','{"keep":true}','pending',100)`, [pendingJob, tenant]);
  await client.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,state) VALUES ($1,$2,$3,$4,'photo_study','旧活动','step1','{"n":1}','paused')`, [activity, tenant, agent, user]);

  await client.query(fs.readFileSync(path.join(migrationsDir, m0055), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0055]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0055), 'utf8')); // 幂等重跑

  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='cognitive_traces'`)).rows[0], '0055 后缺少 cognitive_traces');
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='local_model_inflight'`)).rows[0], '0055 后缺少 local_model_inflight');
  const jobCols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='jobs'`)).rows.map((r) => r.column_name);
  for (const c of ['paused_at','cancel_requested_at']) assert.ok(jobCols.includes(c), `0055 后 jobs 缺少 ${c}`);
  const intCols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='interest_profiles'`)).rows.map((r) => r.column_name);
  assert.ok(intCols.includes('source_kind'), '0055 后 interest_profiles 缺少 source_kind');
  assert.equal((await client.query(`SELECT source_kind FROM interest_profiles WHERE id=$1`, [userInterest])).rows[0].source_kind, 'user_interest');
  assert.equal((await client.query(`SELECT source_kind FROM interest_profiles WHERE id=$1`, [agentInterest])).rows[0].source_kind, 'self_interest');
  assert.equal((await client.query(`SELECT content FROM messages WHERE id=$1`, [msg])).rows[0].content, '旧消息保留');
  assert.equal((await client.query(`SELECT state FROM growth_activities WHERE id=$1`, [activity])).rows[0].state, 'paused');

  // 新状态集合必须仍允许历史 expired 状态，并支持 paused + running 取消请求标记。
  const pausedJob = crypto.randomUUID(), expiredJob = crypto.randomUUID();
  await client.query(`INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status,paused_at) VALUES ($1,$2,'growth.daily','k2','{}','paused',now())`, [pausedJob, tenant]);
  await client.query(`INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status) VALUES ($1,$2,'growth.daily','k3','{}','expired')`, [expiredJob, tenant]);
  await client.query(`UPDATE jobs SET status='running', cancel_requested_at=now() WHERE id=$1`, [pendingJob]);

  // 真实回滚：业务数据保留；paused 任务安全回到 pending；旧状态约束恢复且不再有 schema_migrations 记录。
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0055.sql'), 'utf8'));
  assert.ok(!(await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='cognitive_traces'`)).rows[0], '回滚后仍存在 cognitive_traces');
  assert.ok(!(await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='local_model_inflight'`)).rows[0], '回滚后仍存在 local_model_inflight');
  const jobColsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='jobs'`)).rows.map((r) => r.column_name);
  assert.ok(!jobColsAfter.includes('paused_at') && !jobColsAfter.includes('cancel_requested_at'), '回滚后仍存在 0055 jobs 字段');
  const intColsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='interest_profiles'`)).rows.map((r) => r.column_name);
  assert.ok(!intColsAfter.includes('source_kind'), '回滚后仍存在 source_kind');
  assert.equal((await client.query(`SELECT status FROM jobs WHERE id=$1`, [pausedJob])).rows[0].status, 'pending', '回滚时 paused 任务应回到 pending');
  assert.equal((await client.query(`SELECT payload->>'keep' AS keep FROM jobs WHERE id=$1`, [pendingJob])).rows[0].keep, 'true');
  assert.equal((await client.query(`SELECT content FROM messages WHERE id=$1`, [msg])).rows[0].content, '旧消息保留');
  assert.equal((await client.query(`SELECT count(*)::int n FROM interest_profiles WHERE id IN ($1,$2)`, [userInterest, agentInterest])).rows[0].n, 2);
  assert.equal((await client.query(`SELECT count(*)::int n FROM growth_activities WHERE id=$1 AND progress->>'n'='1'`, [activity])).rows[0].n, 1);
  assert.equal((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0055])).rows[0].n, 0);

  // 回滚后重升级。
  await client.query(fs.readFileSync(path.join(migrationsDir, m0055), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0055]);
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='cognitive_traces'`)).rows[0], '回滚后重新升级失败');
  assert.equal((await client.query(`SELECT source_kind FROM interest_profiles WHERE id=$1`, [userInterest])).rows[0].source_kind, 'user_interest');

  return { ok: true, migration: m0055, downgradeScript: 'scripts/rollback-0055.sql', tables: ['cognitive_traces','local_model_inflight'], columns: ['jobs.paused_at','jobs.cancel_requested_at','interest_profiles.source_kind'], legacyDataPreserved: true, legacyExpiredStatusCompatible: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));
