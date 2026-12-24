#!/usr/bin/env node
/** 真实 PostgreSQL 0056 增量升级 + 幂等 + 历史数据治理 + 回滚 + 重升级验证（M15.5.1）。 */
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
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0056 = files.find((f) => f.startsWith('0056'));
assert.ok(m0056, '缺少 0056 迁移');
const before = files.filter((f) => f < m0056);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1551_mig56_${crypto.randomBytes(4).toString('hex')}`;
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
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1551-upgrade56')`, [tenant]);
  await client.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner56','x','owner')`, [user, tenant]);
  await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'伙伴')`, [agent, tenant]);
  const conv = crypto.randomUUID(), msg = crypto.randomUUID(), interest = crypto.randomUUID();
  const installation = crypto.randomUUID(), instance = crypto.randomUUID();
  await client.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level) VALUES ($1,$2,'bilibili','1.0.0','{}'::jsonb,'builtin','first_party')`, [installation, tenant]);
  await client.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled) VALUES ($1,$2,$3,'legacy-bili','旧B站实例',true)`, [instance, tenant, installation]);
  await client.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'旧对话')`, [conv, tenant, agent, user]);
  await client.query(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'user','0055历史消息保留')`, [msg, tenant, conv]);
  await client.query(`INSERT INTO interest_profiles(id,tenant_id,agent_id,topic_key,display_name,owner_type) VALUES ($1,$2,$3,'legacy-film','胶片','agent')`, [interest, tenant, agent]);

  // 两条重复未终止 video_watch：保留证据更多的 canonical，另一条标 superseded 并保留快照；普通历史活动不受影响。
  const canonical = crypto.randomUUID(), duplicate = crypto.randomUUID(), history = crypto.randomUUID();
  const progress = (extra = {}) => JSON.stringify({ videoRef: 'BV1legacy', cid: '1001', partRef: 'p1', ...extra });
  await client.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,state,created_at,updated_at)
                      VALUES ($1,$2,$3,$4,'video_watch','旧自动观看A','selected',$5::jsonb,'["ev-a","ev-b"]','active',now()-interval '2 day',now()-interval '2 day')`, [canonical, tenant, agent, user, progress({ topicKey: 'film-photo' })]);
  await client.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,state,created_at,updated_at)
                      VALUES ($1,$2,$3,$4,'video_watch','旧自动观看重复','selected',$5::jsonb,'["ev-a"]','active',now()-interval '1 day',now()-interval '1 day')`, [duplicate, tenant, agent, user, progress({ topicKey: 'film-photo' })]);
  await client.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,state) VALUES ($1,$2,$3,$4,'photo_study','历史摄影学习','step1',$5::jsonb,'paused')`, [history, tenant, agent, user, JSON.stringify({ n: 1 })]);

  // 旧字幕证据（无服务端 verified track）与引用它的派生记忆。
  const legacyEv = crypto.randomUUID(), memory = crypto.randomUUID();
  await client.query(`INSERT INTO bilibili_evidence(id,tenant_id,agent_id,plugin_instance_id,video_ref,cid,part_ref,source_type,start_ms,end_ms,content_hash,limitations)
                      VALUES ($1,$2,$3,$4,'BV1legacy','1001','p1','subtitle',0,10000,'legacy-hash-1','["旧字幕客户端上传"]'::jsonb)`, [legacyEv, tenant, agent, instance]);
  await client.query(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,provenance_type,evidence_refs,dedupe_key)
                      VALUES ($1,$2,$3,$4,'episodic','旧字幕派生记忆','validated','agent_experience',$5::jsonb,'legacy-mem-1')`, [memory, tenant, agent, user, JSON.stringify([legacyEv])]);

  // 应用 0056，并验证幂等重跑。
  await client.query(fs.readFileSync(path.join(migrationsDir, m0056), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0056]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0056), 'utf8'));

  for (const table of ['growth_activity_reconciliations','growth_activity_events','bilibili_subtitle_tracks','bilibili_evidence_remediations']) {
    assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name=$1`, [table])).rows[0], `0056 后缺少 ${table}`);
  }
  const memCols = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='memory_records'`)).rows.map((r) => r.column_name);
  for (const c of ['embedding_status','embedding_error','embedding_updated_at']) assert.ok(memCols.includes(c), `memory_records 缺少 ${c}`);
  assert.equal((await client.query(`SELECT state FROM growth_activities WHERE id=$1`, [canonical])).rows[0].state, 'active', 'canonical 应保持 active');
  const dupRow = (await client.query(`SELECT state, lifecycle_state, pause_reason, progress->>'supersededBy' AS by FROM growth_activities WHERE id=$1`, [duplicate])).rows[0];
  assert.equal(dupRow.state, 'superseded'); assert.equal(dupRow.lifecycle_state, 'superseded'); assert.equal(dupRow.by, canonical);
  assert.equal((await client.query(`SELECT state, progress->>'n' AS n FROM growth_activities WHERE id=$1`, [history])).rows[0].state, 'paused');
  assert.equal((await client.query(`SELECT count(*)::int n FROM growth_activity_reconciliations WHERE activity_id=$1 AND canonical_activity_id=$2`, [duplicate, canonical])).rows[0].n, 1);
  const evRow = (await client.query(`SELECT verification_state, verification_reason, limitations FROM bilibili_evidence WHERE id=$1`, [legacyEv])).rows[0];
  assert.equal(evRow.verification_state, 'quarantined'); assert.ok(evRow.verification_reason);
  assert.equal((await client.query(`SELECT count(*)::int n FROM bilibili_evidence_remediations WHERE evidence_id=$1 AND new_state='quarantined'`, [legacyEv])).rows[0].n, 1);
  assert.equal((await client.query(`SELECT status FROM memory_records WHERE id=$1`, [memory])).rows[0].status, 'superseded', '引用被隔离证据的记忆应停止生效');
  assert.equal((await client.query(`SELECT content FROM messages WHERE id=$1`, [msg])).rows[0].content, '0055历史消息保留');
  assert.equal((await client.query(`SELECT count(*)::int n FROM interest_profiles WHERE id=$1`, [interest])).rows[0].n, 1);
  // 未终止活动唯一部分索引：绑定插件实例后，重复插入 active 同内容应冲突。
  await client.query(`UPDATE growth_activities SET plugin_instance_id=$1 WHERE id=$2`, [instance, canonical]);
  let dupBlocked = false;
  try {
    await client.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,state,plugin_instance_id,content_key,session_key,lifecycle_state)
                        VALUES ($1,$2,$3,$4,'video_watch','重复活动','selected','{}'::jsonb,'[]'::jsonb,'active',$5,'BV1legacy:1001:p1','default','selected')`,
      [crypto.randomUUID(), tenant, agent, user, instance]);
  } catch (err) { dupBlocked = err?.code === '23505'; }
  assert.ok(dupBlocked, '唯一未终止活动索引应阻断重复 active 行');

  // 回滚：业务数据保留、新增结构删除、旧状态约束恢复。
  await client.query(fs.readFileSync(path.join(__dirname, 'rollback-0056.sql'), 'utf8'));
  assert.ok(!(await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='bilibili_subtitle_tracks'`)).rows[0], '回滚后仍存在 bilibili_subtitle_tracks');
  const gaColsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='growth_activities'`)).rows.map((r) => r.column_name);
  assert.ok(!gaColsAfter.includes('lifecycle_state') && !gaColsAfter.includes('content_key'));
  const evColsAfter = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='bilibili_evidence'`)).rows.map((r) => r.column_name);
  assert.ok(!evColsAfter.includes('verification_state'));
  assert.equal((await client.query(`SELECT state FROM growth_activities WHERE id=$1`, [duplicate])).rows[0].state, 'cancelled');
  assert.equal((await client.query(`SELECT state FROM growth_activities WHERE id=$1`, [history])).rows[0].state, 'paused');
  assert.equal((await client.query(`SELECT content FROM messages WHERE id=$1`, [msg])).rows[0].content, '0055历史消息保留');
  assert.equal((await client.query(`SELECT count(*)::int n FROM schema_migrations WHERE version=$1`, [m0056])).rows[0].n, 0);

  // 回滚后重升级。
  await client.query(fs.readFileSync(path.join(migrationsDir, m0056), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0056]);
  assert.ok((await client.query(`SELECT 1 FROM information_schema.tables WHERE table_name='bilibili_subtitle_tracks'`)).rows[0], '回滚后重升级失败');
  assert.equal((await client.query(`SELECT verification_state FROM bilibili_evidence WHERE id=$1`, [legacyEv])).rows[0].verification_state, 'quarantined');

  return { ok: true, migration: m0056, downgradeScript: 'scripts/rollback-0056.sql', duplicateReconciled: true, legacyEvidenceQuarantined: true, legacyMemorySuperseded: true, legacyDataPreserved: true, reapplyAfterRollback: true };
});
console.log(JSON.stringify(out));