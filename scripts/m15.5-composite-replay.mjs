#!/usr/bin/env node
// M15.5 三项综合回放（R05）：
// 1) Web 与 QQ 跨入口交流（真实 PG + API/Worker + 受控模型 + 本地渠道夹具）
// 2) 跨日共同经历（受控时钟、受控模型、受控图片、1 万群聊注入、服务重启、模型切换、媒体撤权）
// 3) 七日自主生活模拟（固定时钟、真实服务/数据库/受控模型；明确不等同真实七日长期运行）
// 父进程自动为每个场景启动独立临时 PostgreSQL 数据库（m15.4.2-isolated-run.mjs），互不污染。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 父进程：隔离库逐场景运行 ----------
if (!process.env.COMPOSITE_SCENARIO) {
  if (!process.env.DATABASE_URL) { console.log('[composite] 未设置 DATABASE_URL，跳过'); process.exit(0); }
  const reportPath = process.env.COMPOSITE_REPORT || path.join(root, 'M15.5_COMPOSITE_REPLAY.json');
  const logDir = process.env.COMPOSITE_LOG_DIR || path.join('/tmp', `m155-composite-${Date.now()}`);
  mkdirSync(logDir, { recursive: true });
  const scenarios = [
    { id: '1', name: '综合回放一：Web 与 QQ 跨入口交流' },
    { id: '2', name: '综合回放二：跨日共同经历' },
    { id: '3', name: '综合回放三：七日自主生活模拟' },
  ];
  const results = [];
  let allOk = true;
  for (const sc of scenarios) {
    const outJson = path.join(logDir, `scenario-${sc.id}.json`);
    const outLog = path.join(logDir, `scenario-${sc.id}.log`);
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['scripts/m15.4.2-isolated-run.mjs', '--script', 'scripts/m15.5-composite-replay.mjs'], {
        cwd: root,
        env: { ...process.env, COMPOSITE_SCENARIO: sc.id, COMPOSITE_OUT: outJson, COMPOSITE_EVENT_OUT: path.join(logDir, `scenario-${sc.id}.events.jsonl`) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { out += d.toString(); });
      child.on('close', (code) => resolve({ code, out }));
    });
    writeFileSync(outLog, r.out);
    process.stdout.write(r.out);
    let data = null;
    try { data = JSON.parse(readFileSync(outJson, 'utf8')); } catch { /* ignore */ }
    const ok = r.code === 0 && data?.ok === true;
    if (!ok) allOk = false;
    results.push({
      id: sc.id, name: sc.name, ok,
      exitCode: r.code,
      log: path.relative(root, outLog),
      checks: data?.checks ?? [],
      timeline: data?.timeline ?? [],
      summary: data?.summary ?? {},
      error: data?.error ?? (ok ? null : r.out.slice(-2000)),
    });
  }
  const report = {
    generatedAt: new Date().toISOString(),
    version: 'M15.5',
    environment: '真实 PostgreSQL + 真实 API/Worker + 本地受控 OpenAI 兼容模型/受控插件夹具；不等同真实外部平台或真实长期运行',
    ok: allOk,
    scenarios: results,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[composite] ${allOk ? 'PASS' : 'FAIL'} · 报告: ${reportPath}`);
  for (const r of results) console.log(`  - ${r.name}: ${r.ok ? 'PASS' : 'FAIL'} (${r.checks.filter((c) => c.ok).length}/${r.checks.length})`);
  process.exit(allOk ? 0 : 1);
}

const SCENARIO = process.env.COMPOSITE_SCENARIO;
if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 apps/server/dist，请先 npm run build'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const checks = [];
const timeline = [];
const summary = {};
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 3000) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 600)}`}`);
};
const event = (phase, description, extra = {}) => {
  const item = { at: new Date().toISOString(), simulatedClock: process.env.FAKE_NOW ?? null, phase, description, ...extra };
  timeline.push(item);
  if (process.env.COMPOSITE_EVENT_OUT) {
    try { appendFileSync(process.env.COMPOSITE_EVENT_OUT, JSON.stringify(item) + '\n'); } catch { /* ignore */ }
  }
};

const tempDir = mkdtempSync(path.join(tmpdir(), 'm155-replay-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(DATA_DIR, { recursive: true });
const logs = [];
let children = [];
function startProcess(script, env) {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  children.push(child);
  return child;
}
async function stopChildren() {
  for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(500);
  for (const c of children) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
  children = [];
}
async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}
function flattenMessages(body) {
  return (body?.messages ?? []).map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
}
async function startMock(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    res.on('error', () => undefined);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
      const flat = flattenMessages(body);
      const rec = { at: new Date().toISOString(), url: req.url, model: body.model ?? null, stream: Boolean(body.stream), flat, body };
      requests.push(rec);
      let out;
      try { out = (await handler({ body, flat, rec, req, url: req.url })) ?? {}; } catch (err) { out = { status: 500, error: String(err) }; }
      if (out.status && out.status >= 400) {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: out.error || 'mock error' } }));
        return;
      }
      if (out.delayBeforeMs) await sleep(out.delayBeforeMs);
      const text = String(out.text ?? '受控模型默认回复');
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model: body.model ?? 'mock',
          choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: out.usage ?? { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      if (out.headersDelayMs) await sleep(out.headersDelayMs);
      const chars = [...text];
      for (const ch of chars) {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
        if (out.chunkDelayMs) await sleep(out.chunkDelayMs);
      }
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: out.usage ?? { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, requests, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
function parseSse(text) {
  const events = [];
  for (const block of String(text ?? '').split(/\n\n+/)) {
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
}
const deltaText = (events) => (events ?? []).filter((e) => e.event === 'delta').map((e) => String(e.data?.text ?? '')).join('');

async function makeApiEnv(port, extra = {}) {
  return {
    ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified',
    M155_TURN_WINDOW_MS: '600', M155_TURN_MAX_WAIT_MS: '1800',
    ...extra,
  };
}
async function startStack({ port, envExtra = {} }) {
  const env = await makeApiEnv(port, envExtra);
  const api = startProcess('apps/server/dist/main.js', env);
  const worker = startProcess('apps/server/dist/worker.js', env);
  const BASE = `http://127.0.0.1:${port}`;
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 45_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(250);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.join('').slice(-3000)}`);
  return { BASE, procs: { api, worker } };
}
async function stopStack(stack) {
  for (const c of [stack.procs.worker, stack.procs.api]) {
    try { c.kill('SIGTERM'); } catch { /* ignore */ }
  }
  await sleep(700);
  for (const c of [stack.procs.worker, stack.procs.api]) {
    try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ }
  }
  children = children.filter((c) => c !== stack.procs.api && c !== stack.procs.worker);
}

function makeSession(BASE) {
  let cookie = ''; let csrf = '';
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
  async function login() {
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
      const created = await api('POST', '/agents', { name: 'M15.5 综合回放伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  async function sendChat(conversationId, content, clientMessageId, extraBody = {}) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId, ...extraBody }),
    });
    const text = await res.text();
    return { res, text, status: res.status, events: parseSse(text) };
  }
  return { api, login, sendChat, headers, getCookie: () => cookie, getCsrf: () => csrf };
}

async function setupModelRoute(api, mockPort, modelName = 'mock-m15.5') {
  const connKey = `m155-replay-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const conn = await api('POST', '/connections', {
    connectionKey: connKey, displayName: 'M15.5 综合回放本地受控模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
    config: { chatModel: modelName }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  });
  assert(conn.ok && conn.data.id, `创建受控模型连接失败 ${conn.status} ${JSON.stringify(conn.data)}`);
  const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
  const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  assert(defRoute, '未找到默认 llm.chat 路由');
  const upd = await api('PUT', `/capability-routes/${defRoute.id}`, {
    expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: modelName,
  });
  assert(upd.ok, `更新默认 llm.chat 路由失败 ${upd.status} ${JSON.stringify(upd.data)}`);
  await api('PUT', `/settings/runtime-state`, { sleepMode: false }).catch(() => undefined);
  return { connectionId: conn.data.id, routeId: defRoute.id, connKey };
}

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlVn0AAAAAASUVORK5CYII=', 'base64');

