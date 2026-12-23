#!/usr/bin/env node
// M15.4.2 closeout F2：B站扫码竞态复验（QR01–QR06）
// - 真实 PostgreSQL + 真实 API + 真实 Chromium/Playwright 点击 + 本地受控延迟/世代响应注入；
// - 另含真实 API/数据库世代校验（stale cancel/logout 返回 superseded，不覆盖新二维码）；
// - 不含真实账号扫码确认/写操作（无授权，报告中单列 BLOCKED）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDist = path.join(root, 'apps/web/dist');
const serverEntry = path.join(root, 'apps/server/dist/main.js');
if (!process.env.DATABASE_URL) {
  console.log('[m15.4.2-bilibili-qr-race] 未设置 DATABASE_URL，跳过');
  process.exit(0);
}
if (!existsSync(path.join(webDist, 'index.html')) || !existsSync(serverEntry)) {
  console.error('缺少构建产物，请先 npm run build');
  process.exit(2);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const { chromium } = await import('playwright');
const { default: pg } = await import('pg');

const USERNAME = process.env.E2E_USERNAME || 'owner';
const PASSWORD = process.env.E2E_PASSWORD || 'IntegrationTest123!';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function startStaticProxy(apiPort) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      let pathname = '/';
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { res.writeHead(400); res.end(); return; }
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/healthz') {
        const p = httpRequest({ hostname: '127.0.0.1', port: apiPort, method: req.method, path: req.url || '/', headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (pr) => {
          res.writeHead(pr.statusCode || 502, pr.headers); pr.pipe(res);
        });
        p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('proxy'); });
        req.on('aborted', () => p.destroy()); req.pipe(p); return;
      }
      let target;
      try { target = path.resolve(webDist, decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html'); }
      catch { res.writeHead(400); res.end(); return; }
      if (target !== webDist && !target.startsWith(webDist + path.sep)) { res.writeHead(403); res.end(); return; }
      let isFile = false;
      try { isFile = statSync(target).isFile(); } catch { isFile = false; }
      if (!isFile) target = path.join(webDist, 'index.html');
      let body;
      try { body = readFileSync(target); } catch { res.writeHead(404); res.end(); return; }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'content-length': String(body.length), 'cache-control': pathname.startsWith('/assets/') ? 'public, max-age=31536000' : 'no-cache' });
      if (req.method === 'HEAD') res.end(); else res.end(body);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const checks = [];
function check(idOrLabel, nameOrOk, okOrDetail, maybeDetail = '') {
  let id = idOrLabel, name = String(nameOrOk), ok = okOrDetail, detail = maybeDetail;
  if (typeof nameOrOk === 'boolean') {
    const m = /^(QR-[A-Z0-9]+)\s+(.*)$/.exec(idOrLabel);
    id = m?.[1] ?? idOrLabel;
    name = m?.[2] ?? idOrLabel;
    ok = nameOrOk;
    detail = typeof okOrDetail === 'string' ? okOrDetail : '';
  }
  checks.push({ id, name, ok: !!ok, detail: ok ? '' : String(detail ?? '').slice(0, 1500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail ?? '').slice(0, 700)}`}`);
}

let apiProc = null;
let workerProc = null;
let staticServer = null;
let browser = null;
let db = null;
let logs = '';
function cleanup() {
  for (const p of [apiProc, workerProc]) { try { p?.kill('SIGTERM'); } catch { /* ignore */ } }
  try { staticServer?.close(); } catch { /* ignore */ }
  try { browser?.close(); } catch { /* ignore */ }
}
process.on('exit', cleanup);

