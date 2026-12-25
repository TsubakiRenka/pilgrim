#!/usr/bin/env node
/** 真实 PostgreSQL 0062 迁移验证：升级、历史僵尸 running 安全对账、分区唯一索引互斥、幂等重跑、回滚与重升级。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(repoRoot, 'apps/server/migrations');
const rollbackFile = path.join(migrationsDir, 'rollback/0062_m15_5_3_s1_1_reliability_and_rate_guard.rollback.sql');
const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!adminUrl) { console.error('需要 ADMIN_DATABASE_URL 或 DATABASE_URL 指向真实 PostgreSQL'); process.exit(2); }
const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql')).sort();
const m0062 = files.find((f) => f.startsWith('0062'));
assert.ok(m0062, '缺少 0062 迁移');
const before = files.filter((f) => f < m0062);

async function withTempDb(fn) {
  const dbName = `pilgrim_m1553_mig62_${crypto.randomBytes(4).toString('hex')}`;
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
  const tenant = crypto.randomUUID();
  await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m1553-upgrade62')`, [tenant]);

  // 制造历史残留：1) 失租且已过期的 running；2) 失租且已请求取消的 running；3) 历史 succeeded 行（必须保留）。
  const expiredRunningId = crypto.randomUUID();
  const cancelledRunningId = crypto.randomUUID();
  const historyDoneId = crypto.randomUUID();
  await client.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status, locked_by, locked_until, expires_at)
     VALUES ($1,$2,'test.job','part-a','k-exp','running','dead-w1', now() - interval '5 minutes', now() - interval '1 minute')`,
    [expiredRunningId, tenant],
  );
  await client.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status, locked_by, locked_until, cancel_requested_at)
     VALUES ($1,$2,'test.job','part-a','k-can','running','dead-w2', now() - interval '5 minutes', now() - interval '2 minutes')`,
    [cancelledRunningId, tenant],
  );
  await client.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status)
     VALUES ($1,$2,'test.job','part-a','k-done','succeeded')`,
    [historyDoneId, tenant],
  );

  // 执行 0062 + 幂等重跑
  await client.query(fs.readFileSync(path.join(migrationsDir, m0062), 'utf8'));
  await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0062]);
  await client.query(fs.readFileSync(path.join(migrationsDir, m0062), 'utf8'));

  // 校验对账结果且历史行全部保留（未删任何行）
  const rows = (await client.query(`SELECT id, status, terminated_reason FROM jobs WHERE tenant_id=$1`, [tenant])).rows;
  assert.equal(rows.length, 3, '迁移不得删除任何历史 job 行');
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get(expiredRunningId).status, 'expired');
  assert.equal(byId.get(cancelledRunningId).status, 'cancelled');
  assert.equal(byId.get(historyDoneId).status, 'succeeded');

  // 验证部分唯一索引：同分区不可并发双 running；不同分区及 NULL 分区可并发 running。
  await client.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status, lease_token, lease_generation)
     VALUES ($1,$2,'test.job','part-mutex','m-1','running',$3,1)`,
    [crypto.randomUUID(), tenant, crypto.randomUUID()],
  );
  let dupRejected = false;
  try {
    await client.query(
      `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status, lease_token, lease_generation)
       VALUES ($1,$2,'test.job','part-mutex','m-2','running',$3,1)`,
      [crypto.randomUUID(), tenant, crypto.randomUUID()],
    );
  } catch (err) {
    if (err && err.code === '23505') dupRejected = true;
    else throw err;
  }
  assert.equal(dupRejected, true, '同分区并发双 running 必须被唯一索引拒绝');

  // 跨分区与 NULL 分区并行 running 允许
  await client.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, status)
     VALUES ($1,$2,'test.job','part-other','m-other','running'),
            ($3,$2,'test.job',NULL,'m-null-1','running'),
            ($4,$2,'test.job',NULL,'m-null-2','running')`,
    [crypto.randomUUID(), tenant, crypto.randomUUID(), crypto.randomUUID()],
  );

  // 验证回滚与重新升级幂等且不丢历史行
  await client.query(fs.readFileSync(rollbackFile, 'utf8'));
  const colsAfterRollback = (await client.query(`SELECT column_name FROM information_schema.columns WHERE table_name='jobs'`)).rows.map((r) => r.column_name);
  assert.ok(!colsAfterRollback.includes('lease_token'));
  const countAfterRollback = Number((await client.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1`, [tenant])).rows[0].n);
  assert.equal(countAfterRollback, 7, '回滚不得删除 jobs 历史行');
  await client.query(fs.readFileSync(rollbackFile, 'utf8')); // 幂等回滚
  await client.query(fs.readFileSync(path.join(migrationsDir, m0062), 'utf8')); // 重新升级

  return { migration: m0062, dupRejected, preservedJobs: countAfterRollback };
});

console.log(JSON.stringify({ ok: true, ...out }, null, 2));
