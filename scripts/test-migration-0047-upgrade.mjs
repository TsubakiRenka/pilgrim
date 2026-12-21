#!/usr/bin/env node
/** 真实 PostgreSQL 升级测试：0001–0046（旧库）→ 0047 角色形象包 v1。 */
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
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'))
  .sort();
const before = files.filter((f) => f < '0047');
const m0047 = files.find((f) => f.startsWith('0047'));
if (!m0047) throw new Error('找不到 0047 迁移文件');
const assert = (c, m) => { if (!c) throw new Error(`断言失败：${m}`); };

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade47_${crypto.randomBytes(4).toString('hex')}`;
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
    } catch (err) { console.error(`清理临时库失败：`, err); }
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
    const tenant = crypto.randomUUID();
    const agent = crypto.randomUUID();
    const pack = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade47')`, [tenant]);
    await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'旧伙伴')`, [agent, tenant]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0047), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0047]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0047), 'utf8'));
    const tables = (await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('character_packs','character_pack_assets','agent_appearance_bindings','user_character_display_prefs')`,
    )).rows.map((r) => r.table_name);
    assert(tables.length === 4, `新表缺失：${JSON.stringify(tables)}`);
    await client.query(
      `INSERT INTO character_packs(id,tenant_id,pack_key,version,name,renderer,manifest,zip_sha256)
       VALUES ($1,$2,'legacy-demo','1.0.0','旧形象','static','{}'::jsonb,'abc')`,
      [pack, tenant],
    );
    let dupRejected = false;
    try {
      await client.query(
        `INSERT INTO character_packs(id,tenant_id,pack_key,version,name,renderer,manifest,zip_sha256)
         VALUES ($1,$2,'legacy-demo','1.0.0','重复','static','{}'::jsonb,'def')`,
        [crypto.randomUUID(), tenant],
      );
    } catch { dupRejected = true; }
    assert(dupRejected, '租户内包 ID+版本唯一约束未生效');
    await client.query(`INSERT INTO agent_appearance_bindings(tenant_id,agent_id,pack_id) VALUES ($1,$2,$3)`, [tenant, agent, pack]);
    let crossTenantRejected = false;
    try {
      const tenant2 = crypto.randomUUID();
      await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'other')`, [tenant2]);
      await client.query(`INSERT INTO agent_appearance_bindings(tenant_id,agent_id,pack_id) VALUES ($1,$2,$3)`, [tenant2, agent, pack]);
    } catch { crossTenantRejected = true; }
    assert(crossTenantRejected, '绑定跨租户/伙伴外键约束未生效');
    return { ok: true, migration: m0047, tables: tables.sort(), idempotentReapply: true, duplicatePackVersionRejected: dupRejected, crossTenantBindingRejected: crossTenantRejected };
  });
  console.log(JSON.stringify(out));
}

main().catch((err) => { console.error(err); process.exit(1); });