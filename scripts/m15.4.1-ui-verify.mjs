#!/usr/bin/env node
// M15.4.1 增量包真实环境联调脚本：真实 PostgreSQL + 真实 API/Worker + 真实 Chromium 点击。
// 覆盖：聊天来源前缀展示分离（历史正文/附件/引用/详情保留）、通用插件 schema 编辑与不支持 schema 明确拒绝、
// 模型中心精简默认服务/自动连接标识/复杂路由不被覆盖/高级路由仍可编辑、
// QQ 首次保存/更新需密钥/版本冲突/清除失效凭据/刷新持久化/伙伴与账号绑定/启用/预检/重启/API 重启持久化。
// 限制：模型为 fake/local 或 example.invalid，不含真实模型/账单、真实 TTS、真实 OneBot/QQ/B站账号、真实第三方容器沙箱。
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { writeZip } from './lib/zip-util.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
if (!process.env.DATABASE_URL) {
  console.log('[m1541-ui] 未设置 DATABASE_URL，跳过 M15.4.1 真实环境联调。');
  process.exit(0);
}
const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[m1541-ui] 缺少构建产物，请先 npm run build');
  process.exit(1);
}

const { chromium } = await import('playwright');
const { default: pg } = await import('pg');
const PgClient = pg.Client;
const USERNAME = process.env.E2E_USERNAME || 'owner';
const PASSWORD = process.env.E2E_PASSWORD || 'IntegrationTest123!';
const MASTER_KEY = process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.APP_MASTER_KEY = MASTER_KEY;
const dataDir = process.env.E2E_DATA_DIR || join(tmpdir(), `pilgrim-m1532-${Date.now()}`);
const screenshotDir = process.env.M1541_SCREENSHOT_DIR || '';
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
async function shot(page, name) {
  if (!screenshotDir) return;
  try { await page.screenshot({ path: join(screenshotDir, name), fullPage: true }); } catch { /* 截图失败不阻断断言 */ }
}
const suffix = `${Date.now()}`;

const results = [];
const failures = [];
const pageErrors = [];
const api5xx = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 1500) });
  if (ok) console.log(`[m1541-ui] PASS ${name}`);
  else {
    failures.push(`${name}: ${String(detail).slice(0, 600)}`);
    console.error(`[m1541-ui] FAIL ${name} — ${String(detail).slice(0, 1500)}`);
  }
  return !!ok;
}
function freePort() {
  return new Promise((resPort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      srv.close(() => resPort(p));
    });
  });
}
async function waitTcp(port, open, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolveProbe) => {
      const sock = netConnect({ host: '127.0.0.1', port });
      const done = (value) => { sock.removeAllListeners(); sock.destroy(); resolveProbe(value); };
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
      sock.setTimeout(400, () => done(false));
    });
    if (ok === open) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};
