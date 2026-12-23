#!/usr/bin/env node
/** 真实 PostgreSQL 0052 增量升级 + 自身回滚 + 旧数据保留（0051 旧库 → 0052 → 回滚 → 再升级）。 */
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
const m0052 = files.find((f) => f.startsWith('0052'));
assert.ok(m0052, '缺少 0052 迁移');
const before = files.filter((f) => f < m0052);

async function withTempDb(fn) {
  const dbName = `pilgrim_m154_upgrade52_${crypto.randomBytes(4).toString('hex')}`;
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
  const install = crypto.randomUUID(), inst = crypto.randomUUID();
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m154-upgrade52')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner52','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  await client.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,approved_permissions) VALUES ($1,$2,'qq-onebot','1.0.0','{}'::jsonb,'builtin','first_party','{}'::jsonb)`, [install, tenant]);
  await client.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,enabled) VALUES ($1,$2,$3,'builtin-qq','QQ插件','{"selfId":"12345"}'::jsonb,false)`, [inst, tenant, install]);
  const settingId = crypto.randomUUID();
  await client.query(`INSERT INTO social_group_settings(id,tenant_id,plugin_instance_id,group_id,display_name,enabled,mode,allowed_by_user_id) VALUES ($1,$2,$3,'123456789','旧群',true,'natural',$4)`, [settingId, tenant, inst, user]);
  await client.query(`INSERT INTO social_group_states(tenant_id,plugin_instance_id,account_ref,group_id,state,topic_ref,participants) VALUES ($1,$2,'main','123456789','observing','term:摄影','[]'::jsonb)`, [tenant, inst]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0052), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0052]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0052), 'utf8')); // 幂等重跑
  const cols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='social_group_states'`)).rows.map((r) => r.column_name);
  for (const c of ['topic_summary','pending_items','last_batch_at','last_direct_at','account_generation']) assert.ok(cols.includes(c), `0052 后缺少列 ${c}`);
  assert.ok((await client.query(`SELECT to_regclass('public.bilibili_autonomy_runs') t`)).rows[0].t, '0052 后缺少 bilibili_autonomy_runs');
  const oldSetting = (await client.query(`SELECT display_name, mode FROM social_group_settings WHERE id=$1`, [settingId])).rows[0];
  assert.equal(oldSetting.display_name, '旧群'); assert.equal(oldSetting.mode, 'natural');
  const oldState = (await client.query(`SELECT state, topic_ref, pending_items FROM social_group_states WHERE tenant_id=$1 AND plugin_instance_id=$2 AND group_id='123456789'`, [tenant, inst])).rows[0];
  assert.equal(oldState.state, 'observing'); assert.equal(oldState.topic_ref, 'term:摄影');
  assert.deepEqual(oldState.pending_items, [], '旧状态新列默认空数组');
  const oldCfg = (await client.query(`SELECT config->>'selfId' AS self_id FROM plugin_instances WHERE id=$1`, [inst])).rows[0];
  assert.equal(oldCfg.self_id, '12345', '0052 不得修改旧配置');
  // 0052 自身回滚：只移除新增列/新表，0051 旧表与旧数据保留，再升级成功。
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0052.sql'), 'utf8'));
  const colsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='social_group_states'`)).rows.map((r) => r.column_name);
  for (const c of ['topic_summary','pending_items','last_batch_at','last_direct_at','account_generation']) assert.ok(!colsAfter.includes(c), `回滚后仍存在列 ${c}`);
  assert.equal((await client.query(`SELECT to_regclass('public.bilibili_autonomy_runs') t`)).rows[0].t, null, '回滚后 bilibili_autonomy_runs 仍存在');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM social_group_settings WHERE id=$1`, [settingId])).rows[0].n), 1, '回滚不得删除旧群配置');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0052])).rows[0].n), 0, '回滚应移除 0052 台账');
  await client.query(fs.readFileSync(path.join(migrationsDir, m0052), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0052]);
  assert.ok((await client.query(`SELECT to_regclass('public.bilibili_autonomy_runs') t`)).rows[0].t, '回滚后重新升级失败');
  return { ok: true, migration: m0052, downgradeScript: 'scripts/rollback-0052.sql', columns: 5, table: 'bilibili_autonomy_runs', legacyDataPreserved: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));