async function scenario1() {
  event('s1', '开始综合回放一：Web 与 QQ 跨入口交流');
  const port = Number(process.env.TEST_PORT || (await freePort()));
  const streamQueue = [];
  const replyQueue = [];
  const mock = await startMock(({ body, flat }) => {
    const isConversation = flat.includes('内部上下文记录仅用于理解对话');
    if (body.stream) {
      const item = streamQueue.shift();
      return item ?? { text: '受控模型回放回复' };
    }
    if (isConversation) {
      const item = replyQueue.shift();
      return item ?? { text: '受控模型回放回复' };
    }
    return { text: JSON.stringify({ items: [], reflections: [], messages: [] }) };
  });
  const stack = await startStack({ port });
  const sess = makeSession(stack.BASE);
  try {
    const auth = await sess.login();
    const { tenantId, userId, agentId } = auth;
    const api = sess.api;
    await setupModelRoute(api, mock.port);
    const conv = await api('POST', '/conversations', { title: 'M15.5 综合回放一' });
    assert(conv.ok && conv.data.id, `创建会话失败 ${JSON.stringify(conv.data)}`);
    const convId = conv.data.id;

    // Web 连续输入合并（同一 turn，仅一次模型调用）
    streamQueue.push({ text: '收到，明天江边拍照，记得你穿蓝外套。' });
    const cmid1 = `s1-web-1-${Date.now()}`;
    const cmid2 = `s1-web-2-${Date.now()}`;
    event('s1', 'Web 连续输入两条消息（窗口内合并）', { convId });
    const p1 = sess.sendChat(convId, '明天去江边拍照，我穿那件蓝外套。', cmid1);
    await sleep(120);
    const p2 = sess.sendChat(convId, '顺便带上那台胶片机。', cmid2);
    const [r1, r2] = await Promise.all([p1, p2]);
    const llmAfterMerge = mock.requests.filter((r) => r.model);
    const mergedRequest = llmAfterMerge[0];
    const turnRow = (await q(
      `SELECT id, input_message_ids, status, merged_content FROM conversation_turns WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY generation ASC LIMIT 1`,
      [tenantId, convId],
    )).rows[0];
    const assistantRows = (await q(
      `SELECT id, content, turn_id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' ORDER BY created_at ASC`,
      [tenantId, convId],
    )).rows;
    check('综合回放一/1：Web 连续输入合并到同一 turn，只触发一次模型调用并持久化一条回复',
      r1.status === 200 && r2.status === 200 && turnRow?.status === 'completed' &&
        Array.isArray(turnRow?.input_message_ids) && turnRow.input_message_ids.length === 2 &&
        String(turnRow.merged_content).includes('蓝外套') && String(turnRow.merged_content).includes('胶片机') &&
        mergedRequest && mergedRequest.flat.includes('蓝外套') && mergedRequest.flat.includes('胶片机') &&
        assistantRows.length === 1 && deltaText(r1.events).includes('蓝外套') && r2.events.some((e) => e.event === 'done' && e.data?.assistantMessageId === assistantRows[0].id),
      JSON.stringify({ r1: r1.status, r2: r2.status, r1Events: r1.events, r2Events: r2.events, turnRow, assistantRows, reqCount: llmAfterMerge.length }));

    // 插入一条群聊可见域消息，私聊/Web 上下文不得读取
    await q(
      `INSERT INTO messages(id,tenant_id,conversation_id,role,content,visibility_scope,source_channel,owner_user_id,meta)
       VALUES ($1,$2,$3,'user','GROUP_VISIBILITY_SECRET_SHOULD_NOT_LEAK','group','qq',$4,'{"simulatedGroup":true}'::jsonb)`,
      [randomUUID(), tenantId, convId, userId],
    );

    // 本地 QQ 渠道夹具插件
    const installId = randomUUID();
    const instId = randomUUID();
    const fixtureDir = path.join(DATA_DIR, 'plugins', 'installations', installId);
    mkdirSync(fixtureDir, { recursive: true });
    const recordPath = path.join(tempDir, 'delivery-record.jsonl');
    const fixtureManifest = {
      manifestVersion: 1, id: 'm155-composite-channel-fixture', name: 'M15.5 综合回放渠道夹具', version: '1.0.0', apiVersion: '1',
      kind: 'input_channel', author: 'Test', description: '本地受控渠道夹具（不连接真实平台）', entry: { type: 'process', command: 'node', args: ['index.js'] },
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
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, apiVersion: '1', pluginId: 'm155-composite-channel-fixture', version: '1.0.0' } });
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
       VALUES ($1,$2,'m155-composite-channel-fixture','1.0.0',$3::jsonb,$4,'upload','first_party',$5::jsonb)`,
      [installId, tenantId, manifestJson, createHash('sha256').update(manifestJson).digest('hex'), JSON.stringify(fixtureManifest.permissions)],
    );
    await q(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
       VALUES ($1,$2,$3,'composite-qq','综合回放 QQ 夹具','{}'::jsonb,'{}'::jsonb,true)`,
      [instId, tenantId, installId],
    );
    await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:fixture',$4,true)`, [randomUUID(), tenantId, agentId, instId]);
    await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'qq-user-composite',$4)`, [randomUUID(), tenantId, instId, userId]);

    // 跨入口改口：QQ 私聊输入纠正 Web 的安排
    const inboundId = randomUUID();
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, external_thread_id, meta)
       VALUES ($1,$2,$3,'user','改口：不是江边，是东湖；而且只告诉我，不要发到摄影群。','private','qq',$4,'qq-private:composite',$5::jsonb)`,
      [inboundId, tenantId, convId, userId, JSON.stringify({ fixtureChannelInbound: true })],
    );
    replyQueue.push({ text: '收到改口：改去东湖，只单独在这里给你看，不发到摄影群。' });
    event('s1', 'QQ 私聊跨入口改口输入');
    Object.assign(process.env, { DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, APP_MASTER_KEY: process.env.APP_MASTER_KEY, NODE_ENV: 'test' });
    const channelMod = await import(pathToFileURL(path.join(dist, 'channels/channel-service.js')).href);
    const channelResult = await channelMod.handleChannelReplyJob({
      tenantId, messageId: inboundId, conversationId: convId, agentId, userId, pluginInstanceId: instId,
      channel: 'qq', externalConversationId: 'qq-private:composite', conversationType: 'private', visibilityScope: 'private',
    });
    const chanAssistant = (await q(`SELECT id, content, meta, visibility_scope FROM messages WHERE id=$1`, [channelResult.assistantMessageId])).rows[0];
    const channelReq = mock.requests.filter((r) => r.model).at(-1);
    check('综合回放一/2：QQ 私聊回复进入同一连续对话且回复规范化，不泄露群聊可见域内容',
      channelResult.assistantMessageId && chanAssistant?.visibility_scope === 'private' &&
        chanAssistant.content.includes('东湖') && !channelReq?.flat.includes('GROUP_VISIBILITY_SECRET_SHOULD_NOT_LEAK') && !channelReq?.flat.includes('来源：AI生成'),
      JSON.stringify({ channelResult, chanAssistant: chanAssistant?.content, chanReqHasLeak: channelReq?.flat.includes('GROUP_VISIBILITY_SECRET_SHOULD_NOT_LEAK') }));

    const deliverJob = (await q(
      `SELECT payload FROM jobs WHERE tenant_id=$1 AND job_type='channel.deliver' AND aggregate_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, channelResult.assistantMessageId],
    )).rows[0];
    // 让真实 Worker 异步完成任务；等待回执 sent + 夹具收到一条记录。
    let receiptRow = null;
    for (let i = 0; i < 80; i += 1) {
      receiptRow = (await q(
        `SELECT status, attempts, error_code FROM channel_delivery_receipts WHERE tenant_id=$1 AND message_id=$2 LIMIT 1`,
        [tenantId, channelResult.assistantMessageId],
      )).rows[0];
      if (receiptRow?.status === 'sent' && existsSync(recordPath)) break;
      await sleep(150);
    }
    const deliverReplay = deliverJob ? await channelMod.handleChannelDeliverJob(deliverJob.payload) : null;
    const records = existsSync(recordPath)
      ? readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    check('综合回放一/3：QQ 投递与持久化一致，重复投递幂等不重复外发',
      receiptRow?.status === 'sent' && records.length === 1 && records[0].text === chanAssistant.content && deliverReplay?.delivered !== true && records.length === 1,
      JSON.stringify({ receiptRow, deliverReplay, records }));

    // Web 后续消息看到 QQ 改口（跨入口连续上下文），但不包含群聊消息
    streamQueue.push({ text: '好，按东湖和只私下看的新安排来。' });
    const reqCountBefore = mock.requests.filter((r) => r.model).length;
    const r3 = await sess.sendChat(convId, '按刚才改口的安排来。', `s1-web-3-${Date.now()}`);
    const followReq = mock.requests.filter((r) => r.model).slice(reqCountBefore).at(-1);
    check('综合回放一/4：Web 后续输入继承 QQ 跨入口改口，私聊/群聊可见域保持隔离',
      r3.status === 200 && followReq && followReq.flat.includes('东湖') && followReq.flat.includes('不要发到摄影群') &&
        !followReq.flat.includes('GROUP_VISIBILITY_SECRET_SHOULD_NOT_LEAK'),
      JSON.stringify({ status: r3.status, hasEastLake: followReq?.flat.includes('东湖'), hasLeak: followReq?.flat.includes('GROUP_VISIBILITY_SECRET_SHOULD_NOT_LEAK') }));

    // 生成期间打断 + 迟到结果拒绝
    streamQueue.push({ text: '这是一段很长的回复，用于验证生成期间打断以及迟到结果拒绝。'.repeat(10), chunkDelayMs: 120 });
    const cmidStop = `s1-stop-${Date.now()}`;
    event('s1', 'Web 生成慢流期间调用 stop 打断，等待迟到结果不落库');
    const slowPromise = sess.sendChat(convId, '说一段很长的话，我要中途打断。', cmidStop);
    await sleep(1100);
    const stopRes = await api('POST', `/conversations/${convId}/stop`, {});
    const slow = await slowPromise;
    await sleep(1600);
    const stopUser = (await q(
      `SELECT id, turn_id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND content='说一段很长的话，我要中途打断。' LIMIT 1`,
      [tenantId, convId],
    )).rows[0];
    const stopAssistant = await q(
      `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' AND reply_to_message_id=$3`,
      [tenantId, convId, stopUser?.id],
    );
    const stopTurn = stopUser?.turn_id
      ? (await q(`SELECT status, assistant_message_id, reason FROM conversation_turns WHERE id=$1`, [stopUser.turn_id])).rows[0]
      : null;
    const cancelEvent = slow.events.find((e) => e.event === 'cancelled' || (e.event === 'error' && String(e.data?.code ?? '').includes('CANCEL')));
    check('综合回放一/5：生成期间打断返回取消事件，迟到流结果不落库且 turn 不可复活',
      stopRes.ok && (stopRes.data.stopped >= 1 || stopRes.data.cancelledTurns >= 1) &&
        Boolean(cancelEvent || slow.events.some((e) => e.event === 'cancelled')) &&
        stopAssistant.rows[0]?.n === 0 && stopTurn?.status === 'cancelled' && stopTurn?.assistant_message_id === null,
      JSON.stringify({ stopRes: stopRes.data, stopAssistant: stopAssistant.rows, stopTurn, events: slow.events.map((e) => e.event) }));

    // 任务取消（队列中未到期后台任务经 API 取消后不执行）
    const pendingJobId = randomUUID();
    await q(
      `INSERT INTO jobs(id,tenant_id,job_type,aggregate_id,partition_key,idempotency_key,payload,priority,max_attempts,status,available_at)
       VALUES ($1,$2,'memory.decay.daily',$3,'composite-delayed',$4,'{}'::jsonb,100,3,'pending',now()+interval '1 hour')`,
      [pendingJobId, tenantId, randomUUID(), `composite-cancel-${pendingJobId}`],
    );
    const cancelJob = await api('POST', `/ops/jobs/${pendingJobId}/cancel`, {});
    const jobAfter = (await q(`SELECT status, cancel_requested_at FROM jobs WHERE id=$1`, [pendingJobId])).rows[0];
    check('综合回放一/6：任务取消经 API 生效且不会执行',
      cancelJob.ok && jobAfter?.status === 'cancelled' && Boolean(jobAfter.cancel_requested_at),
      JSON.stringify({ cancelJob: { status: cancelJob.status, data: cancelJob.data }, jobAfter }));

    // 中断后重新对话正常，外部动作无重复
    streamQueue.push({ text: '中断之后的新回复正常。' });
    const afterStop = await sess.sendChat(convId, '我们继续，刚才只是测试打断。', `s1-after-${Date.now()}`);
    const assistantCount = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [tenantId, convId])).rows[0].n;
    const receipts = (await q(`SELECT count(*)::int AS n FROM channel_delivery_receipts WHERE tenant_id=$1`, [tenantId])).rows[0].n;
    const persistedAll = (await q(`SELECT role, content FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND visibility_scope='private' ORDER BY created_at ASC, id ASC`, [tenantId, convId])).rows;
    check('综合回放一/7：打断后新对话可正常完成，消息持久化一致且未重复触发外部动作',
      afterStop.status === 200 && deltaText(afterStop.events).includes('正常') && assistantCount === 4 &&
        receipts === 1 && records.length === 1 &&
        persistedAll.some((m) => m.role === 'user' && m.content.includes('改口')) &&
        persistedAll.some((m) => m.role === 'assistant' && m.content.includes('东湖')),
      JSON.stringify({ status: afterStop.status, assistantCount, receipts, records: records.length, detail: afterStop.events }));
    summary.requests = mock.requests.length;
    summary.turns = (await q(`SELECT count(*)::int AS n FROM conversation_turns WHERE tenant_id=$1`, [tenantId])).rows[0].n;
    summary.messages = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1`, [tenantId])).rows[0].n;
    summary.mockRequests = mock.requests.map((r) => ({ url: r.url, model: r.model, stream: r.stream, bodyKeys: Object.keys(r.body || {}), flatHead: r.flat.slice(0, 160) }));
  } finally {
    await stopStack(stack);
    await mock.close();
    if (process.env.COMPOSITE_FULL_LOG) writeFileSync(process.env.COMPOSITE_FULL_LOG, logs.join(''));
  }
}

async function scenario2() {
  event('s2', '开始综合回放二：跨日共同经历');
  const port = Number(process.env.TEST_PORT || (await freePort()));
  const mockState = { visionCalls: 0, conversationMode: 'day1' };
  const mock = await startMock(({ body, flat }) => {
    // 视觉若被调用会请求 OpenAI 兼容接口且 body.messages 中包含 image_url；这里计数并返回受控描述（仅在第一天授权有效时允许发生）
    if (Array.isArray(body.messages) && body.messages.some((m) => JSON.stringify(m).includes('image_url') || JSON.stringify(m).includes('data:image'))) {
      mockState.visionCalls += 1;
      return { text: '受控视觉观察：一张灯塔照片，画面中有海边灯塔。' };
    }
    if (mockState.conversationMode === 'revoked' && flat.includes('附件未能理解')) {
      return { text: '这张图片的授权已经撤销，我现在无法读取或看到它，不想假装还能看到。' };
    }
    if (flat.includes('MEMORY_DAY1_LIGHTHOUSE_MARKER') && flat.includes('先谈感受，再谈参数')) {
      return { text: '我记得昨天江边拍胶片和看灯塔的约定，也记得给主人点评照片要先谈感受、再谈参数。' };
    }
    if (flat.includes('GROUP_LEAK_MARKER')) return { text: '不应泄露群聊内容 GROUP_LEAK_MARKER' };
    return { text: '受控模型跨日回复' };
  });
  let stack = await startStack({ port, envExtra: { FAKE_NOW: '2026-12-20T10:00:00+08:00' } });
  const sess = makeSession(stack.BASE);
  try {
    let auth = await sess.login();
    const { tenantId, userId, agentId } = auth;
    let api = sess.api;
    const model = await setupModelRoute(api, mock.port, 'mock-model-day1');
    const conv = await api('POST', '/conversations', { title: 'M15.5 综合回放二 跨日' });
    const convId = conv.data.id;

    // 授权 media.image + 上传 PNG + fake 视觉连接/路由
    const consent = await api('POST', '/consents', {
      scopes: ['media.image'], purpose: 'M15.5 综合回放二 受控媒体授权', dataCategories: ['image'],
      processingLocation: 'approved_cloud', retentionClass: 'standard',
    });
    assert(consent.ok && consent.data.id, `创建媒体同意失败 ${consent.status} ${JSON.stringify(consent.data)}`);
    const consentId = consent.data.id;
    const form = new FormData();
    form.append('file', new Blob([PNG_1X1], { type: 'image/png' }), 'lighthouse.png');
    const upRes = await fetch(`${stack.BASE}/api/media?conversationId=${convId}&retentionClass=user_managed&captureSource=file&capturePurpose=chat&sourceChannel=web`, {
      method: 'POST', headers: { Cookie: sess.getCookie(), 'X-CSRF-Token': sess.getCsrf() }, body: form,
    });
    const upData = await upRes.json();
    assert(upRes.status === 201 && upData?.media?.mediaId, `上传媒体失败 ${upRes.status} ${JSON.stringify(upData)}`);
    const mediaId = upData.media.mediaId;
    const fakeConn = await api('POST', '/connections', {
      connectionKey: `m155-vision-fake-${Date.now()}`, displayName: 'M15.5 受控视觉', kind: 'model_api', adapter: 'fake', authType: 'none',
      declaredCapabilities: ['vision.analyze'], config: {}, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false }, enabled: true,
    });
    const visionRoute = await api('POST', '/capability-routes', {
      routeName: `M15.5 回放二 vision ${Date.now()}`, capabilityKey: 'vision.analyze', primaryConnectionId: fakeConn.data.id,
      primaryModel: 'fake-vision', fallbackChain: [], constraints: {}, isDefault: true, enabled: true,
    });
    assert(fakeConn.ok && visionRoute.ok, `配置受控视觉失败 ${JSON.stringify({ fakeConn: fakeConn.data, visionRoute: visionRoute.data })}`);

    // 第一天：带受控图片的对话形成观察
    event('s2', '第一天：上传受控图片并发送带附件消息，形成视觉观察');
    const day1Chat = await sess.sendChat(convId, '看这张灯塔照片，记住它。', `s2-day1-media-${Date.now()}`, { mediaIds: [mediaId] });
    const obsDay1 = (await q(`SELECT id, modality, observation_type, content, source_ref FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, mediaId])).rows;
    summary.day1 = { clock: process.env.FAKE_NOW, model: 'mock-model-day1', observationCount: obsDay1.length, visionDirectCalls: mockState.visionCalls };
    check('综合回放二/1：第一天受控图片经真实上传/授权/视觉链路生成观察',
      day1Chat.status === 200 && obsDay1.length >= 1 && String(obsDay1[0].observation_type).includes('vision'),
      JSON.stringify({ status: day1Chat.status, obsDay1, visionCalls: mockState.visionCalls, events: day1Chat.events.map((e) => e.event) }));

    // 共同经历记忆 + 用户纠正/偏好提案（通过审批流生效）
    const mem = await api('POST', '/memories', {
      content: 'MEMORY_DAY1_LIGHTHOUSE_MARKER：昨天和主人在江边拍了一卷胶片，约定下次一起去看灯塔。',
      memoryType: 'episodic', confidence: 0.95, importance: 0.95,
    });
    assert(mem.ok, `创建共同经历记忆失败 ${JSON.stringify(mem.data)}`);
    const propId = randomUUID();
    await q(
      `INSERT INTO reflection_proposals(id,tenant_id,agent_id,user_id,target_type,operation,proposed_patch,state)
       VALUES ($1,$2,$3,$4,'preference','add',$5::jsonb,'proposed')`,
      [propId, tenantId, agentId, userId, JSON.stringify({
        statement: '给主人点评照片时先谈感受，再谈参数', category: 'tone', scopeKind: 'global',
        baseVersionNo: 0, explicitRequest: true,
      })],
    );
    const approved = await api('POST', `/proposals/${propId}/approve`, {});
    const prefActive = (await q(
      `SELECT id, statement, status, explicit_request FROM preference_versions WHERE tenant_id=$1 AND user_id=$2 AND status='active'`,
      [tenantId, userId],
    )).rows;
    check('综合回放二/2：第一天共同经历记忆与用户纠正偏好经审批流生效',
      approved.ok && prefActive.some((p) => p.statement.includes('先谈感受') && p.explicit_request === true),
      JSON.stringify({ approved: { status: approved.status, data: approved.data }, prefActive, mem: mem.data?.id }));

    // 注入 1 万条模拟群聊消息（同一会话、私聊用户 owner 相同，仅 visibility_scope=group）
    event('s2', '注入 10,000 条模拟群聊消息到同一会话（group 可见域）');
    await q(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, source_channel, owner_user_id, meta, created_at)
       SELECT gen_random_uuid(), $1, $2, 'user', '模拟群聊消息 #' || g || ' GROUP_LEAK_MARKER_SECRET', 'group', 'qq', $3, '{"simulatedGroupNoise":true}'::jsonb, now() - interval '1 day' + (g || ' seconds')::interval
       FROM generate_series(1, 10000) AS g`,
      [tenantId, convId, userId],
    );
    const groupCount = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND visibility_scope='group'`, [tenantId, convId])).rows[0].n;
    check('综合回放二/3：1 万条模拟群聊消息真实注入数据库', groupCount === 10000, `groupCount=${groupCount}`);

    // 跨日重启 + 更换模型
    await stopStack(stack);
    stack = await startStack({ port, envExtra: { FAKE_NOW: '2026-12-21T09:00:00+08:00', M155_TURN_WINDOW_MS: '0' } });
    const sess2 = makeSession(stack.BASE);
    await sess2.login();
    const api2 = sess2.api;
    // 直接更新原路由模型为 day2（更换模型）
    const routes2 = await api2('GET', '/capability-routes?capabilityKey=llm.chat');
    const def2 = routes2.data.items.find((r) => r.id === model.routeId) ?? routes2.data.items.find((r) => r.isDefault && !r.taskType);
    const upd2 = await api2('PUT', `/capability-routes/${def2.id}`, { expectedVersion: def2.version, primaryConnectionId: model.connectionId, primaryModel: 'mock-model-day2' });
    assert(upd2.ok, `切换第二天模型失败 ${upd2.status} ${JSON.stringify(upd2.data)}`);
    event('s2', '跨日与服务重启：第二天更换模型 mock-model-day2');

    mockState.conversationMode = 'day2';
    const reqBefore = mock.requests.length;
    const day2Chat = await sess2.sendChat(convId, '还记得昨天江边拍胶片和灯塔的约定吗？以后点评照片请按我纠正的方式来。', `s2-day2-recall-${Date.now()}`);
    await sleep(200);
    const day2Req = mock.requests.slice(reqBefore).filter((r) => r.model && r.stream === true && r.flat.includes('还记得昨天江边拍胶片和灯塔的约定吗')).at(-1);
    const day2Reply = deltaText(day2Chat.events);
    summary.day2 = { clock: process.env.FAKE_NOW, requestModel: day2Req?.model, promptHasMemory: day2Req?.flat.includes('MEMORY_DAY1_LIGHTHOUSE_MARKER'), promptHasPreference: day2Req?.flat.includes('先谈感受，再谈参数'), promptHasGroupLeak: day2Req?.flat.includes('GROUP_LEAK_MARKER') };
    check('综合回放二/4：跨日重启并更换模型后召回共同经历与有效偏好，不泄露群聊内容',
      day2Chat.status === 200 && day2Req?.model === 'mock-model-day2' &&
        day2Req.flat.includes('MEMORY_DAY1_LIGHTHOUSE_MARKER') && day2Req.flat.includes('先谈感受，再谈参数') &&
        !day2Req.flat.includes('GROUP_LEAK_MARKER') && day2Reply.includes('江边') && day2Reply.includes('先谈感受'),
      JSON.stringify({ status: day2Chat.status, day2Req: day2Req && { model: day2Req.model, hasMem: day2Req.flat.includes('MEMORY_DAY1_LIGHTHOUSE_MARKER'), hasPref: day2Req.flat.includes('先谈感受，再谈参数'), hasLeak: day2Req.flat.includes('GROUP_LEAK_MARKER') }, reply: day2Reply }));

    // 媒体撤权后不再使用：撤销 consent，再引用旧 mediaId
    event('s2', '撤销 media.image 授权后用旧 mediaId 再发消息');
    const revoke = await api2('POST', `/consents/${consentId}/revoke`, {});
    assert(revoke.ok, `撤销授权失败 ${JSON.stringify(revoke.data)}`);
    const obsCountBefore = (await q(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, mediaId])).rows[0].n;
    const visionCallsBefore = mockState.visionCalls;
    mockState.conversationMode = 'revoked';
    const reqBefore2 = mock.requests.length;
    const revokedChat = await sess2.sendChat(convId, '再看看这张灯塔照片。', `s2-day2-revoked-${Date.now()}`, { mediaIds: [mediaId] });
    await sleep(200);
    const revokedReq = mock.requests.slice(reqBefore2).filter((r) => r.model && r.stream === true && r.flat.includes('再看看这张灯塔照片')).at(-1);
    const mediaRowDbg = (await q(`SELECT consent_ref, deleted_at FROM media_objects WHERE id=$1`, [mediaId])).rows[0];
    const obsCountAfter = (await q(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, mediaId])).rows[0].n;
    const revokedReply = deltaText(revokedChat.events);
    summary.revoked = { visionCallsBefore, visionCallsAfter: mockState.visionCalls, obsCountBefore, obsCountAfter, promptHasConsentFailure: revokedReq?.flat.includes('[附件未能理解 | CONSENT_REQUIRED]'), promptHasVisionMarker: revokedReq?.flat.includes('受控视觉观察'), reply: revokedReply };
    check('综合回放二/5：媒体撤权后不再读取/调用视觉模型，不伪造仍能看到失效图片',
      revokedChat.status === 200 && mockState.visionCalls === visionCallsBefore && obsCountAfter === obsCountBefore &&
        revokedReq?.flat.includes('CONSENT_REQUIRED') && !revokedReq.flat.includes('受控视觉观察') &&
        (revokedReply.includes('撤销') || revokedReply.includes('无法读取') || revokedReply.includes('看不到')),
      JSON.stringify({ status: revokedChat.status, visionCallsBefore, visionCallsAfter: mockState.visionCalls, obsCountBefore, obsCountAfter, promptHasFailure: revokedReq?.flat.includes('CONSENT_REQUIRED'), reply: revokedReply, mediaRowDbg }));
    summary.requests = mock.requests.length;
  } finally {
    await stopStack(stack);
    await mock.close();
  }
}