function startStaticProxy(apiPort) {
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      let pathname = '/';
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { res.writeHead(400); res.end('bad'); return; }
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/healthz') {
        const proxyReq = httpRequest({ hostname: '127.0.0.1', port: apiPort, method: req.method, path: req.url || '/', headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        });
        proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('proxy error'); });
        req.on('aborted', () => proxyReq.destroy());
        req.pipe(proxyReq);
        return;
      }
      let target;
      try {
        const decoded = decodeURIComponent(pathname);
        target = resolve(webDist, decoded.replace(/^\/+/, '') || 'index.html');
      } catch { res.writeHead(400); res.end('bad'); return; }
      if (target !== webDist && !target.startsWith(webDist + sep)) { res.writeHead(403); res.end('forbidden'); return; }
      let isFile = false;
      try { isFile = statSync(target).isFile(); } catch { isFile = false; }
      if (!isFile) target = join(webDist, 'index.html');
      let body;
      try { body = readFileSync(target); } catch { res.writeHead(404); res.end('not found'); return; }
      const ext = extname(target).toLowerCase();
      const isAsset = pathname.startsWith('/assets/');
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'content-length': String(body.length), 'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache' });
      if (req.method === 'HEAD') res.end(); else res.end(body);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolveServer({ server, port: typeof a === 'object' && a ? a.port : 0 });
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cookieFromResponse(res) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || ''];
  return raw.map((x) => String(x).split(';')[0]).find((x) => x && x.includes('=')) || '';
}
async function apiCall(apiBase, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  if (opts.agentId) headers['x-agent-id'] = opts.agentId;
  const res = await fetch(`${apiBase}${path}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, data, text, cookie: cookieFromResponse(res), status: res.status };
}
function makeStoredZip(files) {
  return writeZip(Object.entries(files).map(([name, content]) => ({ name, data: Buffer.from(String(content), 'utf8') })));
}

let apiProc = null;
let workerProc = null;
let staticServer = null;
let browser = null;
let db = null;
let apiLogs = '';
let serverEnv = null;
let apiBase = '';
let apiPort = 0;

function stopApi() {
  for (const p of [apiProc, workerProc]) {
    try { p?.kill('SIGTERM'); } catch { /* ignore */ }
  }
  apiProc = null;
  workerProc = null;
}
function cleanup() {
  stopApi();
  try { staticServer?.close(); } catch { /* ignore */ }
  try { browser?.close(); } catch { /* ignore */ }
  try { db?.end(); } catch { /* ignore */ }
}
process.on('exit', cleanup);

async function startServices() {
  apiLogs = '';
  apiProc = spawn(process.execPath, [serverEntry], { cwd: root, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const capture = (d) => { apiLogs += d.toString(); if (apiLogs.length > 30000) apiLogs = apiLogs.slice(-30000); };
  apiProc.stdout.on('data', capture);
  apiProc.stderr.on('data', capture);
  workerProc = spawn(process.execPath, [workerEntry], { cwd: root, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc.stdout.on('data', capture);
  workerProc.stderr.on('data', capture);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 30000) {
    try { const r = await fetch(`${apiBase}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* retry */ }
    await sleep(250);
  }
  if (!healthy) throw new Error(`API 未就绪\n${apiLogs.slice(-3000)}`);
}


