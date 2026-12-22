#!/usr/bin/env node
/** 真实 PostgreSQL 升级测试：0001–0048（旧库）→ 0049 社交身份/活动/日记/草稿。 */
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
const before = files.filter((f) => f < '0049');
const m0049 = files.find((f) => f.startsWith('0049'));
if (!m0049) throw new Error('找不到 0049 迁移文件');
const assert = (c, m) => { if (!c) throw new Error(`断言失败：${m}`); };

async function withTempDb(fn) {
  const dbName = `pilgrim_m153_upgrade49_${crypto.randomBytes(4).toString('hex')}`;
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
    const tenant = crypto.randomUUID();
    const agent = crypto.randomUUID();
    const user = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m153-upgrade49')`, [tenant]);
    await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'旧伙伴')`, [agent, tenant]);
    await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'legacy-owner','x','owner')`, [user, tenant]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0049), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0049]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0049), 'utf8')); // 幂等重跑
    const tables = (await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN
       ('external_participants','social_inbound_events','plugin_social_policies','growth_activities','growth_day_journals','growth_day_journal_settings','social_drafts')`,
    )).rows.map((r) => r.table_name);
    assert(tables.length === 7, `新表缺失：${JSON.stringify(tables)}`);
    // 去重键唯一性
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO social_inbound_events(id,tenant_id,agent_id,platform,account_ref,dedupe_key,external_event_id,event_type,conversation_ref,actor_ref,occurred_at)
       VALUES ($1,$2,$3,'qq','70001','key-1','evt-1','message','group:88001','79001',now())`,
      [id, tenant, agent],
    );
    let dup = false;
    try {
      await client.query(
        `INSERT INTO social_inbound_events(id,tenant_id,agent_id,platform,account_ref,dedupe_key,external_event_id,event_type,conversation_ref,actor_ref,occurred_at)
         VALUES ($1,$2,$3,'qq','70001','key-1','evt-1','message','group:88001','79001',now())`,
        [crypto.randomUUID(), tenant, agent],
      );
    } catch { dup = true; }
    assert(dup, 'social_inbound_events 作用域去重键未生效');
    await client.query(
      `INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,version,content)
       VALUES ($1,$2,$3,$4,'2026-12-22','Asia/Shanghai',1,'')`,
      [crypto.randomUUID(), tenant, agent, user],
    );
    return { ok: true, migration: m0049, tables: tables.sort(), idempotentReapply: true, socialDedupeRejected: dup };
  });
  console.log(JSON.stringify(out));
}
main().catch((err) => { console.error(err); process.exit(1); });