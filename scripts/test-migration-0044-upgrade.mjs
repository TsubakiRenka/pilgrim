#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级测试：0001–0043（旧库）→ 0044 插件生命周期/额度迁移。
 * 验证旧库既有安装、实例、用量行保留；新列/表/索引存在；幂等重放；额度约束拒绝负数。
 */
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
const before = files.filter((f) => f < '0044');
const m0044 = files.find((f) => f.startsWith('0044'));
if (!m0044) throw new Error('找不到 0044 迁移文件');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade44_${crypto.randomBytes(4).toString('hex')}`;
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
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) {
      console.error(`清理临时迁移测试库 ${dbName} 失败：`, err);
    }
    await admin.end().catch(() => {});
  }
}

async function main() {
  const result = await withTempDb(async (client) => {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const file of before) {
      await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }
    const tenant = crypto.randomUUID();
    const user = crypto.randomUUID();
    const installation = crypto.randomUUID();
    const instance = crypto.randomUUID();
    const usage = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade44')`, [tenant]);
    await client.query(
      `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
      [user, tenant],
    );
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,approved_permissions)
       VALUES ($1,$2,'legacy-plugin','1.0.0','{"manifestVersion":1,"id":"legacy-plugin","name":"旧插件","version":"1.0.0","apiVersion":"1","kind":"tool","entry":{"type":"process","command":"node","args":["index.js"]},"requires":{"capabilities":[]},"permissions":{"capabilities":[],"network":false,"storage":"plugin","maxConcurrentCalls":1},"configSchema":{}}'::jsonb,'upload','third_party','{}'::jsonb)`,
      [installation, tenant],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled)
       VALUES ($1,$2,$3,'legacy-inst','旧实例',false)`,
      [instance, tenant, installation],
    );
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,task_type,input_tokens,output_tokens,total_tokens)
       VALUES ($1,$2,'conversation',1,1,2)`,
      [usage, tenant],
    );

    await client.query(fs.readFileSync(path.join(migrationsDir, m0044), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0044]);
    // 幂等重放
    await client.query(fs.readFileSync(path.join(migrationsDir, m0044), 'utf8'));

    const instCols = (await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='plugin_instances' AND column_name='client_request_id'`,
    )).rows;
    assert(instCols.length === 1, 'plugin_instances.client_request_id 缺失');
    const usageCols = (await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='usage_records' AND column_name='plugin_instance_id'`,
    )).rows;
    assert(usageCols.length === 1, 'usage_records.plugin_instance_id 缺失');
    for (const table of ['plugin_instance_quotas', 'plugin_call_logs']) {
      const t = (await client.query(`SELECT to_regclass($1) AS name`, [`public.${table}`])).rows[0];
      assert(t?.name === table, `缺少表 ${table}`);
    }
    const idx = (await client.query(
      `SELECT indexname FROM pg_indexes WHERE tablename='plugin_instances' AND indexname='plugin_instances_tenant_client_request_idx'`,
    )).rows;
    assert(idx.length === 1, '缺少幂等创建唯一索引');
    const legacyInst = (await client.query(`SELECT instance_key, client_request_id FROM plugin_instances WHERE id=$1`, [instance])).rows[0];
    assert(legacyInst?.instance_key === 'legacy-inst' && legacyInst.client_request_id === null, `旧实例被改写：${JSON.stringify(legacyInst)}`);
    const legacyUsage = (await client.query(`SELECT plugin_instance_id FROM usage_records WHERE id=$1`, [usage])).rows[0];
    assert(legacyUsage?.plugin_instance_id === null, '旧用量行不应被凭空归属插件实例');

    let negativeRejected = false;
    await client.query(`BEGIN`);
    await client.query(`SAVEPOINT sp_quota`);
    try {
      await client.query(
        `INSERT INTO plugin_instance_quotas(instance_id,tenant_id,max_calls_per_day) VALUES ($1,$2,-1)`,
        [instance, tenant],
      );
      await client.query(`ROLLBACK TO SAVEPOINT sp_quota`);
    } catch {
      negativeRejected = true;
      await client.query(`ROLLBACK TO SAVEPOINT sp_quota`);
    }
    await client.query(`ROLLBACK`);
    assert(negativeRejected, '实例额度 CHECK 未拒绝负数');

    const migrationCount = Number((await client.query(`SELECT count(*)::int AS n FROM schema_migrations`)).rows[0].n);
    assert(migrationCount === before.length + 1, `schema_migrations 记录数异常：${migrationCount}`);
    return {
      ok: true,
      migrationsApplied: before.length + 1,
      migration: m0044,
      legacyInstancePreserved: true,
      legacyUsagePreserved: true,
      indexVerified: true,
      constraintsVerified: { negativeQuotaRejected: negativeRejected },
      idempotentReapply: true,
    };
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('0044 升级测试失败：', err);
  process.exit(1);
});