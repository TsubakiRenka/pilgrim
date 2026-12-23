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
const shotsDir = join(root, 'docs/progress/m15.3.1-ui-screenshots');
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
    args: ['--no-sandbox'],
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

  await go(page, '/system', 'body');
  check('UI01 /system 设置首页与四区主导航可见', await page.locator('nav[aria-label="四区主导航"]').isVisible());
  await shot(page, 'desktop-settings-hub.png');

  await go(page, '/settings', 'body');
  const settingsText = await page.locator('body').innerText();
  check(
    'UI07 模型中心精简为 模型服务商→模型用途，保留高级路由/诊断入口与费用链接',
    settingsText.includes('模型服务商') && settingsText.includes('模型用途') && settingsText.includes('高级路由 · 任务覆盖、回退与参数') && settingsText.includes('高级能力诊断') && settingsText.includes('运行与费用'),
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
  await page.getByLabel('搜索插件').fill('虚拟设备');
  await page.waitForTimeout(300);
  const fakeSearchText = await page.locator('section[aria-label="插件目录"]').innerText();
  check('UI03 搜索可发现测试设备并标注“测试/模拟”', fakeSearchText.includes('虚拟设备模拟器') && fakeSearchText.includes('测试/模拟'), fakeSearchText.slice(0, 400));
  await page.getByLabel('搜索插件').fill('');
  await page.waitForTimeout(300);

  // UI06 插件详情分组与渠道连接唯一组件
  const catalog = page.locator('section[aria-label="插件目录"]');
  const pluginsBeforeQQDetail = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
  const qqAlreadyInstalled = (pluginsBeforeQQDetail.installations ?? []).some((i) => i.pluginId === 'qq-onebot');
  const qqCard = catalog.locator('div.rounded-2xl').filter({ hasText: 'QQ插件' }).first();
  await qqCard.getByRole('button', { name: '详情', exact: true }).click();
  await page.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
  const modal = page.locator('[role="dialog"]');
  // ChannelConnectionPanel 需要读取连接/实例数据；等待异步内容完成后再断言，避免把加载态误判为文案缺失。
  await modal.getByText(qqAlreadyInstalled ? 'OneBot 连接' : '请先安装插件并创建实例', { exact: false }).waitFor({ timeout: 10000 }).catch(() => undefined);
  await page.waitForTimeout(150);
  const overviewText = await modal.innerText();
  const allGroups = ['常规与连接', '功能与行为', '模型与能力', '权限与隐私', '高级维护'];
  const visibleTabs = (await modal.getByRole('tab').allInnerTexts()).map((x) => x.trim());
  const tabsAllowed = visibleTabs.every((t) => allGroups.includes(t));
  const requiredTabsPresent = ['常规与连接', '功能与行为', '权限与隐私'].every((t) => visibleTabs.includes(t));
  let groupOk = tabsAllowed && requiredTabsPresent && overviewText.includes('连接与身份绑定') && overviewText.includes('请先安装插件并创建实例');
  for (const tab of visibleTabs.filter((x) => x !== '常规与连接')) {
    await modal.getByRole('tab', { name: tab, exact: true }).click();
    await page.waitForTimeout(200);
    const t = await modal.innerText();
    const expected = tab === '功能与行为' ? '提供能力' : tab === '权限与隐私' ? '所需模型能力' : tab === '高级维护' ? '多版本升级/回退' : tab === '模型与能力' ? '系统默认路由' : '';
    if (!expected || !t.includes(expected)) {
      groupOk = false;
      failures.push(`QQ详情分组 ${tab} 内容缺失`);
    }
  }
  await modal.getByRole('tab', { name: '常规与连接', exact: true }).click();
  await modal.getByText(qqAlreadyInstalled ? 'OneBot 连接' : '请先安装插件并创建实例', { exact: false }).waitFor({ timeout: 10000 }).catch(() => undefined);
  await page.waitForTimeout(200);
  const qqDetailText = await modal.innerText();
  if (qqAlreadyInstalled) {
    check(
      'UI06 已安装 QQ 插件详情显示高级维护分组，常规与连接嵌入 OneBot 连接/伙伴绑定组件',
      visibleTabs.includes('高级维护') && qqDetailText.includes('连接与身份绑定') &&
        qqDetailText.includes('OneBot 连接') && qqDetailText.includes('保存并绑定连接') &&
        qqDetailText.includes('绑定伙伴与账号'),
      JSON.stringify({ visibleTabs, snippet: qqDetailText.slice(0, 600) }),
    );
  } else {
    check(
      'UI06 未安装 QQ 插件详情仅显示 3 个常规分组，常规与连接提示先安装并创建实例',
      groupOk && qqDetailText.includes('连接与身份绑定') && qqDetailText.includes('请先安装插件并创建实例'),
      JSON.stringify({ groupOk, visibleTabs, snippet: qqDetailText.slice(0, 600) }),
    );
  }
  await shot(page, 'desktop-plugin-qq-detail.png');
  await modal.getByTestId('modal-close').click();
  await page.waitForTimeout(200);
  const biliCard = catalog.locator('div.rounded-2xl').filter({ hasText: 'B站插件' }).first();
  await biliCard.getByRole('button', { name: '详情', exact: true }).click();
  await page.getByText('B站插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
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

  // UI04 安装向导真实点击：安装→配置→启用向导（复用默认实例）→权限→配置→预检；已有实例不重复创建
  const beforePlugins = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
  const beforeQQInstances = (beforePlugins.instances ?? []).filter((i) => String(i.instanceKey).includes('qq')).length;
  const qqCard2 = catalog.locator('div.rounded-2xl').filter({ hasText: 'QQ插件' }).first();
  let primary = qqCard2.locator('button').filter({ hasText: /^(安装|配置)$/ }).first();
  let primaryText = (await primary.innerText()).trim();
  if (primaryText === '安装') {
    await primary.click();
    await page.getByText('已安装并创建默认实例', { exact: false }).first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(500);
    primary = qqCard2.locator('button').filter({ hasText: /^配置$/ }).first();
    primaryText = (await primary.innerText()).trim();
  }
  if (primaryText === '配置') {
    await primary.click();
    const detailModal = page.locator('[role="dialog"]');
    await detailModal.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    const installedDetailText = await detailModal.innerText();
    const installedTabs = (await detailModal.getByRole('tab').allInnerTexts()).map((x) => x.trim());
    check(
      'UI06 安装后详情出现高级维护分组，常规与连接嵌入唯一 OneBot 连接/伙伴绑定/诊断组件',
      installedTabs.includes('高级维护') && installedDetailText.includes('连接与身份绑定') && installedDetailText.includes('OneBot 连接') &&
        installedDetailText.includes('保存并绑定连接') && installedDetailText.includes('绑定伙伴与账号') && installedDetailText.includes('连接诊断与测试'),
      JSON.stringify({ installedTabs, snippet: installedDetailText.slice(0, 700) }),
    );
    await detailModal.getByRole('tab', { name: '高级维护', exact: true }).click();
    await page.waitForTimeout(200);
    const advancedDetailText = await detailModal.innerText();
    check(
      'UI06 高级维护分组仍展示多版本升级/回退与实例维护入口',
      advancedDetailText.includes('多版本升级/回退') && advancedDetailText.includes('前往实例维护'),
      advancedDetailText.slice(0, 500),
    );
    await detailModal.getByRole('tab', { name: '常规与连接', exact: true }).click();
    await page.waitForTimeout(200);
    await detailModal.getByRole('button', { name: '启用向导', exact: true }).click();
    const wiz = page.locator('[role="dialog"]');
    await wiz.getByText('安装向导 · QQ插件', { exact: false }).waitFor({ timeout: 10000 });
    const wizardStep1Text = await wiz.innerText();
    check('UI04 已有默认实例进入向导时提示复用，不重复创建', wizardStep1Text.includes('已存在实例') && wizardStep1Text.includes('不创建重复实例'), wizardStep1Text.slice(0, 500));
    await shot(page, 'desktop-install-wizard-step1.png');
    await wiz.getByRole('button', { name: /下一步：确认权限/ }).click();
    await wiz.getByText('所需能力：', { exact: false }).waitFor({ timeout: 5000 });
    await shot(page, 'desktop-install-wizard-step2.png');
    const nextPerm = wiz.getByRole('button', { name: /下一步：填写配置/ });
    if (!(await nextPerm.isEnabled())) {
      const approveBtn = wiz.getByRole('button', { name: '批准 manifest 声明的权限' });
      if ((await approveBtn.count()) > 0) {
        await approveBtn.click();
        await nextPerm.waitFor({ state: 'visible', timeout: 5000 });
        await page.waitForTimeout(600);
      }
    }
    if (await nextPerm.isEnabled()) await nextPerm.click();
    const createBtn = wiz.getByRole('button', { name: /^(创建实例并预检|保存配置并预检)$/ });
    await createBtn.waitFor({ timeout: 5000 });
    await shot(page, 'desktop-install-wizard-step3.png');
    await createBtn.click();
    await wiz.getByTestId('wizard-preflight').waitFor({ timeout: 12000 });
    const preText = await wiz.innerText();
    await shot(page, 'desktop-install-wizard.png');
    check('UI04 安装向导：权限→配置→默认实例键→预检步骤可达且预检结果显示', preText.includes('启用预检') && (preText.includes('可启用') || preText.includes('禁止启动')), preText.slice(0, 500));
    await wiz.getByTestId('modal-close').click();
    await page.waitForTimeout(500);
    const afterPlugins = await page.evaluate(() => fetch('/api/plugins').then((r) => r.json()));
    const afterQQInstances = (afterPlugins.instances ?? []).filter((i) => String(i.instanceKey).includes('qq')).length;
    check('UI04 安装向导复用已有实例后不重复（仅新增至多 1 个实例）', afterQQInstances - beforeQQInstances <= 1 && afterQQInstances >= 1, JSON.stringify({ beforeQQInstances, afterQQInstances }));
    // 再次打开向导：应提示复用已有实例，不重复创建
    const qqCard3 = catalog.locator('div.rounded-2xl').filter({ hasText: 'QQ插件' }).first();
    await qqCard3.getByRole('button', { name: '配置', exact: true }).click();
    await page.locator('[role="dialog"]').getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 8000 });
    await page.locator('[role="dialog"]').getByRole('button', { name: '启用向导', exact: true }).click();
    const wiz2 = page.locator('[role="dialog"]');
    await wiz2.getByText('安装向导 · QQ插件', { exact: false }).waitFor({ timeout: 8000 });
    const step1Text = await wiz2.innerText();
    await wiz2.getByTestId('modal-close').click();
    check('UI04 已有实例再次进入向导复用现有实例，不重复创建', step1Text.includes('已存在实例') && step1Text.includes('不创建重复实例'), step1Text.slice(0, 500));
  } else {
    check('UI04 安装向导', false, `QQ 卡片主操作已是 ${primaryText}，未找到可执行的向导入口`);
  }

  // UI08 待确认中心 + 部分来源失败不得显示为零待办
  await go(page, '/proposals', 'body');
  const pendingText = await page.locator('body').innerText();
  check(
    'UI08 待确认中心聚合来源/风险/时间/状态筛选与权限申请待接入说明',
    pendingText.includes('待确认中心') && pendingText.includes('权限与隐私') && pendingText.includes('待接入') && pendingText.includes('统一铃铛计数'),
    pendingText.slice(0, 700),
  );
  await shot(page, 'desktop-pending-center.png');
  await page.route('**/api/actions?state=proposed', (route) => route.abort());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const partialText = await page.locator('body').innerText();
  check(
    'UI08 部分来源读取失败时显示“部分来源读取失败”，铃铛不伪装为零待办',
    partialText.includes('部分来源读取失败') && partialText.includes('不代表零待办'),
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
  const mBottomNavBox = await mp.locator('nav[aria-label="移动端四区主导航"]').boundingBox();
  const noOverlap = !!mComposerBox && !!mBottomNavBox && mComposerBox.y + mComposerBox.height <= mBottomNavBox.y + 1;
  check('UI02 移动端输入区与底部四区栏不重叠', noOverlap, JSON.stringify({ mComposerBox, mBottomNavBox }));
  await shot(mp, 'mobile-chat.png');

  await go(mp, '/growth', '[data-testid="growth-today"]');
  const mobileSecondary = mp.locator('nav[aria-label="移动端二级导航"]');
  const mobileSecVisible = await mobileSecondary.isVisible();
  const mobileSecCount = await mobileSecondary.locator('a').count();
  const mobileBack = await mp.getByText(/返回她的世界首页/).count();
  await shot(mp, 'mobile-growth.png');
  await go(mp, '/interests', 'body');
  const backLink = mp.getByRole('link', { name: /返回她的世界首页/ });
  const backVisible = (await backLink.count()) > 0 && (await backLink.isVisible());
  if (backVisible) {
    await backLink.click();
    await mp.waitForTimeout(400);
  }
  check(
    'UI02 移动端二级导航与返回区域首页路径可用',
    mobileSecVisible && mobileSecCount >= 2 && backVisible && new URL(mp.url()).pathname === '/growth',
    JSON.stringify({ mobileSecVisible, mobileSecCount, mobileBack, backVisible, url: mp.url() }),
  );
  await shot(mp, 'mobile-growth.png');

  await go(mp, '/memories', 'body');
  await shot(mp, 'mobile-memories.png');
  await go(mp, '/system', 'body');
  await shot(mp, 'mobile-settings-hub.png');
  await go(mp, '/settings', 'body');
  await shot(mp, 'mobile-model-center.png');
  await go(mp, '/plugins', 'section[aria-label="插件目录"]');
  await mp.getByText('QQ插件', { exact: true }).first().waitFor({ timeout: 10000 });
  await shot(mp, 'mobile-plugins.png');
  const mQqCard = mp.locator('section[aria-label="插件目录"] div.rounded-2xl').filter({ hasText: 'QQ插件' }).first();
  await mQqCard.getByRole('button', { name: '详情', exact: true }).click();
  await mp.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
  await shot(mp, 'mobile-plugin-qq-detail.png');
  await mp.locator('[role="dialog"]').getByTestId('modal-close').click();
  await mp.waitForTimeout(200);
  const mBiliCard = mp.locator('section[aria-label="插件目录"] div.rounded-2xl').filter({ hasText: 'B站插件' }).first();
  await mBiliCard.getByRole('button', { name: '详情', exact: true }).click();
  await mp.getByText('B站插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
  await shot(mp, 'mobile-plugin-bilibili-detail.png');
  await mp.locator('[role="dialog"]').getByTestId('modal-close').click();
  await mp.waitForTimeout(200);
  // 移动端打开向导到配置/预检步骤截图（新 UI：配置→详情→启用向导）
  const mPrimary = mQqCard.locator('button').filter({ hasText: /^(安装|配置)$/ }).first();
  if ((await mPrimary.count()) > 0) {
    const mPrimaryText = (await mPrimary.innerText()).trim();
    if (mPrimaryText === '安装') {
      await mPrimary.click();
      await mp.getByText('已安装并创建默认实例', { exact: false }).first().waitFor({ timeout: 10000 });
      await mp.waitForTimeout(800);
    }
    const mpBtn = mQqCard.locator('button').filter({ hasText: /^配置$/ }).first();
    if ((await mpBtn.count()) > 0) {
      await mpBtn.click();
      const mDetail = mp.locator('[role="dialog"]');
      await mDetail.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 8000 });
      const mWizardEntry = mDetail.getByRole('button', { name: '启用向导', exact: true });
      if ((await mWizardEntry.count()) > 0) {
        await mWizardEntry.click();
        const mwiz = mp.locator('[role="dialog"]');
        await mwiz.getByText('安装向导 · QQ插件', { exact: false }).waitFor({ timeout: 8000 });
        await shot(mp, 'mobile-install-wizard.png');
        await mwiz.getByTestId('modal-close').click();
      } else {
        await shot(mp, 'mobile-qq-detail-installed.png');
        await mDetail.getByTestId('modal-close').click();
      }
    }
  }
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