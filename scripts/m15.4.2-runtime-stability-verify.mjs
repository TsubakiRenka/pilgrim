#!/usr/bin/env node
// M15.4.2 R4 运行稳定性验证（真实 PostgreSQL + API/Worker + 受控本地 mock provider）：
// 租约过期崩溃恢复、可重试失败退避、不可重试死信、clientMessageId 幂等、并发写入、outbox 积压、
// 撤权后待执行任务门禁；不包含真实云端模型/TTS/平台长时观察（24h/7d/30d 未运行）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 dist，请先 npm run build'); process.exit(2); }
if (!process.env.DATABASE_URL) { console.log('[m15.4.2-runtime-stability] 未设置 DATABASE_URL，跳过'); process.exit(0); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-r4-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(DATA_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function startProcess(script, env) {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  children.push(child);
  return child;
}
async function freePort() { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }

async function main() {
  const apiPort = Number(process.env.TEST_PORT || (await freePort()));
  const BASE = `http://127.0.0.1:${apiPort}`;
  const sharedEnv = { ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified' };
  let streamQueue = [];
  const llmLog = [];
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      const sys = String((body.messages || []).find((m) => m.role === 'system')?.content ?? '');
      const kind = sys.includes('反思组件') ? 'reflection' : sys.includes('记忆提取器') ? 'memory_extraction' : body.stream ? 'conversation_stream' : 'other';
      llmLog.push({ model: body.model, stream: body.stream === true, kind });
      if (!body.stream) {
        if (sys.includes('反思组件')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"proposals":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 } }));
          return;
        }
        if (sys.includes('记忆提取器')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"memories":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{"proposals":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }));
        return;
      }
      const item = streamQueue.shift();
      if (!item) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"no queued response"}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const ch of [...item.text]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  startProcess('apps/server/dist/main.js', sharedEnv);
  startProcess('apps/server/dist/worker.js', sharedEnv);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 40_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(300);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);

  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  const parseSse = (text) => {
    const events = [];
    for (const block of text.split(/\n\n+/)) {
      if (!block.trim()) continue;
      let event = 'message'; const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      let data = null; try { data = dataLines.length ? JSON.parse(dataLines.join('\n')) : null; } catch { data = { raw: dataLines.join('\n') }; }
      events.push({ event, data });
    }
    return events;
  };
  async function sendChat(conversationId, content, cmid) {
    const t0 = Date.now();
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, { method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId: cmid }) });
    const text = await res.text();
    return { res, text, events: parseSse(text), latencyMs: Date.now() - t0 };
  }
  async function poll(fn, pred, label, timeout = 25_000) {
    const s = Date.now(); let last;
    while (Date.now() - s < timeout) { last = await fn(); if (pred(last)) return last; await sleep(250); }
    throw new Error(`poll timeout ${label}: ${JSON.stringify(last)}`);
  }
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 1500) });
    console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`);
  };

  try {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) { const c = await api('POST', '/agents', { name: 'M15.4.2 稳定性伙伴' }); assert(c.ok, JSON.stringify(c.data)); me = await api('GET', '/auth/me'); }
    const tenantId = me.data.tenantId, userId = me.data.user.id, agentId = me.data.agent.id;
    const mkConn = async (key, model, baseUrl, dataPolicy) => {
      const r = await api('POST', '/connections', {
        connectionKey: key, displayName: key, kind: 'model_api', adapter: 'openai_compatible', baseUrl,
        authType: 'none', declaredCapabilities: ['llm.chat'], config: { chatModel: model, localLimits: { maxConcurrent: 8 } }, dataPolicy, enabled: true,
      });
      assert(r.ok, `创建连接失败 ${key}: ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const connMock = await mkConn(`m1542-r4-mock-${Date.now()}`, 'mock-r4-model', `http://127.0.0.1:${mockPort}/v1`, { processingLocation: 'local_only', allowPrivateNetwork: true });
    const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defRoute = routes.data.items.find((r) => r.isDefault && !r.taskType);
    assert(defRoute, '未找到默认 llm.chat 路由');
    const setRoute = async (primaryConnectionId, primaryModel, expectedVersion) => api('PUT', `/capability-routes/${defRoute.id}`, { expectedVersion, primaryConnectionId, primaryModel, fallbackChain: [] });
    let upd = await setRoute(connMock.id, 'mock-r4-model', defRoute.version);
    assert(upd.ok, `更新路由失败 ${JSON.stringify(upd.data)}`);
    let routeVersion = upd.data.version ?? (await api('GET', '/capability-routes?capabilityKey=llm.chat')).data.items.find((r) => r.id === defRoute.id).version;

    const conv = await api('POST', '/conversations', { title: 'M15.4.2 稳定性' });
    assert(conv.ok, JSON.stringify(conv.data));
    const convId = conv.data.id;

    // A. 崩溃恢复：running 且租约已过期的 Job 被 Worker 重新领取并按幂等只执行一次
    const crashJobId = randomUUID();
    await q(
      `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, idempotency_key, payload, status, attempts, max_attempts, locked_by, locked_until, available_at)
       VALUES ($1,$2,'reflection.generate',$3,$4,$5::jsonb,'running',1,8,'dead-worker',now() - interval '2 minutes',now() - interval '2 minutes')`,
      [crashJobId, tenantId, agentId, `m1542-crash-${crashJobId}`, JSON.stringify({ agentId, userId, trigger: 'manual', conversationId: convId })],
    );
    await poll(() => q(`SELECT status, attempts FROM jobs WHERE id=$1`, [crashJobId]), (r) => ['succeeded', 'dead', 'failed'].includes(r.rows[0]?.status), 'crash recovery');
    const crashJob = (await q(`SELECT status, attempts, locked_by FROM jobs WHERE id=$1`, [crashJobId])).rows[0];
    const crashUsage = Number((await q(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND task_type='reflection' AND correlation_id IS NOT NULL`, [tenantId])).rows[0]?.n ?? 0);
    const crashAudit = Number((await q(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='reflection.generate' AND metadata_redacted->>'jobId'=$2`, [tenantId, crashJobId])).rows[0]?.n ?? 0);
    check('R4-A 租约过期 running Job 被崩溃恢复、attempts 递增并成功收敛（不重复写审计）',
      crashJob?.status === 'succeeded' && crashJob?.attempts === 2 && crashJob?.locked_by === null && crashAudit === 1,
      JSON.stringify({ crashJob, crashUsage, crashAudit }));

    // B. 可重试失败：指向不可达本地端口的模型连接，Job 失败后进入 pending 退避重试
    const connBroken = await mkConn(`m1542-r4-broken-${Date.now()}`, 'broken-model', 'http://127.0.0.1:1/v1', { processingLocation: 'local_only', allowPrivateNetwork: true });
    upd = await setRoute(connBroken.id, 'broken-model', routeVersion);
    assert(upd.ok, `切换到故障连接失败 ${JSON.stringify(upd.data)}`);
    routeVersion = upd.data.version ?? routeVersion + 1;
    const retryReq = await api('POST', '/reflections/generate', { trigger: 'manual', conversationId: convId });
    assert(retryReq.status === 202, `入队反射失败 ${retryReq.status} ${JSON.stringify(retryReq.data)}`);
    const retryJobId = retryReq.data.jobId;
    // 等待首次失败已提交为 pending 退避，而不是 attempts 刚递增仍处于 running 的中间态
    await poll(() => q(`SELECT status, attempts, available_at, last_error_code FROM jobs WHERE id=$1`, [retryJobId]), (r) => (r.rows[0]?.attempts ?? 0) >= 1 && r.rows[0]?.status === 'pending' && Boolean(r.rows[0]?.last_error_code), 'retry job first failure persisted as pending backoff');
    const retryJob = (await q(`SELECT status, attempts, max_attempts, available_at, last_error_code, last_error_detail FROM jobs WHERE id=$1`, [retryJobId])).rows[0];
    // 停止该测试任务继续重试，避免占用后续步骤
    await q(`UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, updated_at=now() WHERE id=$1 AND status IN ('pending','running')`, [retryJobId]);
    check('R4-B 可重试失败任务记录错误码/尝试次数并回到 pending 退避（未永久丢失）',
      retryJob && retryJob.attempts >= 1 && retryJob.status === 'pending' && retryJob.max_attempts >= 2 && Boolean(retryJob.last_error_code) &&
        new Date(retryJob.available_at).getTime() > Date.now() - 1000,
      JSON.stringify(retryJob));
    upd = await setRoute(connMock.id, 'mock-r4-model', routeVersion);
    assert(upd.ok, `恢复 mock 路由失败 ${JSON.stringify(upd.data)}`);
    routeVersion = upd.data.version ?? routeVersion + 1;

    // C. 不可重试失败进入死信（非重试错误不无限退避）
    const deadJobId = randomUUID();
    await q(
      `INSERT INTO jobs(id, tenant_id, job_type, idempotency_key, payload, status, attempts, max_attempts, available_at)
       VALUES ($1,$2,'reflection.generate',$3,$4::jsonb,'pending',0,8,now())`,
      [deadJobId, tenantId, `m1542-dead-${deadJobId}`, JSON.stringify({ trigger: 'manual' })],
    );
    await poll(() => q(`SELECT status, attempts, last_error_code FROM jobs WHERE id=$1`, [deadJobId]), (r) => r.rows[0]?.status === 'dead', 'dead letter job');
    const deadJob = (await q(`SELECT status, attempts, last_error_code FROM jobs WHERE id=$1`, [deadJobId])).rows[0];
    const deadLetter = (await q(`SELECT count(*)::int AS n FROM dead_letters WHERE job_id=$1`, [deadJobId])).rows[0]?.n ?? 0;
    const nonRetryableAudit = (await q(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='reflection.generate' AND outcome='failure'`, [tenantId])).rows[0]?.n ?? 0;
    check('R4-C 不可重试错误直接进入 dead 状态并写入死信表（不再重试）',
      deadJob?.status === 'dead' && deadJob?.attempts === 1 && Boolean(deadJob?.last_error_code) && deadLetter === 1,
      JSON.stringify({ deadJob, deadLetter, nonRetryableAudit }));

    // D. clientMessageId 幂等：重复发送同一条不重复调用模型/不重复落用户消息
    const cmid = `m1542-idem-${Date.now()}`;
    const beforeReqs = llmLog.filter((x) => x.kind === 'conversation_stream').length;
    streamQueue.push({ text: '幂等回复内容' });
    const first = await sendChat(convId, '幂等测试输入', cmid);
    const second = await sendChat(convId, '幂等测试输入', cmid);
    const firstDone = first.events.find((e) => e.event === 'done')?.data;
    const secondDone = second.events.find((e) => e.event === 'done')?.data;
    const userCount = Number((await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND client_message_id=$3`, [tenantId, convId, cmid])).rows[0]?.n ?? -1);
    const afterReqs = llmLog.filter((x) => x.kind === 'conversation_stream').length;
    check('R4-D 相同 clientMessageId 重复请求幂等返回同一助手消息且只调用模型一次',
      first.res.ok && second.res.ok && firstDone?.assistantMessageId === secondDone?.assistantMessageId &&
        secondDone?.duplicate === true && userCount === 1 && afterReqs - beforeReqs === 1,
      JSON.stringify({ firstStatus: first.status, secondStatus: second.status, firstDone, secondDone, userCount, delta: afterReqs - beforeReqs }));

    // E. 并发写入：6 路并发消息全部成功落库，验证真实 PG 行锁/写入稳定性
    const n = 6;
    for (let i = 0; i < n; i += 1) streamQueue.push({ text: `并发回复 ${i + 1}` });
    const beforeAssistants = Number((await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [tenantId, convId])).rows[0]?.n ?? 0);
    const batchStart = Date.now();
    const concurrent = await Promise.all(Array.from({ length: n }, (_, i) => sendChat(convId, `并发输入 ${i + 1}`, `m1542-conc-${Date.now()}-${i}`)));
    const batchMs = Date.now() - batchStart;
    const concurrentDone = concurrent.map((r) => r.events.find((e) => e.event === 'done')?.data);
    const afterAssistants = Number((await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [tenantId, convId])).rows[0]?.n ?? 0);
    check('R4-E 6 路并发对话全部成功返回且落库助手消息数完全增加 6（无丢失/无 500）',
      concurrent.every((r) => r.res.ok) && concurrentDone.every((d) => Boolean(d?.assistantMessageId)) && afterAssistants - beforeAssistants === n,
      JSON.stringify({ statuses: concurrent.map((r) => r.status), done: concurrentDone.map((d) => d?.assistantMessageId ?? null), beforeAssistants, afterAssistants, batchMs }));

    // F. outbox/事件积压：等待消息产生的 outbox 发布及 event.process 清空
    await poll(
      () => q(`SELECT (SELECT count(*)::int FROM outbox WHERE tenant_id=$1 AND status='pending') AS pending_outbox,
                      (SELECT count(*)::int FROM jobs WHERE tenant_id=$1 AND job_type='event.process' AND status IN ('pending','running')) AS pending_event_jobs`, [tenantId]),
      (r) => r.rows[0]?.pending_outbox === 0 && r.rows[0]?.pending_event_jobs === 0,
      'outbox/event backlog drain',
      30_000,
    );
    const backlog = (await q(
      `SELECT (SELECT count(*)::int FROM outbox WHERE tenant_id=$1 AND status='pending') AS pending_outbox,
              (SELECT count(*)::int FROM jobs WHERE tenant_id=$1 AND status IN ('pending','running')) AS pending_jobs,
              (SELECT count(*)::int FROM dead_letters WHERE tenant_id=$1) AS dead_letters,
              (SELECT count(*)::int FROM events WHERE tenant_id=$1) AS events`,
      [tenantId],
    )).rows[0];
    check('R4-F 消息事件 Outbox 发布与 event.process 消费追平，无 pending 积压（仅保留 1 条测试死信）',
      backlog.pending_outbox === 0 && backlog.dead_letters === 1,
      JSON.stringify(backlog));

    // G. 撤权后待执行任务门禁：cloud.llm 同意先授予后撤销；待执行反思 Job 在 Worker 执行时被门禁跳过，不发起网络请求
    const connCloud = await mkConn(`m1542-r4-cloud-${Date.now()}`, 'cloud-model', 'https://api.example.com/v1', { processingLocation: 'approved_cloud', allowPrivateNetwork: false });
    const consent = await api('POST', '/consents', { scopes: ['cloud.llm'], purpose: 'M15.4.2 撤权待执行门禁测试', dataCategories: [], processingLocation: 'approved_cloud', retentionClass: 'standard' });
    assert(consent.ok && consent.data.id, `授予 cloud.llm 同意失败 ${JSON.stringify(consent.data)}`);
    upd = await setRoute(connCloud.id, 'cloud-model', routeVersion);
    assert(upd.ok, `切换云端连接失败 ${JSON.stringify(upd.data)}`);
    routeVersion = upd.data.version ?? routeVersion + 1;
    const revokedJobId = randomUUID();
    await q(
      `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, idempotency_key, payload, status, attempts, max_attempts, available_at)
       VALUES ($1,$2,'reflection.generate',$3,$4,$5::jsonb,'pending',0,8,now() + interval '1.5 seconds')`,
      [revokedJobId, tenantId, agentId, `m1542-revoked-${revokedJobId}`, JSON.stringify({ agentId, userId, trigger: 'manual', conversationId: convId })],
    );
    await api('POST', `/consents/${consent.data.id}/revoke`, {});
    const beforeCloudReqs = llmLog.length;
    await poll(() => q(`SELECT status FROM jobs WHERE id=$1`, [revokedJobId]), (r) => ['succeeded', 'dead', 'failed'].includes(r.rows[0]?.status), 'revoked consent job', 30_000);
    const revokedJob = (await q(`SELECT status, attempts FROM jobs WHERE id=$1`, [revokedJobId])).rows[0];
    const afterCloudReqs = llmLog.length;
    const revokedUsage = Number((await q(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND connection_id=$2`, [tenantId, connCloud.id])).rows[0]?.n ?? -1);
    const activeConsent = Number((await q(`SELECT count(*)::int AS n FROM consent_grants WHERE id=$1 AND revoked_at IS NULL`, [consent.data.id])).rows[0]?.n ?? -1);
    check('R4-G cloud.llm 撤权后待执行任务被门禁跳过、未调用模型、未记用量（撤权即时生效）',
      activeConsent === 0 && revokedJob?.status === 'succeeded' && afterCloudReqs === beforeCloudReqs && revokedUsage === 0,
      JSON.stringify({ revokedJob, beforeCloudReqs, afterCloudReqs, revokedUsage, activeConsent }));

    const failed = checks.filter((c) => !c.ok);
    const report = {
      generatedAt: new Date().toISOString(),
      scope: 'real PostgreSQL 16 + API/Worker + controlled local mock provider; no real cloud model/TTS/Tencent/Bilibili traffic; no 24h/7d/30d soak observation',
      total: checks.length, passed: checks.length - failed.length, failed: failed.length,
      checks,
      evidence: {
        backlog,
        llmRequestCount: llmLog.length,
        soakObservations: { h24: 'not_run', d7: 'not_run', d30: 'not_run' },
        concurrency: { requests: n, totalLatencyMs: batchMs, averageLatencyMs: Math.round(batchMs / n) },
      },
    };
    writeFileSync(process.env.M1542_R4_REPORT_PATH || path.join(root, 'docs/progress/m15.4.2-runtime-stability-verify.json'), JSON.stringify(report, null, 2));
    console.log(`[m15.4.2-runtime-stability] ${report.passed}/${report.total} 通过`);
    if (failed.length) process.exitCode = 1;
  } catch (err) {
    console.error('[m15.4.2-runtime-stability] 异常：', err);
    console.error(logs.slice(-3000));
    process.exitCode = 1;
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
    mock.closeAllConnections?.();
    await Promise.race([new Promise((r) => mock.close(r)), sleep(1200)]);
    await pgPool.end().catch(() => undefined);
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
await main();
process.exit(process.exitCode ?? 0);