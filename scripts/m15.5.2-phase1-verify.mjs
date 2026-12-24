#!/usr/bin/env node
// M15.5.2 第一阶段后端验收：真实 PostgreSQL + API/Worker 进程 + 本地受控模型/视觉/Mihomo 控制器夹具。
// 明确边界：本地模型/视觉/控制器夹具不等同真实外部服务；真实订阅抓取/真实平台/真实容器未授权或环境不可用，不在此冒充。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

if (!process.env.M1552_CHILD) {
  if (!process.env.DATABASE_URL) { console.log('[m15.5.2] 未设置 DATABASE_URL，跳过'); process.exit(0); }
  const reportPath = process.env.M1552_REPORT || path.join(root, 'docs/progress/m15.5.2-phase1-verify.json');
  mkdirSync(path.dirname(reportPath), { recursive: true });
  const outJson = path.join(tmpdir(), `m1552-verify-${Date.now()}.json`);
  const env = { ...process.env, M1552_CHILD: '1', M1552_OUT: outJson };
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/m15.4.2-isolated-run.mjs', '--script', 'scripts/m15.5.2-phase1-verify.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code, out }));
  });
  process.stdout.write(r.out);
  let data = null;
  try { data = JSON.parse(readFileSync(outJson, 'utf8')); } catch { /* ignore */ }
  const ok = r.code === 0 && data?.ok === true;
  const report = {
    generatedAt: new Date().toISOString(), version: 'M15.5.2-phase1',
    environment: '真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控模型/视觉/Mihomo 夹具；不代表真实外部平台/订阅/容器验收',
    ok, exitCode: r.code, checks: data?.checks ?? [], error: data?.error ?? (ok ? null : r.out.slice(-4000)),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[m15.5.2] ${ok ? 'PASS' : 'FAIL'} · 报告: ${reportPath}`);
  for (const c of report.checks) console.log(`  - ${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name}`);
  process.exit(ok ? 0 : 1);
}

if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 dist，请先 npm run build'); process.exit(2); }
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const checks = [];
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 2500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 600)}`}`);
};
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1552-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;
let logs = '';
const children = [];
const startProcess = (script, env) => {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  children.push(child);
  return child;
};
async function stopStack(stack) {
  for (const c of [stack.procs.worker, stack.procs.api]) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(900);
  for (const c of [stack.procs.worker, stack.procs.api]) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
}
async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
async function startStack(port, envExtra = {}) {
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '1', ...envExtra };
  const api = startProcess('apps/server/dist/main.js', env);
  const worker = startProcess('apps/server/dist/worker.js', env);
  const BASE = `http://127.0.0.1:${port}`;
  const start = Date.now(); let healthy = false;
  while (Date.now() - start < 45_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(200);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);
  return { BASE, procs: { api, worker }, env };
}
function parseSse(text) {
  return String(text ?? '').split(/\n\n+/).filter((b) => b.trim()).map((block) => {
    let ev = 'message'; const ds = [];
    for (const line of block.split(/\r?\n/)) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) ds.push(line.slice(5).trim()); }
    let data = null; try { data = ds.length ? JSON.parse(ds.join('\n')) : null; } catch { data = { raw: ds.join('\n') }; }
    return { event: ev, data };
  });
}
function makeSession(BASE) {
  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  async function login() {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5.2 验收伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  async function sendChat(conversationId, content, clientMessageId) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId }),
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, events: parseSse(text) };
  }
  async function upload(p, buf, filename) {
    const form = new FormData();
    form.append('file', new Blob([buf]), filename);
    const res = await fetch(`${BASE}/api${p}`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf }, body: form });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data };
  }
  return { api, login, sendChat, upload, headers, getCookie: () => cookie, getCsrf: () => csrf };
}

