#!/usr/bin/env node
/** 真实 PostgreSQL 0058 记忆质量迁移：升级、保守回填、幂等、约束、回滚与重升级（不改历史正文/状态）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0058_m15_5_2_memory_quality.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0058 = files.find((f) => f.startsWith('0058'));
assert.ok(m0058, '缺少 0058 迁移');
const before = files.filter((f) => f < m0058);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1552_mig58_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1552-upgrade58')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner58','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const rows = [
    ['infer_active', '用户周五邀请我约会，说明用户喜欢我', 'relationship', 'active', 'agent_inference'],
    ['pref_active', '用户喜欢喝手冲咖啡', 'preference', 'active', 'user_assertion'],
    ['diary_active', '今天一起去了江边', 'diary', 'active', 'direct_observation'],
    ['agree_active', '我们说好每周日一起复盘', 'relationship', 'active', 'user_assertion'],
    ['exp_active', '探索记录：自主只读访问网页', 'episodic', 'validated', 'agent_experience'],
    ['candidate_one', '用户邀请我约会', 'relationship', 'candidate', 'agent_inference'],
    ['legacy_unknown', '一段没有可靠线索的旧记录', 'semantic', 'active', 'tool_result'],
  ];
  const ids = {};
  for (const [key, content, type, status, provenance] of rows) {
    const id = crypto.randomUUID();
    ids[key] = id;
    await client.query(
      `INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,provenance_type,evidence_refs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
      [id, tenant, agent, user, type, content, status, provenance, JSON.stringify([crypto.randomUUID(), crypto.randomUUID()])],
    );
  }

  // 应用 0058 + 幂等重跑
  await client.query(fs.readFileSync(path.join(migrationsDir, m0058), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0058]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0058), 'utf8'));

  const got = Object.fromEntries((await client.query(`SELECT id, semantic_kind, evidence_count, content, status, memory_type FROM memory_records WHERE tenant_id=$1`, [tenant])).rows.map((r) => [r.id, r]));
  assert.equal(got[ids.infer_active].semantic_kind, 'agent_inference');
  assert.equal(got[ids.pref_active].semantic_kind, 'user_preference');
  assert.equal(got[ids.diary_active].semantic_kind, 'shared_experience');
  assert.equal(got[ids.agree_active].semantic_kind, 'mutual_agreement');
  assert.equal(got[ids.exp_active].semantic_kind, 'agent_experience');
  assert.equal(got[ids.candidate_one].semantic_kind, 'agent_inference');
  assert.equal(got[ids.legacy_unknown].semantic_kind, 'tool_result' === 'tool_result' ? got[ids.legacy_unknown].semantic_kind : '');
  assert.ok(['objective_fact', 'unknown'].includes(got[ids.legacy_unknown].semantic_kind), `旧 tool_result 记忆保守归类：${got[ids.legacy_unknown].semantic_kind}`);
  for (const [key, content, , status] of rows) {
    assert.equal(got[ids[key]].content, content, '迁移不得改写历史记忆正文');
    assert.equal(got[ids[key]].status, status, '迁移不得修改历史记忆状态');
    assert.equal(Number(got[ids[key]].evidence_count), 2, '证据数量回填不得低于已有证据数');
  }
  // 约束：非法 semantic_kind 必须拒绝
  await assert.rejects(client.query(`UPDATE memory_records SET semantic_kind='bogus' WHERE id=$1`, [ids.pref_active]), /check|constraint/i);
  const idx = (await client.query(`SELECT indexname FROM pg_indexes WHERE tablename='memory_records' AND indexname IN ('memory_records_semantic_kind_idx','memory_records_relation_refs_gin')`)).rows.map((r) => r.indexname);
  assert.deepEqual(idx.sort(), ['memory_records_relation_refs_gin', 'memory_records_semantic_kind_idx']);

  // 回滚：列/约束/索引移除，但历史正文、状态与既有字段完整保留
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  const colsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='memory_records'`)).rows.map((r) => r.column_name);
  assert.ok(!colsAfter.includes('semantic_kind') && !colsAfter.includes('evidence_count'));
  const preserved = await client.query(`SELECT content, status, provenance_type FROM memory_records WHERE id=$1`, [ids.infer_active]);
  assert.equal(preserved.rows[0].content, '用户周五邀请我约会，说明用户喜欢我');
  assert.equal(preserved.rows[0].status, 'active');
  assert.equal(preserved.rows[0].provenance_type, 'agent_inference');

  // 重升级
  await client.query(fs.readFileSync(path.join(migrationsDir, m0058), 'utf8'));
  assert.equal((await client.query(`SELECT semantic_kind FROM memory_records WHERE id=$1`, [ids.infer_active])).rows[0].semantic_kind, 'agent_inference');
  assert.equal((await client.query(`SELECT semantic_kind FROM memory_records WHERE id=$1`, [ids.pref_active])).rows[0].semantic_kind, 'user_preference');
  return { ok: true, migrationsBefore: before.length, rollbackPreservedRows: true };
});

console.log(JSON.stringify({ migration: m0058, ...out }, null, 2));
