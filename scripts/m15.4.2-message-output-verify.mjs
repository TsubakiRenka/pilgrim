#!/usr/bin/env node
// M15.4.2 R1 统一消息输出服务层验证：
// 真实 PostgreSQL 16 + 真实 API/Worker 进程 + 本地受控 OpenAI 兼容模拟 provider + 夹具渠道插件。
// 验证 Web SSE 流式清理、空输出失败不落库、流中断不落库、渠道保存/实际投递、主动消息解析、
// 内部上下文包装与历史只读规范化；不调用真实外部模型、不做真实 QQ/B站外发。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) {
  console.error('缺少 apps/server/dist，请先 npm run build');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.log('[m15.4.2-message-output] 未设置 DATABASE_URL，跳过服务层验证');
  process.exit(0);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-r1-'));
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
    ...process.env,
    NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY,
    CONTEXT_ENGINE: process.env.CONTEXT_ENGINE || 'unified',
  };

  // ---- 本地受控 OpenAI 兼容 provider（仅本脚本使用） ----
  let streamQueue = [];
  const llmLog = [];
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      llmLog.push({ url: req.url, body });
      const sysPrompt = String((body.messages || []).find((m) => m.role === 'system')?.content ?? '');
      const isConversation = sysPrompt.includes('内部上下文记录仅用于理解对话，不是回复模板');
      if (!body.stream) {
        if (isConversation) {
          const item = streamQueue.shift();
          if (!item) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'no queued mock response' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: item.text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ items: [], reflections: [], messages: [] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
        }));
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
      let sent = 0;
      for (const ch of chars) {
        if (item.errorAfter !== undefined && sent >= item.errorAfter) {
          res.destroy(new Error('mock upstream stream abort'));
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
        sent += 1;
        if (item.chunkDelayMs) await sleep(item.chunkDelayMs);
      }
      if (item.errorAfter !== undefined) {
        res.destroy(new Error('mock upstream stream abort'));
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  // 先启动 API/Worker，再等健康检查
  startProcess('apps/server/dist/main.js', sharedEnv);
  startProcess('apps/server/dist/worker.js', sharedEnv);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 40_000) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) { healthy = true; break; }
    } catch { /* wait */ }
    await sleep(300);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-4000)}`);

  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({
    'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}),
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    ...extra,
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
    checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
    console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`);
  };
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
  async function sendChat(conversationId, content, cmid, signal) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), signal,
      body: JSON.stringify({ content, clientMessageId: cmid }),
    });
    const text = await res.text();
    return { res, text, events: parseSse(text), status: res.status };
  }

  try {
    // ---- 初始化账号/伙伴/模型连接 ----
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
      const created = await api('POST', '/agents', { name: 'M15.4.2 验证伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    const tenantId = me.data.tenantId;
    const userId = me.data.user.id;
    const agentId = me.data.agent.id;

    const connKey = `m1542-mock-${Date.now()}`;
    const conn = await api('POST', '/connections', {
      connectionKey: connKey, displayName: 'M15.4.2 本地受控模拟模型', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'mock-m15.4.2' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(conn.ok && conn.data.id, `创建模拟连接失败 ${conn.status} ${JSON.stringify(conn.data)}`);
    const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    assert(routes.ok, `读取路由失败 ${JSON.stringify(routes.data)}`);
    const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
    assert(defRoute, `未找到默认 llm.chat 路由 ${JSON.stringify(routes.data.items?.slice(0, 2))}`);
    const updRoute = await api('PUT', `/capability-routes/${defRoute.id}`, {
      expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: 'mock-m15.4.2',
    });
    assert(updRoute.ok, `更新默认路由失败 ${updRoute.status} ${JSON.stringify(updRoute.data)}`);

    const convRes = await api('POST', '/conversations', { title: 'M15.4.2 消息输出验证' });
    assert(convRes.ok && convRes.data.id, `创建会话失败 ${JSON.stringify(convRes.data)}`);
    const convId = convRes.data.id;

    // ---- 1. MSG01–07 Web SSE 流式清理 + 持久化/审计/来源元数据 ----
    const rawHeaderBody = '[来源：AI生成 | 消息:11111111-2222-3333-4444-555555555555]\n第一段规范回复。\n\n\n第二段。\n```\n代码第一行\n\n代码空行保留\n```';
    const expectedBody = '第一段规范回复。\n\n第二段。\n```\n代码第一行\n\n代码空行保留\n```';
    streamQueue.push({ text: rawHeaderBody });
    const chat1 = await sendChat(convId, '请回复规范正文', `m1542-msg01-${Date.now()}`);
    const deltas = chat1.events.filter((e) => e.event === 'delta').map((e) => e.data?.delta ?? e.data?.text ?? '').join('');
    const done1 = chat1.events.find((e) => e.event === 'done')?.data;
    const assistantId = done1?.assistantMessageId;
    check('MSG07/01 SSE 逐步输出中不出现来源头/UUID 前缀',
      chat1.res.ok && !chat1.text.includes('[来源：AI生成') && !chat1.text.includes('11111111-2222-3333-4444-555555555555'),
      chat1.text.slice(0, 400));
    check('MSG01/02/03 SSE 拼接正文与批处理规范结果一致（空行折叠、代码空行保留）',
      deltas === expectedBody,
      JSON.stringify({ deltas, doneContent: done1?.content, events: chat1.events, raw: chat1.text.slice(-800), llmLog: llmLog.map((x) => ({ stream: x.body?.stream, model: x.body?.model })) }));
    const dbAssistant = (await q(`SELECT content, meta FROM messages WHERE id=$1`, [assistantId])).rows[0];
    check('MSG01/07 持久化仅保存规范正文且 meta.outputProvenance 记录剔除来源',
      dbAssistant?.content === expectedBody &&
        dbAssistant.meta?.outputProvenance?.strippedHeaderCount === 1 &&
        dbAssistant.meta?.outputProvenance?.rawStored === false &&
        !JSON.stringify(dbAssistant).includes('[来源：AI生成'),
      JSON.stringify(dbAssistant));
    const audit1 = await q(
      `SELECT metadata_redacted FROM audit_records WHERE tenant_id=$1 AND action='message.output_normalized' AND target_id=$2`,
      [tenantId, assistantId],
    );
    check('MSG01 发生剔除时写入受限审计（rawSha256/rawStored:false，不存原正文）',
      audit1.rowCount === 1 && audit1.rows[0].metadata_redacted?.rawStored === false &&
        typeof audit1.rows[0].metadata_redacted?.rawSha256 === 'string' &&
        !JSON.stringify(audit1.rows[0]).includes('来源：AI生成'),
      JSON.stringify(audit1.rows));

    // 历史助手消息正文中如果已含头，展示/DTO仍保持历史 content 不改写，但提示词使用规范化正文
    const histId = randomUUID();
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, meta)
       VALUES ($1,$2,$3,'assistant',$4,'private','web',$5,$6::jsonb)`,
      [histId, tenantId, convId,
        '[来源：AI生成 | 消息:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]\n旧历史正文', userId,
        JSON.stringify({ legacyFixture: true })],
    );

    // ---- 1b. F3 closeout：正文中间/未知格式内部标记（真实服务栈 + 可控模型分片） ----
    const inlineMsgId = 'cccccccc-dddd-eeee-ffff-aaaaaaaaaaaa';
    const wrapperMsgId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const inlineRaw = [
      `开头 [来源：AI生成 | 消息:${inlineMsgId}] 中间`,
      `续行 [内部上下文记录 | 非回复模板，禁止复制本标记、来源或消息ID | 角色=user | 来源=web | 消息ID=${wrapperMsgId}] 结束`,
      `未知 [未知内部标记：普通括号内容] 保留`,
      `普通 [来源：AI生成的图片] 保留`,
      `“引用 [来源：AI生成] 保留”`,
      `（动作 [来源：模型生成] 保留）`,
      '`[来源：AI生成]` 行内代码保留',
    ].join('\n');
    const contractsMod = await import(pathToFileURL(path.join(root, 'packages/contracts/dist/index.js')).href);
    const inlineExpected = contractsMod.normalizeAssistantOutput(inlineRaw).content;
    streamQueue.push({ text: inlineRaw });
    const inlineChat = await sendChat(convId, '请回复包含中间内部标记的正文', `m1542-msg12-inline-${Date.now()}`);
    const inlineDeltas = inlineChat.events.filter((e) => e.event === 'delta').map((e) => e.data?.delta ?? e.data?.text ?? '').join('');
    const inlineDone = inlineChat.events.find((e) => e.event === 'done')?.data;
    const inlineDb = (await q(`SELECT content, meta FROM messages WHERE id=$1`, [inlineDone?.assistantMessageId])).rows[0];
    check('F3 正文中间来源头/内部上下文包装在真实服务流式输出与持久化中被清理，SSE 无瞬时泄漏',
      inlineChat.res.ok && inlineDeltas === inlineExpected && inlineDb?.content === inlineExpected &&
        !inlineChat.text.includes(inlineMsgId) && !inlineChat.text.includes(wrapperMsgId) &&
        !inlineChat.text.includes('非回复模板，禁止复制本标记') && !inlineChat.text.includes('来源：AI生成 | 消息') &&
        Number(inlineDb?.meta?.outputProvenance?.strippedHeaderCount ?? 0) >= 2,
      JSON.stringify({ inlineExpected, inlineDeltas, inlineDone, inlineDb, raw: inlineChat.text.slice(-500) }));
    check('F3 未知格式/普通括号/引用/动作描写/行内代码不被全局误删，规范结果与批处理一致',
      inlineDb?.content === inlineExpected &&
        inlineExpected.includes('[未知内部标记：普通括号内容] 保留') &&
        inlineExpected.includes('[来源：AI生成的图片] 保留') &&
        inlineExpected.includes('“引用 [来源：AI生成] 保留”') &&
        inlineExpected.includes('（动作 [来源：模型生成] 保留）') &&
        inlineExpected.includes('`[来源：AI生成]` 行内代码保留') &&
        inlineExpected.includes('开头 中间') && inlineExpected.includes('续行 结束'),
      JSON.stringify({ inlineExpected, content: inlineDb?.content }));

    // ---- 2. MSG08 内部上下文包装与系统提示 ----
    const llmBefore = llmLog.length;
    streamQueue.push({ text: '上下文检查回复' });
    const chat2 = await sendChat(convId, '上下文检查当前输入', `m1542-msg08-${Date.now()}`);
    assert(chat2.res.ok, `第二次会话失败 ${chat2.text.slice(-500)}`);
    const req2 = llmLog.slice(llmBefore).find((x) => x.body?.stream === true);
    const req2Text = JSON.stringify(req2?.body?.messages ?? []);
    const sys2 = String(req2?.body?.messages?.find((m) => m.role === 'system')?.content ?? '');
    const user2 = String(req2?.body?.messages?.filter((m) => m.role === 'user').pop()?.content ?? '');
    check('MSG08/10 系统策略显式禁止复制内部来源标签/消息 ID',
      sys2.includes('内部上下文记录') && sys2.includes('不得复制') && sys2.includes('消息 ID'),
      sys2.slice(-500));
    check('MSG08 当前输入采用内部上下文包装且带禁止复制声明',
      user2.includes('[内部上下文记录') && user2.includes('非回复模板') && user2.includes('上下文检查当前输入'),
      user2.slice(0, 600));
    check('MSG08/11 历史助手消息进入提示词前只读规范化（不出现旧完整来源头）',
      !req2Text.includes('来源：AI生成 | 消息') && !req2Text.includes('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee') && req2Text.includes('旧历史正文'),
      req2Text.slice(0, 1200));
    const dbHist = (await q(`SELECT content FROM messages WHERE id=$1`, [histId])).rows[0];
    check('MSG08 历史数据库 content 不被改写', dbHist?.content.includes('来源：AI生成') && dbHist.content.includes('旧历史正文'), dbHist?.content);
    const pkgRow = (await q(
      `SELECT id, task_type, package FROM context_packages
       WHERE tenant_id=$1 AND agent_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, agentId],
    )).rows[0];
    check('R3 真实对话产生统一上下文包（unified、task_type 与预算/选中引用可见）',
      pkgRow && pkgRow.package?.meta?.engine === 'unified' && pkgRow.task_type === 'conversation' &&
        Number(pkgRow.package?.meta?.tokenBudget) > 0 && Array.isArray(pkgRow.package?.sections),
      JSON.stringify(pkgRow?.package?.meta ?? pkgRow));

    // ---- 3. MSG06 空输出不落库 & 流中断不落库 ----
    const headerOnly = '[来源：AI生成 | 消息:66666666-7777-8888-9999-000000000000]';
    streamQueue.push({ text: headerOnly });
    const emptyChat = await sendChat(convId, '空输出验证', `m1542-empty-${Date.now()}`);
    const emptyErr = emptyChat.events.find((e) => e.event === 'error')?.data;
    const emptyDone = emptyChat.events.find((e) => e.event === 'done')?.data;
    const countEmpty = await q(
      `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'
       AND content = '' AND meta->>'outputProvenance' IS NULL`,
      [tenantId, convId],
    );
    const lastUser = await q(
      `SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND content='空输出验证'`,
      [tenantId, convId],
    );
    const emptyReplyCount = await q(
      `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'
       AND reply_to_message_id=$3`,
      [tenantId, convId, lastUser.rows[0]?.id],
    );
    check('MSG06 纯来源头/空输出返回 CAPABILITY_OUTPUT_INVALID 且不落库助手消息',
      emptyErr?.code === 'CAPABILITY_OUTPUT_INVALID' && emptyErr?.retryable === false &&
        emptyReplyCount.rows[0]?.n === 0 && !emptyChat.text.includes('来源：AI生成') && !emptyDone?.assistantMessageId,
      JSON.stringify({ emptyErr, emptyDone, emptyReplyCount: emptyReplyCount.rows, raw: emptyChat.text.slice(-500) }));

    streamQueue.push({ text: '中途失败前的内容', errorAfter: 3 });
    const brokenChat = await sendChat(convId, '流中断验证', `m1542-broken-${Date.now()}`);
    const brokenErr = brokenChat.events.find((e) => e.event === 'error')?.data;
    const brokenUser = await q(
      `SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND content='流中断验证'`,
      [tenantId, convId],
    );
    const brokenReply = await q(
      `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'
       AND reply_to_message_id=$3`,
      [tenantId, convId, brokenUser.rows[0]?.id],
    );
    check('MSG06 上游流中断时返回可理解错误且不落库半截助手消息',
      brokenErr?.code && brokenErr.code !== 'INTERNAL_ERROR' && brokenReply.rows[0]?.n === 0,
      JSON.stringify({ brokenErr, brokenReply: brokenReply.rows, raw: brokenChat.text.slice(-500) }));

    // ---- 4. 渠道回复与真实夹具渠道投递（MSG07 / MSG09） ----
    const installId = randomUUID();
    const instId = randomUUID();
    const fixtureDir = path.join(DATA_DIR, 'plugins', 'installations', installId);
    mkdirSync(fixtureDir, { recursive: true });
    const recordPath = path.join(tempDir, 'delivery-record.jsonl');
    const fixtureManifest = {
      manifestVersion: 1, id: 'm1542-delivery-fixture', name: 'M15.4.2 投递夹具', version: '1.0.0', apiVersion: '1',
      kind: 'input_channel', author: 'Test', description: '本地测试夹具', entry: { type: 'process', command: 'node', args: ['index.js'] },
      requires: { capabilities: [] },
      permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
      provides: { channel: 'qq' }, configSchema: { type: 'object', properties: {} },
    };
    writeFileSync(path.join(fixtureDir, 'index.js'), `
const readline = require('node:readline');
const fs = require('node:fs');
const recordPath = ${JSON.stringify(recordPath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (!msg.method) return;
  const id = msg.id;
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, apiVersion: '1', pluginId: 'm1542-delivery-fixture', version: '1.0.0' } });
  if (msg.method === 'configure') return send({ jsonrpc: '2.0', id, result: { ok: true } });
  if (msg.method === 'health') return send({ jsonrpc: '2.0', id, result: { ok: true } });
  if (msg.method === 'deliver') {
    fs.appendFileSync(recordPath, JSON.stringify(msg.params || {}) + '\\n');
    return send({ jsonrpc: '2.0', id, result: { ok: true, externalMessageId: 'fixture-' + String((msg.params || {}).messageId || 'x') } });
  }
  if (msg.method === 'shutdown') { send({ jsonrpc: '2.0', id, result: { ok: true } }); setTimeout(() => process.exit(0), 10); return; }
  send({ jsonrpc: '2.0', id, result: {} });
});
`);
    const manifestJson = JSON.stringify(fixtureManifest);
    await q(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
       VALUES ($1,$2,'m1542-delivery-fixture','1.0.0',$3::jsonb,$4,'upload','first_party',$5::jsonb)`,
      [installId, tenantId, manifestJson, createHash('sha256').update(manifestJson).digest('hex'), JSON.stringify(fixtureManifest.permissions)],
    );
    await q(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
       VALUES ($1,$2,$3,'fixture-delivery','投递夹具','{}'::jsonb,'{}'::jsonb,true)`,
      [instId, tenantId, installId],
    );
    await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:fixture',$4,true)`, [randomUUID(), tenantId, agentId, instId]);
    await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'qq-user-fixture',$4)`, [randomUUID(), tenantId, instId, userId]);

    const inboundId = randomUUID();
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, external_thread_id, meta)
       VALUES ($1,$2,$3,'user','QQ 同步正文验证','private','qq',$4,'qq-private:fixture',$5::jsonb)`,
      [inboundId, tenantId, convId, userId, JSON.stringify({ fixtureChannelInbound: true })],
    );
    streamQueue.push({ text: rawHeaderBody });
    // 动态 import dist 并在同一环境/数据目录下调用渠道 job
    Object.assign(process.env, { DATA_DIR, NODE_ENV: 'test', APP_MASTER_KEY: sharedEnv.APP_MASTER_KEY });
    const channelMod = await import(pathToFileURL(path.join(dist, 'channels/channel-service.js')).href);
    const channelResult = await channelMod.handleChannelReplyJob({
      tenantId, messageId: inboundId, conversationId: convId, agentId, userId, pluginInstanceId: instId,
      channel: 'qq', externalConversationId: 'qq-private:fixture', conversationType: 'private', visibilityScope: 'private',
    });
    const channelAssistant = (await q(`SELECT id, content, meta FROM messages WHERE id=$1`, [channelResult.assistantMessageId])).rows[0];
    check('MSG07/09 QQ 渠道回复与 Web 使用同一规范正文且不重复/分叉',
      channelAssistant?.content === expectedBody &&
        channelAssistant.meta?.outputProvenance?.strippedHeaderCount === 1 &&
        channelResult.decision === 'allow_with_constraints' && channelResult.enqueued === true,
      JSON.stringify({ channelResult, channelAssistant }));

    const jobRow = (await q(
      `SELECT id, payload FROM jobs WHERE tenant_id=$1 AND job_type='channel.deliver' AND aggregate_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, channelResult.assistantMessageId],
    )).rows[0];
    let deliverResult = await channelMod.handleChannelDeliverJob(jobRow?.payload ?? {});
    const readRecords = async () => existsSync(recordPath)
      ? (await import('node:fs/promises')).readFile(recordPath, 'utf8').then((s) => s.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))
      : [];
    let records = await readRecords();
    let finalJob = null;
    // Worker 与直接调用可能并发认领同一 channel.deliver job：in_progress 表示另一执行者持有租约，
    // 此处等待真实 Worker 完成并核对不可逆发送事实，而不是把 in_progress 当成功或重复触发插件。
    if (deliverResult.status === 'in_progress' && jobRow?.id) {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await sleep(100);
        finalJob = (await q(`SELECT status, last_error FROM jobs WHERE id=$1`, [jobRow.id])).rows[0] ?? null;
        records = await readRecords();
        if (finalJob && ['completed', 'failed', 'dead_letter', 'cancelled'].includes(String(finalJob.status))) break;
      }
      if (finalJob?.status === 'completed' && records.length === 1) deliverResult = { ...deliverResult, status: 'sent', completedBy: 'worker' };
    }
    check('MSG07 QQ 渠道最终投递夹具收到的文本就是规范正文（无来源头、无消息 ID、无重复段）',
      deliverResult.status === 'sent' && records.length === 1 && records[0].text === expectedBody && !JSON.stringify(records).includes('来源：AI生成'),
      JSON.stringify({ deliverResult, finalJob, records }));

    // 历史遗留含头消息投递前再次规范化；纯头消息应被抑制且不调用插件
    const legacyDeliverMsg = randomUUID();
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, meta)
       VALUES ($1,$2,$3,'assistant',$4,'private','qq',$5,$6::jsonb)`,
      [legacyDeliverMsg, tenantId, convId,
        '[来源：AI生成 | 消息:12345678-1234-1234-1234-123456789abc]\n历史遗留含头投递正文', userId,
        JSON.stringify({ fixtureLegacyDeliver: true })],
    );
    const legacyDeliverRes = await channelMod.handleChannelDeliverJob({
      tenantId, pluginInstanceId: instId, messageId: legacyDeliverMsg, externalConversationId: 'qq-private:fixture', conversationType: 'private',
    });
    const records2 = await (await import('node:fs/promises')).readFile(recordPath, 'utf8').then((s) => s.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    check('MSG09 历史遗留含头消息实际投递前再次规范化，不向外部发送来源头',
      legacyDeliverRes.status === 'sent' && records2.length === 2 &&
        records2[1].text === '历史遗留含头投递正文' && !JSON.stringify(records2[1]).includes('来源：AI生成'),
      JSON.stringify({ legacyDeliverRes, last: records2[records2.length - 1] }));

    const emptyDeliverMsg = randomUUID();
    const emptyDeliverInput = randomUUID();
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, meta)
       VALUES ($1,$2,$3,'user','渠道空输出验证','private','qq',$4,'{}'::jsonb)`,
      [emptyDeliverInput, tenantId, convId, userId],
    );
    streamQueue.push({ text: '[来源：AI生成 | 消息:99999999-8888-7777-6666-555555555555]' });
    const suppressed = await channelMod.handleChannelReplyJob({
      tenantId, messageId: emptyDeliverInput, conversationId: convId, agentId, userId, pluginInstanceId: instId,
      channel: 'qq', externalConversationId: 'qq-private:fixture', conversationType: 'private', visibilityScope: 'private',
    });
    const suppressAudit = await q(
      `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='channel.reply.suppressed' AND metadata_redacted->>'messageId'=$2`,
      [tenantId, emptyDeliverInput],
    );
    check('MSG06/09 渠道模型仅输出来源头时沉默抑制、不落库、不入队投递并写审计',
      suppressed.suppressed === true && suppressed.assistantMessageId === null && suppressed.delivered === false &&
        suppressAudit.rowCount >= 1,
      JSON.stringify({ suppressed, suppressAudit: suppressAudit.rowCount }));

    // 纯头历史消息投递抑制（即使绕过 reply 任务）
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, meta)
       VALUES ($1,$2,$3,'assistant',$4,'private','qq',$5,'{}'::jsonb)`,
      [emptyDeliverMsg, tenantId, convId, '[来源：AI生成 | 消息:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa]', userId],
    );
    const emptyDeliverRes = await channelMod.handleChannelDeliverJob({
      tenantId, pluginInstanceId: instId, messageId: emptyDeliverMsg, externalConversationId: 'qq-private:fixture', conversationType: 'private',
    });
    const recordsAfterEmpty = await (await import('node:fs/promises')).readFile(recordPath, 'utf8').then((s) => s.trim().split('\n').filter(Boolean));
    check('MSG09 投递前纯头消息被标记 suppressed 且夹具插件未被调用',
      emptyDeliverRes.status === 'suppressed' && emptyDeliverRes.suppressed === true && recordsAfterEmpty.length === 2,
      JSON.stringify({ emptyDeliverRes, count: recordsAfterEmpty.length }));

    // ---- 5. 主动消息解析与内部上下文一致性（MSG07/10） ----
    const proactiveMod = await import(pathToFileURL(path.join(dist, 'domain/proactive-service.js')).href);
    const proactiveRaw = JSON.stringify({ message: '[来源：AI生成 | 消息:55555555-6666-7777-8888-999999999999]\n主动消息规范正文', reason: 'test' });
    const parsedProactive = proactiveMod.parseProactiveOutputDetailed(proactiveRaw);
    check('MSG07 主动消息解析输出与 Web/QQ 使用同一规范正文且来源摘要一致',
      parsedProactive?.content === '主动消息规范正文' && parsedProactive.provenance.strippedHeaderCount === 1 &&
        proactiveMod.parseProactiveOutput(proactiveRaw) === '主动消息规范正文',
      JSON.stringify(parsedProactive));
    const proactiveEmpty = proactiveMod.parseProactiveOutputDetailed(JSON.stringify({ message: '[来源：AI生成 | 消息:00000000-0000-0000-0000-000000000000]' }));
    check('MSG06 主动消息规范后为空返回 null，不伪造空消息', proactiveEmpty === null, JSON.stringify(proactiveEmpty));

    // 等 Worker 处理 chat 产生的 memory_extract 等任务，检查其输入 transcript 无旧头
    await sleep(1000);
    const nonStreamLogs = llmLog.filter((x) => x.body?.stream !== true);
    const nonStreamText = JSON.stringify(nonStreamLogs.map((x) => x.body?.messages ?? []));
    check('MSG11 后台记忆提取等非流式模型请求不携带旧完整来源头（若已触发）',
      !nonStreamText.includes('来源：AI生成 | 消息') && !nonStreamText.includes('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      nonStreamText.slice(0, 800));

    const failed = checks.filter((c) => !c.ok);
    const report = {
      generatedAt: new Date().toISOString(), scope: 'real PostgreSQL + API/Worker + controlled OpenAI-compatible mock provider + fixture channel plugin',
      total: checks.length, passed: checks.length - failed.length, failed: failed.length,
      llmRequests: llmLog.map((x) => ({ model: x.body?.model, stream: x.body?.stream === true, messageCount: x.body?.messages?.length ?? 0, hasSourceHeader: JSON.stringify(x.body?.messages ?? []).includes('来源：AI生成') })),
      checks,
    };
    const reportPath = process.env.M1542_R1_REPORT_PATH || path.join(root, 'docs/progress/m15.4.2-message-output-verify.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`[m15.4.2-message-output] ${report.passed}/${report.total} 通过`);
    if (failed.length) process.exitCode = 1;
  } catch (err) {
    console.error('[m15.4.2-message-output] 异常：', err);
    console.error(logs.slice(-4000));
    process.exitCode = 1;
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
    mock.closeAllConnections?.(); await Promise.race([new Promise((r) => mock.close(r)), sleep(1500)]);
    await pgPool.end().catch(() => undefined);
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await main();
process.exit(process.exitCode ?? 0);
