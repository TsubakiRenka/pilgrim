#!/usr/bin/env node
// M15.3.1 UI 验收浏览器脚本：真实 Chromium 点击 + 截图 + 响应式溢出扫描。
// 需要 isolated PostgreSQL（已迁移）与已构建 dist：
//   DATABASE_URL=postgres://... APP_MASTER_KEY=... node scripts/m15.3.1-ui-verify.mjs
// 真实模型、真实平台账号与真实容器沙箱不在本脚本覆盖范围，报告中必须单列未验证。
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import {
  existsSync,
  mkdirSync,
  statSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
if (!process.env.DATABASE_URL) {
  console.log('[ui-verify] 未设置 DATABASE_URL，跳过 M15.3.1 UI 浏览器验证。');
  process.exit(0);
}
const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[ui-verify] 缺少构建产物，请先 npm run build');
  process.exit(1);
}

const { chromium } = await import('playwright');
const USERNAME = process.env.E2E_USERNAME || 'owner';
const PASSWORD = process.env.E2E_PASSWORD || 'IntegrationTest123!';
const MASTER_KEY = process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.APP_MASTER_KEY = MASTER_KEY;
const dataDir = process.env.E2E_DATA_DIR || join(tmpdir(), `pilgrim-ui-verify-${Date.now()}`);
const shotsDir = process.env.UI_VERIFY_SCREENSHOT_DIR || join(root, 'docs/progress/m15.3.1-ui-screenshots');
mkdirSync(shotsDir, { recursive: true });

const results = [];
const failures = [];
const pageErrors = [];
const api5xx = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 1200) });
  if (ok) console.log(`[ui-verify] PASS ${name}`);
  else {
    failures.push(`${name}: ${String(detail).slice(0, 500)}`);
    console.error(`[ui-verify] FAIL ${name} — ${String(detail).slice(0, 1200)}`);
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
  return { res, data, cookie: cookieFromResponse(res) };
}

let apiProc = null;
let workerProc = null;
let staticServer = null;
let browser = null;
let apiLogs = '';
function cleanup() {
  for (const p of [apiProc, workerProc]) { try { p?.kill('SIGTERM'); } catch {} }
  try { staticServer?.close(); } catch {}
  try { browser?.close(); } catch {}
}
process.on('exit', cleanup);

