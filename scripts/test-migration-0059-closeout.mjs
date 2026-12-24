#!/usr/bin/env node
/** 真实 PostgreSQL 0059 收尾迁移：升级、默认值、索引/约束、幂等、回滚保留历史数据与重升级。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0059_m15_5_2_phase1_closeout.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0059 = files.find((f) => f.startsWith('0059'));
assert.ok(m0059, '缺少 0059 迁移');
const before = files.filter((f) => f < m0059);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1552_mig59_${crypto.randomBytes(4).toString('hex')}`;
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
    // 仅应用迁移即可（包含 0001 种子结构）；对无历史表的环境不依赖具体行
  }
  const tenant = crypto.randomUUID(), user = crypto.randomUUID(), agent = crypto.randomUUID();
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1552-upgrade59')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner59','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const journalId = crypto.randomUUID(), momentId = crypto.randomUUID(), sharedId = crypto.randomUUID(), subId = crypto.randomUUID();
  await client.query(
    `INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content,source_hash)
     VALUES ($1,$2,$3,$4,'2026-12-24','Asia/Shanghai','旧日记内容','oldhash')`, [journalId, tenant, agent, user]);
  await client.query(
    `INSERT INTO growth_moments(id,tenant_id,agent_id,user_id,title,occurred_at,dedupe_key,source_type)
     VALUES ($1,$2,$3,$4,'旧成长','2026-12-24T10:00:00Z','old-growth','manual')`, [momentId, tenant, agent, user]);
  await client.query(
    `INSERT INTO shared_experiences(id,tenant_id,agent_id,user_id,title,occurred_at,dedupe_key,source_type)
     VALUES ($1,$2,$3,$4,'旧共同经历','2026-12-24T10:00:00Z','old-shared','manual')`, [sharedId, tenant, agent, user]);
  await client.query(
    `INSERT INTO network_proxy_subscriptions(id,tenant_id,name,url_encrypted,url_hint,format,status,updated_at)
     VALUES ($1,$2,'旧订阅','enc','hint','auto','never_updated','2025-01-01T00:00:00Z')`, [subId, tenant]);

  await client.query(fs.readFileSync(path.join(migrationsDir, m0059), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0059]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0059), 'utf8')); // 幂等重跑

  const j = (await client.query(`SELECT content, l1_material FROM growth_day_journals WHERE id=$1`, [journalId])).rows[0];
  assert.equal(j.content, '旧日记内容');
  assert.deepEqual(j.l1_material, {});
  const m = (await client.query(`SELECT title, merged_from, derivation FROM growth_moments WHERE id=$1`, [momentId])).rows[0];
  assert.equal(m.title, '旧成长'); assert.deepEqual(m.merged_from, []); assert.deepEqual(m.derivation, {});
  const sh = (await client.query(`SELECT title, merged_from, derivation FROM shared_experiences WHERE id=$1`, [sharedId])).rows[0];
  assert.equal(sh.title, '旧共同经历'); assert.deepEqual(sh.merged_from, []); assert.deepEqual(sh.derivation, {});
  const sub = (await client.query(`SELECT refresh_interval_minutes, next_refresh_at, consecutive_failures, url_hint FROM network_proxy_subscriptions WHERE id=$1`, [subId])).rows[0];
  assert.equal(Number(sub.refresh_interval_minutes), 360);
  assert.equal(Number(sub.consecutive_failures), 0);
  assert.equal(sub.url_hint, 'hint');
  assert.equal(new Date(sub.next_refresh_at).toISOString(), '2025-01-01T06:00:00.000Z');

  const idx = (await client.query(`SELECT indexname FROM pg_indexes WHERE tablename IN ('network_proxy_subscriptions','mihomo_node_health') AND indexname IN ('network_proxy_subscriptions_next_refresh_idx','mihomo_node_health_status_idx')`)).rows.map((r) => r.indexname);
  assert.deepEqual(idx.sort(), ['mihomo_node_health_status_idx', 'network_proxy_subscriptions_next_refresh_idx']);

  // 新表约束与默认值
  await client.query(`INSERT INTO mihomo_node_health(tenant_id,group_name,node_name,status,latency_ms) VALUES ($1,'Proxy','NodeA','healthy',88)`, [tenant]);
  await assert.rejects(client.query(`INSERT INTO mihomo_node_health(tenant_id,group_name,node_name,status) VALUES ($1,'Proxy','Bad','bogus')`, [tenant]), /check|constraint/i);

  // 回滚：移除新增列/表，不删除旧数据
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  const cols = async (table) => (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1`, [table])).rows.map((r) => r.column_name);
  for (const table of ['growth_moments', 'shared_experiences']) {
    const c = await cols(table);
    assert.ok(!c.includes('merged_from') && !c.includes('derivation'));
  }
  assert.ok(!(await cols('growth_day_journals')).includes('l1_material'));
  const subCols = await cols('network_proxy_subscriptions');
  assert.ok(!subCols.includes('refresh_interval_minutes') && !subCols.includes('next_refresh_at') && !subCols.includes('consecutive_failures'));
  assert.equal((await client.query(`SELECT to_regclass('mihomo_node_health') AS t`)).rows[0].t, null);
  assert.equal((await client.query(`SELECT content FROM growth_day_journals WHERE id=$1`, [journalId])).rows[0].content, '旧日记内容');
  assert.equal((await client.query(`SELECT title FROM growth_moments WHERE id=$1`, [momentId])).rows[0].title, '旧成长');
  assert.equal((await client.query(`SELECT name FROM network_proxy_subscriptions WHERE id=$1`, [subId])).rows[0].name, '旧订阅');

  // 重升级后可继续使用
  await client.query(fs.readFileSync(path.join(migrationsDir, m0059), 'utf8'));
  const j2 = (await client.query(`SELECT l1_material FROM growth_day_journals WHERE id=$1`, [journalId])).rows[0];
  assert.deepEqual(j2.l1_material, {});
  assert.equal((await client.query(`SELECT count(*)::int AS n FROM mihomo_node_health`)).rows[0].n, 0);
  return { ok: true, migrationsBefore: before.length, rollbackPreservedRows: true };
});

console.log(JSON.stringify({ migration: m0059, ...out }, null, 2));
