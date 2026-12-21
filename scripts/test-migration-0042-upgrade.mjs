#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级测试：0001–0041（旧库）→ 0042 路由三态迁移。
 * 验证：
 *  - 已有明确 route_id 的绑定迁为 fixed；
 *  - 旧第三方空绑定补 pending_confirmation，暂停调用直到所有者选择；
 *  - 内置第一方空绑定补 default，保留既有默认语义；
 *  - mode/route_id 约束拒绝 fixed 无 route 与非 fixed 携带 route。
 *
 * 用法：DATABASE_URL=postgres://... node scripts/test-migration-0042-upgrade.mjs
 * 需要数据库用户具备 CREATEDB 权限（测试结束会删除临时库）。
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
const before = files.filter((f) => f < '0042');
const m0042 = files.find((f) => f.startsWith('0042'));
if (!m0042) throw new Error('找不到 0042 迁移文件');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}
const manifest = {
  manifestVersion: 1,
  id: 'm152-migration-probe',
  name: 'M15.2 迁移探针',
  version: '1.0.0',
  apiVersion: '1',
  kind: 'input_processor',
  entry: { type: 'process', command: 'node', args: ['index.js'] },
  requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
  permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 2 },
  configSchema: { type: 'object', properties: {} },
};

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade_${crypto.randomBytes(4).toString('hex')}`;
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
    const conn = crypto.randomUUID();
    const route = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade')`, [tenant]);
    await client.query(
      `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
      [user, tenant],
    );
    await client.query(
      `INSERT INTO connections(id,tenant_id,connection_key,display_name,adapter,declared_capabilities,config)
       VALUES ($1,$2,'m152-fake','M15.2 Fake','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
      [conn, tenant],
    );
    await client.query(
      `INSERT INTO capability_routes(id,tenant_id,route_name,capability_key,primary_connection_id,primary_model,is_default,enabled)
       VALUES ($1,$2,'M15.2 默认','llm.chat',$3,'fake-llm',true,true)`,
      [route, tenant, conn],
    );
    // 旧第三方：一个已有明确绑定（fixed），一个缺少声明能力行（pending）。
    const oldInstall = crypto.randomUUID();
    const oldInst = crypto.randomUUID();
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level)
       VALUES ($1,$2,'m152-old-third','1.0.0',$3::jsonb,'upload','third_party')`,
      [oldInstall, tenant, JSON.stringify(manifest)],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name)
       VALUES ($1,$2,$3,'m152-old-third','旧第三方')`,
      [oldInst, tenant, oldInstall],
    );
    await client.query(
      `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id)
       VALUES ($1,$2,$3,'llm.chat',$4)`,
      [crypto.randomUUID(), tenant, oldInst, route],
    );
    const missingThirdInstall = crypto.randomUUID();
    const missingThirdInst = crypto.randomUUID();
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level)
       VALUES ($1,$2,'m152-old-third-empty','1.0.0',$3::jsonb,'upload','third_party')`,
      [missingThirdInstall, tenant, JSON.stringify(manifest)],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name)
       VALUES ($1,$2,$3,'m152-old-third-empty','旧第三方空绑定')`,
      [missingThirdInst, tenant, missingThirdInstall],
    );
    // 旧第一方：缺行应补 default。
    const firstInstall = crypto.randomUUID();
    const firstInst = crypto.randomUUID();
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level)
       VALUES ($1,$2,'m152-old-first','1.0.0',$3::jsonb,'builtin','first_party')`,
      [firstInstall, tenant, JSON.stringify(manifest)],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name)
       VALUES ($1,$2,$3,'m152-old-first','旧第一方')`,
      [firstInst, tenant, firstInstall],
    );

    await client.query(fs.readFileSync(path.join(migrationsDir, m0042), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0042]);

    const cols = (await client.query(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
       WHERE table_name='plugin_route_bindings' AND column_name IN ('route_id','mode') ORDER BY column_name`,
    )).rows;
    const routeCol = cols.find((c) => c.column_name === 'route_id');
    const modeCol = cols.find((c) => c.column_name === 'mode');
    assert(routeCol?.is_nullable === 'YES', `route_id 未放宽为可空：${JSON.stringify(routeCol)}`);
    assert(modeCol?.column_default?.includes('fixed'), `mode 默认值非 fixed：${JSON.stringify(modeCol)}`);

    const rows = (await client.query(
      `SELECT plugin_instance_id, capability_key, mode, route_id FROM plugin_route_bindings WHERE tenant_id=$1`,
      [tenant],
    )).rows;
    const explicit = rows.find((r) => r.plugin_instance_id === oldInst);
    const pending = rows.find((r) => r.plugin_instance_id === missingThirdInst);
    const first = rows.find((r) => r.plugin_instance_id === firstInst);
    assert(explicit?.mode === 'fixed' && explicit.route_id === route, `旧明确绑定未保持 fixed：${JSON.stringify(explicit)}`);
    assert(pending?.mode === 'pending_confirmation' && pending.route_id === null, `旧第三方空绑定未补 pending_confirmation：${JSON.stringify(pending)}`);
    assert(first?.mode === 'default' && first.route_id === null, `旧第一方空绑定未补 default：${JSON.stringify(first)}`);

    let fixedNullRejected = false;
    await client.query(`BEGIN`);
    await client.query(`SAVEPOINT sp1`);
    try {
      await client.query(
        `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode)
         VALUES ($1,$2,$3,'vision.analyze',NULL,'fixed')`,
        [crypto.randomUUID(), tenant, oldInst],
      );
      await client.query(`ROLLBACK TO SAVEPOINT sp1`);
    } catch {
      fixedNullRejected = true;
      await client.query(`ROLLBACK TO SAVEPOINT sp1`);
    }
    await client.query(`ROLLBACK`);
    assert(fixedNullRejected, '约束未拒绝 fixed + route_id NULL');
    let denyWithRouteRejected = false;
    await client.query(`BEGIN`);
    await client.query(`SAVEPOINT sp2`);
    try {
      await client.query(
        `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode)
         VALUES ($1,$2,$3,'audio.transcribe',$4,'deny')`,
        [crypto.randomUUID(), tenant, oldInst, route],
      );
      await client.query(`ROLLBACK TO SAVEPOINT sp2`);
    } catch {
      denyWithRouteRejected = true;
      await client.query(`ROLLBACK TO SAVEPOINT sp2`);
    }
    await client.query(`ROLLBACK`);
    assert(denyWithRouteRejected, '约束未拒绝 deny + route_id 非空');

    return {
      ok: true,
      migrationsApplied: before.length + 1,
      migration: m0042,
      legacyFixedRows: rows.filter((r) => r.mode === 'fixed').length,
      pendingConfirmationRows: rows.filter((r) => r.mode === 'pending_confirmation').length,
      defaultRows: rows.filter((r) => r.mode === 'default').length,
      constraintsVerified: { fixedNullRejected, denyWithRouteRejected },
    };
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('0042 升级测试失败：', err);
  process.exit(1);
});