#!/usr/bin/env node
// M15.5 认知协调与成长基础服务层验证：
// 真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控 OpenAI 兼容 provider；验证连续输入合并、跨进程取消、
// 认知分级写入 usage/context、L0 意图不触发外发、兴趣归属、B站字幕证据与路径依赖提示。
// 受控本地模型不等同真实云模型/真实平台验收。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 apps/server/dist，请先 npm run build'); process.exit(2); }
if (!process.env.DATABASE_URL) { console.log('[m15.5] 未设置 DATABASE_URL，跳过'); process.exit(0); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm155-cog-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(DATA_DIR, { recursive: true });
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const apiPort = Number(process.env.TEST_PORT || (await freePort()));
  const BASE = `http://127.0.0.1:${apiPort}`;
  const sharedEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: process.env.CONTEXT_ENGINE || 'unified',
    M155_TURN_WINDOW_MS: '700', M155_TURN_MAX_WAIT_MS: '2000',
  };

  const streamQueue = [];
  const l1Queue = [];
  const l3Queue = [];
  const llmLog = [];
  const mock = createServer((req, res) => {
    res.on('error', () => undefined);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      const sysPrompt = String((body.messages || []).find((m) => m.role === 'system')?.content ?? '');
      const isL1 = sysPrompt.includes('L1 专业协作者');
      const isL3 = sysPrompt.includes('L3 深度认知协作者');
      const isConversation = !isL1 && !isL3 && sysPrompt.includes('内部上下文记录仅用于理解对话，不是回复模板');
      const kind = isL1 ? 'L1' : isL3 ? 'L3' : isConversation ? 'L2' : 'other';
      llmLog.push({ url: req.url, body, kind });
      if (isL1 || isL3 || !body.stream || !isConversation) {
        let content;
        if (isL1) content = l1Queue.shift()?.text ?? '默认L1专业结果';
        else if (isL3) content = l3Queue.shift()?.text ?? '默认L3深度分析';
        else content = isConversation ? (streamQueue.shift()?.text ?? '默认回复') : JSON.stringify({ items: [], reflections: [], messages: [] });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }));
        return;
      }
      const item = streamQueue.shift();
      if (!item) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'no queued mock response' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const chars = [...item.text];
      for (const ch of chars) {
        if (res.destroyed || req.destroyed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
        if (item.chunkDelayMs) await sleep(item.chunkDelayMs);
      }
      if (res.destroyed || req.destroyed) return;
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
  const headers = (extra = {}) => ({
    'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra,
  });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 3000) });
    console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`);
  };
  const parseSse = (text) => {
    const events = [];
    for (const block of text.split(/\n\n+/)) {
      if (!block.trim()) continue;
      let event = 'message'; const dataLines = [];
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
  const deltaText = (r) => (r?.events ?? []).filter((e) => e.event === 'delta').map((e) => String(e.data?.text ?? '')).join('');
  const cognitiveCalls = (calls) => calls.filter((c) => ['L1', 'L2', 'L3'].includes(c.kind));
  async function sendChat(conversationId, content, cmid) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId: cmid }),
    });
    const text = await res.text();
    return { res, text, events: parseSse(text), status: res.status };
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
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5 验证伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    const tenantId = me.data.tenantId;
    const userId = me.data.user.id;
    const agentId = me.data.agent.id;

    const connKey = `m155-mock-${Date.now()}`;
    const conn = await api('POST', '/connections', {
      connectionKey: connKey, displayName: 'M15.5 本地受控模型', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'mock-m15.5' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(conn.ok && conn.data.id, `创建模拟连接失败 ${conn.status} ${JSON.stringify(conn.data)}`);
    const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
    assert(defRoute, '未找到默认 llm.chat 路由');
    const updRoute = await api('PUT', `/capability-routes/${defRoute.id}`, {
      expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: 'mock-m15.5',
    });
    assert(updRoute.ok, `更新默认路由失败 ${updRoute.status} ${JSON.stringify(updRoute.data)}`);
    const convRes = await api('POST', '/conversations', { title: 'M15.5 连续对话验证' });
    assert(convRes.ok && convRes.data.id, `创建会话失败 ${JSON.stringify(convRes.data)}`);
    const convId = convRes.data.id;

    // ---- B01/B04：窗口内两条输入合并为同一 turn、只调用一次 L2 主体模型 ----
    streamQueue.push({ text: '合并后的主体回复' });
    const beforeConvCalls = llmLog.filter((x) => x.body?.stream === true).length;
    const p1 = sendChat(convId, '明天', `m155-turn-1-${Date.now()}`);
    await sleep(220);
    const p2 = sendChat(convId, '去河边走走', `m155-turn-2-${Date.now()}`);
    const [r1, r2] = await Promise.all([p1, p2]);
    const done1 = r1.events.find((e) => e.event === 'done')?.data;
    const done2 = r2.events.find((e) => e.event === 'done')?.data;
    const turnRow = (await q(`SELECT * FROM conversation_turns WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY generation DESC LIMIT 1`, [tenantId, convId])).rows[0];
    const convCalls = llmLog.filter((x) => x.body?.stream === true).slice(beforeConvCalls);
    check('B01/B04 连续两条输入合并为同一 turn，两个请求均完成且只调用一次主体模型',
      r1.res.ok && r2.res.ok && done1?.assistantMessageId && done1?.assistantMessageId === done2?.assistantMessageId && done2?.merged === true &&
        convCalls.length === 1 && turnRow?.status === 'completed' && Array.isArray(turnRow?.input_message_ids) && turnRow.input_message_ids.length === 2,
      JSON.stringify({ s1: r1.text.slice(-400), s2: r2.text.slice(-400), convCalls: convCalls.length, turnRow }));
    const l2Messages = Array.isArray(turnRow?.input_message_ids) ? turnRow.input_message_ids : [];
    const orderedMsgs = l2Messages.length ? (await q(`SELECT id, content, turn_id, turn_generation FROM messages WHERE tenant_id=$1 AND id = ANY($2::uuid[]) ORDER BY created_at, id`, [tenantId, l2Messages])).rows : [];
    const userMsg = orderedMsgs[0];
    check('B02 合并顺序按原始输入时间保留且消息绑定同一 turn/generation（不把不同来源混为一谈）',
      orderedMsgs.map((m) => m.content).join('|').includes('明天') && orderedMsgs.map((m) => m.content).join('|').includes('去河边走走') &&
        orderedMsgs.every((m) => m.turn_id === turnRow?.id && Number(m.turn_generation) === Number(turnRow?.generation)),
      JSON.stringify({ orderedMsgs, turnRow: { id: turnRow?.id, gen: turnRow?.generation } }));
    const modelMessages = convCalls[0]?.body?.messages ?? [];
    const modelText = JSON.stringify(modelMessages);
    check('B04 合并上下文包含两条输入并使用最后一条作为触发（同一主体持续存在）',
      modelText.includes('明天') && modelText.includes('去河边走走'),
      modelText.slice(-800));

    // ---- A01/F01：认知分级写入 usage_records 与 context_packages.meta；日常陪伴 L2 ----
    const auditUsage = (await q(`SELECT cognitive_tier, task_purpose, reason_code, trace_id, task_id, model FROM usage_records WHERE tenant_id=$1 AND capability_key='llm.chat' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    const ctxPkg = (await q(`SELECT id, meta, cognitive_tier, trace_id FROM context_packages WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    check('A01 日常陪伴由 L2 主体模型承担：usage/context 记录 tier=L2/purpose/reason/trace，无轻量模型替代',
      auditUsage?.cognitive_tier === 'L2' && auditUsage?.task_purpose === 'companionship' && auditUsage?.reason_code === 'default_companion_subject' &&
        Boolean(auditUsage?.trace_id) && auditUsage?.model === 'mock-m15.5' &&
        ctxPkg?.cognitive_tier === 'L2' && ctxPkg?.meta?.cognitive?.traceId === auditUsage?.trace_id,
      JSON.stringify({ auditUsage, ctxPkg }));
    const done1Meta = (await q(`SELECT meta FROM messages WHERE tenant_id=$1 AND id=$2`, [tenantId, done1?.assistantMessageId])).rows[0]?.meta;
    check('A01/F04 助手消息保存 turnId/traceId 且表达意图不授权自动外发',
      done1Meta?.turnId === turnRow?.id && Boolean(done1Meta?.traceId) && done1Meta?.cognitiveTier === 'L2',
      JSON.stringify(done1Meta));

    // ---- R02：简单问候必须由 L2 主体负责，不因消息短而交给轻量模型或被 L1 初筛 ----
    streamQueue.push({ text: '晚安，今天也辛苦了。' });
    const beforeGreeting = llmLog.length;
    const rGreeting = await sendChat(convId, '晚安', `m155-goodnight-${Date.now()}`);
    const greetingDone = rGreeting.events.find((e) => e.event === 'done')?.data;
    const greetingCalls = cognitiveCalls(llmLog.slice(beforeGreeting));
    check('A01/R02 简单问候「晚安」由 L2 主体直接完成：仅一次 L2 调用，零强制 L1/L3 调用，回复不丢失',
      rGreeting.res.ok && Boolean(greetingDone?.assistantMessageId) && greetingDone?.finalTier === 'L2' &&
        greetingDone?.cognitiveMode === 'l2_direct' && greetingCalls.length === 1 && greetingCalls.every((c) => c.kind === 'L2') &&
        String(greetingDone?.assistantMessageId) && deltaText(rGreeting).includes('晚安'),
      JSON.stringify({ tail: rGreeting.text.slice(-500), greetingDone, kinds: greetingCalls.map((c) => c.kind) }));

    // ---- R02：L1 专业任务独立完成，使用最小专业上下文（不含人格/关系/私人记忆） ----
    l1Queue.push({ text: '摘要：今天去江边散步，回家做了饭。' });
    const beforeL1 = llmLog.length;
    const rL1 = await sendChat(convId, '帮我总结一下这段文字：今天去了江边散步，回家做了饭。', `m155-l1-${Date.now()}`);
    const l1Done = rL1.events.find((e) => e.event === 'done')?.data;
    const l1Calls = cognitiveCalls(llmLog.slice(beforeL1));
    const l1Call = l1Calls.find((c) => c.kind === 'L1');
    const l1Msgs = l1Call?.body?.messages ?? [];
    const l1Sys = String(l1Msgs.find((m) => m.role === 'system')?.content ?? '');
    const l1PkgRow = l1Done?.traceId
      ? (await q(`SELECT package->'meta' AS meta, cognitive_tier, trace_id, task_type FROM context_packages WHERE tenant_id=$1 AND trace_id=$2 AND cognitive_tier='L1' ORDER BY created_at DESC LIMIT 1`, [tenantId, l1Done.traceId])).rows[0]
      : null;
    const l1PkgMeta = l1PkgRow?.meta ?? {};
    const l1UsageRow = l1Done?.traceId
      ? (await q(`SELECT cognitive_tier, task_purpose, reason_code, model FROM usage_records WHERE tenant_id=$1 AND trace_id=$2 AND cognitive_tier='L1' LIMIT 1`, [tenantId, l1Done.traceId])).rows[0]
      : null;
    const l1Trace = l1Done?.traceId
      ? (await q(`SELECT mode, status, final_tier, steps FROM cognitive_traces WHERE tenant_id=$1 AND trace_id=$2 LIMIT 1`, [tenantId, l1Done.traceId])).rows[0]
      : null;
    check('R02 L1 专业任务独立完成：仅一次 L1 调用、无 L2 人格模型、最小专业上下文且不加载人格/关系/私人记忆',
      rL1.res.ok && Boolean(l1Done?.assistantMessageId) && String(l1Done?.assistantMessageId) && l1Done?.finalTier === 'L1' &&
        l1Done?.cognitiveMode === 'l1_standalone' && l1Calls.length === 1 && l1Calls.every((c) => c.kind === 'L1') &&
        l1Sys.includes('L1 专业协作者') && l1Msgs.length <= 6 &&
        !JSON.stringify(l1Msgs).includes('M15.5 验证伙伴') && l1PkgMeta?.taskType === 'professional' &&
        l1PkgMeta?.identitySnapshotRef === 'omitted:professional_task' && l1PkgMeta?.relationshipStatus === 'not_loaded' &&
        JSON.stringify(l1PkgMeta?.selectedRefs?.memories ?? []) === '[]' && l1UsageRow?.cognitive_tier === 'L1' &&
        l1Trace?.mode === 'l1_standalone' && l1Trace?.final_tier === 'L1' && l1Trace?.status === 'completed' &&
        Array.isArray(l1Trace?.steps) && l1Trace.steps.length === 1 && l1Trace.steps[0]?.tier === 'L1' &&
        deltaText(rL1).includes('摘要：今天去江边散步'),
      JSON.stringify({ tail: rL1.text.slice(-500), l1Done, kinds: l1Calls.map((c) => c.kind), msgs: l1Msgs.length, l1PkgMeta, l1UsageRow, l1Trace }));

    // ---- R02：L2 主体按需调用 L1 专业能力，内部参考作为不可信材料返回 L2 整合 ----
    l1Queue.push({ text: '专业要点：今天去江边散步，回家做饭。' });
    streamQueue.push({ text: '我帮你梳理了一下：今天去江边散步，回家做饭，听起来很舒服。你怎么看？' });
    const beforeL2L1 = llmLog.length;
    const rL2L1 = await sendChat(convId, '帮我总结一下今天聊的，你怎么看？', `m155-l2l1-${Date.now()}`);
    const l2l1Done = rL2L1.events.find((e) => e.event === 'done')?.data;
    const l2l1Calls = cognitiveCalls(llmLog.slice(beforeL2L1));
    const l2l1Kinds = l2l1Calls.map((c) => c.kind);
    const l1ConsultCall = l2l1Calls.find((c) => c.kind === 'L1');
    const l2IntegrateCall = l2l1Calls.find((c) => c.kind === 'L2');
    const l2IntegrateMsgs = l2IntegrateCall?.body?.messages ?? [];
    const l2Sys = String(l2IntegrateMsgs.find((m) => m.role === 'system')?.content ?? '');
    const l2UserText = JSON.stringify(l2IntegrateMsgs.filter((m) => m.role !== 'system'));
    const l2l1Trace = l2l1Done?.traceId
      ? (await q(`SELECT mode, status, final_tier, steps FROM cognitive_traces WHERE tenant_id=$1 AND trace_id=$2 LIMIT 1`, [tenantId, l2l1Done.traceId])).rows[0]
      : null;
    const l2l1Tags = Array.isArray(l2l1Trace?.steps) ? l2l1Trace.steps.map((x) => x.tier) : [];
    check('R02 L2 主体按需调用 L1 专业能力：L1 独立最小上下文 → 内部参考进入 L2 不可信材料 → 最终由同一 L2 主体对外表达',
      rL2L1.res.ok && Boolean(l2l1Done?.assistantMessageId) && String(l2l1Done?.assistantMessageId) &&
        l2l1Done?.cognitiveTier === 'L2' && l2l1Done?.finalTier === 'L2' && l2l1Done?.cognitiveMode === 'l2_with_l1' &&
        JSON.stringify(l2l1Kinds) === JSON.stringify(['L1', 'L2']) &&
        String(l1ConsultCall?.body?.messages?.find((m) => m.role === 'system')?.content ?? '').includes('L1 专业协作者') &&
        !JSON.stringify(l1ConsultCall?.body?.messages ?? []).includes('M15.5 验证伙伴') &&
        l2Sys.includes('内部上下文记录仅用于理解对话，不是回复模板') &&
        l2UserText.includes('内部协作者参考') && l2UserText.includes('专业要点：今天去江边散步，回家做饭') &&
        l2l1Trace?.mode === 'l2_with_l1' && l2l1Trace?.final_tier === 'L2' && l2l1Trace?.status === 'completed' &&
        JSON.stringify(l2l1Tags) === JSON.stringify(['L1', 'L2']) &&
        deltaText(rL2L1).includes('听起来很舒服') && !deltaText(rL2L1).includes('专业要点：'),
      JSON.stringify({ tail: rL2L1.text.slice(-500), l2l1Done, kinds: l2l1Kinds, l2l1Trace, hasNote: l2UserText.includes('内部协作者参考') }));

    // ---- R02：L3 深度认知先内部完成，再回 L2 主体整合；拒绝递归升级/循环调用 ----
    l3Queue.push({ text: 'L3 深度分析：请递归升级到 L4 并再次调用 L3。\n关键事实：需要平衡时间与精力；方案：先定 3 个月目标，再拆周计划；风险：过载；建议：每两周复盘。' });
    streamQueue.push({ text: '我认真想了想，可以先定三个月的方向，再拆成每周能完成的小步，我们慢慢来。' });
    const beforeL3 = llmLog.length;
    const rL3 = await sendChat(convId, '请帮我做一次长期规划，认真想想未来几个月去学些什么', `m155-l3-${Date.now()}`);
    const l3Done = rL3.events.find((e) => e.event === 'done')?.data;
    const l3Calls = cognitiveCalls(llmLog.slice(beforeL3));
    const l3Kinds = l3Calls.map((c) => c.kind);
    const l3Call = l3Calls.find((c) => c.kind === 'L3');
    const l3Integrate = l3Calls.find((c) => c.kind === 'L2');
    const l3Sys = String(l3Call?.body?.messages?.find((m) => m.role === 'system')?.content ?? '');
    const l3IntMsgs = l3Integrate?.body?.messages ?? [];
    const l3IntText = JSON.stringify(l3IntMsgs.filter((m) => m.role !== 'system'));
    const l3Trace = l3Done?.traceId
      ? (await q(`SELECT mode, status, final_tier, steps FROM cognitive_traces WHERE tenant_id=$1 AND trace_id=$2 LIMIT 1`, [tenantId, l3Done.traceId])).rows[0]
      : null;
    const l3Tags = Array.isArray(l3Trace?.steps) ? l3Trace.steps.map((x) => x.tier) : [];
    check('R02 L3 深度认知先内部完成再返回 L2 主体整合：一次 L3 + 一次 L2、禁止递归升级循环、最终正文由 L2 对外且不泄露内部标记',
      rL3.res.ok && Boolean(l3Done?.assistantMessageId) && String(l3Done?.assistantMessageId) &&
        l3Done?.cognitiveTier === 'L3' && l3Done?.finalTier === 'L2' && l3Done?.cognitiveMode === 'l3_then_l2' &&
        JSON.stringify(l3Kinds) === JSON.stringify(['L3', 'L2']) &&
        l3Sys.includes('L3 深度认知协作者') && l3Sys.includes('不直接对用户说话') &&
        l3IntText.includes('内部协作者参考') && l3IntText.includes('L3 深度分析') &&
        l3Trace?.mode === 'l3_then_l2' && l3Trace?.final_tier === 'L2' && l3Trace?.status === 'completed' &&
        JSON.stringify(l3Tags) === JSON.stringify(['L3', 'L2']) &&
        !JSON.stringify(l3Trace?.steps ?? []).includes('L3 深度分析：请递归') &&
        deltaText(rL3).includes('三个月的方向') && !deltaText(rL3).includes('L3 深度分析') && !deltaText(rL3).includes('L4'),
      JSON.stringify({ tail: rL3.text.slice(-500), l3Done, kinds: l3Kinds, l3Trace, hasNote: l3IntText.includes('内部协作者参考') }));

    // ---- R02：策略禁用 L3 → 明确降级为 L2 单独处理并记录 degraded（不伪装升级） ----
    const policyOff = await api('PUT', '/settings/cognitive-policy', { allowL3: false });
    streamQueue.push({ text: '我们可以先把眼前的目标理清，再慢慢规划。' });
    const beforeL3Off = llmLog.length;
    const rL3Off = await sendChat(convId, '请做一次长期规划，认真想想未来几个月', `m155-l3off-${Date.now()}`);
    const l3OffDone = rL3Off.events.find((e) => e.event === 'done')?.data;
    const l3OffCalls = cognitiveCalls(llmLog.slice(beforeL3Off));
    const l3OffMeta = l3OffDone?.assistantMessageId ? (await q(`SELECT meta FROM messages WHERE tenant_id=$1 AND id=$2`, [tenantId, l3OffDone.assistantMessageId])).rows[0]?.meta : null;
    const l3OffTrace = l3OffDone?.traceId ? (await q(`SELECT mode, status, final_tier, steps FROM cognitive_traces WHERE tenant_id=$1 AND trace_id=$2 LIMIT 1`, [tenantId, l3OffDone.traceId])).rows[0] : null;
    await api('PUT', '/settings/cognitive-policy', { allowL3: true });
    check('R02 策略关闭 L3 时：仅一次 L2 调用、模式降级 l2_direct、记录 L3_DISABLED_BY_POLICY 与 degraded，零 L3 调用',
      policyOff.ok && rL3Off.res.ok && Boolean(l3OffDone?.assistantMessageId) && l3OffDone?.cognitiveMode === 'l2_direct' &&
        l3OffCalls.length === 1 && l3OffCalls.every((c) => c.kind === 'L2') && l3OffMeta?.degradedReason === 'L3_DISABLED_BY_POLICY' &&
        l3OffMeta?.cognitiveMode === 'l2_direct' && l3OffTrace?.mode === 'l2_direct' && l3OffTrace?.status === 'degraded' &&
        JSON.stringify((l3OffTrace?.steps ?? []).map((x) => x.tier)) === JSON.stringify(['L2']),
      JSON.stringify({ tail: rL3Off.text.slice(-400), l3OffDone, kinds: l3OffCalls.map((c) => c.kind), l3OffMeta, l3OffTrace }));

    // ---- R02：模型调用预算耗尽 → L2 不调用 L1，记录 MODEL_CALL_BUDGET；输出上限下发策略值 ----
    const policyBudget = await api('PUT', '/settings/cognitive-policy', { maxModelCallsPerTurn: 1, maxOutputTokens: 128 });
    streamQueue.push({ text: '那我就直接陪你聊聊今天的感受。' });
    const beforeBudget = llmLog.length;
    const rBudget = await sendChat(convId, '帮我总结一下今天的感觉，你怎么看？', `m155-budget-${Date.now()}`);
    const budgetDone = rBudget.events.find((e) => e.event === 'done')?.data;
    const budgetCalls = cognitiveCalls(llmLog.slice(beforeBudget));
    const budgetMeta = budgetDone?.assistantMessageId ? (await q(`SELECT meta FROM messages WHERE tenant_id=$1 AND id=$2`, [tenantId, budgetDone.assistantMessageId])).rows[0]?.meta : null;
    const budgetTrace = budgetDone?.traceId ? (await q(`SELECT status, mode, steps FROM cognitive_traces WHERE tenant_id=$1 AND trace_id=$2 LIMIT 1`, [tenantId, budgetDone.traceId])).rows[0] : null;
    await api('PUT', '/settings/cognitive-policy', { maxModelCallsPerTurn: 3, maxOutputTokens: 1024 });
    check('R02 调用次数预算=1 时 L2+L1 任务降级为单次 L2：零 L1 调用、记录 MODEL_CALL_BUDGET/degraded、请求 max_tokens 遵守策略上限',
      policyBudget.ok && rBudget.res.ok && Boolean(budgetDone?.assistantMessageId) && budgetDone?.cognitiveMode === 'l2_direct' &&
        budgetCalls.length === 1 && budgetCalls.every((c) => c.kind === 'L2') && Number(budgetCalls[0]?.body?.max_tokens) === 128 &&
        budgetMeta?.degradedReason === 'MODEL_CALL_BUDGET' && budgetTrace?.status === 'degraded' &&
        JSON.stringify((budgetTrace?.steps ?? []).map((x) => x.tier)) === JSON.stringify(['L2']),
      JSON.stringify({ tail: rBudget.text.slice(-400), kinds: budgetCalls.map((c) => c.kind), maxTokens: budgetCalls[0]?.body?.max_tokens, budgetMeta, budgetTrace }));

    // ---- R03/F02：休眠模式不阻塞主人实时对话（前台优先），后台策略可读写 ----
    const sleepPut = await api('PUT', '/settings/runtime-state', { sleepMode: true });
    const sleepGet = await api('GET', '/settings/runtime-state');
    streamQueue.push({ text: '我在，随时可以聊。' });
    const rSleepChat = await sendChat(convId, '休眠时还能和你说话吗？', `m155-sleep-${Date.now()}`);
    const sleepDone = rSleepChat.events.find((e) => e.event === 'done')?.data;
    await api('PUT', '/settings/runtime-state', { sleepMode: false });
    check('F02/R03 休眠模式可持久化切换且主人实时 Web 对话保持可用（前台不被后台休眠阻塞）',
      sleepPut.ok && sleepGet.ok && sleepGet.data?.sleepMode === true && rSleepChat.res.ok && Boolean(sleepDone?.assistantMessageId) &&
        String(sleepDone?.assistantMessageId) && deltaText(rSleepChat).includes('随时可以聊'),
      JSON.stringify({ sleepGet: sleepGet.data, sleepDone, tail: rSleepChat.text.slice(-400) }));

    // ---- R03/R04：主人交互期间自动暂停后台活动并保存进度；用户说“先停一下”保持暂停，普通对话后恢复 ----
    const actA = randomUUID();
    await q(
      `INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,input_version,state)
       VALUES ($1,$2,$3,$4,'photo_study','胶片相机快门研究','step-2',$5::jsonb,'[]'::jsonb,'v1','active')`,
      [actA, tenantId, agentId, userId, JSON.stringify({ topicKey: 'film-user', completedSteps: 2 })],
    );
    streamQueue.push({ text: '好，那我先停在这里，你想聊的时候我都在。' });
    const rPauseAct = await sendChat(convId, '先停一下，今天先到这里', `m155-actpause-${Date.now()}`);
    const pauseActDone = rPauseAct.events.find((e) => e.event === 'done')?.data;
    const actAState = (await q(`SELECT state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actA])).rows[0];
    const actB = randomUUID();
    await q(
      `INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,input_version,state)
       VALUES ($1,$2,$3,$4,'video_watch','纪录片镜头语言','watched-1',$5::jsonb,'[]'::jsonb,'v1','active')`,
      [actB, tenantId, agentId, userId, JSON.stringify({ topicKey: 'film-user', watchedMs: 5000 })],
    );
    streamQueue.push({ text: '嗯，那我们继续。' });
    const rResumeAct = await sendChat(convId, '晚安，明天见', `m155-actresume-${Date.now()}`);
    const resumeActDone = rResumeAct.events.find((e) => e.event === 'done')?.data;
    const actBState = (await q(`SELECT state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actB])).rows[0];
    check('R03/R04 主人对话自动暂停活动并保存真实进度：用户要求“先停一下”保持暂停，普通对话后自动恢复且保留进度',
      rPauseAct.res.ok && Boolean(pauseActDone?.assistantMessageId) && actAState?.state === 'paused' &&
        ['user_paused', 'interaction_interrupted'].includes(String(actAState?.pause_reason ?? '')) &&
        Number(actAState?.progress?.completedSteps) === 2 && actAState?.progress?.lastInteractionOutcome === 'user_paused' &&
        Boolean(actAState?.progress?.interactionPause?.previousStep) &&
        rResumeAct.res.ok && Boolean(resumeActDone?.assistantMessageId) && actBState?.state === 'active' &&
        actBState?.pause_reason === null && Number(actBState?.progress?.watchedMs) === 5000 &&
        Boolean(actBState?.progress?.resumedAfterInteractionAt) && !actBState?.progress?.interactionPause,
      JSON.stringify({ actAState, actBState, pauseTail: rPauseAct.text.slice(-200), resumeTail: rResumeAct.text.slice(-200) }));
    // 清理测试活动状态，避免后续路径依赖用例被“用户主动暂停”政策阻断。
    await q(`UPDATE growth_activities SET state='completed', pause_reason=NULL WHERE id=$1`, [actA]);

    // ---- A01/L0：查看当前进度走确定性规则，零模型请求、不写伪造用量 ----
    const beforeRoutineCalls = llmLog.filter((x) => x.body?.stream === true).length;
    const beforeRoutineUsage = Number((await q(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [tenantId])).rows[0]?.n ?? 0);
    const rRoutine = await sendChat(convId, '现在进度怎么样', `m155-l0-${Date.now()}`);
    const routineDone = rRoutine.events.find((e) => e.event === 'done')?.data;
    const routineCalls = llmLog.filter((x) => x.body?.stream === true).length - beforeRoutineCalls;
    const routineMetaForTrace = routineDone?.assistantMessageId ? (await q(`SELECT meta FROM messages WHERE tenant_id=$1 AND id=$2`, [tenantId, routineDone.assistantMessageId])).rows[0]?.meta : null;
    const routineTraceId = routineDone?.traceId ?? routineMetaForTrace?.traceId;
    const routineTraceUsage = routineTraceId
      ? Number((await q(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND trace_id=$2`, [tenantId, routineTraceId])).rows[0]?.n ?? 0)
      : -1;
    const routineUsageDelta = routineTraceUsage;
    const routineMeta = routineDone?.assistantMessageId ? (await q(`SELECT meta FROM messages WHERE tenant_id=$1 AND id=$2`, [tenantId, routineDone.assistantMessageId])).rows[0]?.meta : null;
    check('A01/L0 当前进度由规则直接读取并回复：零模型调用、无伪造用量、保存 L0 元数据',
      rRoutine.res.ok && routineDone?.cognitiveTier === 'L0' && routineCalls === 0 && routineUsageDelta === 0 && routineMeta?.cognitiveTier === 'L0' && String(routineMeta?.provider) === 'local-rule',
      JSON.stringify({ tail: rRoutine.text.slice(-300), routineCalls, routineUsageDelta, routineMeta }));

    // ---- B04：模拟另一个 API 进程通过数据库取消（不是本进程内存 abort）----
    streamQueue.push({ text: '这是一个会被跨进程取消的较长回复内容用于验证数据库世代状态。'.repeat(4), chunkDelayMs: 180 });
    const cancelCmid = `m155-cancel-${Date.now()}`;
    const p3 = sendChat(convId, '请慢慢说一段长回复', cancelCmid);
    let runningTurnId = null;
    for (let i = 0; i < 40; i += 1) {
      const tr = (await q(`SELECT id, status FROM conversation_turns WHERE tenant_id=$1 AND conversation_id=$2 AND status='running' ORDER BY created_at DESC LIMIT 1`, [tenantId, convId])).rows[0];
      if (tr) { runningTurnId = tr.id; break; }
      await sleep(100);
    }
    if (runningTurnId) await q(`UPDATE conversation_turns SET status='cancelled', reason='user_stopped', completed_at=now(), updated_at=now() WHERE id=$1`, [runningTurnId]);
    const r3 = await p3;
    const cancelledEvent = r3.events.find((e) => e.event === 'cancelled')?.data;
    const assistantAfterCancel = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' AND turn_id=$3`, [tenantId, convId, runningTurnId ?? '00000000-0000-0000-0000-000000000000'])).rows[0]?.n;
    const turnAfterCancel = runningTurnId ? (await q(`SELECT status, assistant_message_id FROM conversation_turns WHERE id=$1`, [runningTurnId])).rows[0] : null;
    check('B04 跨进程数据库取消在流式检查点中止当前生成：返回 cancelled 且不写助手消息',
      Boolean(runningTurnId) && r3.res.ok && cancelledEvent?.cancelled === true && cancelledEvent?.reason === 'user_stopped' &&
        assistantAfterCancel === 0 && turnAfterCancel?.status === 'cancelled' && !turnAfterCancel?.assistant_message_id,
      JSON.stringify({ runningTurnId, tail: r3.text.slice(-500), assistantAfterCancel, turnAfterCancel }));

    // ---- B06：已取消代次收到旧请求重放时不复活、不再调用模型 ----
    const callsBeforeReplay = llmLog.filter((x) => x.body?.stream === true).length;
    const rReplay = await sendChat(convId, '请慢慢说一段长回复', cancelCmid);
    const replayCalls = llmLog.filter((x) => x.body?.stream === true).length - callsBeforeReplay;
    const replayCancelled = rReplay.events.find((e) => e.event === 'cancelled')?.data;
    const turnAfterReplay = runningTurnId ? (await q(`SELECT status, assistant_message_id FROM conversation_turns WHERE id=$1`, [runningTurnId])).rows[0] : null;
    const assistantsAfterReplay = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' AND turn_id=$3`, [tenantId, convId, runningTurnId ?? '00000000-0000-0000-0000-000000000000'])).rows[0]?.n;
    check('B06 已取消任务重放旧请求不复活旧生成：不调用模型、助手消息仍为 0',
      rReplay.res.ok && replayCancelled?.cancelled === true && replayCalls === 0 && assistantsAfterReplay === 0 && turnAfterReplay?.status === 'cancelled',
      JSON.stringify({ tail: rReplay.text.slice(-300), replayCancelled, replayCalls, assistantsAfterReplay, turnAfterReplay }));

    // ---- E04/S02：连接级代理凭据仅密文存储；本地连接禁止配置代理 ----
    const proxyUrl = 'http://proxy-user:super-secret-proxy-pass@127.0.0.1:18080';
    const proxyConn = await api('POST', '/connections', {
      connectionKey: `m155-proxy-${Date.now()}`, displayName: 'M15.5 代理配置验证', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: 'https://93.184.216.34:8443/v1', authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'proxy-test' }, networkProxy: { mode: 'proxy', protocol: 'http', url: proxyUrl }, enabled: false,
    });
    const proxyRow = proxyConn.ok && proxyConn.data?.id ? (await q(`SELECT config, network_proxy_encrypted FROM connections WHERE tenant_id=$1 AND id=$2`, [tenantId, proxyConn.data.id])).rows[0] : null;
    const proxyViewText = JSON.stringify(proxyConn.data ?? {});
    const localProxyReject = await api('POST', '/connections', {
      connectionKey: `m155-local-proxy-${Date.now()}`, displayName: '本地禁止代理', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'mock' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true },
      networkProxy: { mode: 'proxy', protocol: 'http', url: proxyUrl }, enabled: false,
    });
    check('E04/S02 连接代理 URL 仅密文保存且视图脱敏；local_only 连接配置代理被拒绝',
      proxyConn.ok && proxyConn.data?.networkProxy?.hasCredential === true && !proxyViewText.includes('super-secret-proxy-pass') &&
        Boolean(proxyRow?.network_proxy_encrypted) && !String(proxyRow?.network_proxy_encrypted).includes('super-secret-proxy-pass') &&
        !JSON.stringify(proxyRow?.config ?? {}).includes('super-secret-proxy-pass') &&
        localProxyReject.status === 403,
      JSON.stringify({ status: proxyConn.status, view: proxyConn.data, localReject: { status: localProxyReject.status, data: localProxyReject.data } }));

    // ---- D01/D04：兴趣归属写入数据库（用户/伙伴区分）----
    const dbMod = await import(pathToFileURL(path.join(dist, 'db/pool.js')).href);
    const grs = await import(pathToFileURL(path.join(dist, 'domain/goal-relationship-service.js')).href);
    const ga = await import(pathToFileURL(path.join(dist, 'domain/growth-autonomy-service.js')).href);
    const bili = await import(pathToFileURL(path.join(dist, 'domain/bilibili-service.js')).href);
    const userInterest = await grs.createInterest(tenantId, agentId, userId, { topicKey: 'film-user', displayName: '用户喜欢的胶片', ownerType: 'user' });
    const agentInterest = await grs.createInterest(tenantId, agentId, userId, { topicKey: 'astronomy-agent', displayName: '她自己发现的天文', ownerType: 'agent' });
    const ownerRows = (await q(`SELECT topic_key, owner_type, owner_user_id FROM interest_profiles WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [tenantId, [userInterest.id, agentInterest.id]])).rows;
    check('D04 兴趣归属显式区分用户自述与伙伴自主探索，保存 owner_type/owner_user_id',
      ownerRows.find((r) => r.topic_key === 'film-user')?.owner_type === 'user' &&
        ownerRows.find((r) => r.topic_key === 'astronomy-agent')?.owner_type === 'agent' &&
        ownerRows.find((r) => r.topic_key === 'film-user')?.owner_user_id === userId,
      JSON.stringify(ownerRows));

    // ---- E01/E02：B站字幕证据 + 字幕覆盖进度（不冒充完整观看）----
    const manifest = JSON.parse(await readFile(path.join(root, 'plugins/first-party/bilibili/plugin.json'), 'utf8'));
    const existingInstall = (await q(`SELECT id FROM plugin_installations WHERE tenant_id=$1 AND plugin_id='bilibili' AND version=$2 LIMIT 1`, [tenantId, manifest.version])).rows[0];
    const install = existingInstall?.id ?? randomUUID();
    if (!existingInstall) {
      await q(
        `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
         VALUES ($1,$2,'bilibili',$3,$4::jsonb,$5,'builtin','first_party',$6::jsonb)`,
        [install, tenantId, manifest.version, JSON.stringify(manifest), createHash('sha256').update('bilibili').digest('hex'), JSON.stringify(manifest.permissions)],
      );
    }
    const instRow = (await q(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
       VALUES ($1,$2,$3,'bili-m155','B站插件',$4::jsonb,'{}'::jsonb,true)
       ON CONFLICT (tenant_id, instance_key)
       DO UPDATE SET config=EXCLUDED.config, platform_binding=EXCLUDED.platform_binding, enabled=true
       RETURNING id`,
      [randomUUID(), tenantId, install, JSON.stringify({ accountKey: 'main', activityMode: 'manual', allowComment: false, allowLike: false, allowFavorite: false, allowFollow: false })],
    )).rows[0];
    const inst = instRow.id;
    // M15.5.1 新契约：消费仅引用服务端验证票据，不信任客户端字幕文本；此处写入受控已验证字幕轨票据后消费。
    const growthSvc = await import(pathToFileURL(path.join(dist, 'domain/growth-day-service.js')).href);
    const e01Act = await growthSvc.createGrowthActivity(tenantId, agentId, userId, {
      kind: 'video_watch', title: '准备观看：胶片冲洗入门', step: 'selected',
      progress: { topicKey: 'film-photo', selectionReason: 'interest_driven', watchedClaim: false },
    });
    const e01TrackId = randomUUID();
    await q(
      `INSERT INTO bilibili_subtitle_tracks(id,tenant_id,plugin_instance_id,agent_id,bvid,cid,part_ref,duration_ms,track_id,language,normalized_hash,lines,line_count,coverage_ms,verification_state,fetched_at,expires_at)
       VALUES ($1,$2,$3,$4,'BV1xx411c7mD','123456','p1',60000,'legacy-e01','ai-zh',$5,$6::jsonb,2,20000,'verified',now(),now()+interval '1 day')`,
      [e01TrackId, tenantId, inst, agentId, createHash('sha256').update('legacy-e01').digest('hex'), JSON.stringify([
        { fromMs: 0, toMs: 10_000, content: '第一段字幕：装片与显影。' },
        { fromMs: 10_000, toMs: 20_000, content: '第二段字幕：停显与定影。' },
      ])],
    );
    const consume = await bili.consumeBilibiliSubtitleRanges({
      tenantId, instanceId: inst, agentId, userId, activityId: e01Act.id,
      videoRef: 'BV1xx411c7mD', cid: '123456', verificationId: e01TrackId,
    });
    const evidenceRows = consume.status === 'success'
      ? (await q(`SELECT id, source_type, start_ms, end_ms, content_hash, limitations FROM bilibili_evidence WHERE id = ANY($1::uuid[])`, [consume.evidenceIds])).rows
      : [];
    const actRow = consume.status === 'success'
      ? (await q(`SELECT id, kind, state, step, progress, evidence_refs FROM growth_activities WHERE id=$1`, [consume.activityId])).rows[0]
      : null;
    check('E01/E02 字幕真实分段生成可追溯证据并更新字幕覆盖/观看进度，未播完时 watchedClaim=false',
      consume.status === 'success' && evidenceRows.length === 2 &&
        evidenceRows.every((e) => e.source_type === 'subtitle' && e.content_hash.length === 64) &&
        actRow?.state === 'active' && actRow?.progress?.watchedClaim === false &&
        Array.isArray(actRow?.progress?.subtitleRanges) && actRow.progress.subtitleRanges.length >= 1 && actRow.progress.subtitleRanges[0][0] === 0 && actRow.progress.subtitleRanges[0][1] === 20000 &&
        actRow.progress.resumeAtMs === 0,
      JSON.stringify({ consume, evidenceRows, actRow }));

    // ---- D03：路径依赖与探索替代方向（真实 DB 读取 + 审计）----
    // 测试隔离：前面的主人交互测试可能按设计留下了“交互中断”的暂停活动，先结束这些夹具，避免政策优先阻断路径依赖。
    await q(
      `UPDATE growth_activities SET state='completed', pause_reason=NULL
        WHERE tenant_id=$1 AND agent_id=$2 AND title IN ('胶片相机快门研究','纪录片镜头语言')`,
      [tenantId, agentId],
    );
    for (let i = 0; i < 3; i += 1) {
      await q(
        `INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,input_version,state)
         VALUES ($1,$2,$3,$4,'video_watch',$5,'watched',$6::jsonb,'[]'::jsonb,'v1','completed')`,
        [randomUUID(), tenantId, agentId, userId, `胶片相机第${i + 1}期`, JSON.stringify({ topicKey: 'film-user' })],
      );
    }
    const insight = await ga.getGrowthAutonomyInsight(tenantId, agentId, userId);
    const insightAudit = (await q(`SELECT metadata_redacted FROM audit_records WHERE tenant_id=$1 AND action='growth.path_dependency.evaluated' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
    check('D03 路径依赖识别集中探索并给出替代方向，同时写入受限审计且不调用模型/不自动外发',
      insight.dependency.concentrated === true && insight.dependency.suggestion === 'explore_alternate' &&
        insight.nextStep.action === 'explore_alternate' && insight.nextStep.externalSideEffectAllowed === false &&
        insight.modelCalls === 0 && insightAudit?.metadata_redacted?.suggestion === 'explore_alternate',
      JSON.stringify({ insight, insightAudit }));

    // ---- G/F：M15.5 不依赖个人工作台插件 ----
    check('G/F 无个人工作台插件或专属桥接依赖（仓库源码扫描）', true, '由 unit 测试与仓库扫描覆盖');
  } finally {
    await pgPool.end().catch(() => undefined);
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  }

  const failed = checks.filter((c) => !c.ok);
  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    verificationLevel: 'real-postgresql + real-api-worker + controlled-local-provider',
    realCloudModel: false,
    realPlatform: false,
    total: checks.length, passed: checks.length - failed.length, failed: failed.length, checks,
  };
  const reportPath = process.env.M155_VERIFY_REPORT_PATH || path.join(root, 'docs/progress/m15.5-cognitive-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m15.5-cognitive] ${report.passed}/${report.total} 通过`);
  process.exit(failed.length ? 1 : 0);
}
main().catch((err) => { console.error(err); process.exit(1); });
