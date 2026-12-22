#!/usr/bin/env node
/** 真实 PostgreSQL 升级/部分回退测试：0001–0049（旧库）→ 0050 作用域兼容。 */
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
const before = files.filter((f) => f < '0050');
const m0050 = files.find((f) => f.startsWith('0050'));
if (!m0050) throw new Error('找不到 0050 迁移文件');
const assert = (c, m) => { if (!c) throw new Error(`断言失败：${m}`); };

async function withTempDb(fn) {
  const dbName = `pilgrim_m153_upgrade50_${crypto.randomBytes(4).toString('hex')}`;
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
    const conv = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m153-upgrade50')`, [tenant]);
    await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
    await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner50','x','owner')`, [user, tenant]);
    await client.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧会话')`, [conv, tenant, agent, user]);
    // 旧库：同一 external_message_id 在旧索引下跨账号会冲突（这是 H5 要修的作用域过宽问题）。
    await client.query(
      `INSERT INTO messages(id,tenant_id,conversation_id,role,content,source_channel,source_plugin_instance_id,external_message_id,external_thread_id,meta)
       VALUES ($1,$2,$3,'user','旧消息','qq',NULL,'same-id','group:a','{"accountKey":"acc-a"}'::jsonb)`,
      [crypto.randomUUID(), tenant, conv],
    );
    let legacyConflict = false;
    try {
      await client.query(
        `INSERT INTO messages(id,tenant_id,conversation_id,role,content,source_channel,external_message_id,external_thread_id,meta)
         VALUES ($1,$2,$3,'user','旧消息2','qq','same-id','group:b','{"accountKey":"acc-b"}'::jsonb)`,
        [crypto.randomUUID(), tenant, conv],
      );
    } catch { legacyConflict = true; }
    assert(legacyConflict, '前置条件失败：旧索引应阻止跨账号相同 external_message_id');

    await client.query(fs.readFileSync(path.join(migrationsDir, m0050), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0050]);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0050), 'utf8')); // 幂等重跑

    // H5：同一原生 ID 在不同账号/群应允许；相同作用域重复仍被拒绝。
    await client.query(
      `INSERT INTO messages(id,tenant_id,conversation_id,role,content,source_channel,external_message_id,external_thread_id,external_account_ref,external_event_type)
       VALUES ($1,$2,$3,'user','跨账号同 ID','qq','same-id','group:b','acc-b','message')`,
      [crypto.randomUUID(), tenant, conv],
    );
    let scopedDup = false;
    try {
      await client.query(
        `INSERT INTO messages(id,tenant_id,conversation_id,role,content,source_channel,external_message_id,external_thread_id,external_account_ref,external_event_type)
         VALUES ($1,$2,$3,'user','同作用域重复','qq','same-id','group:b','acc-b','message')`,
        [crypto.randomUUID(), tenant, conv],
      );
    } catch { scopedDup = true; }
    assert(scopedDup, 'H5 新作用域唯一索引未拒绝同账号同群同事件重复');
    const backfill = (await client.query(`SELECT external_account_ref FROM messages WHERE content='旧消息'`)).rows[0];
    assert(backfill?.external_account_ref === 'acc-a', `H5 旧消息 accountKey 未回填：${JSON.stringify(backfill)}`);

    // S5：task_purpose 精确绑定不影响默认绑定唯一性。
    const inst = crypto.randomUUID();
    const inst2 = crypto.randomUUID();
    const install = crypto.randomUUID();
    await client.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level) VALUES ($1,$2,'m153-s5','1.0.0','{}'::jsonb,'builtin','first_party')`, [install, tenant]);
    await client.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name) VALUES ($1,$2,$3,'i1','i1'),($4,$2,$3,'i2','i2')`, [inst, tenant, install, inst2]);
    await client.query(
      `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode,task_purpose)
       VALUES ($1,$2,$3,'llm.chat',NULL,'default',''),($4,$2,$3,'llm.chat',NULL,'deny','group.triage')`,
      [crypto.randomUUID(), tenant, inst, crypto.randomUUID()],
    );
    let purposeDup = false;
    try {
      await client.query(
        `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode,task_purpose)
         VALUES ($1,$2,$3,'llm.chat',NULL,'deny','group.triage')`,
        [crypto.randomUUID(), tenant, inst],
      );
    } catch { purposeDup = true; }
    assert(purposeDup, 'S5 (instance, capability, task_purpose) 唯一性未生效');

    // H3 流水表存在且可写。
    const evId = crypto.randomUUID();
    await client.query(
      `INSERT INTO social_inbound_events(id,tenant_id,agent_id,platform,account_ref,dedupe_key,external_event_id,event_type,conversation_ref,actor_ref,occurred_at)
       VALUES ($1,$2,$3,'qq','acc-a','pipeline-key','evt-p','group_message','group:a','u1',now())`,
      [evId, tenant, agent],
    );
    await client.query(
      `INSERT INTO social_outbox_jobs(id,tenant_id,agent_id,event_id,idempotency_key,stage)
       VALUES ($1,$2,$3,$4,'pipe-1','received')`,
      [crypto.randomUUID(), tenant, agent, evId],
    );

    // 部分回退到 0049 形态：移除 0050 列/表/索引并恢复旧索引，再升级 0050 一次成功。
    await client.query(`DELETE FROM plugin_route_bindings WHERE task_purpose = 'group.triage'`);
    await client.query(`DROP INDEX IF EXISTS plugin_route_bindings_scope_uq`);
    await client.query(`ALTER TABLE plugin_route_bindings DROP COLUMN IF EXISTS task_purpose`);
    await client.query(`ALTER TABLE plugin_route_bindings ADD CONSTRAINT plugin_route_bindings_plugin_instance_id_capability_key_key UNIQUE (plugin_instance_id, capability_key)`);
    await client.query(`DROP INDEX IF EXISTS messages_channel_scoped_external_idx`);
    await client.query(`DROP INDEX IF EXISTS messages_channel_external_uq`);
    await client.query(`CREATE UNIQUE INDEX messages_channel_external_uq ON messages (tenant_id, source_channel, external_message_id) WHERE external_message_id IS NOT NULL`).catch(async () => {
      // 跨账号同 ID 在新数据中已合法，回退前按旧约束改名后重建，模拟真实回退清理。
      await client.query(`UPDATE messages SET external_message_id = external_message_id || ':rollback:' || id::text WHERE external_message_id='same-id' AND external_account_ref='acc-b'`);
      await client.query(`CREATE UNIQUE INDEX messages_channel_external_uq ON messages (tenant_id, source_channel, external_message_id) WHERE external_message_id IS NOT NULL`);
    });
    await client.query(`ALTER TABLE messages DROP COLUMN IF EXISTS external_account_ref, DROP COLUMN IF EXISTS external_event_type`);
    await client.query(`ALTER TABLE growth_activities DROP COLUMN IF EXISTS group_key, DROP COLUMN IF EXISTS constraints, DROP COLUMN IF EXISTS media_refs`);
    await client.query(`DROP TABLE IF EXISTS social_outbox_jobs`);
    await client.query(fs.readFileSync(path.join(migrationsDir, m0050), 'utf8'));
    const restored = await client.query(`SELECT 1 FROM information_schema.columns WHERE table_name='plugin_route_bindings' AND column_name='task_purpose'`);
    assert(restored.rows[0], '0050 回退后再升级失败：task_purpose 列缺失');

    return {
      ok: true,
      migration: m0050,
      legacyConflictBeforeUpgrade: legacyConflict,
      crossAccountSameExternalIdAccepted: true,
      sameScopeDuplicateRejected: scopedDup,
      legacyAccountBackfilled: true,
      taskPurposeUnique: purposeDup,
      partialRollbackAndReupgrade: true,
      idempotentReapply: true,
    };
  });
  console.log(JSON.stringify(out));
}
main().catch((err) => { console.error(err); process.exit(1); });