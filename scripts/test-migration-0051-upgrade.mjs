#!/usr/bin/env node
/** 真实 PostgreSQL 0051 增量升级 + 自身回滚 + 旧数据保留（0001–0050 旧库 → 0051 → 回滚 → 再升级）。 */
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
const files = fs.readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'))
  .sort();
const m0051 = files.find((f) => f.startsWith('0051'));
assert.ok(m0051, '缺少 0051 迁移');
const before = files.filter((f) => f < m0051);

async function withTempDb(fn) {
  const dbName = `pilgrim_m154_upgrade51_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m154-upgrade51')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner51','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  await client.query(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,approved_permissions)
     VALUES ($1,$2,'bilibili','1.0.0','{}'::jsonb,'builtin','first_party','{}'::jsonb)`, [install, tenant],
  );
  await client.query(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,enabled)
     VALUES ($1,$2,$3,'builtin-bilibili','B站插件','{"accountKey":"main","importOnly":true}'::jsonb,false)`, [inst, tenant, install],
  );
  await client.query(fs.readFileSync(path.join(migrationsDir, m0051), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0051]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0051), 'utf8')); // 幂等重跑

  const tables = ['social_group_settings','social_group_states','social_group_context','social_user_blocks','social_delivery_receipts',
    'bilibili_account_sessions','bilibili_evidence','bilibili_sync_state','bilibili_write_operations'];
  for (const t of tables) assert.ok((await client.query(`SELECT to_regclass($1) t`, [`public.${t}`])).rows[0].t, `0051 后缺少 ${t}`);
  const old = (await client.query(`SELECT display_name, config->>'importOnly' AS import_only FROM plugin_instances WHERE id=$1`, [inst])).rows[0];
  assert.equal(old.display_name, 'B站插件');
  assert.equal(old.import_only, 'true', '0051 升级不得修改旧配置');

  const settingId = crypto.randomUUID();
  await client.query(
    `INSERT INTO social_group_settings(id,tenant_id,plugin_instance_id,group_id,display_name,enabled,mode,allowed_by_user_id)
     VALUES ($1,$2,$3,'123456789','兼容测试群',true,'natural',$4)`, [settingId, tenant, inst, user],
  );
  let dup = false;
  try {
    await client.query(`INSERT INTO social_group_settings(id,tenant_id,plugin_instance_id,group_id) VALUES ($1,$2,$3,'123456789')`, [crypto.randomUUID(), tenant, inst]);
  } catch { dup = true; }
  assert.equal(dup, true, '同实例同群唯一约束应生效');
  let badMode = false;
  try { await client.query(`UPDATE social_group_settings SET mode='bogus' WHERE id=$1`, [settingId]); } catch { badMode = true; }
  assert.equal(badMode, true, '非法群模式应被 CHECK 拒绝');
  // 默认群白名单为空：新库没有任何群授权记录。
  const otherInst = crypto.randomUUID();
  await client.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name) VALUES ($1,$2,$3,'builtin-qq','QQ插件')`, [otherInst, tenant, install]);
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM social_group_settings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenant, otherInst])).rows[0].n), 0);

  // 0051 自身回滚：新增表移除，旧插件配置/实例仍保留，然后可再次升级。
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0051.sql'), 'utf8'));
  for (const t of tables) assert.equal((await client.query(`SELECT to_regclass($1) t`, [`public.${t}`])).rows[0].t, null, `回滚后表 ${t} 仍存在`);
  const preserved = (await client.query(`SELECT display_name, config->>'importOnly' AS import_only FROM plugin_instances WHERE id=$1`, [inst])).rows[0];
  assert.equal(preserved.display_name, 'B站插件');
  assert.equal(preserved.import_only, 'true', '回滚 0051 不得删除旧实例/配置');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0051])).rows[0].n), 0, '回滚应移除 0051 台账');
  await client.query(fs.readFileSync(path.join(migrationsDir, m0051), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0051]);
  assert.ok((await client.query(`SELECT to_regclass('public.bilibili_evidence') t`)).rows[0].t, '回滚后重新升级失败');
  return { ok: true, migration: m0051, downgradeScript: 'scripts/rollback-0051.sql', tables, legacyConfigPreserved: true, uniqueAndCheck: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));