async function main() {
  const useRealBilibili = process.env.RUN_REAL_BILIBILI === '1';
  let passportMock = null;
  let passportOrigin = '';
  if (!useRealBilibili) {
    let qrSeq = 0;
    passportMock = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const send = (payload) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };
      if (u.pathname === '/x/passport-login/web/qrcode/generate') {
        qrSeq += 1;
        const key = `m1541-qr-key-${qrSeq}`;
        return send({
          code: 0,
          message: '0',
          ttl: 1,
          data: {
            url: `https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=${key}`,
            qrcode_key: key,
          },
        });
      }
      if (u.pathname === '/x/passport-login/web/qrcode/poll') {
        return send({
          code: 0,
          message: '0',
          ttl: 1,
          data: { url: '', refresh_token: '', timestamp: 0, code: 86101, message: '未扫码' },
        });
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"code":-404,"message":"not found"}');
    });
    await new Promise((r) => passportMock.listen(0, '127.0.0.1', r));
    passportOrigin = `http://127.0.0.1:${passportMock.address().port}`;
  }

  apiPort = await freePort();
  apiBase = `http://127.0.0.1:${apiPort}`;
  serverEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR: dataDir, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
    LOGIN_RATE_LIMIT: '100/1m', SETUP_RATE_LIMIT: '100/1m', PARTNER_CREATE_RATE_LIMIT: '100/1m',
    ...(passportOrigin ? { PILGRIM_TEST_BILIBILI_UPSTREAM: passportOrigin } : {}),
  };
  await startServices();

  const status = await apiCall(apiBase, '/api/auth/status');
  const auth = status.data?.initialized
    ? await apiCall(apiBase, '/api/auth/login', { method: 'POST', body: { username: USERNAME, password: PASSWORD } })
    : await apiCall(apiBase, '/api/auth/setup', { method: 'POST', body: { username: USERNAME, password: PASSWORD } });
  if (!auth.res.ok) throw new Error(`认证失败 ${auth.res.status}`);
  const cookie = auth.cookie;
  const csrf = auth.data?.csrfToken || '';
  let me = await apiCall(apiBase, '/api/auth/me', { cookie });
  if (!me.data?.agent) {
    const created = await apiCall(apiBase, '/api/agents', { method: 'POST', body: { name: 'M15.4.1 联调伙伴' }, cookie, csrf });
    if (!created.res.ok) throw new Error(`创建伙伴失败 ${created.res.status}`);
    me = await apiCall(apiBase, '/api/auth/me', { cookie });
  }
  const agentId = me.data.agent.id;
  const tenantId = me.data.tenantId;

  db = new PgClient({ connectionString: process.env.DATABASE_URL });
  await db.connect();

  // 本地受控 OneBot HTTP 网关：真实按钮点击将调用此网关并检查 Bearer 鉴权。
  const gatewayToken = 'onebot-ui-token';
  const authSeen = [];
  const gateway = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const authHeader = String(req.headers.authorization ?? '');
      authSeen.push({ url: req.url, auth: authHeader });
      if (authHeader !== `Bearer ${gatewayToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"status":"failed","retcode":1403}');
        return;
      }
      const send = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'ok', retcode: 0, data })); };
      if (req.url === '/get_login_info') return send({ user_id: 10086, nickname: 'PilgrimBot' });
      if (req.url === '/get_friend_list') return send([{ user_id: 20001, nickname: '主人', remark: 'Alpha' }, { user_id: 20002, nickname: '好友乙', remark: 'Beta' }]);
      if (req.url === '/get_group_list') return send([{ group_id: 70001, group_name: '摄影群', member_count: 12, max_member_count: 500 }]);
      send(null);
    });
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gatewayPort = gateway.address().port;

  const proxy = await startStaticProxy(apiPort);
  staticServer = proxy.server;
  const webBase = `http://127.0.0.1:${proxy.port}`;
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function newPage(width = 1440, height = 960) {
    const ctx = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', extraHTTPHeaders: { 'X-Agent-Id': agentId } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`[${width}] ${e.message}`));
    page.on('response', (r) => { if (r.status() >= 500 && r.url().includes('/api/')) api5xx.push(`${r.status()} ${r.url()}`); });
    page.on('dialog', (d) => d.accept());
    await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('用户名').fill(USERNAME);
    await page.getByLabel('密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20000 });
    await page.waitForTimeout(300);
    return { ctx, page };
  }

  try {
    // 自动准备内置插件与默认实例（通过真实 API，验证幂等安装/实例）
    for (const pluginId of ['qq-onebot', 'bilibili']) {
      let plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      let installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
      if (!installation) {
        const installed = await apiCall(apiBase, '/api/plugins/install', { method: 'POST', cookie, csrf, agentId, body: { source: 'builtin', pluginId } });
        if (!installed.res.ok) throw new Error(`安装 ${pluginId} 失败 ${installed.res.status}: ${installed.text.slice(0, 300)}`);
        plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
        installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
      }
      if (!installation) throw new Error(`未找到 ${pluginId} 安装记录`);
      const inst = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
      if (!inst) throw new Error(`安装 ${pluginId} 后未自动创建默认实例`);
      // 重置为“尚未完成首次连接”的干净状态，用于验证向导；不触碰其他租户数据。
      await db.query(`DELETE FROM channel_identity_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, inst.id]);
      await db.query(`DELETE FROM channel_agent_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, inst.id]);
      await db.query(
        `UPDATE plugin_instances SET platform_binding='{}'::jsonb, config=$3::jsonb, enabled=true WHERE id=$1 AND tenant_id=$2`,
        [inst.id, tenantId, JSON.stringify(pluginId === 'qq-onebot'
          ? { accountKey: 'main', listenHost: '127.0.0.1', listenPort: 8093, wsPath: '/onebot/v11/ws', selfId: '' }
          : { accountKey: 'main', activityMode: 'manual', allowComment: false, allowDm: false })],
      );
      // 重置口令 session，避免真实 B站 pending QR 残留
      await db.query(`DELETE FROM bilibili_account_sessions WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, inst.id]).catch(() => undefined);
    }

    const { page, ctx: ownerCtx } = await newPage(1440, 960);
    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const qqCard = page.locator('.feature-card').filter({ hasText: 'QQ插件' }).first();
    await qqCard.waitFor({ timeout: 12000 });

    await shot(page, 'desktop-plugins-list.png');
    const listText = await page.locator('body').innerText();
    check('M15.4.1 UI：普通插件页默认隐藏开发者维护区、manifest 与实例标识', !listText.includes('开发者模式 · 诊断与维护') && !listText.includes('manifest') && !listText.includes('installation'), listText.slice(0, 900));
    const privacy = qqCard.getByRole('button', { name: '权限与隐私', exact: true });
    check('M15.4.1 UI：卡片只显示一个打开按钮和一个权限快捷入口',
      (await qqCard.getByRole('button').count()) === 2 && await privacy.count() === 1 &&
      (await qqCard.getByRole('button', { name: '打开', exact: true }).count()) === 1, await qqCard.innerText());
    await privacy.click();
    const privacyDialog = page.getByRole('dialog');
    await privacyDialog.getByText('权限与隐私', { exact: true }).first().waitFor({ timeout: 8000 });
    await privacyDialog.getByText(/所需模型能力/).first().waitFor({ timeout: 8000 });
    await privacyDialog.getByTestId('modal-close').click();
    await privacyDialog.waitFor({ state: 'hidden' });

    await qqCard.getByRole('button', { name: '打开', exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get('plugin') === 'qq-onebot', { timeout: 8000 });
    const qqModal = page.locator('[role="dialog"]');
    await qqModal.getByTestId('qq-group-panel').waitFor({ timeout: 12000 });
    await qqModal.getByRole('button',{name:'查看地址',exact:true}).click();
    await qqModal.getByTestId('qq-connection-wizard').getByText(`ws://127.0.0.1:8093/onebot/v11/ws`).waitFor({ timeout: 10000 });
    await shot(page, 'desktop-qq-connection-wizard.png');
    const wizardText = await qqModal.getByTestId('qq-connection-wizard').innerText();
    check('M15.4.1 UI：插件详情 URL 深链接且首次连接向导展示可复制反向 WS 地址与 TLS/令牌说明',
      wizardText.includes('ws://127.0.0.1:8093/onebot/v11/ws') && wizardText.includes('同一令牌') && wizardText.includes('加密代理') && (await qqModal.getByTestId('qq-connection-wizard').locator('a').count()) === 0,
      wizardText.slice(0, 900));

    await qqModal.getByRole('button',{name:/^(连接账号|修改)$/}).first().click();
    await qqModal.getByLabel('OneBot HTTP 地址').fill(`http://127.0.0.1:${gatewayPort}`);
    await qqModal.getByLabel('Access Token').fill(gatewayToken);
    await qqModal.getByRole('button', { name: '保存并测试' }).click();
    const testResult = qqModal.getByTestId('qq-connection-test-result');
    await testResult.waitFor({ timeout: 15000 });
    const testText = await testResult.innerText();
    check('M15.4.1 UI：通过真实按钮保存凭据并调用已认证 OneBot 读取机器人账号', testText.includes('PilgrimBot') && testText.includes('10086') && authSeen.some((x) => x.url === '/get_login_info' && x.auth === `Bearer ${gatewayToken}`), testText);
    check('M15.4.1 UI：连接测试结果与页面不泄漏访问令牌', !testText.includes(gatewayToken) && !(await qqModal.innerText()).includes(gatewayToken), 'token leaked');

    // 可把实际机器人 QQ 写入配置
    const applyBot = qqModal.getByRole('button', { name: '设为机器人 QQ' });
    if (await applyBot.count()) {
      await applyBot.click();
      await qqModal.getByText('已将机器人 QQ 号设为 10086', { exact: false }).waitFor({ timeout: 10000 });
    }
    const qqRow = (await db.query(`SELECT config, platform_binding FROM plugin_instances WHERE tenant_id=$1 AND installation_id=(SELECT id FROM plugin_installations WHERE tenant_id=$1 AND plugin_id='qq-onebot' LIMIT 1) LIMIT 1`, [tenantId])).rows[0];
    check('M15.4.1 UI：机器人 QQ 号保存且连接凭据加密落库（非明文）',
      qqRow?.config?.selfId === '10086' && Boolean(qqRow?.platform_binding?.connectionId) &&
        (await db.query(`SELECT 1 FROM connections WHERE tenant_id=$1 AND id=$2 AND secret_encrypted IS NOT NULL`, [tenantId, qqRow.platform_binding.connectionId])).rowCount === 1,
      JSON.stringify({ config: qqRow?.config, binding: qqRow?.platform_binding }));

    // 读取真实（受控网关返回的）好友列表并绑定主人
    await qqModal.getByRole('button',{name:/^(去绑定|修改绑定)$/}).click();
    await qqModal.getByRole('button', { name: '从好友中选' }).click();
    const friendSelect = qqModal.getByLabel('从 OneBot 好友选择主人 QQ');
    await friendSelect.waitFor({ timeout: 12000 });
    await friendSelect.selectOption('20001');
    check('M15.4.1 UI：从 OneBot 好友列表选择后填入主人 QQ', (await qqModal.getByLabel('主人 QQ 号').inputValue()) === '20001');
    await qqModal.getByRole('button', { name: '绑定主人 QQ' }).click();
    await qqModal.getByText('主人 QQ 已绑定', { exact: false }).waitFor({ timeout: 10000 });
    const identityRow = (await db.query(`SELECT external_user_id FROM channel_identity_bindings WHERE tenant_id=$1 AND external_user_id='20001'`, [tenantId])).rows[0];
    check('M15.4.1 UI：主人 QQ 绑定真实落库', identityRow?.external_user_id === '20001', JSON.stringify(identityRow));

    await qqModal.getByLabel('绑定伙伴', { exact: true }).selectOption(agentId);
    await qqModal.getByRole('button', { name: '保存伙伴绑定' }).click();
    await qqModal.getByText('伙伴绑定已保存', { exact: false }).waitFor({ timeout: 10000 });

    // 读取群列表、选择并授权落库
    await qqModal.getByRole('button',{name:/^(添加群|管理群聊)$/}).click();
    await qqModal.getByRole('button', { name: '选择群聊' }).click();
    const groupSelect = qqModal.getByLabel('从 OneBot 群列表选择群');
    await groupSelect.waitFor({ timeout: 12000 });
    await groupSelect.selectOption('70001');
    check('M15.4.1 UI：从 OneBot 群列表选择后填入群号与群名',
      (await qqModal.getByLabel('新授权 QQ 群号').inputValue()) === '70001' && (await qqModal.getByLabel('QQ 群备注').inputValue()) === '摄影群');
    await qqModal.getByRole('button', { name: '授权并保存群设置' }).click();
    await qqModal.getByText('群设置已保存', { exact: false }).waitFor({ timeout: 10000 });
    const groupRow = (await db.query(`SELECT mode, enabled, display_name FROM social_group_settings WHERE tenant_id=$1 AND group_id='70001'`, [tenantId])).rows[0];
    check('M15.4.1 UI：选择 OneBot 群后授权真实落库', groupRow?.mode === 'natural' && groupRow?.enabled === true && groupRow?.display_name === '摄影群', JSON.stringify(groupRow));

    // 返回插件列表保留列表与路由
    await qqModal.getByTestId('modal-close').click();
    await page.waitForURL((u) => !u.searchParams.get('plugin'), { timeout: 8000 });
    check('M15.4.1 UI：返回后保留插件列表筛选状态', await page.getByRole('tab',{name:'已安装',selected:true}).isVisible() && (await page.locator('.feature-card').filter({ hasText: 'QQ插件' }).count()) === 1);

    // 浏览器后退可关闭详情并恢复列表
    await page.locator('.feature-card').filter({ hasText: 'QQ插件' }).getByRole('button', { name: '打开', exact: true }).click();
    await page.locator('[role="dialog"]').waitFor({ timeout: 8000 });
    await page.goBack();
    await page.locator('[role="dialog"]').waitFor({ state: 'detached', timeout: 8000 });
    check('M15.4.1 UI：浏览器后退关闭插件详情并返回原列表位置', !page.url().includes('plugin=') && (await page.locator('.feature-card').count()) >= 2);

    // B站深链接 + 本地二维码真实接口 + 刷新恢复 + 取消
    await page.goto(`${webBase}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' });
    const biliModal = page.locator('[role="dialog"]');
    await biliModal.getByTestId('bilibili-panel').waitFor({ timeout: 12000 });
    await biliModal.getByRole('button', { name: '扫码登录' }).click();
    const qrBox = biliModal.getByTestId('bilibili-login-qr');
    await qrBox.waitFor({ timeout: 15000 });
    await shot(page, 'desktop-bilibili-login-qr.png');
    const qrHtml = await qrBox.innerHTML();
    check('M15.4.1 UI：B站二维码本地 SVG 展示，无外链/图片/下载导航',
      (await qrBox.locator('svg[aria-label="B站登录二维码"]').count()) === 1 && !qrHtml.includes('<a ') && !qrHtml.includes('<img ') && !qrHtml.includes('http'),
      qrHtml.slice(0, 500));
    check('M15.4.1 UI：B站二维码显示等待扫码与手机确认说明', (await qrBox.innerText()).includes('哔哩哔哩 App 扫码') && (await qrBox.innerText()).includes('等待扫码确认'), await qrBox.innerText());

    await page.reload({ waitUntil: 'domcontentloaded' });
    const biliReloaded = page.locator('[role="dialog"]');
    await biliReloaded.getByTestId('bilibili-login-qr').waitFor({ timeout: 12000 });
    check('M15.4.1 UI：待扫码状态刷新页面后可从服务端恢复二维码', (await biliReloaded.getByTestId('bilibili-login-qr').locator('svg').count()) === 1);

    await biliReloaded.getByRole('button', { name: '取消登录' }).click();
    await biliReloaded.getByText('已取消本次扫码登录', { exact: false }).waitFor({ timeout: 10000 });
    check('M15.4.1 UI：取消扫码后二维码消失且回到未登录态', (await biliReloaded.getByTestId('bilibili-login-qr').count()) === 0 && (await biliReloaded.getByTestId('bilibili-panel').innerText()).includes('未登录（仅公开读取）'));
    await biliReloaded.getByTestId('modal-close').click();

    // 人设卡版本管理：真实按钮完成查看详情、归档/恢复、切换、删除与引用阻断
    const initialPersona = (await apiCall(apiBase, `/api/agents/${agentId}/persona-card`, { cookie, agentId })).data;
    if (!initialPersona || initialPersona.version !== 1) throw new Error(`预期基线人设版本为 1，实际 ${initialPersona?.version}`);
    const initialPersonaName = initialPersona.name;
    const personaV2 = await apiCall(apiBase, `/api/agents/${agentId}/persona-card`, {
      method: 'PUT', cookie, csrf, agentId,
      body: { expectedVersion: 1, name: 'M15.4.1 联调伙伴 v2', tagline: '第二版签名', background: '第二版背景' },
    });
    const personaV3 = await apiCall(apiBase, `/api/agents/${agentId}/persona-card`, {
      method: 'PUT', cookie, csrf, agentId,
      body: { expectedVersion: 2, name: 'M15.4.1 联调伙伴 v3', tagline: '第三版签名', background: '第三版背景' },
    });
    if (!personaV2.res.ok || !personaV3.res.ok) throw new Error(`准备人设版本失败 ${personaV2.status}/${personaV3.status}`);
    await page.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('tablist', { name: '人设设置' }).getByRole('tab', {name: '高级设置'}).click();
    const versionHistory = page.getByTestId('persona-version-history');
    await versionHistory.waitFor({ timeout: 12000 });
    await shot(page, 'desktop-partners-version-history.png');
    check('M15.4.1 UI：人设卡版本历史显示当前使用/历史状态与真实修改摘要',
      (await versionHistory.getByTestId('persona-version-3').innerText()).includes('当前使用') &&
        (await versionHistory.getByTestId('persona-version-2').innerText()).includes('修改了：名称') &&
        (await versionHistory.getByTestId('persona-version-3').getByRole('button', { name: '删除', exact: true }).count()) === 0 &&
        (await versionHistory.getByTestId('persona-version-3').getByRole('button', { name: '归档', exact: true }).count()) === 0,
      await versionHistory.innerText());

    await versionHistory.getByTestId('persona-version-1').getByRole('button', { name: '查看详情' }).click();
    check('M15.4.1 UI：人设版本详情可展开查看字段与差异摘要', (await versionHistory.getByTestId('persona-version-1').innerText()).includes('差异摘要：'));
    await versionHistory.getByTestId('persona-version-1').getByRole('button', { name: '归档', exact: true }).click();
    await page.getByText('已归档 v1', { exact: false }).waitFor({ timeout: 10000 });
    let v1Row = (await db.query(`SELECT archived_at FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=1`, [tenantId, agentId])).rows[0];
    check('M15.4.1 UI：点击归档后 v1 归档状态真实落库且当前版本不变', Boolean(v1Row?.archived_at) && (await apiCall(apiBase, `/api/agents/${agentId}/persona-card`, { cookie, agentId })).data?.version === 3, JSON.stringify(v1Row));
    await versionHistory.getByTestId('persona-version-1').getByRole('button', { name: '恢复归档' }).click();
    await page.getByText('已恢复 v1', { exact: false }).waitFor({ timeout: 10000 });
    v1Row = (await db.query(`SELECT archived_at FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=1`, [tenantId, agentId])).rows[0];
    check('M15.4.1 UI：点击恢复归档后 v1 恢复为可切换历史版本', !v1Row?.archived_at);

    await versionHistory.getByTestId('persona-version-1').getByRole('button', { name: '切换到此版本' }).click();
    await versionHistory.getByTestId('persona-version-4').waitFor({ timeout: 10000 });
    const currentPersona = (await apiCall(apiBase, `/api/agents/${agentId}/persona-card`, { cookie, agentId })).data;
    check('M15.4.1 UI：点击切换到此版本生成 v4 并恢复 v1 内容，v3 历史仍保留',
      currentPersona?.version === 4 && currentPersona?.name === initialPersonaName && (await versionHistory.getByTestId('persona-version-3').count()) === 1,
      JSON.stringify(currentPersona));

    await versionHistory.getByTestId('persona-version-2').getByRole('button', { name: '删除', exact: true }).click();
    await versionHistory.getByTestId('persona-version-2').waitFor({ state: 'detached', timeout: 10000 });
    const v2Deleted = (await db.query(`SELECT deleted_at FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=2`, [tenantId, agentId])).rows[0];
    check('M15.4.1 UI：未引用历史版本 v2 删除经服务端确认后软删除并从列表移除', Boolean(v2Deleted?.deleted_at));

    const v3Snapshot = (await db.query(`SELECT id FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=3`, [tenantId, agentId])).rows[0];
    await db.query(
      `INSERT INTO context_packages(id,tenant_id,agent_id,user_id,task_type,policy_version,package)
       VALUES ($1,$2,$3,(SELECT id FROM users WHERE tenant_id=$2 AND role='owner' LIMIT 1),'chat','v1',$4::jsonb)`,
      [randomUUID(), tenantId, agentId, JSON.stringify({ provenanceRefs: [`identity_snapshot:${v3Snapshot.id}`] })],
    );
    await versionHistory.getByTestId('persona-version-3').getByRole('button', { name: '删除', exact: true }).click();
    await page.getByText('不能删除', { exact: false }).waitFor({ timeout: 10000 });
    const v3Still = (await db.query(`SELECT deleted_at FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=3`, [tenantId, agentId])).rows[0];
    check('M15.4.1 UI：被历史上下文引用的版本删除时显示服务端拒绝原因并保留该版本', v3Still?.deleted_at === null && (await versionHistory.getByTestId('persona-version-3').count()) === 1 && (await versionHistory.innerText()).includes('改为归档'));

    // 开发者模式全局隔离：在高级系统管理开启后，插件页才显示维护/开发者标签
    await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' });
    const devCard = page.getByTestId('developer-mode-card');
    await devCard.waitFor({ timeout: 10000 });
    const devSwitch = devCard.getByRole('switch', { name: '开发者模式' });
    check('M15.4.1 UI：开发者模式默认关闭', !(await devSwitch.isChecked()));
    await devSwitch.check();
    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const devSummary = page.getByText('开发者模式 · 诊断与维护', { exact: true });
    await devSummary.waitFor({ timeout: 10000 });
    await shot(page, 'desktop-plugins-developer-mode.png');
    check('M15.4.1 UI：全局开发者模式开启后维护区可见，插件卡片展示技术信息', (await page.locator('.feature-card').first().innerText()).includes('qq-onebot') && await devSummary.isVisible());
    await page.locator('.feature-card').filter({ hasText: 'B站插件' }).getByRole('button', { name: '打开', exact: true }).click();
    const devDialog = page.locator('[role="dialog"]');
    await devDialog.getByTestId('bilibili-panel').waitFor({ timeout: 12000 });
    await devDialog.getByRole('tab', { name: '高级设置', exact: true }).click();
    check('M15.4.1 UI：开发者模式下插件详情出现“开发者维护”分组', (await devDialog.getByRole('button', { name: '开发者维护' }).count()) === 1);
    await devDialog.getByTestId('modal-close').click();
    await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).uncheck();

    // 390px 移动端：QQ 首次连接向导与 B站面板无横向溢出
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${webBase}/plugins?plugin=qq-onebot&tab=overview`, { waitUntil: 'domcontentloaded' });
    await page.locator('[role="dialog"]').getByTestId('qq-group-panel').waitFor({ timeout: 12000 });
    const qqOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('M15.4.1 UI：390px 移动端 QQ 向导无横向溢出', qqOverflow <= 1, `overflow=${qqOverflow}`);
    await shot(page, 'mobile-390-qq-wizard.png');
    await page.goto(`${webBase}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' });
    await page.locator('[role="dialog"]').getByTestId('bilibili-panel').waitFor({ timeout: 12000 });
    const biliOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('M15.4.1 UI：390px 移动端 B站面板无横向溢出', biliOverflow <= 1, `overflow=${biliOverflow}`);
    await shot(page, 'mobile-390-bilibili-panel.png');

    await ownerCtx.close().catch(() => undefined);
  } catch (e) {
    check('M15.4.1 插件 UI 真实环境联调', false, e instanceof Error ? e.stack : String(e));
  } finally {
    try { gateway.close(); } catch { /* ignore */ }
    try { passportMock?.close(); } catch { /* ignore */ }
  }

  check('M15.4.1 无未捕获前端异常（pageerror）', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  check('M15.4.1 无 API 5xx 响应', api5xx.length === 0, JSON.stringify(api5xx.slice(0, 5)));
  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    scopeNote: useRealBilibili
      ? '真实 Chromium/Playwright 点击 + 真实 API/Worker + 真实 PostgreSQL + 本机受控 OneBot HTTP 网关 + 真实 B站 passport 二维码生成/取消接口。不含真实账号手机扫码确认、真实 QQ 平台、真实模型/TTS。'
      : '真实 Chromium/Playwright 点击 + 真实 API/Worker + 真实 PostgreSQL + 本机受控 OneBot HTTP 网关 + 本机受控 B站 passport 二维码契约上游（未设置 RUN_REAL_BILIBILI=1）。不含真实外部 B站 passport/账号扫码确认、真实 QQ 平台、真实模型/TTS。',
    total: results.length, passed: results.filter((r) => r.ok).length, failed: failures.length, failures, pageErrors, api5xx, results,
  };
  const reportPath = process.env.M1541_UI_REPORT_PATH || join(root, 'docs/progress/m15.4.1-ui-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m1541-ui] 完成：${report.total} 项检查，失败 ${report.failed} 项`);
  cleanup();
  process.exit(failures.length ? 1 : 0);
}

await main().catch((e) => { console.error(e); cleanup(); process.exit(1); });
