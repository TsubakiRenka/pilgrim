#!/usr/bin/env node
/** 真实 PostgreSQL 0049 自身回滚：0001–0048 → 0049 → 写数据 → 回滚 0049 → 旧数据保留 → 重新升级 0049。 */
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
const m0049 = '0049_m15_3_social_growth.sql';
const migrations = fs.readdirSync(migrationsDir).filter((f) => /^00(0[1-9]|[1-4][0-9])_.*\.sql$/.test(f) || f === m0049).sort();
assert.ok(migrations.includes(m0049), '缺少 0049 迁移');

async function withTempDb(fn) {
  const dbName = `pilgrim_rb0049_${crypto.randomBytes(5).toString('hex')}`;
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

async function main() {
  const out = await withTempDb(async (client) => {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const before = migrations.filter((f) => f !== m0049);
    for (const file of before) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }
    await client.query(fs.readFileSync(path.join(migrationsDir, m0049), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0049]);
    assert.ok((await client.query(`SELECT to_regclass('public.social_drafts') t`)).rows[0].t, '0049 升级后应存在 social_drafts');
    // 0049 新建表写入数据；同时验证既有表数据在回滚后保留。
    const tenant = crypto.randomUUID(), user = crypto.randomUUID(), agent = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id, name) VALUES ($1, '0049 rollback tenant')`, [tenant]);
    await client.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'x','owner')`, [user, tenant, `rb49_${user.slice(0, 8)}`]);
    await client.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'rollback agent')`, [agent, tenant]);
    await client.query(
      `INSERT INTO social_drafts(id, tenant_id, agent_id, user_id, platform, action, content) VALUES ($1,$2,$3,$4,'qq','social.publish','rollback probe')`,
      [crypto.randomUUID(), tenant, agent, user],
    );
    await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0049.sql'), 'utf8'));
    const tables = ['external_participants','social_inbound_events','plugin_social_policies','growth_activities','growth_day_journals','growth_day_journal_settings','social_drafts'];
    for (const t of tables) {
      const r = await client.query(`SELECT to_regclass($1) t`, [`public.${t}`]);
      assert.equal(r.rows[0].t, null, `0049 回滚后表 ${t} 仍存在`);
    }
    const idx = await client.query(`SELECT to_regclass('public.plugin_quota_res_state_idx') t`);
    assert.equal(idx.rows[0].t, null, '0049 创建的状态索引应被移回滚');
    const tenantStill = await client.query(`SELECT count(*)::int n FROM tenants WHERE id=$1`, [tenant]);
    assert.equal(tenantStill.rows[0].n, 1, '回滚不应影响既有基础表数据');
    const ledger = await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0049]);
    assert.equal(ledger.rows[0].n, 0, '回滚应移除 0049 迁移台账');
    await client.query(fs.readFileSync(path.join(migrationsDir, m0049), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0049]);
    assert.ok((await client.query(`SELECT to_regclass('public.social_drafts') t`)).rows[0].t, '0049 回滚后重新升级失败');
    return {
      ok: true,
      migration: m0049,
      downgradeScript: 'scripts/rollback-0049.sql',
      tablesDropped: tables,
      indexDropped: true,
      existingDataPreserved: true,
      reapplyAfterRollback: true,
    };
  });
  console.log(JSON.stringify(out));
}
await main();
