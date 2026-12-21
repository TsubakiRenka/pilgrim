#!/usr/bin/env node
/**
 * 真实 PostgreSQL 升级 + 重跑迁移 + 部分回退/恢复演练（M15.2 E / M15.2-27）。
 *
 * 场景：0001–0041 旧库（旧插件路由绑定、无时间目标、旧用量/预留、旧头像、旧对话/记忆/关系/待处理 job）
 *  1. 应用 0042–0047，并幂等重跑 0042–0047；
 *  2. 校验旧数据完整、无新增历史副作用、安全约束保留、未结项可查；
 *  3. 部分回退：只回退 0047（D 角色形象包）与 0046（B3–B6 新增表/列），保留 0042–0045 路由/目标/插件/预算约束；
 *  4. 校验回退后旧数据完整、安全限制保留、未结项仍可查；
 *  5. 重新应用 0046/0047 并再次重跑 0042–0047，校验恢复完整且旧数据仍不变。
 *
 * 用法：DATABASE_URL=postgres://... node scripts/test-migration-0047-partial-rollback.mjs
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
const legacyFiles = files.filter((f) => f < '0042');
const m152Files = files.filter((f) => f >= '0042' && f < '0048');
if (m152Files.length !== 6 || !m152Files.some((f) => f.startsWith('0046')) || !m152Files.some((f) => f.startsWith('0047'))) {
  throw new Error(`M15.2 迁移文件集合异常：${m152Files.join(',')}`);
}
const m0046 = m152Files.find((f) => f.startsWith('0046'));
const m0047 = m152Files.find((f) => f.startsWith('0047'));

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

const manifest = (capabilityKey) => ({
  manifestVersion: 1,
  id: `m152-rollback-${capabilityKey}`,
  name: 'M15.2 回退演练探针',
  version: '1.0.0',
  apiVersion: '1',
  kind: 'input_processor',
  entry: { type: 'process', command: 'node', args: ['index.js'] },
  requires: { capabilities: [{ key: capabilityKey, schemaVersion: '1' }] },
  permissions: { capabilities: [capabilityKey], network: false, storage: 'plugin', maxConcurrentCalls: 2 },
  configSchema: { type: 'object', properties: {} },
});

async function withTempDb(fn) {
  const dbName = `pilgrim_m152_rollback_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  let client = null;
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return await fn(client, dbName);
  } finally {
    if (client) await client.end().catch(() => {});
    try {
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } catch (err) {
      console.error(`清理临时回退演练库 ${dbName} 失败：`, err);
    }
    await admin.end().catch(() => {});
  }
}

async function applySqlFile(client, file) {
  await client.query('BEGIN');
  try {
    await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw new Error(`应用迁移 ${file} 失败：${err.message}`);
  }
}

async function ledgerFiles(client) {
  return (await client.query(`SELECT version FROM schema_migrations ORDER BY version`)).rows.map((r) => r.version);
}

async function expectReject(client, label, sql, params = []) {
  await client.query('BEGIN');
  await client.query('SAVEPOINT sp_expect');
  let rejected = false;
  try {
    await client.query(sql, params);
    await client.query('ROLLBACK TO SAVEPOINT sp_expect');
  } catch {
    rejected = true;
    await client.query('ROLLBACK TO SAVEPOINT sp_expect').catch(() => {});
  }
  await client.query('ROLLBACK');
  assert(rejected, label);
  return true;
}

async function expectDuplicateAttemptRejected(client, tenant) {
  const callId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,call_id,attempt_id)
       VALUES ($1,$2,'llm.chat','m','conversation',1,1,2,$3,$4)`,
      [crypto.randomUUID(), tenant, callId, attemptId],
    );
    await client.query('SAVEPOINT sp_dup');
    let rejected = false;
    try {
      await client.query(
        `INSERT INTO usage_records(id,tenant_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,call_id,attempt_id)
         VALUES ($1,$2,'llm.chat','m','conversation',1,1,2,$3,$4)`,
        [crypto.randomUUID(), tenant, crypto.randomUUID(), attemptId],
      );
      await client.query('ROLLBACK TO SAVEPOINT sp_dup');
    } catch {
      rejected = true;
      await client.query('ROLLBACK TO SAVEPOINT sp_dup').catch(() => {});
    }
    await client.query('ROLLBACK');
    assert(rejected, '同一 attemptId 的第二笔用量未被唯一索引拒绝');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function main() {
  const result = await withTempDb(async (client) => {
    // ---------- 1) 旧库 0001–0041 ----------
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const file of legacyFiles) {
      await applySqlFile(client, file);
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }

    const tenant = crypto.randomUUID();
    const otherTenant = crypto.randomUUID();
    const user = crypto.randomUUID();
    const agent = crypto.randomUUID();
    const conn = crypto.randomUUID();
    const route = crypto.randomUUID();
    const conv = crypto.randomUUID();
    const msg1 = crypto.randomUUID();
    const msg2 = crypto.randomUUID();
    const mem = crypto.randomUUID();
    const rel = crypto.randomUUID();
    const goal = crypto.randomUUID();
    const job = crypto.randomUUID();
    const usageUnknown = crypto.randomUUID();
    const usageProvider = crypto.randomUUID();
    const reservation = crypto.randomUUID();
    const legacyAvatar = 'https://legacy.example/avatar-old.png';
    const fixedTime = '2025-01-02T03:04:05.000Z';

    await client.query(`INSERT INTO tenants(id,name) VALUES ($1,'m152-rollback'),($2,'m152-rollback-other')`, [tenant, otherTenant]);
    await client.query(
      `INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,'owner','x','owner')`,
      [user, tenant],
    );
    await client.query(
      `INSERT INTO agents(id,tenant_id,name,avatar_url,created_at) VALUES ($1,$2,'旧头像伙伴',$3,$4)`,
      [agent, tenant, legacyAvatar, fixedTime],
    );
    await client.query(
      `INSERT INTO conversations(id,tenant_id,agent_id,user_id,title,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'旧对话',$5,$5)`,
      [conv, tenant, agent, user, fixedTime],
    );
    await client.query(
      `INSERT INTO messages(id,tenant_id,conversation_id,role,content,created_at)
       VALUES ($1,$2,$3,'user','旧消息一',$4),($5,$2,$3,'assistant','旧消息二',$6)`,
      [msg1, tenant, conv, fixedTime, msg2, '2025-01-02T03:04:06.000Z'],
    );
    await client.query(
      `INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,status,content,provenance_type,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'preference','active','旧摄影偏好：先说画面情绪','legacy',$5,$5)`,
      [mem, tenant, agent, user, fixedTime],
    );
    await client.query(
      `INSERT INTO relationship_states(id,tenant_id,agent_id,user_id,status,version,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'active',3,$5,$5)`,
      [rel, tenant, agent, user, fixedTime],
    );
    // 无时间目标：没有 due_at / next_plan_at，升级不得凭空写入时间或创建规划 job。
    await client.query(
      `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,priority,due_at,next_plan_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'user_request','active','旧版无时间目标',50,NULL,NULL,$5,$5)`,
      [goal, tenant, agent, user, fixedTime],
    );
    await client.query(
      `INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status,attempts,max_attempts,created_at)
       VALUES ($1,$2,'legacy.rollback.job','legacy-rollback-pending','{}'::jsonb,'pending',0,3,$3)`,
      [job, tenant, fixedTime],
    );
    // 旧账：一条旧未知价格用量 + 一条旧供应商回传用量 + 一条未结项预留。
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,agent_id,user_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,usage_estimated,cost,cost_currency,cost_known,created_at)
       VALUES ($1,$2,$3,$4,'llm.chat','old-model','conversation',10,5,15,true,NULL,NULL,false,$5)`,
      [usageUnknown, tenant, agent, user, fixedTime],
    );
    await client.query(
      `INSERT INTO usage_records(id,tenant_id,agent_id,user_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,usage_estimated,cost,cost_currency,cost_known,created_at)
       VALUES ($1,$2,$3,$4,'llm.chat','old-model','conversation',20,10,30,false,0.123456,'USD',true,$5)`,
      [usageProvider, tenant, agent, user, fixedTime],
    );
    await client.query(
      `INSERT INTO usage_budget_reservations(id,tenant_id,budget_day,capability_key,reserved_usd,status,created_at)
       VALUES ($1,$2,CURRENT_DATE,'llm.chat',0.5,'reserved',$3)`,
      [reservation, tenant, fixedTime],
    );
    await client.query(
      `INSERT INTO connections(id,tenant_id,connection_key,display_name,adapter,declared_capabilities,config)
       VALUES ($1,$2,'m152-rollback-fake','回退演练 Fake','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
      [conn, tenant],
    );
    await client.query(
      `INSERT INTO capability_routes(id,tenant_id,route_name,capability_key,primary_connection_id,primary_model,is_default,enabled)
       VALUES ($1,$2,'回退演练默认','llm.chat',$3,'fake-llm',true,true)`,
      [route, tenant, conn],
    );

    // 旧插件绑定：一个明确 fixed，一个第三方缺绑定行（升级补 pending_confirmation），一个第一方缺绑定行（升级补 default）。
    const fixedInstall = crypto.randomUUID();
    const fixedInst = crypto.randomUUID();
    const pendingInstall = crypto.randomUUID();
    const pendingInst = crypto.randomUUID();
    const firstInstall = crypto.randomUUID();
    const firstInst = crypto.randomUUID();
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,created_at)
       VALUES ($1,$2,'m152-legacy-fixed','1.0.0',$3::jsonb,'upload','third_party',$4)`,
      [fixedInstall, tenant, JSON.stringify(manifest('llm.chat')), fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,'legacy-fixed','旧明确绑定',true,$4,$4)`,
      [fixedInst, tenant, fixedInstall, fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,created_at)
       VALUES ($1,$2,$3,'llm.chat',$4,$5)`,
      [crypto.randomUUID(), tenant, fixedInst, route, fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,created_at)
       VALUES ($1,$2,'m152-legacy-pending','1.0.0',$3::jsonb,'upload','third_party',$4)`,
      [pendingInstall, tenant, JSON.stringify(manifest('llm.chat')), fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,'legacy-pending','旧第三方空绑定',false,$4,$4)`,
      [pendingInst, tenant, pendingInstall, fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level,created_at)
       VALUES ($1,$2,'m152-legacy-first','1.0.0',$3::jsonb,'builtin','first_party',$4)`,
      [firstInstall, tenant, JSON.stringify(manifest('audio.transcribe')), fixedTime],
    );
    await client.query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled,created_at,updated_at)
       VALUES ($1,$2,$3,'legacy-first','旧第一方空绑定',false,$4,$4)`,
      [firstInst, tenant, firstInstall, fixedTime],
    );

    const snapshotOldData = async () => ({
      agent: (await client.query(
        `SELECT id, tenant_id, name, avatar_url, created_at, archived_at FROM agents WHERE id=$1`,
        [agent],
      )).rows[0],
      conversation: (await client.query(
        `SELECT id, tenant_id, agent_id, user_id, title, created_at, updated_at, deleted_at FROM conversations WHERE id=$1`,
        [conv],
      )).rows[0],
      messages: (await client.query(
        `SELECT id, role, content, created_at, deleted_at FROM messages WHERE tenant_id=$1 ORDER BY id`,
        [tenant],
      )).rows,
      memory: (await client.query(
        `SELECT id, memory_type, status, content, provenance_type, version, created_at, updated_at FROM memory_records WHERE id=$1`,
        [mem],
      )).rows[0],
      relationship: (await client.query(
        `SELECT id, status, version, created_at, updated_at FROM relationship_states WHERE id=$1`,
        [rel],
      )).rows[0],
      goal: (await client.query(
        `SELECT id, origin, state, title, description, priority, due_at, next_plan_at, created_at, updated_at, deleted_at
         FROM goals WHERE id=$1`,
        [goal],
      )).rows[0],
      job: (await client.query(
        `SELECT id, job_type, idempotency_key, status, attempts, max_attempts, created_at FROM jobs WHERE id=$1`,
        [job],
      )).rows[0],
      usage: (await client.query(
        `SELECT id, capability_key, model, task_type, input_tokens, output_tokens, total_tokens,
                usage_estimated, cost, cost_currency, cost_known, created_at
         FROM usage_records WHERE tenant_id=$1 ORDER BY id`,
        [tenant],
      )).rows,
      reservation: (await client.query(
        `SELECT id, budget_day, capability_key, reserved_usd, final_cost, created_at
         FROM usage_budget_reservations WHERE tenant_id=$1 ORDER BY id`,
        [tenant],
      )).rows,
      pluginInstances: (await client.query(
        `SELECT id, installation_id, instance_key, display_name, enabled, config, created_at, updated_at
         FROM plugin_instances WHERE tenant_id=$1 ORDER BY id`,
        [tenant],
      )).rows,
      explicitPluginBinding: (await client.query(
        `SELECT id, plugin_instance_id, capability_key, route_id, created_at
         FROM plugin_route_bindings WHERE tenant_id=$1 AND route_id IS NOT NULL ORDER BY id`,
        [tenant],
      )).rows,
    });

    const legacyBaseline = {
      tenant, user, agent, conv, msg1, msg2, mem, rel, goal, job,
      usageUnknown, usageProvider, reservation, fixedInst, pendingInst, firstInst,
      legacyAvatar, fixedTime,
    };
    const baseline = await snapshotOldData();
    assert(baseline.agent?.avatar_url === legacyAvatar, '旧头像夹具未写入');
    assert(baseline.goal?.due_at === null && baseline.goal?.next_plan_at === null, '旧无时间目标夹具时间应为空');
    assert(baseline.pluginInstances.length === 3, '旧插件实例夹具数量异常');

    // ---------- 2) 升级 0042–0047 ----------
    for (const file of m152Files) {
      await applySqlFile(client, file);
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }

    const ledgerAfterUpgrade = await ledgerFiles(client);
    assert(
      ledgerAfterUpgrade.length === legacyFiles.length + m152Files.length &&
        m152Files.every((f) => ledgerAfterUpgrade.includes(f)),
      `升级后 schema_migrations 记录不完整：${ledgerAfterUpgrade.length}`,
    );

    // 重跑迁移（幂等重放）：不重新插入台账，逐文件再次执行 0042–0047。
    for (const file of m152Files) {
      await applySqlFile(client, file);
    }
    const ledgerAfterRerun = await ledgerFiles(client);
    assert(
      JSON.stringify(ledgerAfterRerun) === JSON.stringify(ledgerAfterUpgrade),
      `重跑迁移后台账发生变化：${JSON.stringify(ledgerAfterRerun)}`,
    );

    // 升级后旧数据完整、无新增历史副作用。
    assert(JSON.stringify(await snapshotOldData()) === JSON.stringify(baseline), '升级后旧数据快照发生变化');
    const goalAfterUpgrade = (await client.query(
      `SELECT planning_mode, plan_version, plan_attempt, first_plan_at, last_plan_at, last_plan_status, due_at, next_plan_at
       FROM goals WHERE id=$1`,
      [goal],
    )).rows[0];
    assert(
      goalAfterUpgrade.planning_mode === 'legacy' &&
        Number(goalAfterUpgrade.plan_version) === 1 &&
        Number(goalAfterUpgrade.plan_attempt) === 0 &&
        goalAfterUpgrade.first_plan_at === null &&
        goalAfterUpgrade.last_plan_at === null &&
        goalAfterUpgrade.last_plan_status === null &&
        goalAfterUpgrade.due_at === null &&
        goalAfterUpgrade.next_plan_at === null,
      `旧无时间目标升级状态异常：${JSON.stringify(goalAfterUpgrade)}`,
    );
    assert(
      Number((await client.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1`, [tenant])).rows[0].n) === 1,
      '升级为旧目标/旧会话凭空创建了 job',
    );
    assert(
      Number((await client.query(`SELECT count(*)::int AS n FROM character_packs WHERE tenant_id=$1`, [tenant])).rows[0].n) === 0 &&
        Number((await client.query(`SELECT count(*)::int AS n FROM agent_appearance_bindings WHERE tenant_id=$1`, [tenant])).rows[0].n) === 0,
      '升级不应自动导入形象包或绑定外观',
    );

    const bindingsAfterUpgrade = (await client.query(
      `SELECT plugin_instance_id, capability_key, mode, route_id
       FROM plugin_route_bindings WHERE tenant_id=$1`,
      [tenant],
    )).rows;
    const fixedRow = bindingsAfterUpgrade.find((r) => r.plugin_instance_id === fixedInst);
    const pendingRow = bindingsAfterUpgrade.find((r) => r.plugin_instance_id === pendingInst);
    const firstRow = bindingsAfterUpgrade.find((r) => r.plugin_instance_id === firstInst);
    assert(
      fixedRow?.mode === 'fixed' && fixedRow?.route_id === route,
      `旧明确绑定未保持 fixed：${JSON.stringify(fixedRow)}`,
    );
    assert(
      pendingRow?.mode === 'pending_confirmation' && pendingRow?.route_id === null,
      `旧第三方空绑定未补 pending_confirmation：${JSON.stringify(pendingRow)}`,
    );
    assert(
      firstRow?.mode === 'default' && firstRow?.route_id === null,
      `旧第一方空绑定未补 default：${JSON.stringify(firstRow)}`,
    );

    const usageAfterUpgrade = (await client.query(
      `SELECT id, call_id, attempt_id, measurement_source, result_status, cost, cost_known
       FROM usage_records WHERE tenant_id=$1 ORDER BY id`,
      [tenant],
    )).rows;
    const unknownRow = usageAfterUpgrade.find((r) => r.id === usageUnknown);
    const providerRow = usageAfterUpgrade.find((r) => r.id === usageProvider);
    assert(
      unknownRow?.call_id === null && unknownRow?.attempt_id === null &&
        unknownRow?.measurement_source === 'estimated' && unknownRow?.result_status === 'succeeded' &&
        unknownRow?.cost_known === false && unknownRow?.cost === null,
      `旧未知价格用量语义被改：${JSON.stringify(unknownRow)}`,
    );
    assert(
      providerRow?.call_id === null && providerRow?.attempt_id === null &&
        providerRow?.measurement_source === 'provider' && providerRow?.cost_known === true &&
        Number(providerRow?.cost) === 0.123456,
      `旧 provider 用量语义被改：${JSON.stringify(providerRow)}`,
    );
    const reservationAfterUpgrade = (await client.query(
      `SELECT status, period_start, period_end, timezone, pricing_known, currency
       FROM usage_budget_reservations WHERE id=$1`,
      [reservation],
    )).rows[0];
    assert(
      reservationAfterUpgrade.status === 'reserved' &&
        reservationAfterUpgrade.period_start !== null &&
        reservationAfterUpgrade.period_end !== null &&
        reservationAfterUpgrade.timezone === 'UTC',
      `旧预算预留升级状态异常：${JSON.stringify(reservationAfterUpgrade)}`,
    );
    // 将旧预留置为待对账，模拟“未结项费用”恢复后可查。
    await client.query(`UPDATE usage_budget_reservations SET status='pending_reconcile' WHERE id=$1`, [reservation]);

    const verifySafetyConstraints = async (stage) => {
      const invalidPlanningModeRejected = await expectReject(
        client,
        `${stage}：0043 planning_mode CHECK 未拒绝非法值`,
        `UPDATE goals SET planning_mode='bogus' WHERE id=$1`,
        [goal],
      );
      const fixedNullRejected = await expectReject(
        client,
        `${stage}：0042 约束未拒绝 fixed + route_id NULL`,
        `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode)
         VALUES ($1,$2,$3,$4,NULL,'fixed')`,
        [crypto.randomUUID(), tenant, fixedInst, `probe.fixed.${crypto.randomBytes(3).toString('hex')}`],
      );
      const denyWithRouteRejected = await expectReject(
        client,
        `${stage}：0042 约束未拒绝 deny + route_id 非空`,
        `INSERT INTO plugin_route_bindings(id,tenant_id,plugin_instance_id,capability_key,route_id,mode)
         VALUES ($1,$2,$3,$4,$5,'deny')`,
        [crypto.randomUUID(), tenant, fixedInst, `probe.deny.${crypto.randomBytes(3).toString('hex')}`, route],
      );
      const invalidGoalStateCheck = await expectReject(
        client,
        `${stage}：旧库 goals 约束异常`,
        `UPDATE goals SET origin='not-an-origin' WHERE id=$1`,
        [goal],
      );
      const negativeBudgetLimitRejected = await expectReject(
        client,
        `${stage}：0045 负数预算限额未被拒绝`,
        `INSERT INTO usage_budget_limits(id,tenant_id,scope_type,scope_id,period,limit_usd)
         VALUES ($1,$2,'tenant',$2,'day',-1)`,
        [crypto.randomUUID(), tenant],
      );
      const negativeQuotaRejected = await expectReject(
        client,
        `${stage}：0044 负数插件每日额度未被拒绝`,
        `INSERT INTO plugin_instance_quotas(instance_id,tenant_id,max_calls_per_day)
         VALUES ($1,$2,-1)`,
        [fixedInst, tenant],
      );
      const duplicateAttemptRejected = await expectDuplicateAttemptRejected(client, tenant);
      return {
        invalidPlanningModeRejected,
        fixedNullRejected,
        denyWithRouteRejected,
        invalidGoalStateCheck,
        negativeBudgetLimitRejected,
        negativeQuotaRejected,
        duplicateAttemptRejected,
      };
    };

    const queryUnfinished = async () => {
      const pendingGoalWithoutTime = Number((await client.query(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND state='active' AND due_at IS NULL AND next_plan_at IS NULL`,
        [tenant],
      )).rows[0].n);
      const pendingConfirmationBindings = Number((await client.query(
        `SELECT count(*)::int AS n FROM plugin_route_bindings
         WHERE tenant_id=$1 AND mode='pending_confirmation'`,
        [tenant],
      )).rows[0].n);
      const unresolvedReservations = Number((await client.query(
        `SELECT count(*)::int AS n FROM usage_budget_reservations
         WHERE tenant_id=$1 AND status IN ('reserved','pending_reconcile')`,
        [tenant],
      )).rows[0].n);
      const pendingJobs = Number((await client.query(
        `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND status='pending'`,
        [tenant],
      )).rows[0].n);
      const unknownOldUsage = Number((await client.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND cost_known=false`,
        [tenant],
      )).rows[0].n);
      return { pendingGoalWithoutTime, pendingConfirmationBindings, unresolvedReservations, pendingJobs, unknownOldUsage };
    };

    const upgraded = {
      ledger: ledgerAfterUpgrade.length,
      goal: goalAfterUpgrade,
      bindings: { fixed: fixedRow.mode, pendingThirdParty: pendingRow.mode, missingFirstParty: firstRow.mode },
      usage: { unknown: unknownRow.measurement_source, provider: providerRow.measurement_source },
      reservation: { status: reservationAfterUpgrade.status, periodBackfilled: true },
      safety: await verifySafetyConstraints('升级后'),
      unfinished: await queryUnfinished(),
      idempotentReapply: true,
      oldDataUnchanged: true,
      noHistorySideEffects: true,
    };
    assert(
      upgraded.unfinished.pendingGoalWithoutTime === 1 &&
        upgraded.unfinished.pendingConfirmationBindings === 1 &&
        upgraded.unfinished.unresolvedReservations === 1 &&
        upgraded.unfinished.pendingJobs === 1 &&
        upgraded.unfinished.unknownOldUsage === 1,
      `升级后未结项查询异常：${JSON.stringify(upgraded.unfinished)}`,
    );

    // ---------- 3) 部分回退：仅回退 0047（D 形象包）与 0046（B3–B6 新增表/列），保留 0042–0045 ----------
    await client.query('BEGIN');
    try {
      await client.query(`DROP TABLE IF EXISTS user_character_display_prefs, agent_appearance_bindings, character_pack_assets, character_packs CASCADE`);
      await client.query(`DROP INDEX IF EXISTS agents_tenant_id_id_unique`);
      await client.query(`DELETE FROM schema_migrations WHERE version LIKE '0047%'`);

      await client.query(`DROP TABLE IF EXISTS context_reuse_cache, memory_extraction_runs, memory_extraction_progress CASCADE`);
      await client.query(`DROP INDEX IF EXISTS media_session_tts_requests_text_hash_idx`);
      await client.query(`ALTER TABLE media_session_tts_requests DROP COLUMN IF EXISTS text_hash`);
      await client.query(
        `ALTER TABLE media_session_chunks
           DROP COLUMN IF EXISTS perception_fingerprint,
           DROP COLUMN IF EXISTS perception_reason`,
      );
      await client.query(
        `ALTER TABLE media_sessions
           DROP COLUMN IF EXISTS last_processed_frame_fingerprint,
           DROP COLUMN IF EXISTS last_processed_frame_at,
           DROP COLUMN IF EXISTS last_processed_audio_fingerprint,
           DROP COLUMN IF EXISTS last_processed_audio_at`,
      );
      await client.query(`DELETE FROM schema_migrations WHERE version LIKE '0046%'`);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(`部分回退失败：${err.message}`);
    }

    const ledgerAfterPartialRollback = await ledgerFiles(client);
    assert(
      !ledgerAfterPartialRollback.some((f) => f.startsWith('0046') || f.startsWith('0047')) &&
        ledgerAfterPartialRollback.some((f) => f.startsWith('0042')) &&
        ledgerAfterPartialRollback.some((f) => f.startsWith('0043')) &&
        ledgerAfterPartialRollback.some((f) => f.startsWith('0044')) &&
        ledgerAfterPartialRollback.some((f) => f.startsWith('0045')),
      `部分回退台账异常：${JSON.stringify(ledgerAfterPartialRollback.slice(-8))}`,
    );
    const rolledBackTables = await client.query(
      `SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema='public' AND table_name IN (
         'character_packs','character_pack_assets','agent_appearance_bindings','user_character_display_prefs',
         'memory_extraction_progress','memory_extraction_runs','context_reuse_cache'
       )`,
    );
    assert(Number(rolledBackTables.rows[0].n) === 0, `部分回退后 0046/0047 新表仍存在：${rolledBackTables.rows[0].n}`);
    const droppedCols = await client.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_schema='public' AND (
         (table_name='media_session_chunks' AND column_name IN ('perception_fingerprint','perception_reason')) OR
         (table_name='media_sessions' AND column_name IN ('last_processed_frame_fingerprint','last_processed_frame_at','last_processed_audio_fingerprint','last_processed_audio_at')) OR
         (table_name='media_session_tts_requests' AND column_name='text_hash') OR
         (table_name IN ('goals') AND column_name IN ('planning_mode'))
       )`,
    );
    // goals.planning_mode 属于 0043，必须保留；仅 0046 新增列应消失。
    assert(Number(droppedCols.rows[0].n) === 1, `部分回退后 0046 新增列未清理干净或 0043 列被误删：${droppedCols.rows[0].n}`);
    assert(
      JSON.stringify(await snapshotOldData()) === JSON.stringify(baseline),
      '部分回退后旧数据快照发生变化',
    );
    const goalAfterRollback = (await client.query(
      `SELECT planning_mode, plan_version, plan_attempt, due_at, next_plan_at FROM goals WHERE id=$1`,
      [goal],
    )).rows[0];
    assert(
      goalAfterRollback.planning_mode === 'legacy' &&
        Number(goalAfterRollback.plan_version) === 1 &&
        Number(goalAfterRollback.plan_attempt) === 0 &&
        goalAfterRollback.due_at === null &&
        goalAfterRollback.next_plan_at === null,
      `部分回退后旧目标异常：${JSON.stringify(goalAfterRollback)}`,
    );
    const safetyAfterRollback = await verifySafetyConstraints('部分回退后');
    const unfinishedAfterRollback = await queryUnfinished();
    assert(
      unfinishedAfterRollback.pendingGoalWithoutTime === 1 &&
        unfinishedAfterRollback.pendingConfirmationBindings === 1 &&
        unfinishedAfterRollback.unresolvedReservations === 1 &&
        unfinishedAfterRollback.pendingJobs === 1 &&
        unfinishedAfterRollback.unknownOldUsage === 1,
      `部分回退后未结项查询异常：${JSON.stringify(unfinishedAfterRollback)}`,
    );

    // ---------- 4) 恢复：重新应用 0046/0047 并重跑 0042–0047 ----------
    for (const file of [m0046, m0047]) {
      await applySqlFile(client, file);
      await client.query(`INSERT INTO schema_migrations(version) VALUES ($1)`, [file]);
    }
    for (const file of m152Files) {
      await applySqlFile(client, file);
    }
    const ledgerAfterRecovery = await ledgerFiles(client);
    assert(
      JSON.stringify(ledgerAfterRecovery) === JSON.stringify(ledgerAfterUpgrade),
      `恢复后 schema_migrations 与升级后不一致：${JSON.stringify(ledgerAfterRecovery)}`,
    );
    const tablesAfterRecovery = (await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema='public' AND table_name IN (
         'character_packs','character_pack_assets','agent_appearance_bindings','user_character_display_prefs',
         'memory_extraction_progress','memory_extraction_runs','context_reuse_cache'
       ) ORDER BY table_name`,
    )).rows.map((r) => r.table_name);
    assert(tablesAfterRecovery.length === 7, `恢复后新表不完整：${JSON.stringify(tablesAfterRecovery)}`);
    assert(
      JSON.stringify(await snapshotOldData()) === JSON.stringify(baseline),
      '恢复后旧数据快照发生变化',
    );
    assert(
      Number((await client.query(`SELECT count(*)::int AS n FROM character_packs WHERE tenant_id=$1`, [tenant])).rows[0].n) === 0 &&
        Number((await client.query(`SELECT count(*)::int AS n FROM agent_appearance_bindings WHERE tenant_id=$1`, [tenant])).rows[0].n) === 0,
      '恢复迁移不应自动导入形象包或绑定外观',
    );
    const safetyAfterRecovery = await verifySafetyConstraints('恢复后');
    const unfinishedAfterRecovery = await queryUnfinished();
    assert(
      unfinishedAfterRecovery.pendingGoalWithoutTime === 1 &&
        unfinishedAfterRecovery.pendingConfirmationBindings === 1 &&
        unfinishedAfterRecovery.unresolvedReservations === 1 &&
        unfinishedAfterRecovery.pendingJobs === 1 &&
        unfinishedAfterRecovery.unknownOldUsage === 1,
      `恢复后未结项查询异常：${JSON.stringify(unfinishedAfterRecovery)}`,
    );
    const agentAfterRecovery = (await client.query(
      `SELECT avatar_url FROM agents WHERE id=$1`,
      [agent],
    )).rows[0];
    assert(agentAfterRecovery?.avatar_url === legacyAvatar, `恢复后旧头像被改写：${JSON.stringify(agentAfterRecovery)}`);

    return {
      ok: true,
      legacyBaseline: {
        migrations: legacyFiles.length,
        oldBindings: 1,
        oldAvatarPreserved: true,
        goalWithoutTimePreserved: true,
        oldUsageRows: 2,
        oldPendingJob: true,
      },
      upgraded,
      partialRollback: {
        rolledBackMigrations: [m0047, m0046],
        keptMigrations: ['0042', '0043', '0044', '0045'],
        oldDataUnchanged: true,
        safetyConstraintsRetained: safetyAfterRollback,
        unfinishedQueryable: unfinishedAfterRollback,
      },
      recovery: {
        reappliedMigrations: [m0046, m0047],
        tablesRestored: tablesAfterRecovery.length,
        oldDataUnchanged: true,
        noHistorySideEffects: true,
        safetyConstraintsRetained: safetyAfterRecovery,
        unfinishedQueryable: unfinishedAfterRecovery,
      },
    };
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error('0047 部分回退恢复演练失败：', err);
  process.exit(1);
});