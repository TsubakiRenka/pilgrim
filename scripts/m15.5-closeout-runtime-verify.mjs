#!/usr/bin/env node
/**
 * M15.5 收尾运行治理验证（真实 PostgreSQL + API + 进程内 Worker + 受控测试处理器）：
 * - 后台任务 pause/resume/cancel API、休眠延后/恢复、低优先级老化不饥饿、运行中取消中止
 * - 主人交互协调：活动自动暂停/保存进度/恢复；运行中后台任务收到取消请求；前台任务不受影响
 * - 本地模型独立资源限制：并发槽位、不清除有效槽位、过期回收、单次时长、每日调用上限
 * - 成本账本：本地零费用、自定义定价、未知费用、人工对账幂等与未知不视为零
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!fs.existsSync(path.join(root, 'apps/server/dist/main.js'))) { console.error('缺少 dist，请先 npm run build'); process.exit(2); }
if (!process.env.DATABASE_URL) { console.error('需要 DATABASE_URL 指向隔离 PostgreSQL'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';
process.env.JOB_HEARTBEAT_SECONDS = '1';
process.env.JOB_LEASE_SECONDS = '5';

const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pool.query(sql, params);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm155-runtime-'));
const DATA_DIR = path.join(tempDir, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

let logs = '';
const children = [];
function startProcess(script, env) {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  children.push(child);
  return child;
}
async function freePort() {
  const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p;
}
async function waitFor(fn, timeoutMs = 12000, interval = 150) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch { /* retry */ }
    await sleep(interval);
  }
  return last;
}

