#!/usr/bin/env node
/** 真实 PostgreSQL 升级测试：0001–0045（旧库）→ 0046 上下文增量/感知降频/TTS 复用/隔离缓存迁移。 */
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
const before = files.filter((f) => f < '0046');
const m0046 = files.find((f) => f.startsWith('0046'));
if (!m0046) throw new Error('找不到 0046 迁移文件');
const assert = (c, m) => {
  if (!c) throw new Error(`断言失败：${m}`);
};

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade46_${crypto.randomBytes(4).toString('hex')}`;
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
    } catch (err) {
      console.error(`清理临时迁移测试库 ${dbName} 失败：`, err);
    }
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
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade46')`, [tenant]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0046), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0046]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0046), 'utf8'));

    const tables = (await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('memory_extraction_progress','memory_extraction_runs','context_reuse_cache')`,
    )).rows.map((r) => r.table_name);
    assert(tables.length === 3, `新表缺失：${JSON.stringify(tables)}`);
    const cols = (await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name='media_session_chunks' AND column_name IN ('perception_fingerprint','perception_reason'))
           OR (table_name='media_sessions' AND column_name IN ('last_processed_frame_fingerprint','last_processed_frame_at','last_processed_audio_fingerprint','last_processed_audio_at'))
           OR (table_name='media_session_tts_requests' AND column_name='text_hash')`,
    )).rows;
    assert(cols.length === 7, `感知/TTS 列缺失：${cols.length}`);
    await client.query(
      `INSERT INTO memory_extraction_progress(tenant_id, conversation_id, visibility_scope, group_key, agent_id, user_id, processed_count)
       VALUES ($1,$2,'private','',$3,$4,2)`,
      [tenant, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()],
    );
    await client.query(
      `INSERT INTO context_reuse_cache(cache_key, tenant_id, audience, authorization_version, source_version, task_type, model, template_version, payload)
       VALUES ('k1',$1,'private','auth-v1','src-v1','conversation','m1','v1','{}'::jsonb)`,
      [tenant],
    );
    let duplicateProgressRejected = false;
    try {
      await client.query(
        `INSERT INTO memory_extraction_progress(tenant_id, conversation_id, visibility_scope, group_key, agent_id, user_id)
         SELECT tenant_id, conversation_id, visibility_scope, group_key, agent_id, user_id FROM memory_extraction_progress LIMIT 1`,
      );
    } catch {
      duplicateProgressRejected = true;
    }
    assert(duplicateProgressRejected, '进度复合主键未拒绝重复范围');
    return {
      ok: true,
      migration: m0046,
      tables: tables.sort(),
      columnsVerified: cols.length,
      idempotentReapply: true,
      duplicateProgressRejected,
    };
  });
  console.log(JSON.stringify(out));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});