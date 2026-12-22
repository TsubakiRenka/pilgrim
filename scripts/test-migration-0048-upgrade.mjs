#!/usr/bin/env node
/** 真实 PostgreSQL 升级测试：0001–0047（旧库）→ 0048 计量/插件额度账本。 */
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
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const before = files.filter((f) => f < '0048');
const m0048 = files.find((f) => f.startsWith('0048'));
if (!m0048) throw new Error('找不到 0048 迁移文件');
const assert = (c, m) => { if (!c) throw new Error(`断言失败：${m}`); };

async function withTempDb(fn) {
  const dbName = `pilgrim_m153_upgrade48_${crypto.randomBytes(4).toString('hex')}`;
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
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) { console.error('清理临时库失败：', err); }
    await admin.end().catch(() => {});
  }
}

async function main() {
  const out = await withTempDb(async (client) => {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    for (const file of before) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }
    await client.query(fs.readFileSync(path.join(migrationsDir, m0048), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0048]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0048), 'utf8')); // 幂等重跑
    const cols = (await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_name IN ('usage_records','usage_budget_reservations') AND column_name='budget_category'`,
    )).rows;
    assert(cols.length === 2, `budget_category 列缺失：${JSON.stringify(cols)}`);
    const hasRes = await client.query(`SELECT to_regclass('public.plugin_instance_quota_reservations')::text AS reg`);
    assert(Boolean(hasRes.rows[0]?.reg), 'plugin_instance_quota_reservations 表未创建');
    return { ok: true, migration: m0048, columns: cols, idempotentReapply: true };
  });
  console.log(JSON.stringify(out));
}
main().catch((err) => { console.error(err); process.exit(1); });