#!/usr/bin/env node
// M15.3.2 增量包真实环境联调脚本：真实 PostgreSQL + 真实 API/Worker + 真实 Chromium 点击。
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
  console.log('[m154-ui] 未设置 DATABASE_URL，跳过 M15.3.2 真实环境联调。');
  process.exit(0);
}
const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[m154-ui] 缺少构建产物，请先 npm run build');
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
const suffix = `${Date.now()}`;

const results = [];
const failures = [];
const pageErrors = [];
const api5xx = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 1500) });
  if (ok) console.log(`[m154-ui] PASS ${name}`);
  else {
    failures.push(`${name}: ${String(detail).slice(0, 600)}`);
    console.error(`[m154-ui] FAIL ${name} — ${String(detail).slice(0, 1500)}`);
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
  apiPort = await freePort();
  apiBase = `http://127.0.0.1:${apiPort}`;
  serverEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR: dataDir, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
    LOGIN_RATE_LIMIT: '100/1m', SETUP_RATE_LIMIT: '100/1m', PARTNER_CREATE_RATE_LIMIT: '100/1m',
  };
  await startServices();

  const status = await apiCall(apiBase, '/api/auth/status');
  const auth = status.data?.initialized
    ? await apiCall(apiBase, '/api/auth/login', { method: 'POST', body: { username: USERNAME, password: PASSWORD } })
    : await apiCall(apiBase, '/api/auth/setup', { method: 'POST', body: { username: USERNAME, password: PASSWORD } });
  if (!auth.res.ok) throw new Error(`认证失败 ${auth.res.status}`);
  let cookie = auth.cookie;
  let csrf = auth.data?.csrfToken || '';
  let me = await apiCall(apiBase, '/api/auth/me', { cookie });
  if (!me.data?.agent) {
    const created = await apiCall(apiBase, '/api/agents', { method: 'POST', body: { name: 'M15.3.2 联调伙伴' }, cookie, csrf });
    if (!created.res.ok) throw new Error(`创建伙伴失败 ${created.res.status}`);
    me = await apiCall(apiBase, '/api/auth/me', { cookie });
  }
  const agentId = me.data.agent.id;
  const ownerId = me.data.user.id;
  const tenantId = me.data.tenantId;

  db = new PgClient({ connectionString: process.env.DATABASE_URL });
  await db.connect();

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
    await page.waitForTimeout(400);
    return { ctx, page };
  }
  const { page, ctx: ownerCtx } = await newPage();
  const ensureBuiltin = async (pluginId, instanceKey, displayName, config) => {
    let plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
    let installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
    if (!installation) {
      const install = await apiCall(apiBase, '/api/plugins/install', { method: 'POST', cookie, csrf, body: { source: 'builtin', pluginId } });
      if (!install.res.ok) throw new Error(`安装 ${pluginId} 失败 ${install.res.status}: ${install.text.slice(0, 400)}`);
      plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
    }
    if (!installation) throw new Error(`未找到 ${pluginId} 安装记录`);
    let instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
    if (!instance) {
      const created = await apiCall(apiBase, '/api/plugins/instances', {
        method: 'POST', cookie, csrf,
        body: { installationId: installation.id, instanceKey, displayName, config, clientRequestId: randomUUID() },
      });
      if (!created.res.ok) throw new Error(`创建 ${pluginId} 实例失败 ${created.res.status}: ${created.text.slice(0, 400)}`);
      plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
    }
    return instance;
  };

  try {
    const qqInstance = await ensureBuiltin('qq-onebot', 'm154-qq-main', 'QQ插件', {
      accountKey: 'main', listenHost: '127.0.0.1', listenPort: 8091, wsPath: '/onebot/v11/ws', selfId: '87654321',
    });
    const biliInstance = await ensureBuiltin('bilibili', 'm154-bili-main', 'B站插件', {
      accountKey: 'main', activityMode: 'manual', interestTerms: ['摄影'],
    });
    const qqGroupId = String(70000000 + (Date.now() % 9999999));
    const blockUid = String(10001 + (Date.now() % 8000));
    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const qqCard = page.locator('section[aria-label="插件目录"] .feature-card').filter({ hasText: 'QQ插件' }).first();
    await qqCard.waitFor({ timeout: 12000 });
    await qqCard.getByRole('button', { name: '打开', exact: true }).click();
    const qqModal = page.locator('[role="dialog"]');
    await qqModal.getByTestId('qq-group-panel').waitFor({ timeout: 12000 });
    await qqModal.getByRole('button',{name:/^(添加群|管理群聊)$/}).click();
    check('M15.4 UI：展开群管理后显示未授权边界', (await qqModal.getByTestId('qq-group-panel').innerText()).includes('未授权群不接收、不落库、不下载媒体'), 'panel missing');

    await qqModal.getByLabel('新授权 QQ 群号').fill(qqGroupId);
    await qqModal.getByLabel('QQ 群备注').fill('M154 摄影群');
    await qqModal.getByRole('button', { name: '授权并保存群设置' }).click();
    await qqModal.getByText('群设置已保存。未授权群不会产生落库、媒体下载或模型调用。', { exact: false }).waitFor({ timeout: 10000 });
    const groupRow = (await db.query(`SELECT mode, enabled, display_name FROM social_group_settings WHERE tenant_id=$1 AND group_id=$2`, [tenantId, qqGroupId])).rows[0];
    check('M15.4 UI：浏览器真实点击授权 QQ 群并落库', groupRow?.mode === 'natural' && groupRow?.enabled === true && groupRow?.display_name === 'M154 摄影群', JSON.stringify(groupRow));

    await qqModal.getByLabel(`群 ${qqGroupId} 模式`).selectOption('listen');
    await qqModal.getByTestId(`qq-group-${qqGroupId}`).getByRole('button', { name: '保存', exact: true }).click();
    await qqModal.getByText('群设置已保存。未授权群不会产生落库、媒体下载或模型调用。', { exact: false }).waitFor({ timeout: 10000 });
    const groupRow2 = (await db.query(`SELECT mode, version FROM social_group_settings WHERE tenant_id=$1 AND group_id=$2`, [tenantId, qqGroupId])).rows[0];
    check('M15.4 UI：浏览器切换群为仅旁听并递增版本', groupRow2?.mode === 'listen' && Number(groupRow2?.version) >= 2, JSON.stringify(groupRow2));

    await qqModal.getByRole('tab', { name: '高级设置', exact: true }).click();
    await qqModal.getByText('拉黑用户（冷处理，不落库）', { exact: true }).click();
    await qqModal.getByLabel('拉黑 QQ 号').fill(blockUid);
    await qqModal.getByLabel('拉黑原因').fill('M154 联调');
    await qqModal.getByRole('button', { name: '加入拉黑' }).click();
    await qqModal.getByText('已加入拉黑名单。', { exact: false }).waitFor({ timeout: 10000 });
    const blockRow = (await db.query(`SELECT reason FROM social_user_blocks WHERE tenant_id=$1 AND external_user_id=$2`, [tenantId, blockUid])).rows[0];
    check('M15.4 UI：浏览器真实点击拉黑 QQ 用户并落库', blockRow?.reason === 'M154 联调', JSON.stringify(blockRow));
    await qqModal.getByTestId('modal-close').click();

    const biliCard = page.locator('section[aria-label="插件目录"] .feature-card').filter({ hasText: 'B站插件' }).first();
    await biliCard.waitFor({ timeout: 12000 });
    await biliCard.getByRole('button', { name: '打开', exact: true }).click();
    const biliModal = page.locator('[role="dialog"]');
    await biliModal.getByTestId('bilibili-panel').waitFor({ timeout: 12000 });
    const panel = biliModal.getByTestId('bilibili-panel');
    await panel.getByText('未登录（仅公开读取）', { exact: true }).waitFor();
    const biliText = await panel.innerText();
    const writes = panel.getByRole('checkbox', { name: /^允许(评论|分享到|点赞|收藏|关注)/ });
    check('M15.4 UI：B站详情显示未登录、默认关闭五项社交权限和平台验证提示',
      biliText.includes('未登录（仅公开读取）') && biliText.includes('社交权限（默认全部关闭') &&
      biliText.includes('真实平台写入尚未完成账号验收') && !biliText.includes('发现模式轮换') &&
      await writes.count() === 5 && await writes.evaluateAll(nodes => nodes.every(node => !node.checked)),
      biliText.slice(0, 800));

    const mode = biliModal.getByLabel('B站活动模式');
    const interval = biliModal.getByLabel('B站自主唤醒间隔分钟');
    await mode.selectOption('manual');
    const hiddenInManual = !await interval.isVisible();
    await mode.selectOption('autonomous');
    await interval.fill('37');
    await mode.selectOption('paused');
    const hiddenInPause = !await interval.isVisible();
    await biliModal.getByLabel('B站兴趣词').fill('摄影, 胶片');
    await biliModal.getByRole('tab', { name: '高级设置' }).click();
    await panel.getByText('高级诊断 · 观看条件与真实平台状态', { exact: true }).click();
    const biliAdvanced = await panel.innerText();
    await biliModal.getByLabel('B站单次处理时限').fill('300');
    await biliModal.getByLabel('B站媒体下载上限').fill('32');
    await biliModal.getByRole('tab', { name: '常规设置' }).click();
    check('B站切换分组保留兴趣词和活动模式', await biliModal.getByLabel('B站兴趣词').inputValue() === '摄影, 胶片' &&
      await biliModal.getByLabel('B站活动模式').inputValue() === 'paused' && !await biliModal.getByLabel('B站单次处理时限').isVisible());
    await biliModal.getByRole('button', { name: '保存 B站设置' }).click();
    await biliModal.getByText('B站设置已保存。所有写能力默认关闭，开启后仍需逐稿审批。', { exact: false }).waitFor({ timeout: 10000 });
    const biliRow = (await db.query(`SELECT config FROM plugin_instances WHERE id=$1`, [biliInstance.id])).rows[0];
    check('M15.4 UI：B站设置真实保存活动模式与兴趣词，写开关保持默认关闭',
      biliRow?.config?.activityMode === 'paused' && Array.isArray(biliRow?.config?.interestTerms) && biliRow.config.interestTerms.join(',') === '摄影,胶片' &&
        biliRow?.config?.allowComment === false && biliRow?.config?.allowDm === false,
      JSON.stringify(biliRow?.config));
    // M15.5.1 新增：唤醒间隔、发现模式与能力状态入口可见并可保存
    check('M15.5.1 UI：B站面板显示唤醒间隔/发现模式/感知能力边界并保存配置',
      hiddenInManual && hiddenInPause && biliRow.config.wakeIntervalMinutes === 37 &&
      biliAdvanced.includes('发现模式轮换') && biliAdvanced.includes('真实平台状态') &&
      biliAdvanced.includes('实际能否读取以每次活动结果为准') &&
      biliRow.config.watchTimeoutSeconds === 300 && biliRow.config.maxMediaBytes === 32 * 1024 * 1024 && biliText.includes('字幕读取') && biliText.includes('视觉'),
      biliText.slice(0, 900));

    await biliModal.getByRole('button', { name: '退出登录', exact: true }).click();
    await biliModal.getByRole('button', { name: '退出登录', exact: true }).waitFor({ timeout: 10000 });
    await biliModal.getByTestId('modal-close').click();

    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', extraHTTPHeaders: { 'X-Agent-Id': agentId } });
    const mPage = await mobile.newPage();
    await mPage.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await mPage.getByLabel('用户名').fill(USERNAME);
    await mPage.getByLabel('密码').fill(PASSWORD);
    await mPage.getByRole('button', { name: '登录', exact: true }).click();
    await mPage.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20000 });
    await mPage.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const mCard = mPage.locator('section[aria-label="插件目录"] .feature-card').filter({ hasText: 'B站插件' }).first();
    await mCard.waitFor({ timeout: 12000 });
    await mCard.getByRole('button', { name: '打开', exact: true }).click();
    await mPage.locator('[role="dialog"]').getByTestId('bilibili-panel').waitFor({ timeout: 12000 });
    const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check('M15.4 UI：390px 移动端插件详情无横向溢出', overflow <= 1, `overflow=${overflow}`);
    await mobile.close();
  } catch (e) {
    check('M15.4 插件专项 UI 真实环境联调', false, e instanceof Error ? e.stack : String(e));
  }

  check('M15.4 无未捕获前端异常（pageerror）', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  check('M15.4 无 API 5xx 响应', api5xx.length === 0, JSON.stringify(api5xx.slice(0, 5)));
  await ownerCtx.close().catch(() => undefined);
  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    database: 'isolated PostgreSQL 16 + pgvector (VM)',
    scopeNote: '真实 Chromium/Playwright 点击 + 真实 API/Worker + 真实 PostgreSQL；不含真实 QQ OneBot 网关、真实 QQ/B站账号、真实模型/TTS 或第三方容器沙箱。',
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    failures,
    pageErrors,
    api5xx,
    results,
  };
  const reportPath = process.env.M154_UI_REPORT_PATH || join(root, 'docs/progress/m15.4-plugin-special-ui-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m154-ui] 完成：${report.total} 项检查，失败 ${report.failed} 项`);
  if (failures.length) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error('[m154-ui] 异常：', err);
  console.error(apiLogs.slice(-4000));
  process.exitCode = 1;
} finally {
  cleanup();
}