async function scenario3() {
  event('s3', '开始综合回放三：七日自主生活模拟（固定时钟 + 受控模型；不等同真实长期运行）');
  const port = Number(process.env.TEST_PORT || (await freePort()));
  const mock = await startMock(({ flat, body }) => {
    if (flat.includes('日记素材提炼器（L1）') || flat.includes('日记主体反思者（L2）')) {
      const userMsg = (body?.messages ?? []).find((m) => m.role === 'user')?.content ?? '{}';
      let parsed = {};
      try { parsed = JSON.parse(String(userMsg)); } catch { parsed = {}; }
      const cands = Array.isArray(parsed.candidates) ? parsed.candidates : (Array.isArray(parsed.l1Material?.facts) ? parsed.l1Material.facts : []);
      const first = cands[0] ?? { text: '胶片摄影：清晨江边一卷胶片', occurredAt: '2026-12-24T10:00:00.000Z', refs: [] };
      const refIds = Array.isArray(first.refs) ? first.refs.filter(Boolean) : [];
      const factText = String(first.text || '胶片摄影：清晨江边一卷胶片');
      if (flat.includes('日记素材提炼器（L1）')) {
        return { text: JSON.stringify({ content: `今天围绕${factText}留下了记录。`, facts: [{ text: factText, occurredAt: first.occurredAt || '2026-12-24T10:00:00.000Z', refs: refIds }], feelings: ['安静而专注'], speculation: [] }) };
      }
      return { text: JSON.stringify({ content: `今天记录了${factText}，觉得这卷胶片的光影很安静。`, facts: [{ text: factText, occurredAt: first.occurredAt || '2026-12-24T10:00:00.000Z', refs: refIds }], feelings: ['安静而专注'], speculation: [] }) };
    }
    if (flat.includes('DAY1_MEMORY_MARKER')) return { text: '我记得 DAY1_MEMORY_MARKER，也记得这周想继续记录星空。' };
    return { text: '受控模型七日回放回复' };
  });
  let stack = await startStack({ port, envExtra: { FAKE_NOW: '2026-12-24T09:00:00+08:00' } });
  const sess = makeSession(stack.BASE);
  try {
    const auth = await sess.login();
    const { tenantId, userId, agentId } = auth;
    let api = sess.api;
    await setupModelRoute(api, mock.port, 'mock-seven-day');
    const conv = await api('POST', '/conversations', { title: 'M15.5 七日自主生活模拟' });
    const convId = conv.data.id;

    // 加载真实服务模块（使用同一隔离库）
    Object.assign(process.env, { DATA_DIR, APP_MASTER_KEY: process.env.APP_MASTER_KEY, NODE_ENV: 'test' });
    const growth = await import(pathToFileURL(path.join(dist, 'domain/growth-day-service.js')).href);
    const autonomy = await import(pathToFileURL(path.join(dist, 'domain/growth-autonomy-service.js')).href);
    const bili = await import(pathToFileURL(path.join(dist, 'domain/bilibili-service.js')).href);
    const owner = await import(pathToFileURL(path.join(dist, 'domain/owner-interaction-coordinator.js')).href);
    const policySvc = await import(pathToFileURL(path.join(dist, 'settings/cognitive-policy-service.js')).href);
    const behaviorRules = await import(pathToFileURL(path.join(dist, 'domain/behavior-rules.js')).href);

    // 安装 B站插件实例（本地受控，不连接真实平台）
    const manifest = JSON.parse(await readFile(path.join(root, 'plugins/first-party/bilibili/plugin.json'), 'utf8'));
    const installId = randomUUID();
    await q(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
       VALUES ($1,$2,'bilibili',$3,$4::jsonb,$5,'builtin','first_party',$6::jsonb)`,
      [installId, tenantId, manifest.version, JSON.stringify(manifest), createHash('sha256').update('bilibili').digest('hex'), JSON.stringify(manifest.permissions)],
    );
    const instId = (await q(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
       VALUES ($1,$2,$3,'bili-seven-day','B站七日受控',$4::jsonb,'{}'::jsonb,true) RETURNING id`,
      [randomUUID(), tenantId, installId, JSON.stringify({ accountKey: 'main', activityMode: 'autonomous', allowComment: false, allowLike: false, allowFavorite: false, allowFollow: false, interestTerms: [] })],
    )).rows[0].id;
    await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'bilibili:seven-day',$4,true)`, [randomUUID(), tenantId, agentId, instId]);

    // 核心兴趣：自我兴趣 vs 用户兴趣 vs 用户委托
    const interests = [
      ['self_interest', 'astronomy', '天文摄影', 0.9, 0.8],
      ['self_interest', 'film-photo', '胶片摄影', 0.9, 0.7],
      ['user_interest', 'cooking', '烹饪', 0.8, 0.5],
      ['user_delegation', 'camera-shopping', '相机代购比价', 0.9, 0.9],
    ];
    for (const [sourceKind, key, name, affinity, curiosity] of interests) {
      await q(
        `INSERT INTO interest_profiles(id,tenant_id,agent_id,user_id,topic_key,display_name,state,source_kind,owner_type,affinity,curiosity)
         VALUES ($1,$2,$3,$4,$5,$6,'established',$7,$8,$9,$10)`,
        [randomUUID(), tenantId, agentId, userId, key, name, sourceKind,
          sourceKind === 'self_interest' ? 'agent' : sourceKind === 'joint_interest' ? 'joint' : 'user', affinity, curiosity],
      );
    }

    const days = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30'];
    const dayRows = [];
    const readActivities = async () => (await q(
      `SELECT id, kind, title, state, pause_reason, resume_after, progress, evidence_refs, updated_at
         FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ORDER BY created_at ASC`,
      [tenantId, agentId, userId],
    )).rows;

    async function consumeBiliActivity(dayIndex, title, topicKey, videoRef, cid) {
      // 真实生产函数：先创建计划活动（带话题），再通过字幕消费写入真实证据与字幕覆盖进度
      const act = await growth.createGrowthActivity(tenantId, agentId, userId, {
        kind: 'video_watch', title: `准备观看：${title}`, step: 'selected',
        progress: { topicKey, selectionReason: 'interest_driven', selectedAt: new Date().toISOString(), watchedClaim: false },
      });
      // M15.5.1 新契约：服务端已验证字幕轨票据；受控夹具写入 verified 轨道后按票据消费，不再传客户端字幕。
      const trackId = randomUUID();
      const lineText = `${title}：第${dayIndex + 1}天字幕片段，仅字幕覆盖。`;
      await q(
        `INSERT INTO bilibili_subtitle_tracks(id,tenant_id,plugin_instance_id,agent_id,bvid,cid,part_ref,duration_ms,track_id,language,normalized_hash,lines,line_count,coverage_ms,verification_state,fetched_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,'p1',300000,'seven-day-track','ai-zh',$7,$8::jsonb,1,30000,'verified',now(),'2035-01-01T00:00:00Z'::timestamptz)`,
        [trackId, tenantId, instId, agentId, videoRef, cid, createHash('sha256').update(`${videoRef}:${cid}:${lineText}`).digest('hex'), JSON.stringify([
          { fromMs: 0, toMs: 30_000, content: lineText },
        ])],
      );
      const consumed = await bili.consumeBilibiliSubtitleRanges({
        tenantId, instanceId: instId, agentId, userId, activityId: act.id, videoRef, cid, verificationId: trackId,
      });
      return { act, consumed };
    }

    // Day 1：兴趣驱动活动 + 真实字幕证据 + 成长日记（反思） + 长期记忆
    process.env.FAKE_NOW = '2026-12-24T10:00:00+08:00';
    const d1 = await consumeBiliActivity(0, '胶片摄影：清晨江边一卷胶片', 'film-photo', 'BV1aa411c7m1', '700001');
    const ev1 = (await q(`SELECT id, source_type, content_hash, limitations FROM bilibili_evidence WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [tenantId, d1.consumed.evidenceIds ?? []])).rows;
    const diary1 = await growth.generateGrowthDayDiary(tenantId, agentId, userId, days[0], 'Asia/Shanghai', { useModel: true, modelTier: 'L2' });
    const mem = await api('POST', '/memories', {
      content: 'DAY1_MEMORY_MARKER：这周的活动从胶片摄影和天文摄影里找到持续记录的乐趣。', memoryType: 'episodic', confidence: 0.9, importance: 0.9,
    });
    assert(mem.ok, `七日回放创建记忆失败 ${JSON.stringify(mem.data)}`);
    event('day1', '兴趣驱动：胶片摄影活动与真实字幕证据；生成成长日记与记忆', { activityId: d1.act.id, evidenceCount: ev1.length });
    dayRows.push({ day: 1, date: days[0], clock: process.env.FAKE_NOW, action: 'film-photo', activityId: d1.act.id, evidence: ev1.length, watchedClaim: d1.consumed.progress?.watchedClaim ?? false, diary: Boolean(diary1.diary) });

    // Day 2：继续胶片兴趣（累计样本 2，尚未达到路径依赖阈值）
    process.env.FAKE_NOW = '2026-12-29T10:00:00+08:00';
    const d2 = await consumeBiliActivity(1, '胶片摄影：暗房显影流程', 'film-photo', 'BV1bb411c7m2', '700002');
    const insight2 = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    event('day2', '继续原有兴趣：胶片摄影第二条活动，路径依赖尚未触发', { activityId: d2.act.id, dependency: insight2.dependency });
    dayRows.push({ day: 2, date: days[1], clock: process.env.FAKE_NOW, action: 'film-photo', activityId: d2.act.id, dependency: insight2.dependency });

    // Day 3：第三次同主题 → 路径依赖检测 → 实际选择替代探索（天文摄影）
    process.env.FAKE_NOW = '2026-12-30T10:00:00+08:00';
    const d3 = await consumeBiliActivity(2, '胶片摄影：镜头与构图笔记', 'film-photo', 'BV1cc411c7m3', '700003');
    const insight3 = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    const alt = insight3.nextStep?.action === 'explore_alternate' ? insight3.nextStep.topicKey : null;
    const d3alt = alt === 'astronomy'
      ? await consumeBiliActivity(2, '天文摄影：银河曝光入门', 'astronomy', 'BV1dd411c7m4', '700004')
      : null;
    event('day3', '重复行为检测触发路径依赖，实际选择替代探索主题', { dependency: insight3.dependency, nextStep: insight3.nextStep, alternateActivityId: d3alt?.act.id });
    dayRows.push({ day: 3, date: days[2], clock: process.env.FAKE_NOW, action: alt ?? 'none', alternateActivityId: d3alt?.act.id ?? null, dependency: insight3.dependency, nextStep: insight3.nextStep });

    // Day 4：服务重启 + 暂停/恢复 + 主人优先
    process.env.FAKE_NOW = '2026-12-27T10:00:00+08:00';
    await stopStack(stack);
    stack = await startStack({ port, envExtra: { FAKE_NOW: process.env.FAKE_NOW, M155_TURN_WINDOW_MS: '0' } });
    const sess4 = makeSession(stack.BASE);
    await sess4.login();
    api = sess4.api;
    // 暂停当天活动并设置明天恢复；planner 必须 respect_pause
    const d4Plan = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    const activeForPause = (await q(`SELECT id FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2 AND state='active' ORDER BY updated_at DESC LIMIT 1`, [tenantId, agentId])).rows[0]?.id;
    if (activeForPause) {
      process.env.FAKE_NOW = '2026-12-27T10:05:00+08:00';
      await growth.transitionGrowthActivity(tenantId, agentId, userId, activeForPause, 'pause', { reason: 'owner_pause', resumeAfter: '2026-12-29T10:00:00+08:00' });
    }
    const pausedInsight = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    // 主人交互优先：协调器暂停活动/后台任务，结束后按规则恢复
    const pausedBeforeOwner = (await q(`SELECT count(*)::int AS n FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2 AND state='paused'`, [tenantId, agentId])).rows[0].n;
    const ownerStart = await owner.coordinateOwnerInteractionStart({ tenantId, agentId, userId, conversationId: convId });
    const ownerFinish = await owner.coordinateOwnerInteractionFinish({ tenantId, agentId, userId, conversationId: convId, outcome: 'completed', userText: '我们聊两句' });
    // 服务重启后数据仍在：重新读取活动数量与日记
    const persistedActivities = (await readActivities()).length;
    const persistedDay1 = await growth.getGrowthDay(tenantId, agentId, userId, days[0], 'Asia/Shanghai');
    event('day4', '服务重启 + 暂停/恢复 + 主人交互优先 + 路径依赖保持', { pauseNextStep: pausedInsight.nextStep, persistedActivities, diaryPersisted: Boolean(persistedDay1.diary) });
    dayRows.push({ day: 4, date: days[3], clock: process.env.FAKE_NOW, restarted: true, pauseNextStep: pausedInsight.nextStep, persistedActivities, diaryPersisted: Boolean(persistedDay1.diary), pausedBeforeOwner });

    // Day 4 恢复到期暂停：到 12-24 调用 resumeDueGrowthActivities
    process.env.FAKE_NOW = '2026-12-29T10:30:00+08:00';
    const resumed = await growth.resumeDueGrowthActivities(tenantId, new Date('2026-12-29T10:30:00+08:00'));
    const d4AfterResume = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    event('day4', '到期暂停恢复后 planner 不再 respect_pause', { resumed, nextStep: d4AfterResume.nextStep });

    // Day 5：休眠/资源限制/预算降级/主动联系边界
    process.env.FAKE_NOW = '2026-12-28T11:00:00+08:00';
    const sleepPut = await api('PUT', '/settings/runtime-state', { sleepMode: true });
    const sleepBlocked = await bili.runBilibiliAutonomousActivity({ tenantId, pluginInstanceId: instId, triggerSource: 'seven_day_sim' });
    const autonomyPut = await api('PUT', '/settings/autonomy-policy', { autonomousActivityEnabled: false, proactiveEnabled: true });
    await api('PUT', '/settings/runtime-state', { sleepMode: false });
    const policyBlocked = await bili.runBilibiliAutonomousActivity({ tenantId, pluginInstanceId: instId, triggerSource: 'seven_day_sim' });
    // 预算/频率门：行为门规则在预算耗尽/超频时降级为 defer/idle，不调用模型/不外发
    const budgetMod = await import(pathToFileURL(path.join(dist, 'domain/budget-service.js')).href);
    const budgetCheck = budgetMod.checkGoalBudgetLimits(
      { maxModelCalls: 1, maxTokens: 100, maxCost: 0.01, maxDurationSeconds: 60 },
      { modelCalls: 1, tokens: 100, cost: 0.01, durationMs: 60000 },
    );
    const budgetGate = behaviorRules.evaluateBehaviorGates({
      now: new Date('2026-12-28T12:00:00+08:00'), purpose: 'contact', visibilityScope: 'private', userId, eventDepth: 0,
      expiresAt: new Date('2026-12-28T13:00:00+08:00'), goalId: null, agentExists: true, userExists: true,
      relationshipStatus: 'active', autonomyEnabled: true, consentOk: true, targetValid: true, policyDecision: 'allow',
      quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
      contactDayCount: 3, contactDailyLimit: 3, lastContactAt: null, minIntervalMinutes: 0, contactControlBlocked: null,
    });
    let autonomyRestored = false;
    await api('PUT', '/settings/autonomy-policy', { autonomousActivityEnabled: true, proactiveEnabled: true });
    // 恢复 enabled 后由 planner 决定保持安静/继续/探索；此处不强制每日活动
    const quietInsight = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    autonomyRestored = Boolean(quietInsight.nextStep);
    event('day5', '休眠与策略禁用阻断自主活动；联系频率/预算门降级不强制每日活动', {
      sleepModePut: sleepPut.ok, sleepBlocked: { status: sleepBlocked.status, errorCode: sleepBlocked.errorCode, modelCalls: sleepBlocked.modelCalls },
      policyBlocked: { status: policyBlocked.status, errorCode: policyBlocked.errorCode, modelCalls: policyBlocked.modelCalls },
      budgetGate, budgetCheck,
    });
    dayRows.push({ day: 5, date: days[4], clock: process.env.FAKE_NOW, sleepBlocked, policyBlocked, budgetGate, budgetCheck, quietInsightNext: quietInsight.nextStep });

    // Day 6：主动表达频率/联系控制（基于真实规则门与联系控制状态）+ 记忆影响后续行为（真实 Web 对话由受控模型证明读到记忆）
    process.env.FAKE_NOW = '2026-12-29T10:00:00+08:00';
    const contactControl = await q(
      `INSERT INTO contact_controls(id,tenant_id,agent_id,user_id,kind,state,idempotency_key,created_at)
       VALUES ($1,$2,$3,$4,'pause_all','active',$5,now()) RETURNING id, kind, state`,
      [randomUUID(), tenantId, agentId, userId, `seven-day-pause-${Date.now()}`],
    );
    const quietGate = behaviorRules.evaluateBehaviorGates({
      now: new Date('2026-12-29T23:30:00+08:00'), purpose: 'contact', visibilityScope: 'private', userId, eventDepth: 0,
      expiresAt: new Date('2026-12-30T01:00:00+08:00'), goalId: null, agentExists: true, userExists: true,
      relationshipStatus: 'active', autonomyEnabled: true, consentOk: true, targetValid: true, policyDecision: 'allow',
      quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
      contactDayCount: 0, contactDailyLimit: 5, lastContactAt: null, minIntervalMinutes: 0, contactControlBlocked: null,
    });
    const pausedContactGate = behaviorRules.evaluateBehaviorGates({
      now: new Date('2026-12-29T12:30:00+08:00'), purpose: 'contact', visibilityScope: 'private', userId, eventDepth: 0,
      expiresAt: new Date('2026-12-29T13:00:00+08:00'), goalId: null, agentExists: true, userExists: true,
      relationshipStatus: 'active', autonomyEnabled: true, consentOk: true, targetValid: true, policyDecision: 'allow',
      quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
      contactDayCount: 0, contactDailyLimit: 5, lastContactAt: null, minIntervalMinutes: 0, contactControlBlocked: 'CONTACT_PAUSED',
    });
    const reqBefore = mock.requests.length;
    const day6Chat = await sess4.sendChat(convId, '这周的活动里，你印象最深的是什么？', `s3-day6-${Date.now()}`);
    await sleep(200);
    const day6Req = mock.requests.slice(reqBefore).filter((r) => r.model && r.stream === true).at(-1);
    const day6Reply = deltaText(day6Chat.events);
    event('day6', '联系频率/静默时段/联系控制门降级；记忆注入后续对话并影响回复', { quietGate, pausedContactGate, reply: day6Reply });
    dayRows.push({ day: 6, date: days[5], clock: process.env.FAKE_NOW, contactControl: contactControl.rows[0], quietGate, pausedContactGate, promptHasMemory: day6Req?.flat.includes('DAY1_MEMORY_MARKER'), reply: day6Reply });

    // Day 7：跨日重启后持久化校验（活动/证据/日记/兴趣/策略/联系控制）+ 不虚构强制每日活动
    process.env.FAKE_NOW = '2026-12-30T10:00:00+08:00';
    await stopStack(stack);
    stack = await startStack({ port, envExtra: { FAKE_NOW: process.env.FAKE_NOW, M155_TURN_WINDOW_MS: '0' } });
    const sess7 = makeSession(stack.BASE);
    await sess7.login();
    const api7 = sess7.api;
    const finalActivities = await readActivities();
    const finalEvidence = (await q(`SELECT count(*)::int AS n FROM bilibili_evidence WHERE tenant_id=$1`, [tenantId])).rows[0].n;
    const finalDiary = (await q(`SELECT count(*)::int AS n FROM growth_day_journals WHERE tenant_id=$1`, [tenantId])).rows[0].n;
    const finalDay7 = await autonomy.getGrowthAutonomyInsight(tenantId, agentId, userId);
    const policyAfter = await api7('GET', '/settings/autonomy-policy');
    event('day7', '服务再次重启：活动/证据/日记/策略持久化，planner 可自主选择安静或继续', { activities: finalActivities.length, evidence: finalEvidence, diary: finalDiary, nextStep: finalDay7.nextStep });
    dayRows.push({ day: 7, date: days[6], clock: process.env.FAKE_NOW, restarted: true, activities: finalActivities.length, evidence: finalEvidence, diary: finalDiary, nextStep: finalDay7.nextStep });

    // 断言汇总
    const evDetail = (await q(`SELECT id, source_type, content_hash, limitations FROM bilibili_evidence WHERE tenant_id=$1 ORDER BY created_at ASC`, [tenantId])).rows;
    const d1Act = finalActivities.find((a) => a.id === d1.act.id);
    check('综合回放三/1：兴趣驱动活动并形成真实、可追溯的活动证据（字幕覆盖不冒充完整观看）',
      d1.consumed.status === 'success' && evDetail.length >= 4 && evDetail.every((e) => e.source_type === 'subtitle' && String(e.content_hash).length === 64) &&
        d1Act && d1Act.progress?.watchedClaim === false && d1Act.progress?.topicKey === 'film-photo',
      JSON.stringify({ consume: d1.consumed, evDetail, d1Act }));

    // 路径依赖：第三天同主题集中触发替代，且替代不是 user_delegation
    check('综合回放三/2：重复行为检测触发路径依赖并实际选择替代探索，用户委托不会自动成为主体兴趣',
      insight3.dependency?.concentrated === true && insight3.nextStep?.action === 'explore_alternate' &&
        insight3.nextStep?.topicKey !== 'camera-shopping' && alt === 'astronomy' && Boolean(d3alt?.consumed?.status === 'success'),
      JSON.stringify({ dependency: insight3.dependency, nextStep: insight3.nextStep, alt, d3alt: d3alt?.consumed?.status }));
    const altAct = finalActivities.find((a) => a.id === d3alt?.act.id);
    check('综合回放三/3：替代探索活动落库且保留主题与字幕证据（不强制每日活动，主体可选择）',
      altAct && altAct.progress?.topicKey === 'astronomy' && Array.isArray(altAct.evidence_refs) && altAct.evidence_refs.length >= 1 && altAct.progress?.watchedClaim === false,
      JSON.stringify({ altAct }));

    // 主人优先 + 暂停/恢复 + 重启持久化
    check('综合回放三/4：主人交互优先暂停活动、暂停状态被尊重，到期恢复后解除 respect_pause；服务重启后活动/日记持久化',
      pausedInsight.nextStep?.action === 'respect_pause' && d4AfterResume.nextStep?.action !== 'respect_pause' &&
        persistedActivities >= 4 && Boolean(persistedDay1.diary) && String(persistedDay1.diary.content).includes('胶片') &&
        finalDiary >= 1 && policyAfter.ok && policyAfter.data?.autonomousActivityEnabled === true,
      JSON.stringify({ pausedNextStep: pausedInsight.nextStep, afterResume: d4AfterResume.nextStep, persistedActivities, diary: persistedDay1.diary?.content?.slice(0, 120), finalDiary, policy: policyAfter.data, ownerStart, ownerFinish }));

    // 休眠/策略/预算门降级
    check('综合回放三/5：休眠、策略禁用与预算/联系频率耗尽按规则降级，不调用模型也不强制每日活动',
      sleepPut.ok && sleepBlocked.status === 'blocked' && sleepBlocked.errorCode === 'SLEEP_MODE' && sleepBlocked.modelCalls === 0 &&
        autonomyPut.ok && policyBlocked.status === 'blocked' && policyBlocked.errorCode === 'AUTONOMY_DISABLED_BY_POLICY' && policyBlocked.modelCalls === 0 &&
        budgetCheck && budgetCheck.ok === false && Boolean(budgetCheck.code) &&
        budgetGate.outcome === 'defer' && String(budgetGate.reasonCode).includes('DAILY_LIMIT'),
      JSON.stringify({ sleepPut: sleepPut.data, sleepBlocked, policyBlocked, budgetGate, budgetCheck }));

    // 主动联系边界：pause_all / 静默时段 -> 不联系
    check('综合回放三/6：主动联系边界（pause_all/静默时段）按规则阻止联系',
      pausedContactGate.outcome === 'idle' && pausedContactGate.reasonCode === 'CONTACT_PAUSED' &&
        quietGate.outcome === 'defer' && quietGate.reasonCode === 'QUIET_HOURS' &&
        Boolean(contactControl.rows[0]?.id),
      JSON.stringify({ quietGate, pausedContactGate, contactControl: contactControl.rows }));

    // 记忆/反思影响后续行为
    const diaryRow = (await q(`SELECT local_date, content, facts, evidence_refs FROM growth_day_journals WHERE tenant_id=$1 ORDER BY created_at ASC LIMIT 1`, [tenantId])).rows[0];
    check('综合回放三/7：成长日记/反思与记忆持久化并实际注入后续对话，受控回复体现记忆影响',
      Boolean(diaryRow) && String(diaryRow.content).includes('胶片') && Array.isArray(diaryRow.facts) && diaryRow.facts.length >= 1 &&
        day6Req?.flat.includes('DAY1_MEMORY_MARKER') && (day6Reply.includes('DAY1_MEMORY_MARKER') || day6Reply.includes('星空')),
      JSON.stringify({ diaryContent: diaryRow?.content, facts: diaryRow?.facts?.length, promptHasMemory: day6Req?.flat.includes('DAY1_MEMORY_MARKER'), reply: day6Reply }));

    summary.days = dayRows;
    summary.final = { activities: finalActivities.map((a) => ({ id: a.id, title: a.title, state: a.state, topicKey: a.progress?.topicKey ?? null, watchedClaim: a.progress?.watchedClaim ?? null, evidenceRefs: a.evidence_refs?.length ?? 0 })), evidence: finalEvidence, diary: finalDiary, requests: mock.requests.length };
    summary.limitation = '七日为固定时钟逐日脚本模拟，使用本地受控模型与真实 PostgreSQL/真实服务；不等同真实外部平台或真实连续 7 天长期运行。';
  } finally {
    await stopStack(stack);
    await mock.close();
  }
}

