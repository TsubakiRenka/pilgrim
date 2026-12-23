#!/usr/bin/env node
// M15.4.2 R3 核心认知运行时审计：
// 真实 PostgreSQL + API/Worker + 受控 OpenAI 兼容 provider（本机回环 local_only）。
// 覆盖真实对话请求的模型/路由/预算/上下文包、目标与兴趣进入上下文、记忆提取候选、
// 多模型回退、流中断失败路径与用量结算、反思生成调用；不调用真实外部模型/QQ/B站。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 dist，请先 npm run build'); process.exit(2); }
if (!process.env.DATABASE_URL) { console.log('[m15.4.2-cognitive-audit] 未设置 DATABASE_URL，跳过'); process.exit(0); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-r3-'));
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
async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}

async function main() {
  const apiPort = Number(process.env.TEST_PORT || (await freePort()));
  const BASE = `http://127.0.0.1:${apiPort}`;
  const sharedEnv = { ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified' };

  let streamQueue = [];
  const llmLog = [];
  const mockTrace = [];
  let memoryExtractionCalls = 0;
  let reflectionCalls = 0;
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      const sys = String((body.messages || []).find((m) => m.role === 'system')?.content ?? '');
      const kind = sys.includes('记忆提取器') ? 'memory_extraction'
        : sys.includes('反思组件') ? 'reflection'
        : sys.includes('规划') ? 'planning'
        : body.stream ? 'conversation_stream' : 'other';
      llmLog.push({ model: body.model, stream: body.stream === true, kind, maxTokens: body.max_tokens, streamOptions: body.stream_options ?? null, systemLen: sys.length, messageCount: (body.messages || []).length });
      if (body.stream) mockTrace.push({ model: body.model, kind, queueBefore: streamQueue.length, next: streamQueue[0] ? Object.keys(streamQueue[0]).join(',') : 'EMPTY' });
      if (sys.includes('记忆提取器')) {
        memoryExtractionCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ memories: [{ content: '用户喜欢胶片相机并常周末扫街', memoryType: 'preference' }] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
        }));
        return;
      }
      if (sys.includes('反思组件')) {
        reflectionCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ proposals: [] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 55, completion_tokens: 9, total_tokens: 64 },
        }));
        return;
      }
      if (!body.stream) {
        if (sys.includes('内部上下文记录仅用于理解对话，不是回复模板')) {
          const item = streamQueue.shift();
          if (!item) { res.writeHead(500); res.end('no queued'); return; }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: item.text }, finish_reason: 'stop' }], usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '{"proposals":[],"memories":[],"goals":[],"action":null}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
        return;
      }
      const item = streamQueue.shift();
      if (!item) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"no queued response"}'); return; }
      if (item.httpError) { res.writeHead(item.httpError, { 'content-type': 'application/json' }); res.end('{"error":"mock http error"}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.flushHeaders?.();
      let sent = 0;
      for (const ch of [...item.text]) {
        if (item.errorAfter !== undefined && sent >= item.errorAfter) { await sleep(120); res.destroy(new Error('mock stream abort')); return; }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
        sent += 1;
        if (item.errorAfter !== undefined) await sleep(25);
      }
      if (item.errorAfter !== undefined) { await sleep(80); res.destroy(new Error('mock stream abort')); return; }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 } })}\n\n`);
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
      let event = 'message';
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      let data = null;
      try { data = dataLines.length ? JSON.parse(dataLines.join('\n')) : null; } catch { data = { raw: dataLines.join('\n') }; }
      events.push({ event, data });
    }
    return events;
  };
  async function sendChat(conversationId, content, cmid) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, { method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId: cmid }) });
    const text = await res.text();
    return { res, text, events: parseSse(text) };
  }
  async function poll(fn, pred, label, timeout = 20_000) {
    const s = Date.now();
    let last;
    while (Date.now() - s < timeout) {
      last = await fn();
      if (pred(last)) return last;
      await sleep(300);
    }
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
    if (!me.data.agent) { const c = await api('POST', '/agents', { name: 'M15.4.2 认知审计伙伴' }); assert(c.ok, JSON.stringify(c.data)); me = await api('GET', '/auth/me'); }
    const tenantId = me.data.tenantId, userId = me.data.user.id, agentId = me.data.agent.id;

    const mkConn = async (key, model) => {
      const r = await api('POST', '/connections', {
        connectionKey: key, displayName: key, kind: 'model_api', adapter: 'openai_compatible',
        baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
        config: { chatModel: model }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
      });
      assert(r.ok, `创建连接 ${key} 失败 ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const conn1 = await mkConn(`m1542-primary-${Date.now()}`, 'mock-primary-model');
    const conn2 = await mkConn(`m1542-fallback-${Date.now()}`, 'mock-fallback-model');
    const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defRoute = routes.data.items.find((r) => r.isDefault && !r.taskType);
    assert(defRoute, '未找到默认 llm.chat 路由');
    const upd = await api('PUT', `/capability-routes/${defRoute.id}`, {
      expectedVersion: defRoute.version, primaryConnectionId: conn1.id, primaryModel: 'mock-primary-model',
      fallbackChain: [{ connectionId: conn2.id, model: 'mock-fallback-model', params: {} }],
    });
    assert(upd.ok, `更新路由失败 ${JSON.stringify(upd.data)}`);

    const convRes = await api('POST', '/conversations', { title: 'M15.4.2 认知审计' });
    assert(convRes.ok && convRes.data.id, `创建会话失败 ${JSON.stringify(convRes.data)}`);
    const convId = convRes.data.id;
    const goalRes = await api('POST', '/goals', { title: '整理胶片相册', description: '完成一卷胶片扫描归档', priority: 60, planningMode: 'record' });
    assert(goalRes.ok, `创建目标失败 ${JSON.stringify(goalRes.data)}`);
    const goalId = goalRes.data.id;
    const interestRes = await api('POST', '/interests', { topicKey: 'film-photography', displayName: '胶片摄影' });
    assert(interestRes.ok, `创建兴趣失败 ${JSON.stringify(interestRes.data)}`);

    // 1) 默认对话：目标/兴趣进入统一上下文包，主模型请求参数、预算、用量记录
    streamQueue.push({ text: '好的，我记住了你喜欢胶片相机和周末扫街。' });
    const chat1 = await sendChat(convId, '我喜欢胶片相机，周末常去扫街。', `m1542-r3-1-${Date.now()}`);
    const done1 = chat1.events.find((e) => e.event === 'done')?.data;
    const req1 = llmLog.filter((x) => x.kind === 'conversation_stream').at(-1);
    const pkg1 = (await q(`SELECT package FROM context_packages WHERE tenant_id=$1 AND agent_id=$2 ORDER BY created_at DESC LIMIT 1`, [tenantId, agentId])).rows[0]?.package;
    const usage1 = (await q(`SELECT provider_id, model, task_type, input_tokens, output_tokens, total_tokens, usage_estimated, cost_known, cost, connection_id, route_id, capability_key, result_status, source FROM usage_records WHERE tenant_id=$1 AND task_type='conversation' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    check('R3-1 对话主模型按默认路由选择并携带显式 max_tokens=1024 与 stream_options',
      req1?.model === 'mock-primary-model' && req1?.maxTokens === 1024 && req1?.streamOptions?.include_usage === true,
      JSON.stringify(req1));
    check('R3-1 统一上下文包包含真实目标与兴趣引用、token 预算与裁剪原因',
      pkg1?.meta?.engine === 'unified' && pkg1?.meta?.tokenBudget === 12000 &&
        (pkg1?.meta?.selectedGoalRefs ?? []).some((r) => String(r).includes(goalId)) && pkg1?.meta?.selectedRefs?.goals?.length >= 1 && pkg1?.meta?.selectedRefs?.interests?.length >= 1 &&
        Array.isArray(pkg1?.meta?.trimReasons),
      JSON.stringify({ meta: pkg1?.meta }));
    check('R3-1 真实用量记录写入模型、token、连接/路由与成功状态',
      done1?.assistantMessageId && usage1?.model === 'mock-primary-model' && usage1?.input_tokens === 111 && usage1?.output_tokens === 22 &&
        usage1?.total_tokens === 133 && usage1?.usage_estimated === false && usage1?.connection_id === conn1.id && usage1?.route_id === defRoute.id &&
        usage1?.result_status === 'succeeded' && usage1?.cost_known === false,
      JSON.stringify({ done1, usage1 }));

    // 2) 记忆提取（Worker + 模型路由/预算 + 候选落库）
    await poll(
      () => q(`SELECT outcome, extracted_count FROM memory_extraction_runs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [tenantId]),
      (r) => r.rows[0] && ['extracted', 'no_candidates', 'skipped', 'failed'].includes(r.rows[0].outcome),
      'memory_extraction_runs',
    );
    const memRun = (await q(`SELECT outcome, reason, extracted_count FROM memory_extraction_runs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    const memCandidate = (await q(`SELECT id, content, memory_type, status FROM memory_records WHERE tenant_id=$1 AND content LIKE '%胶片相机%' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    const usageMem = (await q(`SELECT model, task_type, total_tokens, result_status FROM usage_records WHERE tenant_id=$1 AND task_type='memory_extraction' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    check('R3-2 记忆提取真实调用模型并生成待确认记忆候选（不自动生效）',
      memoryExtractionCalls >= 1 && memRun?.outcome === 'extracted' && Number(memRun?.extracted_count) >= 1 &&
        memCandidate?.content.includes('胶片相机') && ['candidate', 'proposed'].includes(String(memCandidate?.status)) &&
        usageMem?.task_type === 'memory_extraction' && usageMem?.model === 'mock-primary-model',
      JSON.stringify({ memoryExtractionCalls, memRun, memCandidate, usageMem }));

    // 3) 多模型回退：主连接 HTTP 500（未发出任何 delta）→ fallback 连接完成
    streamQueue.push({ httpError: 500 });
    streamQueue.push({ text: '回退模型完成的回答。' });
    const beforeFallbackLogs = llmLog.length;
    const chat2 = await sendChat(convId, '验证主备模型回退。', `m1542-r3-fallback-${Date.now()}`);
    const delta2 = chat2.events.filter((e) => e.event === 'delta').map((e) => e.data?.text ?? '').join('');
    const done2 = chat2.events.find((e) => e.event === 'done')?.data;
    const fallbackReqs = llmLog.slice(beforeFallbackLogs).filter((x) => x.kind === 'conversation_stream');
    const usageFallback = (await q(`SELECT model, connection_id, result_status, total_tokens, usage_estimated FROM usage_records WHERE tenant_id=$1 AND connection_id IN ($2,$3) ORDER BY created_at DESC LIMIT 4`, [tenantId, conn1.id, conn2.id])).rows;
    check('R3-3 主模型 500 且在 0 输出时自动回退到 fallback 模型，客户端只收到最终规范回答',
      chat2.res.ok && delta2 === '回退模型完成的回答。' && done2?.model === 'mock-fallback-model' &&
        fallbackReqs.map((x) => x.model).join(',') === 'mock-primary-model,mock-fallback-model' &&
        usageFallback.some((u) => u.connection_id === conn2.id && u.model === 'mock-fallback-model' && u.result_status === 'succeeded'),
      JSON.stringify({ delta2, done2, fallbackReqs, usageFallback }));

    // 4) 已输出部分 token 后断流：不得中途换模型重答，不落库半截助手消息，记录失败/估算用量
    streamQueue.push({ text: '半截回答内容', errorAfter: 2 });
    const chat3 = await sendChat(convId, '验证流中断失败路径。', `m1542-r3-broken-${Date.now()}`);
    const err3 = chat3.events.find((e) => e.event === 'error')?.data;
    const userBroken = (await q(`SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND content='验证流中断失败路径。'`, [tenantId, convId])).rows[0];
    const brokenReplyCount = Number((await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND reply_to_message_id=$2`, [tenantId, userBroken?.id])).rows[0]?.n ?? -1);
    const usageBroken = (await q(`SELECT model, result_status, usage_estimated, total_tokens FROM usage_records WHERE tenant_id=$1 AND result_status='failed' ORDER BY created_at DESC LIMIT 2`, [tenantId])).rows;
    check('R3-4 已输出部分 token 后断流不回退重答、不落库半截回复，并记录失败与估算用量',
      Boolean(err3?.code) && err3.code !== 'INTERNAL_ERROR' && brokenReplyCount === 0 &&
        usageBroken.some((u) => u.model === 'mock-primary-model' && u.result_status === 'failed' && u.usage_estimated === true),
      JSON.stringify({ err3, brokenReplyCount, usageBroken }));

    // 5) 反思生成：真实 Job + 模型请求 task_type=reflection；空提案不自动改状态
    const reflReq = await api('POST', '/reflections/generate', { trigger: 'manual', conversationId: convId });
    assert(reflReq.ok || reflReq.status === 202, `触发反思失败 ${reflReq.status} ${JSON.stringify(reflReq.data)}`);
    const reflJobId = reflReq.data?.jobId ?? reflReq.data?.id;
    await poll(
      () => q(`SELECT status FROM jobs WHERE id=$1`, [reflJobId]),
      (r) => r.rows[0] && ['succeeded', 'failed', 'dead_letter'].includes(r.rows[0].status),
      'reflection job',
      25_000,
    );
    const reflJob = (await q(`SELECT job_type, status FROM jobs WHERE id=$1`, [reflJobId])).rows[0];
    const reflAudit = await q(`SELECT outcome FROM audit_records WHERE tenant_id=$1 AND action='reflection.generate' ORDER BY created_at DESC LIMIT 1`, [tenantId]);
    const usageRefl = (await q(`SELECT model, task_type, total_tokens, result_status FROM usage_records WHERE tenant_id=$1 AND task_type='reflection' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    check('R3-5 反思生成走真实 Worker Job 与模型路由，写入成功审计和用量记录（空提案不落越权变更）',
      reflJob?.job_type === 'reflection.generate' && reflJob?.status === 'succeeded' && reflectionCalls >= 1 &&
        reflAudit.rows[0]?.outcome === 'success' && usageRefl?.task_type === 'reflection' && usageRefl?.model === 'mock-primary-model',
      JSON.stringify({ reflJobId, reflJob, reflectionCalls, reflAudit: reflAudit.rows, usageRefl }));

    const failed = checks.filter((c) => !c.ok);
    const report = {
      generatedAt: new Date().toISOString(),
      scope: 'real PostgreSQL 16 + API/Worker + controlled local OpenAI-compatible provider; no real cloud model/billing/TTS/QQ/Bilibili platform E2E',
      total: checks.length, passed: checks.length - failed.length, failed: failed.length,
      checks,
      evidence: {
        route: { id: defRoute.id, primaryConnectionId: conn1.id, fallbackConnectionId: conn2.id },
        llmRequests: llmLog,
        mockTrace,
        usageSummary: (await q(`SELECT task_type, model, result_status, count(*)::int AS n, sum(total_tokens)::int AS tokens FROM usage_records WHERE tenant_id=$1 GROUP BY task_type, model, result_status ORDER BY task_type, result_status`, [tenantId])).rows,
      },
    };
    const reportPath = process.env.M1542_R3_REPORT_PATH || path.join(root, 'docs/progress/m15.4.2-cognitive-runtime.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`[m15.4.2-cognitive-audit] ${report.passed}/${report.total} 通过`);
    if (failed.length) process.exitCode = 1;
  } catch (err) {
    console.error('[m15.4.2-cognitive-audit] 异常：', err);
    console.error('mockTrace=', JSON.stringify(mockTrace));
    console.error('llmLog=', JSON.stringify(llmLog));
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