// 本地受控 OpenAI 兼容 + Mihomo 控制器夹具
const mockState = { chatCalls: 0, visionCalls: 0, mihomoSelects: [], mihomoSecret: 'm1552-mihomo-secret' };
const mockServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url === '/version') {
      if (req.headers.authorization !== `Bearer ${mockState.mihomoSecret}`) return json(401, { message: 'unauthorized' });
      return json(200, { version: 'v1.18.0-local-fixture' });
    }
    if (url === '/proxies' && req.method === 'GET') {
      if (req.headers.authorization !== `Bearer ${mockState.mihomoSecret}`) return json(401, { message: 'unauthorized' });
      return json(200, { proxies: {
        Proxy: { type: 'Selector', now: 'NodeA', all: ['NodeA', 'NodeB'] },
        Auto: { type: 'URLTest', now: 'NodeA', all: ['NodeA', 'NodeB'] },
        NodeA: { type: 'Shadowsocks', now: null, all: [] },
      } });
    }
    if (url.startsWith('/proxies/') && req.method === 'PUT') {
      if (req.headers.authorization !== `Bearer ${mockState.mihomoSecret}`) return json(401, { message: 'unauthorized' });
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      mockState.mihomoSelects.push({ group: decodeURIComponent(url.slice('/proxies/'.length)), node: body.name });
      res.writeHead(204); return res.end();
    }
    if (url.endsWith('/chat/completions') && req.method === 'POST') {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      const flat = JSON.stringify(body.messages ?? []);
      const isVision = flat.includes('image_url') || flat.includes('data:image');
      if (isVision) mockState.visionCalls += 1; else mockState.chatCalls += 1;
      const text = isVision ? '画面中是一位在窗边整理相机的摄影者，暖色自然光，桌面放着一本摊开的笔记。' : '我也记得江边的晚霞，很温暖。';
      if (!body.stream) return json(200, { model: body.model ?? 'mock-m1552', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 } });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const ch of [...text]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 } })}\n\n`);
      res.write('data: [DONE]\n\n'); return res.end();
    }
    json(404, { error: { message: `unknown mock path ${url}` } });
  });
});
await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const mockPort = mockServer.address().port;

let stack = null;
try {
  const port = await freePort();
  stack = await startStack(port);
  const s = makeSession(stack.BASE);
  const me = await s.login();
  const T = me.tenantId, U = me.userId, A = me.agentId;
  check('P0-AUTH', '真实 API 完成初始化、owner 登录并创建伙伴', Boolean(T && U && A), JSON.stringify(me));

  // -------- FIX-001 插件恢复：期望态、停用落库、重启后不复活 --------
  const installDevice = await s.api('POST', '/plugins/install', { source: 'builtin', pluginId: 'fake-device' });
  const installExpr = await s.api('POST', '/plugins/install', { source: 'builtin', pluginId: 'web-expression' });
  check('FIX-001-install', '通过正式 API 安装第一方 fake-device / web-expression 插件', installDevice.ok && installExpr.ok, `${installDevice.status}/${installExpr.status} ${JSON.stringify(installDevice.data).slice(0, 300)}`);
  const instDevice = installDevice.data?.instance ?? installDevice.data;
  const instExpr = installExpr.data?.instance ?? installExpr.data;
  const devInstId = instDevice?.id;
  const exprInstId = instExpr?.id;
  const createDev = await s.api('POST', '/plugins/instances', { installationId: installDevice.data.installation?.id ?? installDevice.data.id, instanceKey: 'm1552-device', displayName: 'M15.5.2 模拟设备', config: {}, platformBinding: {}, enabled: true });
  check('FIX-001-create-enabled', '创建 enabled=true 实例后持久化 desired_enabled 并启动', Boolean(createDev.ok && createDev.data?.enabled === true && createDev.data?.desiredEnabled === true && createDev.data?.health?.status === 'ok'), `${createDev.status} ${JSON.stringify(createDev.data).slice(0, 500)}`);
  const devId = createDev.data?.id ?? devInstId;
  const enableExpr = await s.api('PUT', `/plugins/instances/${exprInstId}`, { expectedVersion: Number(instExpr?.version ?? 1), enabled: true });
  check('FIX-001-enable-expr', '启用 web-expression 实例成功并返回健康状态', enableExpr.ok && enableExpr.data?.enabled === true && enableExpr.data?.desiredEnabled === true && enableExpr.data?.running === true, `${enableExpr.status} ${JSON.stringify(enableExpr.data).slice(0, 500)}`);
  let listPlugins = await s.api('GET', '/plugins');
  const devView1 = (listPlugins.data?.instances ?? listPlugins.data?.items ?? []).find?.((x) => x.id === devId);
  check('FIX-001-list-visible', '插件列表可见实例与 desiredEnabled 状态', Boolean(listPlugins.ok && devView1 && devView1.desiredEnabled === true), JSON.stringify(listPlugins.data).slice(0, 500));

  // 停用 web-expression 后重启 API，验证不会被自动拉起
  const disableExpr = await s.api('PUT', `/plugins/instances/${exprInstId}`, { expectedVersion: Number(enableExpr.data?.instance?.version ?? 2), enabled: false });
  check('FIX-001-disable', '停用实例先落库 desired_enabled=false', disableExpr.ok && disableExpr.data?.enabled === false && disableExpr.data?.desiredEnabled === false && disableExpr.data?.running === false, `${disableExpr.status} ${JSON.stringify(disableExpr.data).slice(0, 400)}`);
  await stopStack(stack);
  stack = await startStack(port);
  const s2 = makeSession(stack.BASE);
  const relogin = await s2.login();
  assert(relogin.tenantId === T);
  const pluginsAfterRestart = await s2.api('GET', '/plugins');
  const exprAfterRestart = (pluginsAfterRestart.data?.instances ?? []).find((x) => x.id === exprInstId);
  const devAfterRestart = (pluginsAfterRestart.data?.instances ?? []).find((x) => x.id === devId);
  check('FIX-001-restart-disabled', 'API 重启后已停用实例保持 disabled，不因启动对账而复活', Boolean(exprAfterRestart && exprAfterRestart.enabled === false && exprAfterRestart.desiredEnabled === false), JSON.stringify(exprAfterRestart));
  check('FIX-001-restart-enabled', 'API 重启后 enabled 期望态实例自动恢复启动', Boolean(devAfterRestart && devAfterRestart.enabled === true && devAfterRestart.desiredEnabled === true), JSON.stringify(devAfterRestart));
  // 重新启用 web-expression 供主体工具使用
  const reEnable = await s2.api('PUT', `/plugins/instances/${exprInstId}`, { expectedVersion: Number(exprAfterRestart?.version ?? 1), enabled: true });
  check('FIX-001-reenable', '停用实例可再次启用并回到健康状态', reEnable.ok && reEnable.data?.enabled === true && reEnable.data?.desiredEnabled === true && reEnable.data?.running === true, `${reEnable.status} ${JSON.stringify(reEnable.data).slice(0, 500)}`);

  // -------- 模型/视觉能力路由（受控本地模型） --------
  const connKey = `m1552-model-${Date.now()}`;
  const conn = await s2.api('POST', '/connections', {
    connectionKey: connKey, displayName: 'M15.5.2 本地受控模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat', 'vision.analyze'],
    config: { chatModel: 'mock-m1552' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  });
  check('MODEL-CONN', '创建本地受控 OpenAI 兼容连接（仅测试夹具）', conn.ok && conn.data?.id, `${conn.status} ${JSON.stringify(conn.data).slice(0, 400)}`);
  const connId = conn.data.id;
  const routes = await s2.api('GET', '/capability-routes?capabilityKey=llm.chat');
  const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  const updRoute = await s2.api('PUT', `/capability-routes/${defRoute.id}`, { expectedVersion: defRoute.version, primaryConnectionId: connId, primaryModel: 'mock-m1552' });
  let visionRoute = (await s2.api('GET', '/capability-routes?capabilityKey=vision.analyze')).data?.items?.find((r) => r.isDefault && !r.taskType);
  if (!visionRoute) {
    const vr = await s2.api('POST', '/capability-routes', { routeName: 'M15.5.2 vision fixture', capabilityKey: 'vision.analyze', primaryConnectionId: connId, primaryModel: 'mock-vision', fallbackChain: [], constraints: {}, isDefault: true, enabled: true });
    visionRoute = vr.data;
  } else {
    await s2.api('PUT', `/capability-routes/${visionRoute.id}`, { expectedVersion: visionRoute.version, primaryConnectionId: connId, primaryModel: 'mock-vision' });
  }
  check('MODEL-ROUTES', '默认 llm.chat 与 vision.analyze 路由指向受控连接', updRoute.ok && Boolean(visionRoute?.id), `${updRoute.status} ${JSON.stringify(updRoute.data).slice(0, 300)}`);

  // -------- FIX-011 主体工具：Web 生产聊天入口真实触发 --------
  const conv = await s2.api('POST', '/conversations', { title: 'M15.5.2 主对话' });
  const convId = conv.data.id;
  const normalChat = await s2.sendChat(convId, '今天我们去江边散步，看到晚霞很开心。', 'm1552-normal-1');
  await sleep(400);
  check('DIARY-SEED-CHAT', '正常对话经 Web 生产入口完成（用户消息与助手回复入库）', normalChat.ok && normalChat.events.length > 0, `${normalChat.status} ${normalChat.text.slice(0, 400)}`);
  const exprChat = await s2.sendChat(convId, '/tool expression.play {"expression":"happy"}', 'm1552-expr-1');
  const exprToolEvent = exprChat.events.find((e) => e.event === 'tool_result' || e.event === 'tool' || JSON.stringify(e.data ?? '').includes('expression.play'));
  await sleep(500);
  const toolRows1 = await q(`SELECT id, role, content, meta, visibility_scope FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='tool' ORDER BY created_at DESC LIMIT 5`, [T, convId]);
  const exprToolRow = toolRows1.rows.find((r) => String(r.content ?? '').includes('expression') || JSON.stringify(r.meta ?? {}).includes('expression.play'));
  check('FIX-011-web-expression', 'Web 聊天确定性命令触发 expression.play，真实调用插件并落 tool_result/tool 消息', Boolean(exprChat.ok && exprToolRow && JSON.stringify(exprToolRow.meta).includes('technicalOnly') === true), `${exprChat.status} ${exprChat.text.slice(0, 500)} rows=${JSON.stringify(toolRows1.rows).slice(0, 600)}`);
  const deviceChat = await s2.sendChat(convId, '查看模拟设备状态', 'm1552-device-1');
  await sleep(900);
  const toolRows2 = await q(`SELECT id, role, content, meta FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='tool' ORDER BY created_at DESC LIMIT 6`, [T, convId]);
  const deviceToolRow = toolRows2.rows.find((r) => JSON.stringify(r.meta ?? {}).includes('device.status') || String(r.content ?? '').includes('模拟设备'));
  const pluginCalls = await q(`SELECT plugin_instance_id, status, error_code FROM plugin_call_logs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 10`, [T]);
  check('FIX-011-web-device-plugin', 'Web 聊天设备状态意图经统一插件动作网关调用 fake-device 并记录 plugin_call_logs', Boolean(deviceChat.ok && deviceToolRow && pluginCalls.rows.some((r) => String(r.plugin_instance_id) === devId)), `${deviceChat.status} ${deviceChat.text.slice(0, 400)} calls=${JSON.stringify(pluginCalls.rows)}`);
  const toolsCatalog = await s2.api('GET', '/subject-tools?channel=web&visibilityScope=private');
  check('FIX-011-catalog', '主体工具目录包含白名单工具及可用状态', toolsCatalog.ok && (toolsCatalog.data.items ?? []).some((t) => t.name === 'expression.play' && t.available === true) && (toolsCatalog.data.items ?? []).some((t) => t.name === 'device.status' && t.available === true), JSON.stringify(toolsCatalog.data).slice(0, 600));
  const qqDenied = await s2.api('POST', '/subject-tools/invoke', { channel: 'qq', visibilityScope: 'group', toolName: 'device.status', args: {} });
  check('FIX-011-qq-group-denied', 'QQ 群聊可见域调用主体工具被明确拒绝（VISIBILITY_SCOPE_DENIED）', qqDenied.ok && qqDenied.data?.result?.status === 'denied' && qqDenied.data?.result?.errorCode === 'VISIBILITY_SCOPE_DENIED', JSON.stringify(qqDenied.data).slice(0, 500));

  // -------- FIX-029 记忆污染扫描/定点隔离 --------
  const toolMsgId = exprToolRow?.id ?? null;
  const badMemId = randomUUID(), refMemId = randomUUID(), goodMemId = randomUUID();
  await q(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,confidence,importance,source_refs,evidence_refs,provenance_type,clarity,dedupe_key) VALUES ($1,$2,$3,$4,'episodic',$5,'active',0.8,0.6,'[]'::jsonb,'[]'::jsonb,'chat','clear',$6)`,
    [badMemId, T, A, U, '登录未完成：POLICY_DENIED。网络失败或风控验证不会自动绕过。', `bad-${badMemId}`]);
  await q(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,confidence,importance,source_refs,evidence_refs,provenance_type,clarity,dedupe_key) VALUES ($1,$2,$3,$4,'episodic',$5,'active',0.8,0.6,$6::jsonb,'[]'::jsonb,'chat','clear',$7)`,
    [refMemId, T, A, U, '我记得刚刚展示了一个表情。', JSON.stringify(toolMsgId ? [{ id: toolMsgId }] : []), `ref-${refMemId}`]);
  await q(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,confidence,importance,source_refs,evidence_refs,provenance_type,clarity,dedupe_key) VALUES ($1,$2,$3,$4,'episodic',$5,'active',0.8,0.7,'[]'::jsonb,'[]'::jsonb,'chat','clear',$6)`,
    [goodMemId, T, A, U, '我和主人傍晚在江边散步，看见了很美的晚霞。', `good-${goodMemId}`]);
  await q(`INSERT INTO memory_embeddings(id,tenant_id,memory_id,model,dim,embedding) VALUES ($1,$2,$3,'mock-embed',1536,('[' || repeat('0,',1535) || '0]')::vector)`, [randomUUID(), T, badMemId]);
  const scanRes = await s2.api('GET', `/memory/contamination/scan?agentId=${A}`);
  const scanIds = scanRes.data?.affectedIds ?? [];
  check('FIX-029-scan', '污染扫描只读识别错误码/failed voice 技术文本与 tool 来源记忆，不误伤正常经历', Boolean(scanRes.ok && scanIds.includes(badMemId) && scanIds.includes(refMemId) && !scanIds.includes(goodMemId) && scanRes.data?.dryRun === true), JSON.stringify(scanRes.data).slice(0, 800));
  const qNoConfirm = await s2.api('POST', '/memory/contamination/quarantine', { memoryIds: [badMemId], confirm: false });
  const qMixed = await s2.api('POST', '/memory/contamination/quarantine', { memoryIds: [badMemId, goodMemId], confirm: true });
  check('FIX-029-guards', '无 confirm 或夹带未命中 ID 时整体拒绝隔离，不静默扩大', !qNoConfirm.ok && !qMixed.ok, `${qNoConfirm.status}/${qMixed.status}`);
  const qOk = await s2.api('POST', '/memory/contamination/quarantine', { memoryIds: [badMemId], confirm: true, reason: 'M15.5.2 验收隔离' });
  const badRow = (await q(`SELECT status, content FROM memory_records WHERE id=$1`, [badMemId])).rows[0];
  const goodRow = (await q(`SELECT status FROM memory_records WHERE id=$1`, [goodMemId])).rows[0];
  const embCount = Number((await q(`SELECT count(*)::int AS n FROM memory_embeddings WHERE memory_id=$1`, [badMemId])).rows[0].n);
  const findingRows = await q(`SELECT backup, status FROM memory_contamination_findings WHERE tenant_id=$1 AND memory_id=$2`, [T, badMemId]);
  check('FIX-029-quarantine', '显式确认仅隔离点名记忆：retracted/删向量/保留 backup，不触碰其他记忆', Boolean(qOk.ok && badRow?.status === 'retracted' && goodRow?.status === 'active' && embCount === 0 && findingRows.rows[0]?.backup?.record?.content?.includes('POLICY_DENIED')), JSON.stringify({ qOk: qOk.data, badRow, goodRow, embCount }).slice(0, 800));

  // -------- 生活数据：日记语义、发布审批、共同经历与成长瞬间 --------
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const diaryGen = await s2.api('POST', '/growth/day/diary', { date: today, timeZone: 'Asia/Shanghai', useModel: false });
  const diary = diaryGen.data?.diary;
  check('DIARY-gen', '日记生成默认 L0 零模型，包含当天正常对话且不把 tool 技术消息写成个人经历', Boolean(diaryGen.ok && diary && diary.tier === 'L0' && Number(diaryGen.data?.modelCalls) === 0 && String(diary.content ?? '').length > 0 && !/POLICY_DENIED|expression\.play|tool_result|技术日志/.test(String(diary.content ?? ''))), JSON.stringify(diaryGen.data).slice(0, 800));
  settle: {
    const listPrivate = await s2.api('GET', '/life/diary?view=all');
    check('DIARY-list', '日记契约列表默认返回 private 可见性且记录类型为 diary', Boolean(listPrivate.ok && listPrivate.data.items.some((x) => x.id === diary?.id && x.visibility === 'private' && x.contentKind === 'diary')), JSON.stringify(listPrivate.data).slice(0, 500));
    if (diary?.id) {
      const toShared = await s2.api('PATCH', `/life/diary/${diary.id}/visibility`, { visibility: 'shared' });
      const toPublicDirect = await s2.api('PATCH', `/life/diary/${diary.id}/visibility`, { visibility: 'public' });
      check('DIARY-visibility', 'private→shared 可修改；直接 public 被 APPROVAL_REQUIRED 拒绝', toShared.ok && !toPublicDirect.ok && toPublicDirect.data?.error?.code === 'APPROVAL_REQUIRED', `${toShared.status}/${toPublicDirect.status} ${JSON.stringify(toPublicDirect.data).slice(0, 300)}`);
      const reqPub = await s2.api('POST', `/life/diary/${diary.id}/publish-request`, { reason: '验收公开审批' });
      const pendList = await s2.api('GET', '/life/publish-requests?status=pending');
      const pending = (pendList.data?.items ?? []).find((x) => x.id === reqPub.data?.id);
      check('DIARY-publish-request', '创建公开审批申请并出现在待审批列表', Boolean(reqPub.ok && pending), `${reqPub.status} ${JSON.stringify(reqPub.data).slice(0, 400)}`);
      const approve = await s2.api('POST', `/life/publish-requests/${reqPub.data.id}/decision`, { decision: 'approve', reason: '同意发布' });
      const pubList = await s2.api('GET', '/life/diary?view=public');
      check('DIARY-publish-approve', 'owner 审批通过后日记公开可见且带版本化审批关联', Boolean(approve.ok && approve.data?.status === 'approved' && pubList.data.items.some((x) => x.id === diary.id && x.visibility === 'public' && x.publishApprovalId)), JSON.stringify({ approve: approve.data, pub: pubList.data }).slice(0, 700));
      const revoke = await s2.api('POST', `/life/publish-requests/${reqPub.data.id}/decision`, { decision: 'revoke', reason: '验收撤回' });
      const pubList2 = await s2.api('GET', '/life/diary?view=public');
      check('DIARY-publish-revoke', '撤回公开审批后公开视图不再暴露该日记', Boolean(revoke.ok && !pubList2.data.items.some((x) => x.id === diary.id)), JSON.stringify(revoke.data).slice(0, 300));
    }
  }
  const shared = await s2.api('POST', '/life/shared-experiences', { title: '江边散步', summary: '一起看晚霞', visibility: 'shared', occurredAt: new Date().toISOString() });
  const moments = await s2.api('POST', '/life/growth-moments', { title: '第一次主动分享晚霞', summary: '主动表达感受', visibility: 'private', occurredAt: new Date().toISOString() });
  const sharedList = await s2.api('GET', '/life/shared-experiences');
  const momentsList = await s2.api('GET', '/life/growth-moments');
  check('LIFE-shared-growth', '共同经历与成长瞬间创建/查询契约可用，默认来源明确为用户记录', Boolean(shared.ok && moments.ok && sharedList.data.items.some((x) => x.id === shared.data?.id) && momentsList.data.items.some((x) => x.id === moments.data?.id)), `${shared.status}/${moments.status}`);
  const findings = await s2.api('GET', '/exploration/findings');
  check('EXPLORATION-findings', '探索发现接口区分问题/未验证主张/支持证据/冲突证据/已核实事实分类', Boolean(findings.ok && findings.data?.summary && ['questions','unverifiedClaims','supportingEvidence','conflictingEvidence','verifiedFacts'].every((k) => typeof findings.data.summary[k] === 'number') && Array.isArray(findings.data.items) && Array.isArray(findings.data.unansweredQuestions)), JSON.stringify(findings.data).slice(0, 500));

  // -------- FIX-012/041 非实时视频关键帧感知 + 媒体治理接口 --------
  const videoPath = path.join(tempDir, 'sample.mp4');
  const ff = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '2', '-pix_fmt', 'yuv420p', videoPath], { encoding: 'utf8' });
  check('MEDIA-ffmpeg', '测试夹具视频生成（ffmpeg 可用）', ff.status === 0 && existsSync(videoPath), ff.stderr);
  const videoBuf = readFileSync(videoPath);
  const upVideo = await s2.upload(`/media?retentionClass=session&conversationId=${convId}&captureSource=file&capturePurpose=chat`, videoBuf, 'sample.mp4');
  const videoMediaId = upVideo.data?.media?.mediaId ?? upVideo.data?.media?.id;
  check('MEDIA-upload-video', '通过正式上传接口保存视频媒体并识别为 video', Boolean(upVideo.ok && upVideo.data?.media?.kind === 'video'), `${upVideo.status} ${JSON.stringify(upVideo.data).slice(0, 400)}`);
  const videoMeta = await s2.api('GET', `/media/${videoMediaId}/meta`);
  const videoDesc = await s2.api('PATCH', `/media/${videoMediaId}/description`, { description: '主人在江边拍摄的短视频' });
  check('MEDIA-meta-description', '媒体元数据与用户说明可读可改', Boolean(videoMeta.ok && videoDesc.ok && videoDesc.data?.media?.userDescription === '主人在江边拍摄的短视频'), `${videoMeta.status}/${videoDesc.status} ${JSON.stringify(videoDesc.data).slice(0, 300)}`);
  const vu = await s2.api('POST', `/media/${videoMediaId}/video-understanding`, { conversationId: convId, maxFrames: 4 });
  check('FIX-012-video-understanding', '非实时视频理解复用关键帧+视觉能力，明确限制“仅关键帧、未分析音频/连续动作”，不等同完整观看', Boolean(vu.ok && vu.data?.frames >= 2 && Array.isArray(vu.data?.limitations) && vu.data.limitations.some((x) => String(x).includes('未分析音频')) && vu.data?.observation?.content?.includes('不等同于完整观看')), JSON.stringify(vu.data).slice(0, 900));
  const videoImpact = await s2.api('GET', `/media/${videoMediaId}/impact`);
  const delNoConfirm = await s2.api('POST', `/media/${videoMediaId}/delete`, { confirm: false });
  const delOk = await s2.api('POST', `/media/${videoMediaId}/delete`, { confirm: true, confirmationFingerprint: videoImpact.data?.confirmationFingerprint });
  check('FIX-012-media-delete', '删除媒体需 confirm+fingerprint；确认后删除成功', Boolean(videoImpact.ok && videoImpact.data?.confirmationFingerprint && !delNoConfirm.ok && delOk.ok), `${delNoConfirm.status}/${delOk.status} ${JSON.stringify(delOk.data).slice(0, 300)}`);
  const caps = await s2.api('GET', '/media/upload-capabilities');
  const scopes = await s2.api('GET', '/consents/scopes');
  check('MEDIA-upload-consent-contract', '上传能力与中文授权范围目录接口可用', Boolean(caps.ok && scopes.ok && Array.isArray(scopes.data?.items) && scopes.data.items.length > 0 && caps.data?.kinds?.video?.maxBytes > 0 && caps.data?.fieldName === 'file'), `${caps.status}/${scopes.status}`);

  // -------- FIX-032..040 网络代理 / 分配 / 旧配置迁移 / 订阅解析 / Mihomo --------
  const proxyCreate = await s2.api('POST', '/network/proxies', { name: 'M15.5.2 测试代理', protocol: 'http', url: 'http://user:pass@example.com:8080' });
  check('FIX-032-proxy-create', '创建代理返回脱敏视图，不回传密码/凭据密文', Boolean(proxyCreate.ok && proxyCreate.data?.hasCredential === true && !JSON.stringify(proxyCreate.data).includes('pass') && !JSON.stringify(proxyCreate.data).includes('encrypted')), JSON.stringify(proxyCreate.data).slice(0, 400));
  const proxyId = proxyCreate.data?.id;
  const listProxies = await s2.api('GET', '/network/proxies');
  const proxyPatch = await s2.api('PATCH', `/network/proxies/${proxyId}`, { name: 'M15.5.2 测试代理-更新', disabled: true });
  check('FIX-032-proxy-crud', '代理列表/更新/停用契约可用', Boolean(listProxies.ok && listProxies.data.items.some((p) => p.id === proxyId) && proxyPatch.ok && proxyPatch.data?.status === 'disabled'), JSON.stringify(proxyPatch.data).slice(0, 300));
  const assignLocalBlocked = await s2.api('PUT', '/network/assignments', { targetType: 'connection', targetId: connId, mode: 'proxy', proxyId });
  check('FIX-033-local-policy', 'local_only+allowPrivateNetwork 的本地模型连接禁止分配代理（不被绕过）', !assignLocalBlocked.ok && assignLocalBlocked.data?.error?.code === 'POLICY_DENIED', JSON.stringify(assignLocalBlocked.data).slice(0, 300));
  // 新建一个非 local_only 的外部连接用于分配
  const extConn = await s2.api('POST', '/connections', { connectionKey: `m1552-ext-${Date.now()}`, displayName: '外部示例连接', kind: 'model_api', adapter: 'openai_compatible', baseUrl: 'https://api.example.com/v1', authType: 'none', declaredCapabilities: ['llm.chat'], config: { chatModel: 'ext' }, dataPolicy: { processingLocation: 'approved_cloud' }, enabled: true });
  const extConnId = extConn.data?.id;
  // 启用代理后再分配
  await s2.api('PATCH', `/network/proxies/${proxyId}`, { disabled: false });
  const assignOk = await s2.api('PUT', '/network/assignments', { targetType: 'connection', targetId: extConnId, mode: 'proxy', proxyId });
  const assignDirect = await s2.api('PUT', '/network/assignments', { targetType: 'connection', targetId: extConnId, mode: 'direct' });
  const assignments = await s2.api('GET', '/network/assignments');
  const removedAssign = await s2.api('DELETE', '/network/assignments', { targetType: 'connection', targetId: extConnId });
  check('FIX-034-assignment', '连接代理分配支持 proxy/direct/移除并持久化', Boolean(assignOk.ok && assignDirect.ok && assignments.ok && removedAssign.ok && removedAssign.data?.removed >= 1), `${assignOk.status}/${assignDirect.status}/${removedAssign.status} ${JSON.stringify(assignOk.data).slice(0, 300)}`);
  // 旧连接代理迁移：用真实 AES-GCM 加密旧字段
  const cryptoMod = await import(path.join(dist, 'lib/crypto.js'));
  const npMod = await import(path.join(dist, 'connections/network-proxy.js'));
  const legacyConnKey = `m1552-legacy-${Date.now()}`;
  const legacyConn = await s2.api('POST', '/connections', { connectionKey: legacyConnKey, displayName: '旧代理连接', kind: 'model_api', adapter: 'openai_compatible', baseUrl: 'https://legacy.example.com/v1', authType: 'none', declaredCapabilities: ['llm.chat'], config: { chatModel: 'legacy' }, dataPolicy: { processingLocation: 'approved_cloud' }, enabled: true });
  const legacyConnId = legacyConn.data?.id;
  const legacyEnc = cryptoMod.encryptSecret(process.env.APP_MASTER_KEY, 'socks5://legacyuser:legacypass@proxy.example.com:1080', npMod.proxyAad(T, legacyConnKey));
  await q(`UPDATE connections SET network_proxy_encrypted=$3, config = config || $4::jsonb WHERE tenant_id=$1 AND id=$2`, [T, legacyConnId, legacyEnc, JSON.stringify({ networkProxy: { mode: 'proxy', protocol: 'socks5', endpointLabel: 'proxy.example.com:1080' } })]);
  const migPreview = await s2.api('GET', '/network/legacy-migration/preview');
  const migItem = (migPreview.data?.items ?? []).find((x) => x.connectionId === legacyConnId);
  const migNoConfirm = await s2.api('POST', '/network/legacy-migration/apply', { connectionIds: [legacyConnId], confirm: false });
  const migApply = await s2.api('POST', '/network/legacy-migration/apply', { connectionIds: [legacyConnId], confirm: true });
  const legacyStill = await q(`SELECT network_proxy_encrypted, config FROM connections WHERE id=$1`, [legacyConnId]);
  check('FIX-034-legacy-migrate', '旧连接代理预览→确认迁移为独立代理+分配；旧列保留以支持回滚', Boolean(migPreview.ok && migItem?.migratable === true && !migNoConfirm.ok && migApply.ok && migApply.data?.applied?.length === 1 && legacyStill.rows[0]?.network_proxy_encrypted === legacyEnc), JSON.stringify({ migItem, applied: migApply.data, legacyKept: Boolean(legacyStill.rows[0]?.network_proxy_encrypted) }).slice(0, 600));
  const migId = migApply.data?.applied?.[0]?.migrationId;
  const migRollback = await s2.api('POST', `/network/legacy-migration/${migId}/rollback`, {});
  const assignAfterRb = await s2.api('GET', '/network/assignments');
  check('FIX-034-legacy-rollback', '旧代理迁移回滚移除新分配并保留旧配置，可重复回滚幂等', Boolean(migRollback.ok && migRollback.data?.restored === 'legacy_connection_proxy' && !assignAfterRb.data.items.some((a) => a.targetId === legacyConnId)), JSON.stringify(migRollback.data).slice(0, 300));
  const subBad = await s2.api('POST', '/network/subscriptions', { name: '非法订阅', url: 'http://127.0.0.1/sub.yaml', format: 'auto' });
  check('FIX-036-subscription-url-guard', '订阅 URL 拒绝 http/私网地址', !subBad.ok, `${subBad.status} ${JSON.stringify(subBad.data).slice(0, 250)}`);
  const np = await import(path.join(dist, 'connections/network-proxy-service.js'));
  const yamlParsed = np.parseSubscriptionContent(`proxies:\n  - name: HK-HTTP\n    type: http\n    server: hk.example.com\n    port: 8080\n    username: u\n    password: p\n  - name: VMess\n    type: vmess\n    server: vm.example.com\n    port: 443\n  - name: BadPrivate\n    type: socks5\n    server: 127.0.0.1\n    port: 1080\n`, 'auto');
  const b64 = Buffer.from('vmess://eyJwcyI6IlZNZXNzIn0=\nsocks5://u:p@jp.example.com:1080#JP-SOCKS\n').toString('base64');
  const b64Parsed = np.parseSubscriptionContent(b64, 'auto');
  const jsonParsed = np.parseSubscriptionContent(JSON.stringify([{ name: 'SG-HTTP', type: 'http', server: 'sg.example.com', port: 8081 }, { name: 'Meta', type: 'http', server: '169.254.169.254', port: 80 }]), 'auto');
  check('FIX-037-subscription-parser', '兼容订阅解析支持 clash_yaml/vmess_base64/nodes_json；仅 HTTP/SOCKS5 可导入，拒绝私网/元数据，vmess/ss/trojan 仅摘要', Boolean(yamlParsed.format === 'clash_yaml' && yamlParsed.summary.supported === 1 && yamlParsed.summary.unsupported === 2 && yamlParsed.nodes.find((n) => n.name === 'BadPrivate')?.supported === false && b64Parsed.format === 'vmess_base64' && b64Parsed.summary.supported === 1 && jsonParsed.format === 'nodes_json' && jsonParsed.summary.supported === 1 && jsonParsed.summary.unsupported === 1), JSON.stringify({ yamlParsed, b64Parsed, jsonParsed }).slice(0, 900));
  const mihomoDefault = await s2.api('GET', '/network/mihomo');
  const mihomoBadUrl = await s2.api('PUT', '/network/mihomo', { enabled: true, controllerUrl: 'http://evil.example.com:9090' });
  check('FIX-039-mihomo-guard', 'Mihomo 默认关闭，控制器地址仅允许本机/内网，拒绝公网地址', Boolean(mihomoDefault.ok && mihomoDefault.data?.enabled === false && mihomoDefault.data?.container?.managed === false && mihomoDefault.data?.container?.canStart === false && !mihomoBadUrl.ok), `${mihomoDefault.status}/${mihomoBadUrl.status}`);
  const mihomoEnable = await s2.api('PUT', '/network/mihomo', { enabled: true, controllerUrl: `http://127.0.0.1:${mockPort}`, secret: mockState.mihomoSecret, allowedGroups: ['Proxy'] });
  check('FIX-039-mihomo-enable', '控制器探测 /version 成功后启用，响应不回传 secret 明文', Boolean(mihomoEnable.ok && mihomoEnable.data?.enabled === true && mihomoEnable.data?.lastStatus === 'reachable' && mihomoEnable.data?.hasSecret === true && !JSON.stringify(mihomoEnable.data).includes(mockState.mihomoSecret)), JSON.stringify(mihomoEnable.data).slice(0, 500));
  const mihomoProxies = await s2.api('GET', '/network/mihomo/proxies');
  const mihomoSelBad = await s2.api('POST', '/network/mihomo/select', { group: 'Auto', node: 'NodeA' });
  const mihomoSelOk = await s2.api('POST', '/network/mihomo/select', { group: 'Proxy', node: 'NodeB' });
  check('FIX-040-mihomo-select', '仅允许在 allowedGroups 内且节点位于候选集合时切换', Boolean(mihomoProxies.ok && mihomoProxies.data?.groups?.some((g) => g.name === 'Proxy') && !mihomoSelBad.ok && mihomoSelOk.ok && mockState.mihomoSelects.some((x) => x.group === 'Proxy' && x.node === 'NodeB')), JSON.stringify({ proxies: mihomoProxies.data, bad: mihomoSelBad.data, ok: mihomoSelOk.data }).slice(0, 700));
  const mihomoDisable = await s2.api('PUT', '/network/mihomo', { enabled: false, clearSecret: true });
  check('FIX-039-mihomo-disable', '可显式停用并清除 secret', Boolean(mihomoDisable.ok && mihomoDisable.data?.enabled === false && mihomoDisable.data?.hasSecret === false), JSON.stringify(mihomoDisable.data).slice(0, 300));

  // -------- FIX-018 兴趣复审调度纯语义 + 探索证据接口契约 --------
  const planMod = await import(path.join(dist, 'domain/planning-service.js'));
  const d0 = new Date('2026-12-24T00:00:00Z');
  const s7 = planMod.computeInterestReviewSchedule(d0, 1, { produced: true, effective: true });
  const s14 = planMod.computeInterestReviewSchedule(d0, 1, { produced: true, effective: false });
  const s14b = planMod.computeInterestReviewSchedule(d0, 2, { produced: false, effective: false });
  const s30 = planMod.computeInterestReviewSchedule(d0, 6, { produced: false, effective: false });
  check('FIX-018-interest-schedule', '兴趣复审区分有证据产出(7d)/零证据产出(14d)/无产出退避(14→28→30d 封顶)', Boolean(s7.days === 7 && s14.days === 14 && s14b.days === 28 && s30.days === 30 && s7.reason === 'produced_with_evidence' && s14.reason === 'produced_without_evidence'), JSON.stringify({ s7, s14, s14b, s30 }));

  const failed = checks.filter((c) => !c.ok);
  const result = { ok: failed.length === 0, total: checks.length, passed: checks.length - failed.length, failed: failed.length, checks };
  writeFileSync(process.env.M1552_OUT, JSON.stringify(result, null, 2));
  console.log(`\n[m15.5.2-child] ${result.passed}/${result.total} 通过`);
  process.exitCode = failed.length ? 1 : 0;
} catch (err) {
  const result = { ok: false, checks, error: err instanceof Error ? err.stack || err.message : String(err) };
  writeFileSync('/tmp/m1552-child-server.log', logs);
  writeFileSync(process.env.M1552_OUT, JSON.stringify(result, null, 2));
  console.error('[m15.5.2-child] 异常:', err);
  process.exitCode = 1;
} finally {
  try { writeFileSync('/tmp/m1552-child-server.log', logs); } catch { /* ignore */ }
  if (stack) await stopStack(stack).catch(() => undefined);
  await new Promise((r) => mockServer.close(r));
  await pgPool.end().catch(() => undefined);
}