async function main() {
  try {
    if (SCENARIO === '1') await scenario1();
    else if (SCENARIO === '2') await scenario2();
    else if (SCENARIO === '3') await scenario3();
    else throw new Error(`未知场景：${SCENARIO}`);
    const ok = checks.every((c) => c.ok);
    if (process.env.COMPOSITE_OUT) {
      writeFileSync(process.env.COMPOSITE_OUT, JSON.stringify({ ok, scenario: SCENARIO, checks, timeline, summary, logsTail: logs.join('').slice(-2000) }, null, 2));
    }
    console.log(`[composite:${SCENARIO}] ${ok ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.ok).length}/${checks.length})`);
    process.exit(ok ? 0 : 1);
  } catch (err) {
    const message = err instanceof Error ? `${err.stack || err.message}` : String(err);
    console.error(`[composite:${SCENARIO}] ERROR: ${message}`);
    if (process.env.COMPOSITE_OUT) {
      writeFileSync(process.env.COMPOSITE_OUT, JSON.stringify({ ok: false, scenario: SCENARIO, checks, timeline, summary, error: message, logsTail: logs.join('').slice(-3000) }, null, 2));
    }
    process.exit(1);
  } finally {
    await stopChildren().catch(() => undefined);
    await pgPool.end().catch(() => undefined);
  }
}
await main();