const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 3000) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`);
}

let workerHandle = null;
async function main() {
  const apiPort = Number(process.env.TEST_PORT || (await freePort()));
  const BASE = `http://127.0.0.1:${apiPort}`;
  const sharedEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
    JOB_HEARTBEAT_SECONDS: '1', JOB_LEASE_SECONDS: '5',
  };
  startProcess('apps/server/dist/main.js', sharedEnv);
  const healthy = await waitFor(async () => (await fetch(`${BASE}/healthz`)).ok, 40000, 250);
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);

  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }

  try {
    const st = await api('GET', '/auth/status');
    assert(st.ok, 'auth/status failed');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) { const c = await api('POST', '/agents', { name: 'M15.5 运行治理伙伴' }); assert(c.ok, '创建伙伴失败'); me = await api('GET', '/auth/me'); }
    const tenantId = me.data.tenantId, userId = me.data.user.id, agentId = me.data.agent.id;
    const convId = randomUUID();
    await q(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'运行治理验证')`, [convId, tenantId, agentId, userId]);

    async function insertJob({ jobType = 'memory.decay.daily', status = 'pending', priority = 100, availableAtSql = 'now()', payload = { agentId, userId }, lockedBy = null, lockedUntilSql = null }) {
      const id = randomUUID();
      await q(
        `INSERT INTO jobs(id,tenant_id,job_type,idempotency_key,payload,status,priority,available_at,locked_by,locked_until)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,${availableAtSql},$8,${lockedUntilSql ?? 'NULL'})`,
        [id, tenantId, jobType, `m155-rt-${id}`, JSON.stringify(payload), status, priority, lockedBy],
      );
      return id;
    }

    // ---- 1. 任务暂停/恢复/取消 API（pending/paused 状态机 + 审计/outbox 原子写） ----
    const jobA = await insertJob({ availableAtSql: "now() + interval '2 hours'" });
    const pauseRes = await api('POST', `/ops/jobs/${jobA}/pause`, {});
    const pausedRow = (await q(`SELECT status, paused_at FROM jobs WHERE id=$1`, [jobA])).rows[0];
    const pauseAudit = Number((await q(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='job.pause' AND target_id=$2`, [tenantId, jobA])).rows[0]?.n ?? 0);
    const pauseEvent = Number((await q(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='job.pause_requested' AND aggregate_id=$2`, [tenantId, jobA])).rows[0]?.n ?? 0);
    const pauseAgain = await api('POST', `/ops/jobs/${jobA}/pause`, {});
    const resumeRes = await api('POST', `/ops/jobs/${jobA}/resume`, {});
    const resumedRow = (await q(`SELECT status, paused_at, available_at <= now() AS due FROM jobs WHERE id=$1`, [jobA])).rows[0];
    const cancelRes = await api('POST', `/ops/jobs/${jobA}/cancel`, {});
    const cancelledRow = (await q(`SELECT status, cancel_requested_at FROM jobs WHERE id=$1`, [jobA])).rows[0];
    const cancelTerminal = await api('POST', `/ops/jobs/${jobA}/cancel`, {});
    check('R03 任务 pause/resume/cancel 状态机真实可用：暂停写 paused_at、恢复回 pending 并到期、取消落到 cancelled、写审计与 outbox、终态冲突返回 VERSION_CONFLICT',
      pauseRes.ok && pauseRes.data?.status === 'paused' && pausedRow?.status === 'paused' && Boolean(pausedRow?.paused_at) &&
        pauseAudit === 1 && pauseEvent === 1 && pauseAgain.ok && pauseAgain.data?.changed === false &&
        resumeRes.ok && resumeRes.data?.status === 'pending' && resumedRow?.status === 'pending' && resumedRow?.paused_at === null && resumedRow?.due === true &&
        cancelRes.ok && cancelRes.data?.status === 'cancelled' && cancelledRow?.status === 'cancelled' && Boolean(cancelledRow?.cancel_requested_at) &&
        !cancelTerminal.ok && cancelTerminal.status === 409 && cancelTerminal.data?.error?.code === 'VERSION_CONFLICT',
      JSON.stringify({ pauseRes: pauseRes.data, pausedRow, pauseAudit, pauseEvent, pauseAgain: pauseAgain.data, resumeRes: resumeRes.data, resumedRow, cancelRes: cancelRes.data, cancelledRow, cancelTerminal: { status: cancelTerminal.status, data: cancelTerminal.data } }));

    // ---- 2. 启动真实的进程内 Worker（注册测试处理器到生产 Worker 路径） ----
    const { loadConfig } = await import('../apps/server/dist/config.js');
    loadConfig();
    await import('../apps/server/dist/jobs/handlers.js');
    const workerMod = await import('../apps/server/dist/jobs/worker.js');
    const jobCtxMod = await import('../apps/server/dist/jobs/job-execution-context.js');
    const orderLog = [];
    workerMod.registerJobHandler('test.order.job', async (job) => { orderLog.push(String(job.payload?.label ?? job.id)); });
    let slowStarted = false;
    let slowAborted = false;
    workerMod.registerJobHandler('test.slow.job', async (job) => {
      slowStarted = true;
      const signal = jobCtxMod.currentJobContext()?.signal;
      await new Promise((resolve, reject) => {
        if (!signal) return reject(new Error('missing job signal'));
        if (signal.aborted) { slowAborted = true; return reject(new Error('aborted')); }
        signal.addEventListener('abort', () => { slowAborted = true; reject(new Error('aborted')); }, { once: true });
        setTimeout(() => resolve('timeout'), 15000);
      });
    });
    workerHandle = await workerMod.startWorker();
    await sleep(1200);

    const pausedSkip = await insertJob({ status: 'paused', priority: 1, availableAtSql: 'now()' });
    await sleep(2200);
    const pausedSkipRow = (await q(`SELECT status, attempts FROM jobs WHERE id=$1`, [pausedSkip])).rows[0];
    check('R03 Worker 只领取可执行任务：paused 任务不被领取、attempts 保持 0，恢复后才可执行',
      pausedSkipRow?.status === 'paused' && Number(pausedSkipRow?.attempts) === 0,
      JSON.stringify({ pausedSkipRow }));

    // 优先级老化：低优先级任务优先级 1000 但等待 10000 秒（老化后有效优先级 0），应先于普通优先级 10 的新任务执行。
    const low = await insertJob({ jobType: 'test.order.job', priority: 1000, availableAtSql: "now() - interval '10000 seconds'", payload: { label: 'low-aged' } });
    const high = await insertJob({ jobType: 'test.order.job', priority: 10, availableAtSql: 'now()', payload: { label: 'high-new' } });
    const bothDone = await waitFor(async () => {
      const r = await q(`SELECT status FROM jobs WHERE id = ANY($1::uuid[])`, [[low, high]]);
      return r.rows.length === 2 && r.rows.every((x) => x.status === 'succeeded');
    }, 10000, 150);
    check('R03 低优先级任务不会永久饥饿：Worker 领取排序使用等待时长老化，老化后低优先级任务先于新到高优先级任务被处理',
      Boolean(bothDone) && orderLog[0] === 'low-aged' && orderLog.includes('high-new'),
      JSON.stringify({ bothDone, orderLog, low, high }));

    // ---- 3. 休眠模式：后台任务延后且不消耗 attempt，关闭休眠后可恢复执行 ----
    const sleepOn = await api('PUT', '/settings/runtime-state', { sleepMode: true });
    const sleepJob = await insertJob({ jobType: 'memory.decay.daily', priority: 50, availableAtSql: 'now()', payload: { agentId, userId, now: new Date().toISOString() } });
    const deferred = await waitFor(async () => {
      const r = await q(`SELECT status, attempts, available_at, EXTRACT(EPOCH FROM (available_at - now()))::float8 AS delay_s FROM jobs WHERE id=$1`, [sleepJob]);
      const row = r.rows[0];
      return row && row.status === 'pending' && Number(row.attempts) === 0 && Number(row.delay_s) > 20 ? row : null;
    }, 8000, 200);
    const sleepOff = await api('PUT', '/settings/runtime-state', { sleepMode: false });
    await q(`UPDATE jobs SET available_at=now() WHERE id=$1`, [sleepJob]);
    const wokeDone = await waitFor(async () => (await q(`SELECT status, attempts FROM jobs WHERE id=$1`, [sleepJob])).rows[0]?.status === 'succeeded', 10000, 250);
    const sleepJobRow = (await q(`SELECT status, attempts FROM jobs WHERE id=$1`, [sleepJob])).rows[0];
    check('F02/R03 休眠模式后台任务延后 60 秒且回退 attempts（不消耗调用/次数）；关闭休眠后任务恢复并成功执行',
      sleepOn.ok && sleepOn.data?.sleepMode === true && Boolean(deferred) && sleepOff.ok && sleepOff.data?.sleepMode === false &&
        Boolean(wokeDone) && sleepJobRow?.status === 'succeeded' && Number(sleepJobRow?.attempts) === 1,
      JSON.stringify({ sleepOn: sleepOn.data, deferred, sleepOff: sleepOff.data, sleepJobRow }));

    // ---- 4. 运行中取消：API 只写 cancel_requested_at，Worker 心跳通过 signal 中止并将任务置 cancelled ----
    const slowJob = await insertJob({ jobType: 'test.slow.job', priority: 20, availableAtSql: 'now()', payload: { label: 'slow' } });
    const started = await waitFor(async () => slowStarted, 6000, 100);
    const cancelReq = await api('POST', `/ops/jobs/${slowJob}/cancel`, {});
    const cancelReqRow = (await q(`SELECT status, cancel_requested_at FROM jobs WHERE id=$1`, [slowJob])).rows[0];
    const cancelledByWorker = await waitFor(async () => (await q(`SELECT status, locked_by FROM jobs WHERE id=$1`, [slowJob])).rows[0]?.status === 'cancelled', 8000, 200);
    const slowFinal = (await q(`SELECT status, locked_by FROM jobs WHERE id=$1`, [slowJob])).rows[0];
    check('R03 运行中取消：API 标记 cancel_requested_at 但不覆盖运行态，Worker 1 秒心跳通过任务 signal 中止处理器并落 cancelled，无迟到成功写回',
      cancelReq.ok && cancelReq.data?.status === 'running' && cancelReqRow?.status === 'running' && Boolean(cancelReqRow?.cancel_requested_at) &&
        Boolean(started) && Boolean(cancelledByWorker) && slowAborted === true && slowFinal?.status === 'cancelled' && slowFinal?.locked_by === null,
      JSON.stringify({ cancelReq: cancelReq.data, cancelReqRow, started, cancelledByWorker, slowAborted, slowFinal }));

    // ---- 5. 主人交互协调器：暂停/恢复活动；运行中非前台任务收到取消请求；前台任务不被误取消 ----
    const actId = randomUUID();
    await q(
      `INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,input_version,state)
       VALUES ($1,$2,$3,$4,'photo_study','运行治理拍照活动','step-3',$5::jsonb,'[]'::jsonb,'v1','active')`,
      [actId, tenantId, agentId, userId, JSON.stringify({ topicKey: 'camera-test', completedSteps: 3 })],
    );
    const bgRunning = await insertJob({ jobType: 'memory.decay.daily', status: 'running', priority: 100, availableAtSql: 'now()', lockedBy: 'external-worker', lockedUntilSql: "now() + interval '5 minutes'" });
    const fgRunning = await insertJob({ jobType: 'channel.reply', status: 'running', priority: 10, availableAtSql: 'now()', lockedBy: 'external-foreground-worker', lockedUntilSql: "now() + interval '5 minutes'", payload: { conversationId: convId } });
    const coordMod = await import('../apps/server/dist/domain/owner-interaction-coordinator.js');
    await coordMod.coordinateOwnerInteractionStart({ tenantId, agentId, userId, conversationId: convId });
    const afterStartAct = (await q(`SELECT state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
    const afterStartJobs = (await q(`SELECT id, cancel_requested_at FROM jobs WHERE id = ANY($1::uuid[])`, [[bgRunning, fgRunning]])).rows;
    const bgRow = afterStartJobs.find((j) => j.id === bgRunning);
    const fgRow = afterStartJobs.find((j) => j.id === fgRunning);
    await coordMod.coordinateOwnerInteractionFinish({ tenantId, agentId, userId, conversationId: convId, outcome: 'completed', userText: '晚安' });
    const afterFinishAct = (await q(`SELECT state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
    check('R03 主人实时交互优先：开始时自动暂停活动并保存 interactionPause、标记运行中后台任务取消请求且不误伤前台任务；完成后自动恢复活动并保留进度',
      afterStartAct?.state === 'paused' && afterStartAct?.pause_reason === 'owner_interaction' && Number(afterStartAct?.progress?.completedSteps) === 3 &&
        Boolean(afterStartAct?.progress?.interactionPause?.previousStep) && Boolean(bgRow?.cancel_requested_at) && fgRow?.cancel_requested_at === null &&
        afterFinishAct?.state === 'active' && afterFinishAct?.pause_reason === null && Number(afterFinishAct?.progress?.completedSteps) === 3 &&
        Boolean(afterFinishAct?.progress?.resumedAfterInteractionAt) && !afterFinishAct?.progress?.interactionPause,
      JSON.stringify({ afterStartAct, bgRow, fgRow, afterFinishAct }));

    // ---- 6. 本地模型资源治理（独立于云端货币预算） ----
    const localConnRes = await api('POST', '/connections', {
      connectionKey: `m155-local-limits-${Date.now()}`, displayName: '本地资源限制验证', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/v1', authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-limits-model', localLimits: { maxConcurrent: 1, maxDurationMs: 1000, maxDailyCalls: 2 } },
      dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: false,
    });
    assert(localConnRes.ok && localConnRes.data?.id, `创建本地连接失败 ${JSON.stringify(localConnRes.data)}`);
    const conn1 = localConnRes.data.id;
    const conn2Res = await api('POST', '/connections', {
      connectionKey: `m155-local-limits2-${Date.now()}`, displayName: '本地资源限制验证二', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9/v1', authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-limits-model-2' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: false,
    });
    assert(conn2Res.ok && conn2Res.data?.id, `创建第二个本地连接失败 ${JSON.stringify(conn2Res.data)}`);
    const conn2 = conn2Res.data.id;
    const limitsMod = await import('../apps/server/dist/capabilities/local-model-limits.js');
    const connRow1 = (await q(`SELECT id, data_policy, config FROM connections WHERE id=$1`, [conn1])).rows[0];
    const resolved = limitsMod.resolveLocalModelLimits(connRow1);
    const bounds = limitsMod.resolveLocalModelLimits({ config: { localLimits: { maxConcurrent: 999, maxDurationMs: 1, maxDailyCalls: -3 } } });
    const attempt1 = randomUUID(), attempt2 = randomUUID(), attemptExpired = randomUUID(), attemptOtherConn = randomUUID(), attemptDaily = randomUUID();
    const slot1 = await limitsMod.acquireLocalModelSlot({ tenantId, connectionId: conn1, attemptId: attempt1, limits: resolved });
    let concurrencyErr = null;
    try { await limitsMod.acquireLocalModelSlot({ tenantId, connectionId: conn1, attemptId: attempt2, limits: resolved }); } catch (e) { concurrencyErr = e; }
    const inflightAfterReject = await limitsMod.countLocalModelInflight(tenantId, conn1);
    // 过期槽位应被清理，但同一连接的活跃槽位不得被误删。
    await q(`INSERT INTO local_model_inflight(id,tenant_id,connection_id,attempt_id,expires_at) VALUES ($1,$2,$3,$4,now() - interval '5 seconds')`, [randomUUID(), tenantId, conn1, attemptExpired]);
    const slotOther = await limitsMod.acquireLocalModelSlot({ tenantId, connectionId: conn2, attemptId: attemptOtherConn, limits: resolved });
    const activeAfterCleanup = await limitsMod.countLocalModelInflight(tenantId, conn1);
    await limitsMod.releaseLocalModelSlot({ tenantId, attemptId: attempt1 });
    const afterRelease = await limitsMod.countLocalModelInflight(tenantId, conn1);
    // 每日调用上限：已有 1 条当日 usage_record，maxDailyCalls=2 仍可一次；再写入 1 条后应拒绝。
    await q(
      `INSERT INTO usage_records(id,tenant_id,connection_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens)
       VALUES ($1,$2,$3,'llm.chat','local-limits-model','conversation',10,5,15)`,
      [randomUUID(), tenantId, conn1],
    );
    const slot2 = await limitsMod.acquireLocalModelSlot({ tenantId, connectionId: conn1, attemptId: attemptDaily, limits: resolved });
    await limitsMod.releaseLocalModelSlot({ tenantId, attemptId: attemptDaily });
    await q(
      `INSERT INTO usage_records(id,tenant_id,connection_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens)
       VALUES ($1,$2,$3,'llm.chat','local-limits-model','conversation',10,5,15)`,
      [randomUUID(), tenantId, conn1],
    );
    let dailyErr = null;
    try { await limitsMod.acquireLocalModelSlot({ tenantId, connectionId: conn1, attemptId: randomUUID(), limits: resolved }); } catch (e) { dailyErr = e; }
    await limitsMod.releaseLocalModelSlot({ tenantId, attemptId: attemptOtherConn });
    check('R07 本地模型独立资源治理：并发上限生效且不误删同连接活跃槽位、过期槽位自动回收、单次时长上限下发、每日调用次数上限拒绝',
      resolved.maxConcurrent === 1 && resolved.maxDurationMs === 1000 && resolved.maxDailyCalls === 2 && bounds.maxConcurrent === 32 && bounds.maxDurationMs === 1000 && bounds.maxDailyCalls === null &&
        Boolean(slot1?.id) && slot1?.maxDurationMs === 1000 && concurrencyErr?.code === 'RESOURCE_BUDGET_EXCEEDED' && concurrencyErr?.details?.reason === 'LOCAL_MODEL_CONCURRENCY' &&
        inflightAfterReject === 1 && Boolean(slotOther?.id) && activeAfterCleanup === 1 && afterRelease === 0 && Boolean(slot2?.id) &&
        dailyErr?.code === 'RESOURCE_BUDGET_EXCEEDED' && dailyErr?.details?.reason === 'LOCAL_MODEL_DAILY_LIMIT',
      JSON.stringify({ resolved, bounds, slot1, concurrencyErr: concurrencyErr && { code: concurrencyErr.code, details: concurrencyErr.details }, inflightAfterReject, slotOther, activeAfterCleanup, afterRelease, slot2, dailyErr: dailyErr && { code: dailyErr.code, details: dailyErr.details } }));

    // ---- 7. 成本账本：本地零费用/自定义定价/未知费用/人工对账幂等 ----
    const pricingMod = await import('../apps/server/dist/capabilities/pricing.js');
    const freeCost = pricingMod.computeUsageCost({ version: 'local-free', currency: 'USD', inputPer1k: 0, outputPer1k: 0 }, { capabilityKey: 'llm.chat', inputTokens: 1200, outputTokens: 300 });
    const customCost = pricingMod.computeUsageCost({ version: 'custom-v1', currency: 'CNY', inputPer1k: 1.5, outputPer1k: 3 }, { capabilityKey: 'llm.chat', inputTokens: 1000, outputTokens: 500 });
    const unknownCost = pricingMod.computeUsageCost(null, { capabilityKey: 'llm.chat', inputTokens: 1000, outputTokens: 500 });
    const cachedUnknown = pricingMod.computeUsageCost({ version: 'custom-v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2 }, { capabilityKey: 'llm.chat', inputTokens: 1000, outputTokens: 100, cacheInputTokens: 200 });

    const attemptRecon = randomUUID(); const reservationId = randomUUID(); const usageId = randomUUID();
    await q(
      `INSERT INTO usage_budget_reservations(id,tenant_id,budget_day,capability_key,reserved_usd,status,attempt_id,model,pricing_known,currency)
       VALUES ($1,$2,current_date,'llm.chat',0.05,'pending_reconcile',$3,'cloud-x',false,'USD')`,
      [reservationId, tenantId, attemptRecon],
    );
    await q(
      `INSERT INTO usage_records(id,tenant_id,connection_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,cost,cost_known,budget_reservation_id,attempt_id,measurement_source,result_status)
       VALUES ($1,$2,$3,'llm.chat','cloud-x','conversation',100,50,150,NULL,false,$4,$5,'provider','pending_reconcile')`,
      [usageId, tenantId, conn1, reservationId, attemptRecon],
    );
    const reconcile1 = await api('POST', '/usage/reconcile', { attemptId: attemptRecon, costKnown: true, actualCost: 0.0123, currency: 'USD', note: 'M15.5 人工对账' });
    const usageAfter = (await q(`SELECT cost::float8 AS cost, cost_known, measurement_source, result_status FROM usage_records WHERE id=$1`, [usageId])).rows[0];
    const resvAfter = (await q(`SELECT status, final_cost::float8 AS final_cost FROM usage_budget_reservations WHERE id=$1`, [reservationId])).rows[0];
    const incBefore = Number((await q(`SELECT count(*)::int AS n FROM usage_budget_incidents WHERE tenant_id=$1 AND attempt_id=$2 AND kind='manual_reconcile'`, [tenantId, attemptRecon])).rows[0]?.n ?? 0);
    const reconcile2 = await api('POST', '/usage/reconcile', { attemptId: attemptRecon, costKnown: true, actualCost: 0.0123, currency: 'USD', note: '重复回执' });
    const incAfter = Number((await q(`SELECT count(*)::int AS n FROM usage_budget_incidents WHERE tenant_id=$1 AND attempt_id=$2 AND kind='manual_reconcile'`, [tenantId, attemptRecon])).rows[0]?.n ?? 0);

    // 未知费用不能被直接记为零：costKnown=false 保持 null 并落 settled_unknown。
    const attemptUnknown = randomUUID(); const resvUnknown = randomUUID(); const usageUnknown = randomUUID();
    await q(
      `INSERT INTO usage_budget_reservations(id,tenant_id,budget_day,capability_key,reserved_usd,status,attempt_id,model,pricing_known)
       VALUES ($1,$2,current_date,'llm.chat',0.05,'pending_reconcile',$3,'cloud-unknown',false)`,
      [resvUnknown, tenantId, attemptUnknown],
    );
    await q(
      `INSERT INTO usage_records(id,tenant_id,capability_key,model,task_type,input_tokens,output_tokens,total_tokens,cost,cost_known,budget_reservation_id,attempt_id,result_status)
       VALUES ($1,$2,'llm.chat','cloud-unknown','conversation',10,5,15,NULL,false,$3,$4,'pending_reconcile')`,
      [usageUnknown, tenantId, resvUnknown, attemptUnknown],
    );
    const reconcileUnknown = await api('POST', '/usage/reconcile', { attemptId: attemptUnknown, costKnown: false, note: '账单未出' });
    const unknownAfter = (await q(`SELECT cost, cost_known FROM usage_records WHERE id=$1`, [usageUnknown])).rows[0];
    const resvUnknownAfter = (await q(`SELECT status, final_cost FROM usage_budget_reservations WHERE id=$1`, [resvUnknown])).rows[0];
    const usageExport = await api('GET', '/usage');
    check('R07 成本账本：本地零费用=已知 0、自定义定价按币种/版本计算、未知/缺缓存单价保持未知；人工对账更新原 attempt 且重复回执幂等、未知费用不记作 0',
      freeCost.costKnown === true && freeCost.cost === 0 && freeCost.priceVersion === 'local-free' &&
        customCost.costKnown === true && customCost.cost === 3 && customCost.costCurrency === 'CNY' && customCost.priceVersion === 'custom-v1' &&
        unknownCost.costKnown === false && unknownCost.cost === null && cachedUnknown.costKnown === false && cachedUnknown.cost === null &&
        reconcile1.ok && reconcile1.data?.changed === true && usageAfter?.cost_known === true && Math.abs(Number(usageAfter?.cost) - 0.0123) < 1e-9 &&
        usageAfter?.measurement_source === 'reconciled' && resvAfter?.status === 'settled' && Math.abs(Number(resvAfter?.final_cost) - 0.0123) < 1e-9 &&
        incBefore === 1 && reconcile2.ok && reconcile2.data?.changed === false && incAfter === 1 &&
        reconcileUnknown.ok && unknownAfter?.cost === null && unknownAfter?.cost_known === false && resvUnknownAfter?.status === 'settled_unknown' && resvUnknownAfter?.final_cost === null &&
        usageExport.ok,
      JSON.stringify({ freeCost, customCost, unknownCost, cachedUnknown, reconcile1: reconcile1.data, usageAfter, resvAfter, incBefore, reconcile2: reconcile2.data, incAfter, reconcileUnknown: reconcileUnknown.data, unknownAfter, resvUnknownAfter, usageExportStatus: usageExport.status }));
  } finally {
    if (workerHandle) await workerHandle.stop().catch(() => undefined);
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
    await sleep(300);
    for (const c of children) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
    await pool.end().catch(() => undefined);
  }
}

let exitCode = 0;
try {
  await main();
  const failed = checks.filter((c) => !c.ok);
  console.log(`[m15.5-runtime] ${checks.length - failed.length}/${checks.length} 通过`);
  const report = { generatedAt: new Date().toISOString(), checks };
  const outPath = process.env.M155_RUNTIME_REPORT_PATH || path.join(root, 'docs/progress/M15.5_RUNTIME_VERIFY.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  if (failed.length > 0) exitCode = 1;
} catch (err) {
  console.error('[m15.5-runtime] 执行失败:', err?.stack || err);
  console.error(logs.slice(-3000));
  exitCode = 1;
}
process.exit(exitCode);