async function main() {
  const apiPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR: dataDir, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: MASTER_KEY, LOG_LEVEL: 'error', SCHEDULER_TICK_SECONDS: '3600',
    LOGIN_RATE_LIMIT: '100/1m', SETUP_RATE_LIMIT: '100/1m', PARTNER_CREATE_RATE_LIMIT: '100/1m',
  };
  apiProc = spawn(process.execPath, [serverEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const capture = (d) => { apiLogs += d.toString(); if (apiLogs.length > 30000) apiLogs = apiLogs.slice(-30000); };
  apiProc.stdout.on('data', capture);
  apiProc.stderr.on('data', capture);
  workerProc = spawn(process.execPath, [workerEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc.stdout.on('data', capture);
  workerProc.stderr.on('data', capture);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 30000) {
    try { const r = await fetch(`${apiBase}/healthz`); if (r.ok) { healthy = true; break; } } catch {}
    await sleep(250);
  }
  if (!healthy) throw new Error(`API 未就绪\n${apiLogs.slice(-3000)}`);

  const status = await apiCall(apiBase, '/api/auth/status');
  const auth = status.data?.initialized
    ? await apiCall(apiBase, '/api/auth/login', { method: 'POST', body: { username: USERNAME, password: PASSWORD } })
    : await apiCall(apiBase, '/api/auth/setup', { method: 'POST', body: { username: USERNAME, password: PASSWORD } });
  if (!auth.res.ok) throw new Error(`认证失败 ${auth.res.status}`);
  const cookie = auth.cookie;
  const csrf = auth.data?.csrfToken;
  let me = await apiCall(apiBase, '/api/auth/me', { cookie });
  if (!me.data?.agent) {
    const created = await apiCall(apiBase, '/api/agents', { method: 'POST', body: { name: 'M15.3.1 验收伙伴' }, cookie, csrf });
    if (!created.res.ok) throw new Error(`创建伙伴失败 ${created.res.status}`);
    me = await apiCall(apiBase, '/api/auth/me', { cookie });
  }
  const agentId = me.data.agent.id;

  const proxy = await startStaticProxy(apiPort);
  staticServer = proxy.server;
  const webBase = `http://127.0.0.1:${proxy.port}`;
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  async function newPage(width, height) {
    const ctx = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', extraHTTPHeaders: { 'X-Agent-Id': agentId } });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(`[${width}] ${e.message}`));
    page.on('response', (r) => { if (r.status() >= 500 && r.url().includes('/api/')) api5xx.push(`${r.status()} ${r.url()}`); });
    await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('用户名').fill(USERNAME);
    await page.getByLabel('密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20000 });
    await page.waitForTimeout(400);
    return { ctx, page };
  }
  async function go(page, path, waitSelector) {
    await page.goto(`${webBase}${path}`, { waitUntil: 'domcontentloaded' });
    if (waitSelector) {
      try { await page.locator(waitSelector).first().waitFor({ timeout: 12000 }); } catch {}
    }
    await page.waitForTimeout(350);
  }
  async function shot(page, name) {
    await page.screenshot({ path: join(shotsDir, name), fullPage: false });
  }

  // ---------- 桌面 1440×900 ----------
  const { page } = await newPage(1440, 900);

  // UI11 对话模式切换：不新建会话、不丢草稿
  await go(page, '/chat', 'textarea[aria-label="输入消息"]');
  const composer = page.locator('textarea[aria-label="输入消息"]');
  await composer.fill('M15.3.1 草稿：切换标准/形象模式不应丢失');
  const urlBefore = page.url();
  const toggle = page.getByTestId('toggle-character-stage');
  const toggleLabelBefore = await toggle.getAttribute('aria-label');
  await toggle.click();
  const draftAfter1 = await composer.inputValue();
  const urlAfter1 = page.url();
  await toggle.click();
  const draftAfter2 = await composer.inputValue();
  check(
    'UI11 对话标准/形象模式真实点击：模式标签变化，URL 不变，草稿不丢',
    toggleLabelBefore?.includes('标准模式') && draftAfter1.includes('M15.3.1 草稿') && draftAfter2.includes('M15.3.1 草稿') && urlAfter1 === urlBefore && page.url() === urlBefore,
    JSON.stringify({ toggleLabelBefore, draftAfter1, urlBefore, urlAfter1 }),
  );
  await shot(page, 'desktop-chat.png');

  await go(page, '/growth', '[data-testid="growth-today"]');
  check('UI09/UI01 /growth 她的今天主视图可见', await page.getByTestId('growth-today').isVisible());
  await shot(page, 'desktop-growth.png');

  await go(page, '/memories', 'body');
  await shot(page, 'desktop-memories.png');

  await go(page, '/preferences', 'body');
  const mainNav = page.getByRole('navigation', { name: '主导航', exact: true });
  const mainLinks = await mainNav.getByRole('link').allInnerTexts();
  check('UI01 设置首页与三区主导航可见', await mainNav.isVisible() && mainLinks.map(t=>t.trim()).join('/') === '陪伴/她的世界/设置' && await page.getByRole('link',{name:'插件中心',exact:true}).isVisible(), JSON.stringify(mainLinks));
  await shot(page, 'desktop-settings-hub.png');

  await go(page, '/settings', 'body');
  const settingsText = await page.locator('body').innerText();
  await page.getByRole('tab', { name: '高级设置' }).click();
  const advancedText = await page.locator('body').innerText();
  check(
    'UI07 模型中心精简为 模型服务商→模型用途，保留高级路由/诊断入口与费用链接',
    settingsText.includes('模型服务商') && settingsText.includes('模型用途') && !settingsText.includes('高级路由') && advancedText.includes('高级路由 · 任务覆盖、回退与参数') && advancedText.includes('高级能力诊断') && advancedText.includes('运行与费用'),
    settingsText.slice(0, 700),
  );
  await page.getByText('高级路由 · 任务覆盖、回退与参数', { exact: true }).click();
  await page.waitForTimeout(250);
  const advancedRouteText = await page.locator('body').innerText();
  check(
    'UI07 高级路由展开后仍可管理任务覆盖/回退/默认路由（未因精简而丢失能力）',
    advancedRouteText.includes('模型与默认路由') && advancedRouteText.includes('路由名称') && advancedRouteText.includes('回退') && advancedRouteText.includes('设为该能力默认路由'),
    advancedRouteText.slice(0, 700),
  );
  await shot(page, 'desktop-model-center.png');

  // 独立测试库可能未预装第一方插件：通过真实 API 幂等准备 QQ/B站，界面后续只走普通用户流程
  for (const pluginId of ['qq-onebot', 'bilibili']) {
    const pl = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
    if (!(pl.data?.installations ?? []).some((i) => i.pluginId === pluginId)) {
      const insRes = await apiCall(apiBase, '/api/plugins/install', { method: 'POST', cookie, csrf, agentId, body: { source: 'builtin', pluginId } });
      if (!insRes.res.ok) throw new Error(`预装 ${pluginId} 失败 ${insRes.res.status} ${insRes.text.slice(0, 200)}`);
    }
  }
  await go(page, '/plugins', 'section[aria-label="插件目录"]');
  await page.getByText('QQ插件', { exact: true }).first().waitFor({ timeout: 12000 });
  const pluginsText = await page.locator('body').innerText();
  const catalogDefaultText = await page.locator('section[aria-label="插件目录"]').innerText();
  const fakeVisibleDefault = catalogDefaultText.includes('虚拟设备模拟器') ? 1 : 0;
  check(
    'UI03 动态插件目录：QQ插件/B站插件正式中文名出现，测试设备不混默认推荐',
    pluginsText.includes('QQ插件') && pluginsText.includes('B站插件') && fakeVisibleDefault === 0,
    JSON.stringify({ hasQQ: pluginsText.includes('QQ插件'), hasBili: pluginsText.includes('B站插件'), fakeVisibleDefault }),
  );
  await shot(page, 'desktop-plugins.png');
  // v1.3 拆分为“已安装/插件库”：未安装测试设备只在插件库出现，不与普通已安装推荐混排
  await page.getByRole('tab', { name: '插件库', exact: true }).click();
  await page.getByLabel('搜索插件').fill('虚拟设备');
  await page.waitForTimeout(500);
  let fakeSearchText = await page.locator('section[aria-label="插件目录"]').innerText();
  // 全量 verify 与 e2e 共用隔离库时，测试设备可能已被安装，因此不在“插件库”而在“已安装”中；
  // 两种状态都必须能在搜索中真实找到并标注“测试/模拟”，不依赖测试顺序。
  let fakeSearchScope = '插件库';
  if (!fakeSearchText.includes('虚拟设备模拟器')) {
    await page.getByRole('tab', { name: '已安装', exact: true }).click();
    await page.waitForTimeout(500);
    fakeSearchScope = '已安装';
    fakeSearchText = await page.locator('section[aria-label="插件目录"]').innerText();
  }
  check('UI03 搜索可发现测试设备并标注“测试/模拟”', fakeSearchText.includes('虚拟设备模拟器') && fakeSearchText.includes('测试/模拟'), JSON.stringify({ fakeSearchScope, text: fakeSearchText.slice(0, 500) }));
  await page.getByLabel('搜索插件').fill('');
  await page.getByRole('tab', { name: '已安装', exact: true }).click();
  await page.waitForTimeout(400);

  // UI06 新 v1.3 插件详情：普通用户只见常规/功能/权限，无旧安装向导与维护信息暴露
  const catalog = page.locator('section[aria-label="插件目录"]');
  const pluginCard = (scope, name) => scope.locator('.feature-card').filter({ hasText: name }).first();
  const openPluginCard = async (pageObj, scope, name) => {
    const card = pluginCard(scope, name);
    let btn = card.locator('button').filter({ hasText: /^(安装|打开|审阅并批准)$/ }).first();
    let label = (await btn.innerText()).trim();
    if (label === '安装') {
      await btn.click();
      await pageObj.getByText(/已安装/).first().waitFor({ timeout: 10000 });
      await pageObj.waitForTimeout(500);
      btn = card.locator('button').filter({ hasText: /^(打开|审阅并批准)$/ }).first();
      label = (await btn.innerText()).trim();
    }
    await btn.click();
    const dialog = pageObj.locator('[role="dialog"]');
    await dialog.getByRole('heading', {name, exact:true}).waitFor({ timeout: 10000 });
    return { card, dialog, label };
  };
  const pluginsBeforeQQDetail = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
  const qqAlreadyInstalled = (pluginsBeforeQQDetail.installations ?? []).some((i) => i.pluginId === 'qq-onebot');
  const qqOpen = await openPluginCard(page, catalog, 'QQ插件');
  const modal = qqOpen.dialog;
  await page.waitForTimeout(300);
  if (qqOpen.label === '审阅并批准') await modal.getByRole('button', {name: /返回常规设置/}).click();
  const overviewText = await modal.innerText();
  const detailTabs = modal.getByRole('tablist', { name: '插件详情分组' });
  const visibleTabs = (await detailTabs.getByRole('tab').allInnerTexts()).map((x) => x.trim());
  const normalDetailOk = visibleTabs.join('/') === '常规设置/高级设置' &&
    await detailTabs.getByRole('tab', {name: '常规设置', selected: true}).isVisible() &&
    await modal.getByRole('button', {name: 'QQ 空间', exact: true}).isVisible() &&
    !/manifest 与安装记录|实例额度与用量|多版本升级|开发者维护|高级维护/.test(overviewText);
  await modal.getByRole('button', {name: '权限与隐私', exact: true}).click();
  await modal.getByText(/所需模型能力/).first().waitFor();
  await modal.getByRole('button', {name: /返回常规设置/}).click();
  await detailTabs.getByRole('tab', {name: '高级设置'}).click();
  check('UI06 高级设置仍隔离开发者维护', !/manifest 与安装记录|开发者维护|高级维护/.test(await modal.innerText()));
  for (const [name, expected] of [['功能与行为', '支持的功能范围'], ['模型与能力', '继承']]) {
    const button = modal.getByRole('button', {name, exact: true});
    if (name === '模型与能力' && !await button.count()) continue;
    await button.click();
    await modal.getByText(expected, {exact: false}).first().waitFor();
    await modal.getByRole('button', {name: /返回高级设置/}).click();
  }
  await detailTabs.getByRole('tab', { name: '常规设置', exact: true }).click();
  await page.waitForTimeout(250);
  const qqDetailText = await modal.innerText();
  if (qqAlreadyInstalled) {
    // 已批准的实例提供四个连接入口，未批准的实例先提示授权。
    const hasConnectionOrPrompt = await modal.getByTestId('qq-connection-wizard').isVisible() || qqDetailText.includes('该插件尚未批准所需权限');
    check(
      'UI06 已安装 QQ 插件普通详情：常规与高级双页签、无高级维护泄漏，连接向导/权限提示真实可达',
      normalDetailOk && hasConnectionOrPrompt,
      JSON.stringify({ visibleTabs, snippet: qqDetailText.slice(0, 700) }),
    );
  } else {
    check(
      'UI06 未安装 QQ 插件详情：普通模式不暴露高级维护与 manifest，保留常规/权限分组',
      normalDetailOk && (qqDetailText.includes('连接与身份绑定') || await modal.getByTestId('qq-connection-wizard').isVisible() || qqDetailText.includes('该插件尚未批准所需权限') || qqDetailText.includes('请先安装插件并创建实例')),
      JSON.stringify({ normalDetailOk, visibleTabs, snippet: qqDetailText.slice(0, 700) }),
    );
  }
  await shot(page, 'desktop-plugin-qq-detail.png');
  await modal.getByTestId('modal-close').click();
  await page.waitForTimeout(200);
  const biliOpen = await openPluginCard(page, catalog, 'B站插件');
  await shot(page, 'desktop-plugin-bilibili-detail.png');
  const dialogFocusInside = await page.evaluate(() => {
    const d = document.querySelector('[role="dialog"]');
    return !!d && !!document.activeElement && d.contains(document.activeElement);
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  const dialogClosedByEsc = (await page.locator('[role="dialog"]').count()) === 0;
  check('UI13 弹窗打开后焦点进入弹窗且 Esc 可关闭（键盘可达）', dialogFocusInside && dialogClosedByEsc, JSON.stringify({ dialogFocusInside, dialogClosedByEsc }));
  await page.waitForTimeout(150);

  // UI04 v1.3 普通用户插件流程：安装/审阅并批准→自动准备默认实例（幂等）→不重复创建，不再要求旧安装向导
  const beforePlugins = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
  const beforeQQInstances = (beforePlugins.instances ?? []).filter((i) => String(i.instanceKey).includes('qq')).length;
  let qq2 = await openPluginCard(page, catalog, 'QQ插件');
  if (qq2.label === '审阅并批准' || (await qq2.dialog.getByRole('button', { name: '批准权限', exact: true }).count()) > 0) {
    // 未批准：直接进入权限审核并批准（批准不自动启用）
    const approveBtn = qq2.dialog.getByRole('button', { name: '批准权限', exact: true });
    if ((await approveBtn.count()) > 0) {
      await approveBtn.first().click();
      await qq2.dialog.getByText('权限已批准', { exact: false }).waitFor({ timeout: 10000 });
      await page.waitForTimeout(500);
    }
    await qq2.dialog.getByTestId('modal-close').click();
    await page.waitForTimeout(300);
    qq2 = await openPluginCard(page, catalog, 'QQ插件');
  }
  let ensureBtn = qq2.dialog.getByRole('button', { name: '自动准备默认配置', exact: true });
  if ((await ensureBtn.count()) > 0) {
    await ensureBtn.click();
    await qq2.dialog.getByTestId('qq-connection-wizard').waitFor({ timeout: 12000 });
    await page.waitForTimeout(400);
  }
  await qq2.dialog.getByTestId('qq-connection-wizard').waitFor({ timeout: 12000 });
  const afterDetailText = await qq2.dialog.innerText();
  check(
    'UI04 v1.3 普通插件流程：未批准可权限审阅，批准后自动准备默认实例并显示真实连接面板',
    ['机器人','接收消息','私人聊天','群聊'].every(label => afterDetailText.includes(label)) &&
      await qq2.dialog.getByRole('button',{name:'查看地址',exact:true}).isVisible() &&
      /等待 OneBot 连接|已连接|插件已停用|请先连接账号/.test(afterDetailText),
    afterDetailText.slice(0, 700),
  );
  await qq2.dialog.getByTestId('modal-close').click();
  await page.waitForTimeout(400);
  const afterPlugins = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
  const afterQQInstances = (afterPlugins.instances ?? []).filter((i) => String(i.instanceKey).includes('qq')).length;
  check('UI04 普通流程自动准备默认实例幂等（仅新增至多 1 个实例）', afterQQInstances - beforeQQInstances <= 1 && afterQQInstances >= 1, JSON.stringify({ beforeQQInstances, afterQQInstances }));
  // 再次打开同一插件：不应重复创建实例
  const qq3 = await openPluginCard(page, catalog, 'QQ插件');
  const qq3Instances = (await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()))).instances ?? [];
  const qq3Count = qq3Instances.filter((i) => String(i.instanceKey).includes('qq')).length;
  await qq3.dialog.getByTestId('modal-close').click();
  check('UI04 再次打开插件复用现有实例，不重复创建', qq3Count === afterQQInstances, JSON.stringify({ afterQQInstances, qq3Count }));

  // UI08 待确认中心 + 部分来源失败不得显示为零待办
  await go(page, '/proposals', 'body');
  const pendingText = await page.locator('body').innerText();
  check(
    'UI08 待确认中心聚合来源/风险/时间/状态筛选与权限申请待接入说明',
    pendingText.includes('待确认中心') && pendingText.includes('权限与隐私') && pendingText.includes('待接入') && pendingText.includes('私聊工具') &&
      (await page.getByTestId('todo-bell').first().getAttribute('aria-label'))?.includes('待确认'),
    pendingText.slice(0, 700),
  );
  await shot(page, 'desktop-pending-center.png');
  await page.route('**/api/actions?state=proposed', (route) => route.abort());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const partialText = await page.locator('body').innerText();
  check(
    'UI08 部分来源读取失败时显示“部分来源读取失败”，铃铛不伪装为零待办',
    partialText.includes('部分来源读取失败') && partialText.includes('不代表零待办') &&
      (await page.getByTestId('todo-bell').first().getAttribute('aria-label'))?.includes('部分来源读取失败'),
    partialText.slice(0, 700),
  );
  await page.unroute('**/api/actions?state=proposed');

  await page.context().close();

  // ---------- 移动端 390×844 ----------
  const { page: mp } = await newPage(390, 844);
  await go(mp, '/chat', 'textarea[aria-label="输入消息"]');
  const mComposer = mp.locator('textarea[aria-label="输入消息"]');
  await mComposer.fill('移动端草稿不丢');
  const mUrl = mp.url();
  await mp.getByTestId('toggle-character-stage').click();
  await mp.getByTestId('toggle-character-stage').click();
  check('UI11 移动端对话模式切换不新建会话不丢草稿', (await mComposer.inputValue()).includes('移动端草稿不丢') && mp.url() === mUrl);
  const mComposerBox = await mComposer.boundingBox();
  const mBottomNavBox = await mp.locator('nav[aria-label="移动端主导航"]').boundingBox();
  const noOverlap = !!mComposerBox && !!mBottomNavBox && mComposerBox.y + mComposerBox.height <= mBottomNavBox.y + 1;
  check('UI02 移动端输入区与底部三区栏不重叠', noOverlap, JSON.stringify({ mComposerBox, mBottomNavBox }));
  await shot(mp, 'mobile-chat.png');

  await go(mp, '/growth', '[data-testid="growth-today"]');
  const mobileSecondary = mp.locator('nav[aria-label="移动端二级导航"]');
  const mobileSecVisible = await mobileSecondary.isVisible();
  const mobileSecCount = await mobileSecondary.locator('a').count();
  const tabs = await mobileSecondary.getByRole('link').allInnerTexts();
  await shot(mp, 'mobile-growth.png');
  await go(mp, '/interests', 'body');
  const active = await mobileSecondary.locator('a[aria-current="page"]').innerText();
  await mobileSecondary.getByRole('link', { name: '日记', exact: true }).click();
  await mp.getByRole('heading', { name: '她的日记', exact: true }).waitFor();
  check(
    'UI02 移动端兴趣页归属动态，可从二级导航返回日记首页',
    mobileSecVisible && mobileSecCount === 3 && tabs.join('/') === '日记/动态/记忆' &&
      active === '动态' && new URL(mp.url()).pathname === '/growth/diary',
    JSON.stringify({ mobileSecVisible, tabs, active, url: mp.url() }),
  );

  await go(mp, '/memories', 'body');
  await shot(mp, 'mobile-memories.png');
  await go(mp, '/system', 'body');
  await mp.getByRole('link', { name: '全部设置' }).click();
  await mp.getByRole('link', { name: '插件中心', exact: true }).waitFor();
  await shot(mp, 'mobile-settings-hub.png');
  await go(mp, '/settings', 'body');
  await shot(mp, 'mobile-model-center.png');
  await go(mp, '/plugins', 'section[aria-label="插件目录"]');
  await mp.getByText('QQ插件', { exact: true }).first().waitFor({ timeout: 10000 });
  await shot(mp, 'mobile-plugins.png');
  const mCatalog = mp.locator('section[aria-label="插件目录"]');
  const mQqOpen = await openPluginCard(mp, mCatalog, 'QQ插件');
  await shot(mp, 'mobile-plugin-qq-detail.png');
  await mQqOpen.dialog.getByTestId('modal-close').click();
  await mp.waitForTimeout(200);
  const mBiliOpen = await openPluginCard(mp, mCatalog, 'B站插件');
  await shot(mp, 'mobile-plugin-bilibili-detail.png');
  await mBiliOpen.dialog.getByTestId('modal-close').click();
  await mp.waitForTimeout(200);
  await go(mp, '/proposals', 'body');
  await shot(mp, 'mobile-pending-center.png');
  await mp.context().close();

  // ---------- 响应式五视口无横向溢出矩阵 ----------
  const widths = [360, 390, 768, 1024, 1440];
  const routes = ['/chat', '/growth', '/memories', '/system', '/settings', '/plugins', '/proposals', '/capabilities', '/channels'];
  const overflow = [];
  const { page: rp, ctx: rctx } = await newPage(1440, 900);
  for (const w of widths) {
    await rp.setViewportSize({ width: w, height: 900 });
    for (const route of routes) {
      await rp.goto(`${webBase}${route}`, { waitUntil: 'domcontentloaded' });
      await rp.waitForTimeout(350);
      const info = await rp.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
      }));
      if (info.scrollWidth > info.innerWidth + 1 || info.bodyScrollWidth > info.innerWidth + 1) {
        overflow.push({ width: w, route, ...info });
      }
    }
  }
  await rctx.close();
  check('UI13 五视口（360/390/768/1024/1440）核心路由无横向溢出', overflow.length === 0, JSON.stringify(overflow.slice(0, 8)));

  check('无未捕获前端异常（pageerror）', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  check('无 API 5xx 响应', api5xx.length === 0, JSON.stringify(api5xx.slice(0, 5)));

  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    database: 'isolated PostgreSQL 16 + pgvector (VM)',
    scopeNote: '真实 Chromium/Playwright 点击与截图；模型/视觉/TTS/平台账号使用 fake/local 测试夹具，不代表真实模型效果或真实平台外发。真实容器沙箱与第三方插件容器内运行未验证。',
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    failures,
    pageErrors,
    api5xx,
    shotsDir: 'docs/progress/m15.3.1-ui-screenshots',
    results,
  };
  const reportPath = process.env.UI_VERIFY_REPORT_PATH || join(root, 'docs/progress/m15.3.1-ui-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[ui-verify] 完成：${report.total} 项检查，失败 ${report.failed} 项；截图 ${shotsDir}`);
  if (failures.length) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error('[ui-verify] 异常：', err);
  console.error(apiLogs.slice(-4000));
  process.exitCode = 1;
} finally {
  cleanup();
}