#!/usr/bin/env node
/** 真实 PostgreSQL 0054 增量升级 + 自身回滚 + 旧人设数据保留（0052 旧库 → 0054 → 回滚 → 再升级）。 */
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
const m0054 = files.find((f) => f.startsWith('0054'));
assert.ok(m0054, '缺少 0054 迁移');
const before = files.filter((f) => f < m0054);

async function withTempDb(fn) {
  const dbName = `pilgrim_m155_upgrade54_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1541-upgrade53')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner53','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const conv = crypto.randomUUID(), msg = crypto.randomUUID(), interest = crypto.randomUUID();
  await client.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧对话')`, [conv, tenant, agent, user]);
  await client.query(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'user','旧消息')`, [msg, tenant, conv]);
  await client.query(`INSERT INTO interest_profiles(id,tenant_id,agent_id,topic_key,display_name) VALUES ($1,$2,$3,'film','胶片')`, [interest, tenant, agent]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0054), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0054]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0054), 'utf8')); // 幂等重跑
  const msgCols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='messages'`)).rows.map((r) => r.column_name);
  for (const c of ['turn_id', 'turn_generation', 'cancelled_reason']) assert.ok(msgCols.includes(c), `0054 后 messages 缺少 ${c}`);
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='conversation_turns'`)).rows[0], '0054 后缺少 conversation_turns');
  assert.ok(Number((await client.query(`SELECT count(*)::int n FROM messages WHERE id=$1 AND content='旧消息'`, [msg])).rows[0].n) === 1, '升级不得改动旧消息');
  assert.equal((await client.query(`SELECT owner_type FROM interest_profiles WHERE id=$1`, [interest])).rows[0].owner_type, 'unknown');
  // 写入新结构数据，验证回滚可移除结构且不删除既有业务记录。
  await client.query(`INSERT INTO conversation_turns(id,tenant_id,conversation_id,scope_key,generation,status) VALUES ($1,$2,$3,'agent','1','completed')`, [crypto.randomUUID(), tenant, conv]);
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0054.sql'), 'utf8'));
  assert.ok(!(await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='conversation_turns'`)).rows[0], '回滚后仍存在 conversation_turns');
  const msgColsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='messages'`)).rows.map((r) => r.column_name);
  assert.ok(!msgColsAfter.includes('turn_id'), '回滚后仍存在 turn_id');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM messages WHERE id=$1 AND content='旧消息'`, [msg])).rows[0].n), 1, '回滚不得删除旧消息');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM interest_profiles WHERE id=$1 AND display_name='胶片'`, [interest])).rows[0].n), 1, '回滚不得删除旧兴趣');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0054])).rows[0].n), 0, '回滚应移除 0054 台账');
  await client.query(fs.readFileSync(path.join(migrationsDir, m0054), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0054]);
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='conversation_turns'`)).rows[0], '回滚后重新升级失败');
  return { ok: true, migration: m0054, downgradeScript: 'scripts/rollback-0054.sql', tables: ['conversation_turns'], columns: ['messages.turn_id','usage_records.cognitive_tier','interest_profiles.owner_type','connections.network_proxy_encrypted'], legacyDataPreserved: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));
