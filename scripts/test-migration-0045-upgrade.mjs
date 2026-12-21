#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级测试：0001–0044（旧库）→ 0045 调用归属/多作用域预算/未知结果对账迁移。
 * 验证旧用量/旧预留/jobs 保留并回填必要字段；新列/表/索引/约束存在；幂等重放；非法负数与重复 attempt 被拒绝。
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
const before = files.filter((f) => f < '0045');
const m0045 = files.find((f) => f.startsWith('0045'));
if (!m0045) throw new Error('找不到 0045 迁移文件');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_upgrade45_${crypto.randomBytes(4).toString('hex')}`;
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
    const agent = crypto.randomUUID();
    const job = crypto.randomUUID();
    const usageUnknown = crypto.randomUUID();
    const usageProvider = crypto.randomUUID();
    const reservation = crypto.randomUUID();
    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-upgrade45')`, [tenant]);
    await client.query(
      `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
      [user, tenant],
    );
    await client.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'旧伙伴')`, [agent, tenant]);
    await client.query(
      `INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status,attempts,max_attempts)
       VALUES ($1,$2,'legacy.job','legacy-45','{}'::jsonb,'pending',0,3)`,
      [job, tenant],
    );
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,agent_id,user_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,usage_estimated,cost,cost_currency,cost_known)
       VALUES ($1,$2,$3,$4,'llm.chat','old-model','conversation',10,5,15,true,NULL,NULL,false)`,
      [usageUnknown, tenant, agent, user],
    );
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,agent_id,user_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,usage_estimated,cost,cost_currency,cost_known)
       VALUES ($1,$2,$3,$4,'llm.chat','old-model','conversation',20,10,30,false,0.123456,'USD',true)`,
      [usageProvider, tenant, agent, user],
    );
    await client.query(
      `INSERT INTO usage_budget_reservations(id,tenant_id,budget_day,capability_key,reserved_usd,status)
       VALUES ($1,$2,CURRENT_DATE,'llm.chat',0.5,'reserved')`,
      [reservation, tenant],
    );

    await client.query(fs.readFileSync(path.join(migrationsDir, m0045), 'utf8'));
    await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [m0045]);
    // 幂等重放
    await client.query(fs.readFileSync(path.join(migrationsDir, m0045), 'utf8'));

    const cols = (await client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='usage_records' AND column_name IN ('call_id','attempt_id','goal_id','media_session_id','source','cache_input_tokens','measurement_source','result_status')`,
    )).rows.map((r) => r.column_name);
    assert(cols.length === 8, `usage_records 新列不完整：${cols.join(',')}`);
    for (const table of ['usage_budget_limits', 'usage_budget_reservation_limits', 'usage_budget_incidents']) {
      const t = (await client.query(`SELECT to_regclass($1) AS name`, [`public.${table}`])).rows[0];
      assert(t?.name === table, `缺少表 ${table}`);
    }
    for (const [table, index] of [
      ['usage_records', 'usage_records_attempt_unique'],
      ['usage_budget_reservations', 'usage_budget_reservations_attempt_unique'],
      ['jobs', 'jobs_correlation_idx'],
    ]) {
      const idx = (await client.query(`SELECT indexname FROM pg_indexes WHERE tablename=$1 AND indexname=$2`, [table, index])).rows;
      assert(idx.length === 1, `缺少索引 ${table}.${index}`);
    }
    const legacyUnknown = (await client.query(
      `SELECT call_id, attempt_id, measurement_source, cost_known FROM usage_records WHERE id=$1`,
      [usageUnknown],
    )).rows[0];
    assert(legacyUnknown.call_id === null && legacyUnknown.attempt_id === null, '旧用量行 call_id/attempt_id 应保持 NULL');
    assert(legacyUnknown.measurement_source === 'estimated' && legacyUnknown.cost_known === false, `旧估算未知用量语义被改：${JSON.stringify(legacyUnknown)}`);
    const legacyProvider = (await client.query(`SELECT measurement_source FROM usage_records WHERE id=$1`, [usageProvider])).rows[0];
    assert(legacyProvider.measurement_source === 'provider', `旧 provider 用量 measurement_source 未回填：${JSON.stringify(legacyProvider)}`);
    const legacyJob = (await client.query(`SELECT correlation_id, root_id FROM jobs WHERE id=$1`, [job])).rows[0];
    assert(legacyJob.correlation_id === job && legacyJob.root_id === job, `旧 job 未回填自身根标识：${JSON.stringify(legacyJob)}`);
    const legacyResv = (await client.query(`SELECT period_start, period_end, timezone FROM usage_budget_reservations WHERE id=$1`, [reservation])).rows[0];
    assert(legacyResv.period_start && legacyResv.period_end && legacyResv.timezone === 'UTC', `旧预留周期未回填：${JSON.stringify(legacyResv)}`);

    // pending_reconcile 状态可写入
    await client.query(`UPDATE usage_budget_reservations SET status='pending_reconcile' WHERE id=$1`, [reservation]);
    // 负限额必须被 CHECK 拒绝
    let negativeRejected = false;
    try {
      await client.query(
        `INSERT INTO usage_budget_limits(id,tenant_id,scope_type,scope_id,period,limit_usd) VALUES ($1,$2,'tenant',$2,'day',-1)`,
        [crypto.randomUUID(), tenant],
      );
    } catch {
      negativeRejected = true;
    }
    assert(negativeRejected, '负数预算限额未被拒绝');
    // 同一 attemptId 不能写入第二笔用量
    const attempt = crypto.randomUUID();
    const call = crypto.randomUUID();
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,call_id,attempt_id)
       VALUES ($1,$2,'llm.chat','m','conversation',1,1,2,$3,$4)`,
      [crypto.randomUUID(), tenant, call, attempt],
    );
    let duplicateRejected = false;
    try {
      await client.query(
        `INSERT INTO usage_records(id,tenant_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,call_id,attempt_id)
         VALUES ($1,$2,'llm.chat','m','conversation',1,1,2,$3,$4)`,
        [crypto.randomUUID(), tenant, crypto.randomUUID(), attempt],
      );
    } catch {
      duplicateRejected = true;
    }
    assert(duplicateRejected, '同一 attemptId 的第二笔用量未被唯一索引拒绝');
    return {
      ok: true,
      migrationsApplied: before.length,
      migration: m0045,
      legacyUsagePreserved: true,
      legacyReservationPreserved: true,
      legacyJobBackfilled: true,
      columnsVerified: cols.length,
      indexesVerified: true,
      constraintsVerified: { negativeLimitRejected: true, duplicateAttemptRejected: true, pendingReconcileAccepted: true },
      idempotentReapply: true,
    };
  });
  console.log(JSON.stringify(result));
}

main().catch((err) => {
  console.error('0045 升级测试失败：', err);
  process.exit(1);
});