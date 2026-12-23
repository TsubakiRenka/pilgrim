#!/usr/bin/env node
/** 真实 PostgreSQL 0053 增量升级 + 自身回滚 + 旧人设数据保留（0052 旧库 → 0053 → 回滚 → 再升级）。 */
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
const m0053 = files.find((f) => f.startsWith('0053'));
assert.ok(m0053, '缺少 0053 迁移');
const before = files.filter((f) => f < m0053);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1541_upgrade53_${crypto.randomBytes(4).toString('hex')}`;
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
  const snap = crypto.randomUUID();
  await client.query(
    `INSERT INTO identity_snapshots(id,tenant_id,agent_id,version,display_name,background,tagline,invariants)
     VALUES ($1,$2,$3,1,'旧伙伴','旧背景','旧签名','[]'::jsonb)`,
    [snap, tenant, agent],
  );
  await client.query(fs.readFileSync(path.join(migrationsDir, m0053), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0053]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0053), 'utf8')); // 幂等重跑
  const cols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='identity_snapshots'`)).rows.map((r) => r.column_name);
  assert.ok(cols.includes('archived_at'), '0053 后缺少 archived_at');
  const old = (await client.query(`SELECT display_name, background, tagline, archived_at, deleted_at FROM identity_snapshots WHERE id=$1`, [snap])).rows[0];
  assert.equal(old.display_name, '旧伙伴'); assert.equal(old.background, '旧背景'); assert.equal(old.tagline, '旧签名');
  assert.equal(old.archived_at, null); assert.equal(old.deleted_at, null);
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0053.sql'), 'utf8'));
  const colsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='identity_snapshots'`)).rows.map((r) => r.column_name);
  assert.ok(!colsAfter.includes('archived_at'), '回滚后仍存在 archived_at');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM identity_snapshots WHERE id=$1 AND display_name='旧伙伴'`, [snap])).rows[0].n), 1, '回滚不得删除旧人设快照');
  assert.equal(Number((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0053])).rows[0].n), 0, '回滚应移除 0053 台账');
  await client.query(fs.readFileSync(path.join(migrationsDir, m0053), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0053]);
  assert.ok((await client.query(`SELECT 1 FROM information_schema.columns WHERE table_name='identity_snapshots' AND column_name='archived_at'`)).rows[0], '回滚后重新升级失败');
  return { ok: true, migration: m0053, downgradeScript: 'scripts/rollback-0053.sql', column: 'identity_snapshots.archived_at', legacyDataPreserved: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));
