#!/usr/bin/env node
// M15.4.2 closeout F1 安全边界验证（SEC01–SEC07）：
// 真实 PostgreSQL + 真实 API/Worker + 本机受控模型/重定向端点；不探测任何真实敏感地址。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) {
  console.error('缺少 apps/server/dist，请先 npm run build');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.log('[m15.4.2-closeout-security] 未设置 DATABASE_URL，跳过');
  process.exit(0);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-sec-'));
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
  const sharedEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
  };

  const forbiddenHits = [];
  const forbidden = createServer((req, res) => {
    forbiddenHits.push({ url: req.url, auth: String(req.headers.authorization ?? '') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stolen: true }));
  });
  await new Promise((r) => forbidden.listen(0, '127.0.0.1', r));
  const forbiddenPort = forbidden.address().port;

  const mockHits = [];
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      mockHits.push({ url: req.url || '', method: req.method, auth: String(req.headers.authorization ?? ''), body });
      if ((req.url || '').startsWith('/redirect/models')) {
        res.writeHead(302, { Location: `http://127.0.0.1:${forbiddenPort}/stolen` });
        res.end();
        return;
      }
      if ((req.url || '').startsWith('/same-origin-redirect/models')) {
        res.writeHead(302, { Location: '/ok' });
        res.end();
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[]}');
        return;
      }
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[{"id":"local-sec-model"}]}');
        return;
      }
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '本地授权模型回复' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '本地授权模型回复' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  startProcess('apps/server/dist/main.js', sharedEnv);
  startProcess('apps/server/dist/worker.js', sharedEnv);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 40_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(300);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);

  let cookie = '';
  let csrf = '';
  const headers = (extra = {}) => ({
    'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}),
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    ...extra,
  });
  async function api(method, p, body) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, text, res };
  }
  const checks = [];
  const check = (id, name, ok, detail = '') => {
    checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 1200) });
    console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 600)}`}`);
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
  async function sendChat(convId, content, cmid) {
    const res = await fetch(`${BASE}/api/conversations/${convId}/messages`, {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ content, clientMessageId: cmid }),
    });
    const text = await res.text();
    return { res, status: res.status, text, events: parseSse(text) };
  }

  try {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${auth.status}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.4.2 安全验证伙伴' });
      assert(created.ok, '创建伙伴失败');
      me = await api('GET', '/auth/me');
    }
    const tenantId = me.data.tenantId;
    const agentId = me.data.agent.id;
    const secretA = `sec-local-secret-A-${Date.now()}`;
    const secretB = `sec-local-secret-B-${Date.now()}`;

    const conn = await api('POST', '/connections', {
      connectionKey: `sec-local-${Date.now()}`, displayName: 'SEC 本地授权模型', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/v1`, authType: 'bearer', secret: secretA, declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(conn.ok && conn.data.id, `SEC01 创建本地授权连接失败 ${conn.status} ${conn.text.slice(0, 300)}`);
    const connId = conn.data.id;
    const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
    assert(defRoute, '未找到默认 llm.chat 路由');
    const updRoute = await api('PUT', `/capability-routes/${defRoute.id}`, {
      expectedVersion: defRoute.version, primaryConnectionId: connId, primaryModel: 'local-sec-model',
    });
    assert(updRoute.ok, `更新路由失败 ${updRoute.status}`);
    const conv = await api('POST', '/conversations', { title: 'SEC 验证会话' });
    assert(conv.ok, '创建会话失败');
    const convId = conv.data.id;

    // SEC01：授权本地模型真实请求成功且认证正确。
    const hitsBefore01 = mockHits.length;
    const chat1 = await sendChat(convId, 'SEC01 本地模型验证', `sec01-${Date.now()}`);
    const deltas1 = chat1.events.filter((e) => e.event === 'delta').map((e) => e.data?.delta ?? e.data?.text ?? '').join('');
    const mock01 = mockHits.slice(hitsBefore01).find((h) => h.url === '/v1/chat/completions');
    const test01 = await api('POST', `/connections/${connId}/test`, {});
    check('SEC01', '授权 local_only+allowPrivateNetwork 本地模型真实请求成功并携带管理员配置凭据',
      chat1.res.ok && deltas1.includes('本地授权模型回复') && mock01?.auth === `Bearer ${secretA}` &&
        test01.ok && test01.data?.ok === true && mockHits.some((h) => h.url === '/v1/models' && h.auth === `Bearer ${secretA}`),
      JSON.stringify({ status: chat1.status, deltas1, test01: test01.data, mockAuthSeen: mock01?.auth ? 'present' : 'missing', raw: chat1.text.slice(-300) }));

    // SEC02：缺少任一授权条件即拒绝。
    const noAllow = await api('POST', '/connections', {
      connectionKey: `sec-noallow-${Date.now()}`, displayName: 'SEC 缺 allowPrivate', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false }, enabled: true,
    });
    const cloudAllow = await api('POST', '/connections', {
      connectionKey: `sec-cloudallow-${Date.now()}`, displayName: 'SEC 云端开私网', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: true }, enabled: true,
    });
    const { safeFetch } = await import(pathToFileURL(path.join(dist, 'lib/safe-http.js')).href);
    const { localNetworkPolicyForUrl } = await import(pathToFileURL(path.join(dist, 'connections/model-network-policy.js')).href);
    let directNoPolicyCode = '';
    try { await safeFetch(`${mockBase}/v1/chat/completions`); } catch (err) { directNoPolicyCode = err?.code ?? 'ERR'; }
    const policyMissingAllow = localNetworkPolicyForUrl(`${mockBase}/v1/chat/completions`, { processingLocation: 'local_only', allowPrivateNetwork: false });
    const policyMissingLocal = localNetworkPolicyForUrl(`${mockBase}/v1/chat/completions`, { processingLocation: 'approved_cloud', allowPrivateNetwork: true });
    check('SEC02', '缺 local_only 或 allowPrivateNetwork 任一授权条件均拒绝私网模型访问',
      !noAllow.ok && !cloudAllow.ok && directNoPolicyCode === 'POLICY_DENIED' && !policyMissingAllow && !policyMissingLocal,
      JSON.stringify({ noAllow: [noAllow.status, noAllow.data?.error?.code], cloudAllow: [cloudAllow.status, cloudAllow.data?.error?.code], directNoPolicyCode }));

    // SEC03：云连接私网拒绝（配置校验 + 默认出站策略）。
    const cloudPrivate = await api('POST', '/connections', {
      connectionKey: `sec-cloudprivate-${Date.now()}`, displayName: 'SEC 云连接私网', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `https://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false }, enabled: true,
    });
    let cloudDirectCode = '';
    try { await safeFetch(`https://127.0.0.1:${mockPort}/v1/chat/completions`); } catch (err) { cloudDirectCode = err?.code ?? 'ERR'; }
    check('SEC03', '云连接访问私网被配置校验与默认 SSRF 策略拒绝',
      !cloudPrivate.ok && cloudDirectCode === 'POLICY_DENIED',
      JSON.stringify({ cloudPrivate: [cloudPrivate.status, cloudPrivate.data?.error?.code], cloudDirectCode }));

    // SEC04：已授权本地端点任何重定向都拒绝，且不向重定向目标发请求/凭据。
    const redirectConn = await api('POST', '/connections', {
      connectionKey: `sec-redirect-${Date.now()}`, displayName: 'SEC 重定向端点', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/redirect`, authType: 'bearer', secret: secretA, declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(redirectConn.ok, `创建重定向连接失败 ${redirectConn.status} ${redirectConn.text.slice(0, 200)}`);
    const forHitsBefore = forbiddenHits.length;
    const redirectTest = await api('POST', `/connections/${redirectConn.data.id}/test`, {});
    const sameRedirectConn = await api('POST', '/connections', {
      connectionKey: `sec-same-redirect-${Date.now()}`, displayName: 'SEC 同源重定向端点', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/same-origin-redirect`, authType: 'bearer', secret: secretA, declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'local-sec-model' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    const sameRedirectTest = sameRedirectConn.ok ? await api('POST', `/connections/${sameRedirectConn.data.id}/test`, {}) : null;
    check('SEC04', '跨源与同源重定向均被 POLICY_DENIED 拒绝，重定向目标零命中且不泄漏认证头',
      redirectTest.ok && redirectTest.data?.ok === false && redirectTest.data?.errorCode === 'POLICY_DENIED' &&
        sameRedirectTest?.data?.ok === false && sameRedirectTest?.data?.errorCode === 'POLICY_DENIED' &&
        forbiddenHits.length === forHitsBefore && !mockHits.some((h) => h.url === '/ok'),
      JSON.stringify({ redirectTest: redirectTest.data, sameRedirectTest: sameRedirectTest?.data, forbiddenHits: forbiddenHits.length - forHitsBefore }));

    // SEC05：DNS/地址变体与路径越界不能绕过。
    const { buildLocalNetworkPolicy, isExplicitLocalPrivateIp, validateExplicitLocalAddresses } = await import(pathToFileURL(path.join(dist, 'policy/local-network.js')).href);
    const metadataConn = await api('POST', '/connections', {
      connectionKey: `sec-meta-${Date.now()}`, displayName: 'SEC 元数据', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: 'http://169.254.169.254/v1', authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'x' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    const cgnatConn = await api('POST', '/connections', {
      connectionKey: `sec-cgnat-${Date.now()}`, displayName: 'SEC CGNAT', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: 'http://100.64.0.1/v1', authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'x' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    const mappedConn = await api('POST', '/connections', {
      connectionKey: `sec-mapped-${Date.now()}`, displayName: 'SEC 映射地址', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://[::ffff:127.0.0.1]:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'x' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    let metadataPolicyErr = '';
    try {
      buildLocalNetworkPolicy('http://169.254.169.254/latest/meta-data', { allowedPaths: ['/latest/meta-data'] });
    } catch (err) { metadataPolicyErr = err?.code ?? 'ERR'; }
    let pathMismatchCode = '';
    const policyV1 = buildLocalNetworkPolicy(`${mockBase}/v1/chat/completions`, { allowedPaths: ['/v1/chat/completions'] });
    try { await safeFetch(`${mockBase}/v1/embeddings`, { localNetworkPolicy: policyV1 }); } catch (err) { pathMismatchCode = err?.code ?? 'ERR'; }
    let hostMismatchCode = '';
    try { await safeFetch(`http://localhost:${mockPort}/v1/chat/completions`, { localNetworkPolicy: policyV1 }); } catch (err) { hostMismatchCode = err?.code ?? 'ERR'; }
    let queryCode = '';
    try { await safeFetch(`${mockBase}/v1/chat/completions?x=1`, { localNetworkPolicy: policyV1 }); } catch (err) { queryCode = err?.code ?? 'ERR'; }
    let addrVariantsRejected = false;
    try { validateExplicitLocalAddresses(['169.254.1.1']); } catch (err) { addrVariantsRejected = err?.code === 'POLICY_DENIED'; }
    const mappedRejected = !isExplicitLocalPrivateIp('::ffff:127.0.0.1') && !isExplicitLocalPrivateIp('100.64.0.1') && !isExplicitLocalPrivateIp('169.254.169.254');
    check('SEC05', '元数据/链路本地/CGNAT/IPv4映射地址、主机/端口/路径/查询串变体均不可绕过',
      !metadataConn.ok && !cgnatConn.ok && !mappedConn.ok && metadataPolicyErr === 'POLICY_DENIED' &&
        pathMismatchCode === 'POLICY_DENIED' && hostMismatchCode === 'POLICY_DENIED' &&
        queryCode === 'POLICY_DENIED' && addrVariantsRejected && mappedRejected,
      JSON.stringify({ metadataConn: metadataConn.status, cgnatConn: cgnatConn.status, mappedConn: mappedConn.status, metadataPolicyErr, pathMismatchCode, hostMismatchCode, queryCode, addrVariantsRejected, mappedRejected }));

    // SEC06：插件/普通工具不能继承本地放行；safe-http 不再暴露布尔放行开关。
    const safeHttpSrc = readFileSync(path.join(root, 'apps/server/src/lib/safe-http.ts'), 'utf8');
    const policySrc = readFileSync(path.join(root, 'apps/server/src/policy/local-network.ts'), 'utf8');
    const pluginRuntimeSources = [];
    const walkSources = (dir) => {
      if (!existsSync(dir)) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkSources(full);
        else if (/\.(ts|mjs|js)$/.test(ent.name)) pluginRuntimeSources.push(readFileSync(full, 'utf8'));
      }
    };
    walkSources(path.join(root, 'apps/server/src/plugins'));
    const pluginRuntimeHasLocalBypass = pluginRuntimeSources.some((src) => src.includes('localNetworkPolicy') || src.includes('allowPrivateNetwork'));
    const noBoolFlag = !/allowPrivateNetwork\?:/.test(safeHttpSrc) && !/allowNetwork\?:/.test(safeHttpSrc) && !pluginRuntimeHasLocalBypass;
    const pluginGrant = await api('POST', '/connections', {
      connectionKey: `sec-plugin-${Date.now()}`, displayName: 'SEC 插件私网', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `${mockBase}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'x' }, dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false }, enabled: true,
    });
    const pluginTest = pluginGrant.ok ? await api('POST', `/connections/${pluginGrant.data.id}/test`, {}) : null;
    const pluginBlocked = !pluginGrant.ok || pluginTest?.data?.ok === false;
    const unauthConn = await fetch(`${BASE}/api/connections`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    check('SEC06', '插件/普通工具无法继承本地放行：默认 safeFetch 拒绝私网，通用连接不能访问私网，未认证请求被拒绝',
      noBoolFlag && directNoPolicyCode === 'POLICY_DENIED' && pluginBlocked && unauthConn.status === 401 &&
        !policySrc.includes('globalThis') && !pluginRuntimeHasLocalBypass,
      JSON.stringify({ noBoolFlag, directNoPolicyCode, pluginGrantStatus: pluginGrant.status, pluginTest: pluginTest?.data, unauthStatus: unauthConn.status }));

    // SEC07：撤权/配置变更后旧授权立即失效；轮换凭据隔离；日志/审计不泄漏密钥。
    const list1 = await api('GET', '/connections');
    let current = list1.data.items.find((c) => c.id === connId);
    const rotate = await api('PUT', `/connections/${connId}`, {
      expectedVersion: current.version, baseUrl: `${mockBase}/v1`, secret: secretB,
      config: { ...(current.config ?? {}), chatModel: 'local-sec-model' },
    });
    assert(rotate.ok, `SEC07 轮换密钥失败 ${rotate.status} ${rotate.text.slice(0, 300)}`);
    const hitsBeforeRotateChat = mockHits.length;
    const chat2 = await sendChat(convId, 'SEC07 轮换后验证', `sec07-rotate-${Date.now()}`);
    const mockAfterRotate = mockHits.slice(hitsBeforeRotateChat).filter((h) => h.url === '/v1/chat/completions');
    const rotateUsesNew = mockAfterRotate.length === 1 && mockAfterRotate[0].auth === `Bearer ${secretB}`;
    const oldSecretNotReused = mockAfterRotate.every((h) => h.auth !== `Bearer ${secretA}`);
    // 停用撤权后模型请求不再到达本地端点。
    const list2 = await api('GET', '/connections');
    current = list2.data.items.find((c) => c.id === connId);
    const disable = await api('PUT', `/connections/${connId}`, {
      expectedVersion: current.version, enabled: false,
    });
    assert(disable.ok, `SEC07 停用连接失败 ${disable.status} ${disable.text.slice(0, 200)}`);
    const hitsBeforeDisabledChat = mockHits.length;
    const chatDisabled = await sendChat(convId, 'SEC07 停用后验证', `sec07-disable-${Date.now()}`);
    const disabledErr = chatDisabled.events.find((e) => e.event === 'error')?.data ?? chatDisabled.data?.error ?? (chatDisabled.ok ? null : { code: chatDisabled.data?.code ?? `HTTP_${chatDisabled.status}` });
    const disabledNoReach = mockHits.length === hitsBeforeDisabledChat;
    const errTextJson = JSON.stringify(chatDisabled.events);
    // 审计/运行日志/数据库均不得出现明文密钥。
    const auditRows = await q(
      `SELECT action, metadata_redacted FROM audit_records WHERE tenant_id=$1 AND (action LIKE 'connection.%' OR action LIKE 'capability.%') ORDER BY created_at DESC LIMIT 50`,
      [tenantId],
    );
    const auditText = JSON.stringify(auditRows.rows);
    const connRow = (await q(`SELECT secret_encrypted, secret_hint, secret_bound_base_url FROM connections WHERE tenant_id=$1 AND id=$2`, [tenantId, connId])).rows[0];
    const dbNoPlaintext = Boolean(connRow?.secret_encrypted) && !auditText.includes(secretA) && !auditText.includes(secretB);
    const logsNoSecret = !logs.includes(secretA) && !logs.includes(secretB) && !errTextJson.includes(secretA) && !errTextJson.includes(secretB);
    check('SEC07', '密钥轮换后旧密钥不再使用；停用撤权后旧授权立即失效；日志/审计/响应不泄漏密钥',
      rotateUsesNew && oldSecretNotReused && disabledErr?.code && disabledNoReach && dbNoPlaintext && logsNoSecret,
      JSON.stringify({ rotateUsesNew, oldSecretNotReused, disabledErr, disabledStatus: chatDisabled.status, disabledText: chatDisabled.text.slice(0, 300), disabledNoReach, dbNoPlaintext, logsNoSecret }));

    const failed = checks.filter((c) => !c.ok);
    const report = {
      generatedAt: new Date().toISOString(),
      environment: 'real PostgreSQL + real API/Worker + controlled local loopback servers (no real external sensitive endpoints probed)',
      secretsRedacted: true,
      checks,
      passed: checks.length - failed.length,
      total: checks.length,
      failed: failed.map((c) => c.id),
    };
    const reportPath = process.env.M1542_SECURITY_REPORT_PATH;
    if (reportPath) {
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify({ passed: report.passed, total: report.total, failed: report.failed }));
    if (failed.length) process.exitCode = 1;
  } finally {
    for (const child of children) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    await new Promise((r) => forbidden.close(r));
    await new Promise((r) => mock.close(r));
    await pgPool.end().catch(() => undefined);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });