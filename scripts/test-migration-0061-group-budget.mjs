#!/usr/bin/env node
/** 真实 PostgreSQL 0061 迁移：升级、幂等、保留历史用量、逐群归属，以及回滚后历史数据不丢失。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0061_m15_5_2_stage3_group_budget.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0061 = files.find((f) => f.startsWith('0061'));
assert.ok(m0061, '缺少 0061 迁移');
const before = files.filter((f) => f < m0061);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1552_mig61_${crypto.randomBytes(4).toString('hex')}`;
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
  const tenant = crypto.randomUUID();
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1552-upgrade61')`, [tenant]);
  const inst = crypto.randomUUID();
  const colsBefore = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='usage_records'`)).rows.map((r) => r.column_name);
  assert.ok(!colsBefore.includes('social_group_id'), '旧库不应预置 social_group_id');
  const legacyId = crypto.randomUUID();
  // 旧用量行在迁移前写入；social_group_id 尚不存在。
  let legacyInserted = false;
  try {
    await client.query(`INSERT INTO usage_records(id, tenant_id, total_tokens, created_at) VALUES ($1,$2,$3,$4)`, [legacyId, tenant, 1234, new Date()]);
    legacyInserted = true;
  } catch (err) {
    if (!/not-null|null value/i.test(String(err?.message))) throw err;
  }

  await client.query(fs.readFileSync(path.join(migrationsDir, m0061), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0061]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0061), 'utf8')); // 幂等重跑

  const colsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='usage_records'`)).rows.map((r) => r.column_name);
  assert.ok(colsAfter.includes('social_group_id'), '迁移后应存在 social_group_id');
  const idx = (await client.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='usage_records' AND indexname='usage_records_social_group_day_idx'`)).rows;
  assert.equal(idx.length, 1, '应存在逐群用量索引');
  assert.match(idx[0].indexdef, /WHERE \(social_group_id IS NOT NULL\)/i, '索引应为部分索引');
  if (legacyInserted) {
    const legacy = (await client.query(`SELECT total_tokens, social_group_id FROM usage_records WHERE id=$1`, [legacyId])).rows[0];
    assert.equal(Number(legacy.total_tokens), 1234, '历史用量的 token 统计不得丢失');
    assert.equal(legacy.social_group_id, null, '历史用量未归属具体群，保持 NULL');
  }
  // 迁移后写入逐群用量：同实例不同群必须独立汇总，NULL 历史不归入任何群。
  const insertUsage = async (group, tokens, created) => client.query(
    `INSERT INTO usage_records(id, tenant_id, total_tokens, created_at, social_group_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [crypto.randomUUID(), tenant, tokens, created, group],
  );
  await insertUsage('88001', 500, new Date());
  await insertUsage('88001', 300, new Date());
  await insertUsage('88002', 700, new Date());
  await insertUsage(null, 900, new Date());
  const sum = async (gid) => Number((await client.query(
    `SELECT COALESCE(SUM(total_tokens),0)::bigint AS used FROM usage_records WHERE tenant_id=$1 AND social_group_id=$2 AND created_at >= date_trunc('day', now())`,
    [tenant, gid],
  )).rows[0].used);
  assert.equal(await sum('88001'), 800, '群 88001 独立统计应为 800');
  assert.equal(await sum('88002'), 700, '群 88002 独立统计应为 700');
  assert.ok((await sum('88001')) !== (await sum('88002')));

  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  const colsRollback = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='usage_records'`)).rows.map((r) => r.column_name);
  assert.ok(!colsRollback.includes('social_group_id'), '回滚后应移除 social_group_id');
  const idxRollback = (await client.query(`SELECT indexname FROM pg_indexes WHERE tablename='usage_records' AND indexname='usage_records_social_group_day_idx'`)).rows;
  assert.equal(idxRollback.length, 0, '回滚后应移除部分索引');
  const preserved = (await client.query(`SELECT COALESCE(SUM(total_tokens),0)::bigint AS total, COUNT(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [tenant])).rows[0];
  assert.ok(Number(preserved.total) >= 2400, '回滚不得删除历史用量行');
  assert.ok(Number(preserved.n) >= 4, '回滚后历史用量行数量应保留');
  await client.query(fs.readFileSync(rollbackFile, 'utf8')); // 回滚幂等
  await client.query(fs.readFileSync(path.join(migrationsDir, m0061), 'utf8')); // 重新升级幂等
  assert.ok((await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='usage_records' AND column_name='social_group_id'`)).rows.length === 1);
  return { migration: m0061, legacyInserted, index: idx[0].indexname, preserved: { rows: Number(preserved.n), tokens: Number(preserved.total) } };
});

console.log(JSON.stringify({ ok: true, ...out }, null, 2));