async function main() {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-qr-'));
  const DATA_DIR = path.join(tempDir, 'data');
  mkdirSync(DATA_DIR, { recursive: true });
  const apiPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
    LOGIN_RATE_LIMIT: '100/1m', SETUP_RATE_LIMIT: '100/1m',
  };
  apiProc = spawn(process.execPath, [serverEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc = spawn(process.execPath, [path.join(root, 'apps/server/dist/worker.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const p of [apiProc, workerProc]) {
    const cap = (d) => { logs += d.toString(); if (logs.length > 20000) logs = logs.slice(-20000); };
    p.stdout.on('data', cap); p.stderr.on('data', cap);
  }
  let healthy = false;
  const start = Date.now();
  while (Date.now() - start < 30000) {
    try { const r = await fetch(`${apiBase}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* retry */ }
    await sleep(250);
  }
  if (!healthy) throw new Error(`API 未就绪\n${logs.slice(-2000)}`);

  let cookie = '';
  let csrf = '';
  async function api(method, p, body, extraHeaders = {}) {
    const res = await fetch(`${apiBase}/api${p}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...extraHeaders },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const sc = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    return { ok: res.ok, status: res.status, data, text, cookie: sc };
  }
  const st = await api('GET', '/auth/status');
  const auth = st.data.initialized
    ? await api('POST', '/auth/login', { username: USERNAME, password: PASSWORD })
    : await api('POST', '/auth/setup', { username: USERNAME, password: PASSWORD });
  assert(auth.ok, `认证失败 ${auth.status}`);
  cookie = auth.cookie; csrf = auth.data.csrfToken;
  let me = await api('GET', '/auth/me');
  if (!me.data.agent) {
    const created = await api('POST', '/agents', { name: 'M15.4.2 QR 验证伙伴' });
    assert(created.ok, '创建伙伴失败');
    me = await api('GET', '/auth/me');
  }
  const tenantId = me.data.tenantId;
  const agentId = me.data.agent.id;

  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();

  let plugins = await api('GET', '/api/plugins'.replace('/api', ''));
  if (!(plugins.data?.installations ?? []).some((i) => i.pluginId === 'bilibili')) {
    const installed = await api('POST', '/plugins/install', { source: 'builtin', pluginId: 'bilibili' });
    assert(installed.ok, `安装 bilibili 插件失败 ${installed.status} ${installed.text.slice(0, 200)}`);
    plugins = await api('GET', '/plugins');
  }
  const install = (plugins.data?.installations ?? []).find((i) => i.pluginId === 'bilibili');
  assert(install, '未找到 bilibili 安装记录');
  let inst = (plugins.data?.instances ?? []).find((i) => i.installationId === install.id);
  if (!inst) {
    plugins = await api('GET', '/plugins');
    inst = (plugins.data?.instances ?? []).find((i) => i.installationId === install.id);
  }
  assert(inst, '未找到 bilibili 实例');
  const instanceId = inst.id;
  await db.query(`UPDATE plugin_instances SET enabled=true WHERE id=$1 AND tenant_id=$2`, [instanceId, tenantId]);

  async function seedPending(generation, tag = 'pending') {
    await db.query(`DELETE FROM bilibili_account_sessions WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instanceId]);
    await db.query(
      `INSERT INTO bilibili_account_sessions(id,tenant_id,plugin_instance_id,account_key,login_state,qr_key,qr_url,qr_expires_at,generation)
       VALUES ($1,$2,$3,'main','qr_pending',$4,$5,now() + interval '5 minutes',$6)`,
      [randomUUID(), tenantId, instanceId, `qr-key-${tag}-${generation}`, `https://passport.bilibili.com/qr/${tag}-${generation}`, generation],
    );
  }
  async function dbSession() {
    return (await db.query(
      `SELECT login_state, qr_key, qr_url, generation FROM bilibili_account_sessions WHERE tenant_id=$1 AND plugin_instance_id=$2 AND account_key='main'`,
      [tenantId, instanceId],
    )).rows[0];
  }

  // ---------- A. 真实 API + PostgreSQL 世代校验 ----------
  await seedPending(10, 'api-old');
  const staleCancel = await api('POST', `/plugins/instances/${instanceId}/bilibili/login/qr/cancel`, { expectedGeneration: 9 });
  let s = await dbSession();
  check('QR-API01 旧世代取消请求返回 superseded，不取消也不覆盖当前二维码',
    staleCancel.ok && staleCancel.data?.status === 'superseded' && staleCancel.data?.generationBumped === false &&
      staleCancel.data?.generation === 10 && s?.login_state === 'qr_pending' && s?.qr_key === 'qr-key-api-old-10' && s?.generation === 10,
    JSON.stringify({ status: staleCancel.status, data: staleCancel.data, s }));

  const staleLogout = await api('POST', `/plugins/instances/${instanceId}/bilibili/logout`, { expectedGeneration: 9 });
  s = await dbSession();
  check('QR-API02 旧世代退出请求返回 superseded，不清除当前待扫码会话',
    staleLogout.ok && staleLogout.data?.status === 'superseded' && staleLogout.data?.generation === 10 &&
      s?.login_state === 'qr_pending' && s?.qr_key === 'qr-key-api-old-10' && s?.generation === 10,
    JSON.stringify({ status: staleLogout.status, data: staleLogout.data, s }));

  const okCancel = await api('POST', `/plugins/instances/${instanceId}/bilibili/login/qr/cancel`, { expectedGeneration: 10 });
  s = await dbSession();
  const pollAfterCancel = await api('POST', `/plugins/instances/${instanceId}/bilibili/login/qr/poll`, {});
  check('QR-API03 同世代取消失败当前待扫码流程并推进世代；之后轮询无待扫码不访问外部',
    okCancel.ok && okCancel.data?.status === 'cancelled' && okCancel.data?.generationBumped === true && okCancel.data?.generation === 11 &&
      s?.login_state === 'anonymous' && s?.qr_key === null && s?.generation === 11 &&
      pollAfterCancel.ok && pollAfterCancel.data?.status === 'idle' && pollAfterCancel.data?.errorCode === 'NO_PENDING_QR',
    JSON.stringify({ okCancel: okCancel.data, s, pollAfterCancel: pollAfterCancel.data }));

  const logoutAfterCancel = await api('POST', `/plugins/instances/${instanceId}/bilibili/logout`, { expectedGeneration: 10 });
  s = await dbSession();
  check('QR-API04 已被替代的旧世代退出不会再次变更状态',
    logoutAfterCancel.ok && logoutAfterCancel.data?.status === 'superseded' && logoutAfterCancel.data?.generation === 11 && s?.generation === 11 && s?.login_state === 'anonymous',
    JSON.stringify({ data: logoutAfterCancel.data, s }));

  // 新流程（世代 21）已建立时，旧的取消/退出请求不覆盖新流程。
  await seedPending(21, 'api-new');
  const staleCancelNew = await api('POST', `/plugins/instances/${instanceId}/bilibili/login/qr/cancel`, { expectedGeneration: 20 });
  const staleLogoutNew = await api('POST', `/plugins/instances/${instanceId}/bilibili/logout`, { expectedGeneration: 20 });
  s = await dbSession();
  check('QR-API05 新二维码已推进世代后，携带旧世代的取消/退出均 superseded 且新二维码保持不变',
    staleCancelNew.data?.status === 'superseded' && staleLogoutNew.data?.status === 'superseded' &&
      s?.login_state === 'qr_pending' && s?.qr_key === 'qr-key-api-new-21' && s?.qr_url === 'https://passport.bilibili.com/qr/api-new-21' && s?.generation === 21,
    JSON.stringify({ staleCancelNew: staleCancelNew.data, staleLogoutNew: staleLogoutNew.data, s }));

  // 清除测试种子状态，进入浏览器阶段。
  await db.query(`DELETE FROM bilibili_account_sessions WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instanceId]);

  const proxy = await startStaticProxy(apiPort);
  staticServer = proxy.server;
  const webBase = `http://127.0.0.1:${proxy.port}`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', extraHTTPHeaders: { 'X-Agent-Id': agentId } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => d.accept());

  // 受控的 B站面板后端（真实前端构建 + 真实 Chromium 点击）；记录所有请求与 generational 负载。
  const uiState = {
    generation: 0, loginState: 'anonymous', qrUrl: null,
    startDelayMs: 0, pollDelayMs: 0, cancelDelayMs: 0, logoutDelayMs: 0,
    pollResponse: null, cancelResponse: null, logoutResponse: null, pollNetworkFail: false,
  };
  const uiLog = { start: [], poll: [], cancel: [], logout: [], status: [] };
  const panelUrl = /\/api\/plugins\/instances\/([^/]+)\/bilibili/;
  await page.route(panelUrl, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const method = req.method();
    const pathname = u.pathname;
    let body = {};
    try { body = req.postDataJSON() ?? {}; } catch { /* ignore */ }
    const respond = async (payload, delayMs = 0) => {
      if (delayMs > 0) await sleep(delayMs);
      try {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
      } catch { /* 请求可能已被 AbortController 中止，符合迟到响应丢弃预期 */ }
    };
    if (pathname.endsWith('/bilibili/status') && method === 'GET') {
      uiLog.status.push({ gen: uiState.generation });
      return respond({
        instanceId, pluginId: 'bilibili', enabled: true, loginState: uiState.loginState,
        uid: null, uname: null, pendingQrUrl: uiState.loginState === 'qr_pending' ? uiState.qrUrl : null,
        pendingQrExpiresAt: uiState.loginState === 'qr_pending' ? new Date(Date.now() + 180000).toISOString() : null,
        credentialBound: false, credentialSecretExposed: false, errorCode: null,
        generation: uiState.generation,
        settings: { accountKey: 'main', activityMode: 'manual', allowComment: false, allowDm: false },
        capabilityStatus: { commentWrite: '未验证', dmWrite: '仅草稿/不支持', historySync: '不支持' },
      });
    }
    if (pathname.endsWith('/bilibili/login/qr') && method === 'POST') {
      const delay = uiState.startDelayMs;
      uiState.startDelayMs = 0;
      uiLog.start.push({ hadExpected: Object.keys(body).length > 0 });
      if (delay > 0) await sleep(delay);
      uiState.generation += 1;
      uiState.loginState = 'qr_pending';
      uiState.qrUrl = `https://passport.bilibili.com/x/passport-login/web/qrcode/ui-fixture-gen-${uiState.generation}`;
      return respond({ status: 'qr_pending', qrUrl: uiState.qrUrl, expiresAt: new Date(Date.now() + 180000).toISOString(), generation: uiState.generation, errorCode: null });
    }
    if (pathname.endsWith('/bilibili/login/qr/poll') && method === 'POST') {
      uiLog.poll.push({ genAtCall: uiState.generation });
      if (uiState.pollNetworkFail) {
        uiState.pollNetworkFail = false;
        try { await route.abort('failed'); } catch { /* ignore */ }
        return;
      }
      const delay = uiState.pollDelayMs;
      const custom = uiState.pollResponse;
      uiState.pollDelayMs = 0; uiState.pollResponse = null;
      if (delay > 0) await sleep(delay);
      if (custom?.status === 'expired') {
        uiState.generation += 1; uiState.loginState = 'expired'; uiState.qrUrl = null;
        return respond({ ...custom, generation: uiState.generation });
      }
      return respond(custom ?? { status: 'qr_pending', errorCode: null, generation: uiState.generation });
    }
    if (pathname.endsWith('/bilibili/login/qr/cancel') && method === 'POST') {
      const genAtCall = uiState.generation;
      uiLog.cancel.push({ body, genAtCall });
      const delay = uiState.cancelDelayMs;
      const custom = uiState.cancelResponse;
      uiState.cancelDelayMs = 0; uiState.cancelResponse = null;
      if (delay > 0) await sleep(delay);
      if (custom) return respond(custom);
      if (uiState.generation !== genAtCall) {
        return respond({ status: 'superseded', generationBumped: false, generation: uiState.generation });
      }
      uiState.generation += 1; uiState.loginState = 'anonymous'; uiState.qrUrl = null;
      return respond({ status: 'cancelled', generationBumped: true, generation: uiState.generation });
    }
    if (pathname.endsWith('/bilibili/logout') && method === 'POST') {
      uiLog.logout.push({ body });
      const delay = uiState.logoutDelayMs;
      const custom = uiState.logoutResponse;
      uiState.logoutDelayMs = 0; uiState.logoutResponse = null;
      if (delay > 0) await sleep(delay);
      if (custom) return respond(custom);
      uiState.generation += 1; uiState.loginState = 'revoked'; uiState.qrUrl = null;
      return respond({ status: 'revoked', generation: uiState.generation });
    }
    return route.continue();
  });

  try {
    // 真实登录页 + 打开 B站插件面板。
    await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('用户名').fill(USERNAME);
    await page.getByLabel('密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20000 });
    await page.goto(`${webBase}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' });
    const panel = page.locator('[role="dialog"]').getByTestId('bilibili-panel');
    await panel.waitFor({ timeout: 12000 });
    await panel.getByText('未登录（仅公开读取）').waitFor({ timeout: 10000 });

    const qrBox = panel.getByTestId('bilibili-login-qr');
    const svgHtml = async () => (await qrBox.locator('svg[aria-label="B站登录二维码"]').innerHTML());

    // QR-UI01：真实点击生成，二维码本地 SVG，无外部链接/图片/第三方二维码服务。
    await panel.getByRole('button', { name: '扫码登录', exact: true }).click();
    await qrBox.waitFor({ timeout: 8000 });
    const html1 = await qrBox.innerHTML();
    const svg1 = await svgHtml();
    check('QR-UI01 浏览器真实点击生成二维码：本地 SVG 渲染，无外链/图片/第三方二维码服务',
      (await qrBox.locator('svg[aria-label="B站登录二维码"]').count()) === 1 &&
        !html1.includes('<a ') && !html1.includes('<img ') && !html1.includes('http') &&
        (await qrBox.innerText()).includes('哔哩哔哩 App 扫码并确认登录'),
      html1.slice(0, 400));

    // QR03：轮询进行中重复点击/定时器触发不产生并行有效轮询；按钮 loading 防重复提交。
    uiState.pollDelayMs = 3400;
    uiState.pollResponse = { status: 'qr_pending', errorCode: null, generation: uiState.generation };
    const pollCountBeforeBurst = uiLog.poll.length;
    await panel.getByRole('button', { name: '检查扫码结果', exact: true }).click();
    await sleep(120);
    const pollBtnDisabled = await panel.getByRole('button', { name: '检查扫码结果', exact: true }).isDisabled();
    await sleep(3180);
    const pollsDuringBurst = uiLog.poll.length - pollCountBeforeBurst;
    await sleep(250);
    check('QR03 轮询进行中按钮 loading 且定时器不产生并行有效轮询',
      pollBtnDisabled && pollsDuringBurst === 1 && (await panel.getByRole('button', { name: '检查扫码结果', exact: true }).isEnabled()),
      JSON.stringify({ pollBtnDisabled, pollsDuringBurst, pollLog: uiLog.poll.slice(pollCountBeforeBurst) }));

    // QR01：取消后旧轮询迟到不恢复二维码，也不覆盖已取消提示。
    uiState.pollDelayMs = 700;
    uiState.pollResponse = { status: 'qr_scanned', errorCode: null, generation: uiState.generation };
    await panel.getByRole('button', { name: '检查扫码结果', exact: true }).click();
    await sleep(100);
    await panel.getByRole('button', { name: '取消登录', exact: true }).click();
    await panel.getByText('已取消本次扫码登录。').waitFor({ timeout: 6000 });
    await sleep(850);
    const panelTextAfterOldPoll = await panel.innerText();
    check('QR01 取消后旧轮询迟到不恢复二维码，取消结果不被旧扫码状态覆盖',
      (await qrBox.count()) === 0 && panelTextAfterOldPoll.includes('已取消本次扫码登录') && !panelTextAfterOldPoll.includes('已扫码，请在手机上'),
      panelTextAfterOldPoll.slice(0, 600));

    // 重新生成二维码，用于 QR02 竞态。
    await panel.getByRole('button', { name: '扫码登录', exact: true }).click();
    await qrBox.waitFor({ timeout: 8000 });
    const svg2 = await svgHtml();

    // QR02：取消 A 后立即创建 B，A 的迟到轮询/取消成功或失败都不覆盖 B。
    uiState.pollDelayMs = 800;
    uiState.pollResponse = { status: 'qr_scanned', errorCode: null, generation: uiState.generation };
    await panel.getByRole('button', { name: '检查扫码结果', exact: true }).click();
    await sleep(80);
    await panel.getByRole('button', { name: '扫码登录', exact: true }).click();
    await sleep(200);
    const svg2b = await svgHtml();
    await sleep(900);
    const noticeAfterStalePoll = await panel.locator('[role="status"]').last().innerText();
    check('QR02/轮询迟到 旧轮询响应迟到返回时，不覆盖新一次扫码生成的状态与二维码',
      svg2 !== svg2b && (await qrBox.locator('svg').count()) === 1 && (await svgHtml()) === svg2b &&
        !noticeAfterStalePoll.includes('已扫码'),
      JSON.stringify({ sameSvg: svg2 === svg2b, noticeAfterStalePoll }));

    // QR02：取消请求延迟期间重新发起扫码，新的二维码不被迟到取消响应覆盖。
    uiState.cancelDelayMs = 700;
    uiState.cancelResponse = { status: 'cancelled', generationBumped: true, generation: uiState.generation };
    await panel.getByRole('button', { name: '取消登录', exact: true }).click();
    await sleep(80);
    const qrCountAfterCancelClick = await qrBox.count();
    await panel.getByRole('button', { name: '扫码登录', exact: true }).click();
    await qrBox.waitFor({ timeout: 8000 });
    await sleep(120);
    const svgNewAfterCancelRace = await svgHtml();
    await sleep(850);
    const panelTextAfterCancelRace = await panel.innerText();
    check('QR02/取消迟到 取消 A 后立即创建 B：A 的迟到取消响应不隐藏/覆盖 B，也不显示旧的已取消提示',
      qrCountAfterCancelClick === 0 && (await qrBox.count()) === 1 && (await svgHtml()) === svgNewAfterCancelRace &&
        svgNewAfterCancelRace !== svg2b && !panelTextAfterCancelRace.includes('已取消本次扫码登录'),
      JSON.stringify({ qrCountAfterCancelClick, panelText: panelTextAfterCancelRace.slice(0, 600) }));

    // QR02/服务端世代：取消时服务端已进入新世代，返回 superseded：不覆盖新流程并按最新状态恢复二维码。
    uiState.generation += 1;
    uiState.loginState = 'qr_pending';
    uiState.qrUrl = `https://passport.bilibili.com/x/passport-login/web/qrcode/ui-fixture-gen-${uiState.generation}`;
    uiState.cancelResponse = { status: 'superseded', generationBumped: false, generation: uiState.generation };
    await panel.getByRole('button', { name: '取消登录', exact: true }).click();
    await panel.getByText('登录状态已更新，本次取消未覆盖新的登录流程。').waitFor({ timeout: 6000 });
    await qrBox.waitFor({ timeout: 6000 });
    check('QR02/世代冲突 服务端返回 superseded 时提示未覆盖新流程，并从服务端状态恢复最新二维码',
      (await panel.innerText()).includes('登录状态已更新，本次取消未覆盖新的登录流程。') && (await qrBox.count()) === 1 &&
        (await svgHtml()) !== svgNewAfterCancelRace,
      (await panel.innerText()).slice(0, 600));

    // QR05-刷新：刷新页面后从服务端状态恢复待扫码二维码。
    await page.reload({ waitUntil: 'domcontentloaded' });
    const panelReloaded = page.locator('[role="dialog"]').getByTestId('bilibili-panel');
    await panelReloaded.getByTestId('bilibili-login-qr').waitFor({ timeout: 10000 });
    check('QR05/刷新', '待扫码状态刷新页面后可恢复二维码，且仍为本地 SVG',
      (await panelReloaded.getByTestId('bilibili-login-qr').locator('svg[aria-label="B站登录二维码"]').count()) === 1);

    // QR04：发起扫码后立即离开页面/关闭面板，迟到响应不写入新页面，也不留下旧轮询。
    uiState.startDelayMs = 700;
    const pollCountBeforeLeave = uiLog.poll.length;
    await panelReloaded.getByRole('button', { name: '扫码登录', exact: true }).click();
    await sleep(60);
    await page.getByTestId('modal-close').last().click();
    await sleep(900);
    // 模拟服务端最终仍为未登录；旧组件不得用迟到响应恢复二维码/轮询。
    uiState.loginState = 'anonymous';
    uiState.qrUrl = null;
    await page.goto(`${webBase}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' });
    const panelAfterLeave = page.locator('[role="dialog"]').getByTestId('bilibili-panel');
    await panelAfterLeave.waitFor({ timeout: 10000 });
    await panelAfterLeave.getByText('未登录（仅公开读取）').waitFor({ timeout: 8000 });
    await sleep(3300);
    const panelTextAfterLeave = await panelAfterLeave.innerText();
    check('QR04 切换页面/离开面板后旧状态不写入，也不留下旧轮询计时器',
      (await panelAfterLeave.getByTestId('bilibili-login-qr').count()) === 0 &&
        !panelTextAfterLeave.includes('二维码已由本地生成') && uiLog.poll.length === pollCountBeforeLeave,
      JSON.stringify({ panelText: panelTextAfterLeave.slice(0, 500), pollDelta: uiLog.poll.length - pollCountBeforeLeave }));

    // QR05：过期、网络失败、退出登录成功/被新世代替代。
    await panelAfterLeave.getByRole('button', { name: '扫码登录', exact: true }).click();
    await panelAfterLeave.getByTestId('bilibili-login-qr').waitFor({ timeout: 8000 });
    uiState.pollResponse = { status: 'expired', errorCode: 'QR_EXPIRED' };
    await panelAfterLeave.getByRole('button', { name: '检查扫码结果', exact: true }).click();
    await panelAfterLeave.getByText('登录二维码已过期，请重新生成二维码。').waitFor({ timeout: 6000 });
    check('QR05/过期 轮询返回过期后清除二维码并明确提示，不伪装成功',
      (await panelAfterLeave.getByTestId('bilibili-login-qr').count()) === 0 &&
        (await panelAfterLeave.getByText('登录二维码已过期，请重新生成二维码。').count()) === 1,
      (await panelAfterLeave.innerText()).slice(0, 500));

    await panelAfterLeave.getByRole('button', { name: '扫码登录', exact: true }).click();
    await panelAfterLeave.getByTestId('bilibili-login-qr').waitFor({ timeout: 8000 });
    uiState.pollNetworkFail = true;
    await panelAfterLeave.getByRole('button', { name: '检查扫码结果', exact: true }).click();
    await panelAfterLeave.locator('[role="alert"]').waitFor({ timeout: 6000 });
    const networkErrText = await panelAfterLeave.locator('[role="alert"]').innerText();
    check('QR05/网络失败 轮询网络失败显示错误且不伪造登录成功',
      networkErrText.trim().length > 0 && !(await panelAfterLeave.innerText()).includes('已登录（凭据已保存）'),
      JSON.stringify({ networkErrText, text: (await panelAfterLeave.innerText()).slice(0, 500) }));
    await panelAfterLeave.getByRole('button', { name: '取消登录', exact: true }).click();
    await panelAfterLeave.getByText('已取消本次扫码登录。').waitFor({ timeout: 6000 });

    await panelAfterLeave.getByRole('button', { name: '扫码登录', exact: true }).click();
    await panelAfterLeave.getByTestId('bilibili-login-qr').waitFor({ timeout: 8000 });
    await panelAfterLeave.getByRole('button', { name: '退出登录', exact: true }).click();
    await panelAfterLeave.getByText('已退出 B站账号，本地加密凭据已清除。').waitFor({ timeout: 6000 });
    check('QR05/退出 退出登录成功后清除二维码并展示已退出状态',
      (await panelAfterLeave.getByTestId('bilibili-login-qr').count()) === 0 &&
        (await panelAfterLeave.innerText()).includes('已退出登录'),
      (await panelAfterLeave.innerText()).slice(0, 500));

    // 退出请求携带当前世代；若返回 superseded，不把新扫码流程退出掉，并恢复展示。
    await panelAfterLeave.getByRole('button', { name: '扫码登录', exact: true }).click();
    await panelAfterLeave.getByTestId('bilibili-login-qr').waitFor({ timeout: 8000 });
    await sleep(100);
    const genSeenByUi = uiState.generation;
    uiState.generation += 1;
    uiState.loginState = 'qr_pending';
    uiState.qrUrl = `https://passport.bilibili.com/x/passport-login/web/qrcode/ui-fixture-gen-${uiState.generation}`;
    uiState.logoutResponse = { status: 'superseded', generation: uiState.generation };
    await panelAfterLeave.getByRole('button', { name: '退出登录', exact: true }).click();
    await panelAfterLeave.getByText('登录状态已更新，本次退出未覆盖新的登录流程。').waitFor({ timeout: 6000 });
    await panelAfterLeave.getByTestId('bilibili-login-qr').waitFor({ timeout: 6000 });
    const lastLogout = uiLog.logout.at(-1);
    check('QR05/退出世代 退出请求携带当前世代；superseded 时不覆盖新流程并恢复最新二维码',
      lastLogout?.body?.expectedGeneration === genSeenByUi &&
        (await panelAfterLeave.getByTestId('bilibili-login-qr').count()) === 1 &&
        (await panelAfterLeave.innerText()).includes('本次退出未覆盖新的登录流程'),
      JSON.stringify({ lastLogout, genSeenByUi, text: (await panelAfterLeave.innerText()).slice(0, 500) }));

    // 取消请求也携带世代且不包含凭据泄漏。
    const cancelBodies = uiLog.cancel.map((c) => c.body?.expectedGeneration);
    check('QR-UI07 浏览器取消请求均携带 expectedGeneration，页面/日志不泄漏凭据或二维码密钥',
      cancelBodies.length >= 3 && cancelBodies.every((g) => typeof g === 'number' && g > 0) &&
        pageErrors.length === 0 && !logs.includes('SESSDATA='),
      JSON.stringify({ cancelBodies, pageErrors }));

    const failed = checks.filter((c) => !c.ok);
    const report = {
      generatedAt: new Date().toISOString(),
      scope: '真实 PostgreSQL + 真实 API + 真实 Chromium 点击；浏览器延迟用受控路由注入；公开 passport 二维码接口另由 m15.4.1-bilibili-real-qr.mjs 验证；真实账号扫码/写操作未授权未运行',
      checks, passed: checks.length - failed.length, total: checks.length, failed: failed.map((c) => c.id),
      uiLog: { startCount: uiLog.start.length, pollCount: uiLog.poll.length, cancel: uiLog.cancel, logout: uiLog.logout, statusCount: uiLog.status.length },
    };
    if (process.env.M1542_QR_REPORT_PATH) {
      mkdirSync(path.dirname(process.env.M1542_QR_REPORT_PATH), { recursive: true });
      writeFileSync(process.env.M1542_QR_REPORT_PATH, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify({ passed: report.passed, total: report.total, failed: report.failed }));
    if (failed.length) process.exitCode = 1;
  } finally {
    await db.end().catch(() => undefined);
    await browser.close().catch(() => undefined);
    browser = null;
    await new Promise((r) => staticServer?.close(r) ?? r());
    for (const p of [apiProc, workerProc]) { try { p?.kill('SIGTERM'); } catch { /* ignore */ } }
    apiProc = null; workerProc = null; staticServer = null;
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((err) => { console.error(err); process.exit(1); });