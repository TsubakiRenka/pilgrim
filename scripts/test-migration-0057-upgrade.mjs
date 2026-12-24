#!/usr/bin/env node
/** 真实 PostgreSQL 0057 增量升级 + 幂等 + 回填 + 回滚/重升级验证（M15.5.2 第一阶段）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0057_m15_5_2_phase1.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0057 = files.find((f) => f.startsWith('0057'));
assert.ok(m0057, '缺少 0057 迁移');
const before = files.filter((f) => f < m0057);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1552_mig57_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1552-upgrade57')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner57','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const conv = crypto.randomUUID(), msg = crypto.randomUUID();
  await client.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧对话')`, [conv, tenant, agent, user]);
  await client.query(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'user','0056历史消息保留')`, [msg, tenant, conv]);

  const installation = crypto.randomUUID(), instance = crypto.randomUUID();
  await client.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level) VALUES ($1,$2,'bilibili','1.0.0','{}'::jsonb,'builtin','first_party')`, [installation, tenant]);
  await client.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled) VALUES ($1,$2,$3,'legacy-bili','旧B站实例',true)`, [instance, tenant, installation]);

  const interest = crypto.randomUUID();
  await client.query(`INSERT INTO interest_profiles(id,tenant_id,agent_id,topic_key,display_name,exploration_count,evidence_refs) VALUES ($1,$2,$3,'film','胶片',3,'["ev-1","ev-2"]'::jsonb)`, [interest, tenant, agent]);

  const media = crypto.randomUUID();
  await client.query(`INSERT INTO media_objects(id,tenant_id,agent_id,user_id,kind,mime,size_bytes,sha256,storage_path,retention_class) VALUES ($1,$2,$3,$4,'image','image/jpeg',10,'abcabcdefabcdefabcdefabcdefabcdef12','legacy/a.jpg','standard')`, [media, tenant, agent, user]);

  const journal = crypto.randomUUID();
  await client.query(`INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content) VALUES ($1,$2,$3,$4,'2026-12-20','Asia/Shanghai','旧日记保留')`, [journal, tenant, agent, user]);

  const conn = crypto.randomUUID();
  await client.query(`INSERT INTO connections(id,tenant_id,connection_key,display_name,adapter,config,data_policy,network_proxy_encrypted)
                      VALUES ($1,$2,'legacy-conn','旧代理连接','openai_compatible',$3::jsonb,$4::jsonb,'legacy-cipher')`,
    [conn, tenant, JSON.stringify({ networkProxy: { mode: 'proxy', protocol: 'http', endpointLabel: 'http://proxy.example:8080' } }), JSON.stringify({ processingLocation: 'approved_cloud' })]);

  const memory = crypto.randomUUID();
  await client.query(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,provenance_type,evidence_refs)
                      VALUES ($1,$2,$3,$4,'episodic','旧记忆保留','active','direct_observation',$5::jsonb)`, [memory, tenant, agent, user, JSON.stringify([msg])]);

  // 应用 0057 + 幂等重跑
  await client.query(fs.readFileSync(path.join(migrationsDir, m0057), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0057]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0057), 'utf8'));

  for (const table of ['growth_day_journal_publish_approvals','interest_review_attempts','growth_moments','shared_experiences','network_proxies','network_proxy_assignments','network_proxy_migrations','network_proxy_subscriptions','network_proxy_subscription_revisions','mihomo_configs','memory_contamination_findings']) {
    assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name=$1`, [table])).rows[0], `0057 后缺少 ${table}`);
  }
  const pluginRow = (await client.query(`SELECT enabled, desired_enabled, recovery_state, recovery_attempts FROM plugin_instances WHERE id=$1`, [instance])).rows[0];
  assert.equal(pluginRow.enabled, true); assert.equal(pluginRow.desired_enabled, true);
  assert.equal(pluginRow.recovery_state, 'idle'); assert.equal(Number(pluginRow.recovery_attempts), 0);

  const interestRow = (await client.query(`SELECT exploration_count, attempt_count, effective_exploration_count, evidence_count, recommendation_state FROM interest_profiles WHERE id=$1`, [interest])).rows[0];
  assert.equal(Number(interestRow.exploration_count), 3, '旧 exploration_count 必须保留');
  assert.equal(Number(interestRow.attempt_count), 3, 'attempt_count 由旧计数回填');
  assert.equal(Number(interestRow.effective_exploration_count), 3);
  assert.equal(Number(interestRow.evidence_count), 2);
  assert.equal(interestRow.recommendation_state, 'none');

  const mediaRow = (await client.query(`SELECT understanding_status, user_description FROM media_objects WHERE id=$1`, [media])).rows[0];
  assert.equal(mediaRow.understanding_status, 'not_started'); assert.equal(mediaRow.user_description, null);

  const journalRow = (await client.query(`SELECT content, tier, generation_status, visibility, content_kind FROM growth_day_journals WHERE id=$1`, [journal])).rows[0];
  assert.equal(journalRow.content, '旧日记保留'); assert.equal(journalRow.tier, 'L0'); assert.equal(journalRow.generation_status, 'generated'); assert.equal(journalRow.visibility, 'private'); assert.equal(journalRow.content_kind, 'diary');

  const connRow = (await client.query(`SELECT config->'networkProxy'->>'mode' AS mode, network_proxy_encrypted FROM connections WHERE id=$1`, [conn])).rows[0];
  assert.equal(connRow.mode, 'proxy'); assert.equal(connRow.network_proxy_encrypted, 'legacy-cipher', '旧连接代理列不能被迁移修改');
  assert.equal((await client.query(`SELECT count(*)::int n FROM connections WHERE id=$1`, [conn])).rows[0].n, 1);
  assert.equal((await client.query(`SELECT count(*)::int n FROM network_proxy_migrations`)).rows[0].n, 0, '迁移不应自动创建旧连接迁移记录');

  assert.equal((await client.query(`SELECT content FROM messages WHERE id=$1`, [msg])).rows[0].content, '0056历史消息保留');
  assert.equal((await client.query(`SELECT content FROM memory_records WHERE id=$1`, [memory])).rows[0].content, '旧记忆保留');

  // 约束检查
  await assert.rejects(client.query(`UPDATE media_objects SET understanding_status='bogus' WHERE id=$1`, [media]), /check|constraint/i);
  await assert.rejects(client.query(`UPDATE growth_day_journals SET visibility='bogus' WHERE id=$1`, [journal]), /check|constraint/i);

  // 回滚到 0056 结构（数据行保留）
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  assert.equal((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='network_proxies'`)).rows[0], undefined, '回滚后新表应移除');
  const cols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='media_objects'`)).rows.map((r) => r.column_name);
  assert.ok(!cols.includes('understanding_status'));
  assert.equal((await client.query(`SELECT content FROM growth_day_journals WHERE id=$1`, [journal])).rows[0].content, '旧日记保留');
  assert.equal((await client.query(`SELECT config->'networkProxy'->>'mode' AS mode FROM connections WHERE id=$1`, [conn])).rows[0].mode, 'proxy');

  // 再次升级确认可重复
  await client.query(fs.readFileSync(path.join(migrationsDir, m0057), 'utf8'));
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='network_proxies'`)).rows[0]);
  assert.equal((await client.query(`SELECT desired_enabled FROM plugin_instances WHERE id=$1`, [instance])).rows[0].desired_enabled, true);
  return { ok: true, migrationsBefore: before.length };
});

console.log(JSON.stringify({ migration: m0057, ...out }, null, 2));