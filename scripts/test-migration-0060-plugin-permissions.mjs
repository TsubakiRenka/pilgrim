#!/usr/bin/env node
/** 真实 PostgreSQL 0060（FIX-057～065）迁移：升级、默认值/约束、幂等、回滚保留历史数据与重升级。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0060_m15_5_2_plugin_permissions.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0060 = files.find((f) => f.startsWith('0060'));
assert.ok(m0060, '缺少 0060 迁移');
const before = files.filter((f) => f < m0060);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1552_mig60_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1552-upgrade60')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner60','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const install = crypto.randomUUID(), inst = crypto.randomUUID();
  await client.query(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
     VALUES ($1,$2,'qq-onebot','1.0.0','{}'::jsonb,$3,'builtin','first_party','{}'::jsonb)`,
    [install, tenant, 'b'.repeat(64)],
  );
  await client.query(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding)
     VALUES ($1,$2,$3,'main','旧QQ',$4::jsonb,'{}'::jsonb)`,
    [inst, tenant, install, '{}'],
  );
  const groupId = crypto.randomUUID();
  await client.query(
    `INSERT INTO social_group_settings(id,tenant_id,plugin_instance_id,group_id,display_name,enabled,mode,allow_natural_continuation,allow_proactive_topic,allow_voice)
     VALUES ($1,$2,$3,'88001','旧群',true,'natural',true,false,false)`,
    [groupId, tenant, inst],
  );
  const journalId = crypto.randomUUID(), approvalId = crypto.randomUUID();
  await client.query(
    `INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content)
     VALUES ($1,$2,$3,$4,'2026-12-24','Asia/Shanghai','旧日记')`, [journalId, tenant, agent, user],
  );
  await client.query(
    `INSERT INTO growth_day_journal_publish_approvals(id,tenant_id,agent_id,user_id,journal_id,journal_version,status)
     VALUES ($1,$2,$3,$4,$5,1,'pending')`, [approvalId, tenant, agent, user, journalId],
  );

  await client.query(fs.readFileSync(path.join(migrationsDir, m0060), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0060]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0060), 'utf8')); // 幂等重跑

  const g = (await client.query(`SELECT mode, allow_natural_continuation, allow_text, allow_image, allow_audio, proactive_max_per_hour, proactive_max_per_day, proactive_cooldown_seconds, daily_token_budget FROM social_group_settings WHERE id=$1`, [groupId])).rows[0];
  assert.equal(g.mode, 'natural'); assert.equal(g.allow_natural_continuation, true); assert.equal(g.allow_text, true);
  assert.equal(g.allow_image, false); assert.equal(g.allow_audio, false); assert.equal(Number(g.proactive_max_per_hour), 2);
  assert.equal(Number(g.proactive_max_per_day), 10); assert.equal(Number(g.proactive_cooldown_seconds), 0); assert.equal(g.daily_token_budget, null);
  const a = (await client.query(`SELECT status, content_hash FROM growth_day_journal_publish_approvals WHERE id=$1`, [approvalId])).rows[0];
  assert.equal(a.status, 'pending'); assert.equal(a.content_hash, null);
  const j = (await client.query(`SELECT content FROM growth_day_journals WHERE id=$1`, [journalId])).rows[0];
  assert.equal(j.content, '旧日记');

  // 新表与三态权限列；局部允许/拒绝持久保存
  const f = await client.query(
    `INSERT INTO qq_friend_permissions(id,tenant_id,plugin_instance_id,external_user_id,relationship,receive_private,reply_private,initiate_private)
     VALUES ($1,$2,$3,'20001','third_party',true,false,NULL) RETURNING *`, [crypto.randomUUID(), tenant, inst],
  );
  assert.equal(f.rows[0].receive_private, true); assert.equal(f.rows[0].reply_private, false); assert.equal(f.rows[0].initiate_private, null);
  await assert.rejects(client.query(
    `INSERT INTO qq_friend_permissions(id,tenant_id,plugin_instance_id,external_user_id,relationship) VALUES ($1,$2,$3,'20002','stranger')`,
    [crypto.randomUUID(), tenant, inst]), /check|constraint/i);
  await assert.rejects(client.query(`UPDATE social_group_settings SET proactive_max_per_hour=-1 WHERE id=$1`, [groupId]), /check|constraint/i);
  await assert.rejects(client.query(`UPDATE social_group_settings SET daily_token_budget=-5 WHERE id=$1`, [groupId]), /check|constraint/i);
  const idx = (await client.query(`SELECT indexname FROM pg_indexes WHERE tablename='qq_friend_permissions' AND indexname='qq_friend_permissions_scope_idx'`)).rows;
  assert.equal(idx.length, 1);

  // 回滚：仅移除 0060 新增表/列；既有群设置、日记审批和历史数据保留
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  const cols = async (table) => (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1`, [table])).rows.map((r) => r.column_name);
  assert.ok(!(await cols('qq_friend_permissions')).length);
  const gc = await cols('social_group_settings');
  for (const c of ['allow_text','allow_image','allow_audio','proactive_max_per_hour','proactive_max_per_day','proactive_cooldown_seconds','daily_token_budget']) assert.ok(!gc.includes(c), `回滚后仍有列 ${c}`);
  assert.ok(gc.includes('mode') && gc.includes('allow_natural_continuation'));
  const gc2 = (await client.query(`SELECT mode, display_name FROM social_group_settings WHERE id=$1`, [groupId])).rows[0];
  assert.equal(gc2.mode, 'natural'); assert.equal(gc2.display_name, '旧群');
  assert.ok(!(await cols('growth_day_journal_publish_approvals')).includes('content_hash'));
  const a2 = (await client.query(`SELECT status FROM growth_day_journal_publish_approvals WHERE id=$1`, [approvalId])).rows[0];
  assert.equal(a2.status, 'pending');
  // 回滚幂等并重新升级幂等
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  await client.query(fs.readFileSync(path.join(migrationsDir, m0060), 'utf8'));
  assert.ok((await cols('qq_friend_permissions')).length > 0);
  assert.ok((await cols('social_group_settings')).includes('daily_token_budget'));
  return { ok: true, migration: m0060, rollback: path.basename(rollbackFile) };
});

console.log(`[migration-0060] PASS ${JSON.stringify(out)}`);
