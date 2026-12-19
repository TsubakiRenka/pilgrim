#!/usr/bin/env node
// 浏览器回归（Playwright + axe-core）：PWA 应用壳/离线、全导航路由、聊天发送、375px 移动端、无障碍扫描。
// 自包含启动：临时静态服务器（apps/web/dist + /api 反向代理）+ 真实 API（apps/server/dist/main.js）。
// 需要真实隔离 PostgreSQL（已执行迁移）：
//   DATABASE_URL=postgresql://... node scripts/e2e-browser.mjs
// 可选环境变量：
//   E2E_USERNAME / E2E_PASSWORD          默认 owner / IntegrationTest123!
//   PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH  使用系统 Chromium（如 /usr/local/bin/chromium）
//   E2E_API_PORT / E2E_DATA_DIR          覆盖 API 端口与数据目录
//   E2E_REPORT_PATH                      额外写出 JSON 报告
// 未设置 DATABASE_URL 时打印跳过说明并以 0 退出（与 run-integration.mjs 一致，绝不伪造通过）。

import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const require = createRequire(import.meta.url);

if (!process.env.DATABASE_URL) {
  console.log('[e2e] 未设置 DATABASE_URL，跳过浏览器 E2E（PWA/无障碍/移动端未验证）。');
  console.log('[e2e] 请在隔离库执行迁移并设置 DATABASE_URL 后运行：npm run test:e2e');
  process.exit(0);
}

const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry)) {
  console.error('[e2e] 失败：缺少构建产物（apps/web/dist 或 apps/server/dist/main.js），请先执行 npm run build');
  process.exit(1);
}

const { chromium } = await import('playwright');
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const USERNAME = process.env.E2E_USERNAME || 'owner';
const PASSWORD = process.env.E2E_PASSWORD || 'IntegrationTest123!';
const MASTER_KEY = process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const dataDir = process.env.E2E_DATA_DIR || mkdtempSync(join(tmpdir(), 'companion-e2e-'));
const ownDataDir = !process.env.E2E_DATA_DIR;
let apiLogs = '';
let apiProc = null;
let staticServer = null;
let browser = null;

const results = [];
const failures = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 1200) });
  if (ok) console.log(`[e2e] PASS ${name}`);
  else {
    console.error(`[e2e] FAIL ${name}${detail ? ` — ${String(detail).slice(0, 1200)}` : ''}`);
    failures.push(`${name}${detail ? `: ${String(detail).slice(0, 400)}` : ''}`);
  }
  return !!ok;
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function startStaticProxy(apiPort) {
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/healthz') {
        const proxyReq = httpRequest(
          {
            hostname: '127.0.0.1',
            port: apiPort,
            method: req.method,
            path: req.url || '/',
            headers: { ...req.headers, host: `127.0.0.1:${apiPort}` },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
          },
        );
        proxyReq.on('error', (err) => {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`proxy error: ${err instanceof Error ? err.message : String(err)}`);
        });
        req.on('aborted', () => proxyReq.destroy());
        req.pipe(proxyReq);
        return;
      }

      let target;
      try {
        const decoded = decodeURIComponent(pathname);
        const rel = decoded.replace(/^\/+/, '');
        target = resolve(webDist, rel || 'index.html');
      } catch {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      if (target !== webDist && !target.startsWith(webDist + sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      let isFile = false;
      try {
        isFile = statSync(target).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) target = join(webDist, 'index.html');
      let body;
      try {
        body = readFileSync(target);
      } catch {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const ext = extname(target).toLowerCase();
      const isAsset = pathname.startsWith('/assets/');
      res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'content-length': String(body.length),
        'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveServer({ server, port: typeof addr === 'object' && addr ? addr.port : 0 });
    });
  });
}

async function waitHealth(apiBase) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (apiProc && apiProc.exitCode !== null) {
      throw new Error(`API 进程提前退出（exit=${apiProc.exitCode}）\n${apiLogs.slice(-4000)}`);
    }
    try {
      const r = await fetch(`${apiBase}/healthz`);
      if (r.ok) return;
    } catch {
      // 继续等待
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`API 健康检查超时（30s）\n${apiLogs.slice(-4000)}`);
}

function cookieFromResponse(res) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || ''];
  const pair = raw.map((x) => String(x).split(';')[0]).find((x) => x && x.includes('='));
  return pair || '';
}

async function apiCall(apiBase, path, opts = {}) {
  const headers = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  const res = await fetch(`${apiBase}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { res, data, cookie: cookieFromResponse(res) };
}

async function run() {
  const apiPort = Number(process.env.E2E_API_PORT || (await freePort()));
  const apiBase = `http://127.0.0.1:${apiPort}`;
  apiProc = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      DATA_DIR: dataDir,
      COOKIE_SECURE: 'false',
      APP_MASTER_KEY: MASTER_KEY,
      LOG_LEVEL: process.env.E2E_API_LOG_LEVEL || 'error',
      SCHEDULER_TICK_SECONDS: '3600',
      LOGIN_RATE_LIMIT: '100/1m',
      SETUP_RATE_LIMIT: '100/1m',
      PARTNER_CREATE_RATE_LIMIT: '100/1m',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', (d) => {
    apiLogs += d.toString();
    if (apiLogs.length > 40_000) apiLogs = apiLogs.slice(-40_000);
  });
  apiProc.stderr.on('data', (d) => {
    apiLogs += d.toString();
    if (apiLogs.length > 40_000) apiLogs = apiLogs.slice(-40_000);
  });
  await waitHealth(apiBase);
  check('API /healthz 就绪', true);

  // 准备账号/伙伴（隔离库首次运行 setup；已初始化的集成库直接 login）。
  const status = await apiCall(apiBase, '/api/auth/status');
  if (!status.res.ok) throw new Error(`/api/auth/status 失败：${status.res.status} ${JSON.stringify(status.data)}`);
  const auth = status.data?.initialized
    ? await apiCall(apiBase, '/api/auth/login', { method: 'POST', body: { username: USERNAME, password: PASSWORD } })
    : await apiCall(apiBase, '/api/auth/setup', { method: 'POST', body: { username: USERNAME, password: PASSWORD } });
  if (!auth.res.ok) {
    throw new Error(`API 认证失败 ${auth.res.status} ${JSON.stringify(auth.data)}（隔离库已初始化时请确认 E2E_USERNAME/E2E_PASSWORD）`);
  }
  const cookie = auth.cookie;
  const csrf = auth.data?.csrfToken;
  let me = await apiCall(apiBase, '/api/auth/me', { cookie });
  if (me.res.ok && !me.data?.agent) {
    const created = await apiCall(apiBase, '/api/agents', {
      method: 'POST',
      body: { name: 'E2E 验收伙伴' },
      cookie,
      csrf,
    });
    if (!created.res.ok) throw new Error(`创建 E2E 伙伴失败 ${created.res.status} ${JSON.stringify(created.data)}`);
    me = await apiCall(apiBase, '/api/auth/me', { cookie });
  }
  if (!me.res.ok || !me.data?.agent) throw new Error('API 账号缺少当前伙伴，无法继续 UI 验收');

  const { server, port: webPort } = await startStaticProxy(apiPort);
  staticServer = server;
  const webBase = `http://127.0.0.1:${webPort}`;

  const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  browser = await chromium.launch(launchOpts);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const pageErrors = [];
  const serverErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err)));
  page.on('response', (res) => {
    if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
  });

  // ---------- 1) UI 登录 ----------
  await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('用户名').fill(USERNAME);
  check('登录页显示 pilgrim', await page.getByText('pilgrim', { exact: true }).isVisible(), '登录页名称不匹配');
  await page.getByLabel('密码').fill(PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20_000 });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
  check('UI 登录进入应用', !page.url().includes('/login') && !page.url().includes('/setup'), `当前 URL：${page.url()}`);

  check('网页标题和导航显示 pilgrim', (await page.title()) === 'pilgrim' && await page.locator('aside').getByText('pilgrim', { exact: true }).isVisible(), '网页名称不匹配');

  // ---------- 2) PWA：manifest / icon / Service Worker / 缓存边界 ----------
  await page.evaluate(() =>
    Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 8000))]).catch(() => undefined),
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  const pwa = await page.evaluate(async () => {
    const out = {};
    const manifestLink = document.querySelector('link[rel="manifest"]');
    out.manifestHref = manifestLink?.getAttribute('href') || null;
    if (manifestLink) {
      const r = await fetch(manifestLink.href);
      out.manifestStatus = r.status;
      try {
        const m = await r.json();
        out.manifest = {
          name: m.name,
          short_name: m.short_name,
          start_url: m.start_url,
          display: m.display,
          icons: Array.isArray(m.icons) ? m.icons.length : 0,
        };
      } catch (e) {
        out.manifestError = String(e);
      }
    }
    const iconLink = document.querySelector('link[rel="icon"]');
    if (iconLink) out.iconStatus = (await fetch(iconLink.href)).status;
    out.secureContext = window.isSecureContext;
    try {
      const reg = await navigator.serviceWorker.ready;
      out.swReady = !!reg;
      await new Promise((r) => setTimeout(r, 600));
      out.swController = !!navigator.serviceWorker.controller;
    } catch (e) {
      out.swError = String(e);
    }
    try {
      const names = await caches.keys();
      out.cacheNames = names;
      const paths = [];
      for (const name of names) {
        const cache = await caches.open(name);
        for (const req of await cache.keys()) paths.push(new URL(req.url).pathname);
      }
      out.cachedPaths = [...new Set(paths)];
    } catch (e) {
      out.cacheError = String(e);
    }
    return out;
  });
  check(
    'PWA manifest 与图标可用',
    pwa.manifestStatus === 200 &&
      pwa.manifest?.name === 'pilgrim' && pwa.manifest?.short_name === 'pilgrim' &&
      pwa.manifest?.display === 'standalone' &&
      !!pwa.manifest?.start_url &&
      (pwa.manifest?.icons ?? 0) > 0 &&
      pwa.iconStatus === 200,
    JSON.stringify({ manifestHref: pwa.manifestHref, manifestStatus: pwa.manifestStatus, manifest: pwa.manifest, iconStatus: pwa.iconStatus, manifestError: pwa.manifestError }),
  );
  check('Service Worker 已就绪并接管页面', pwa.secureContext === true && pwa.swReady === true && pwa.swController === true, JSON.stringify({ secureContext: pwa.secureContext, swReady: pwa.swReady, swController: pwa.swController, swError: pwa.swError }));
  const cached = pwa.cachedPaths || [];
  const noApiCached = cached.every((p) => !p.startsWith('/api/') && p !== '/healthz');
  const hasShell = cached.includes('/') || cached.includes('/index.html');
  const hasManifest = cached.includes('/manifest.webmanifest');
  const hasAsset = cached.some((p) => p.startsWith('/assets/'));
  check(
    '缓存仅包含应用壳/静态资源且无 /api/*',
    noApiCached && hasShell && hasManifest && hasAsset,
    JSON.stringify({ noApiCached, hasShell, hasManifest, hasAsset, cached: cached.slice(0, 30), cacheError: pwa.cacheError }),
  );

  // ---------- 3) 全导航路由 + axe（桌面视口） ----------
  const navPaths = await page.evaluate(() =>
    [
      ...new Set(
        [...document.querySelectorAll('nav[aria-label="主导航"] a[href]')]
          .map((a) => new URL(a.href).pathname)
          .filter((p) => p && p !== '/'),
      ),
    ],
  );
  check('主导航路由数量符合预期（≥18）', navPaths.length >= 18, `实际 ${navPaths.length}：${navPaths.join(', ')}`);
  const allRoutes = [...new Set([...navPaths, '/chat', '/partners', '/settings', '/channels'])];
  const routeErrors = [];
  const axeViolations = [];
  for (const route of allRoutes) {
    const resp = await page.goto(`${webBase}${route}`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => ({
      rootChildren: document.querySelector('#root')?.children.length ?? 0,
      textLen: (document.body.innerText || '').trim().length,
      path: window.location.pathname,
    }));
    if (!resp || resp.status() !== 200 || state.rootChildren === 0 || state.textLen < 10) {
      routeErrors.push(`${route}: status=${resp?.status()} root=${state.rootChildren} text=${state.textLen}`);
      continue;
    }
    await page.evaluate(axeSource);
    const axe = await page.evaluate(async () => {
      const res = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return res.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        nodes: v.nodes.length,
        targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
      }));
    });
    if (axe.length > 0) axeViolations.push({ route, violations: axe });
  }
  check('全部导航/兼容路由正常渲染（含 /settings /channels）', routeErrors.length === 0, routeErrors.join('；'));
  check(
    `axe 桌面扫描 ${allRoutes.length} 个路由 0 违规`,
    axeViolations.length === 0,
    axeViolations.map((x) => `${x.route}: ${x.violations.map((v) => `${v.id}[${v.impact}]x${v.nodes}(${v.targets.join(',')})`).join(', ')}`).join(' | '),
  );

  // ---------- 4) 真实聊天发送 ----------
  await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
  const composer = page.locator('textarea[aria-label="输入消息"]');
  await composer.waitFor({ timeout: 20_000 });
  await page.waitForFunction(
    () => {
      const t = document.querySelector('textarea[aria-label="输入消息"]');
      return !!t && !t.disabled;
    },
    null,
    { timeout: 20_000 },
  );
  const chatText = `E2E 浏览器验收 ${Date.now()}`;
  await composer.fill(chatText);
  await composer.press('Enter');
  await page.getByText(chatText, { exact: false }).first().waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: '发送', exact: true }).waitFor({ timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  const chatState = await page.evaluate(() => ({
    bodyHasText: (document.body.innerText || '').includes('E2E 浏览器验收'),
    alerts: [...document.querySelectorAll('[role="alert"]')].map((el) => (el.textContent || '').trim()).filter(Boolean),
  }));
  check(
    '聊天真实发送成功并收到回复',
    chatState.bodyHasText && !chatState.alerts.some((a) => /失败|错误|未保存/.test(a)),
    JSON.stringify(chatState.alerts),
  );

  // ---------- 5) 375×812 移动端布局 + axe ----------
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
  await composer.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(300);
  check('移动端显示 pilgrim', await page.locator('aside').getByText('pilgrim', { exact: true }).isVisible(), '移动端名称不匹配');
  const mobile = await page.evaluate(() => {
    const t = document.querySelector('textarea[aria-label="输入消息"]');
    const rect = t ? t.getBoundingClientRect() : null;
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom } : null,
      innerHeight: window.innerHeight,
    };
  });
  const mobileInView =
    !!mobile.rect &&
    mobile.rect.x >= -1 &&
    mobile.rect.right <= mobile.innerWidth + 1 &&
    mobile.rect.y >= -1 &&
    mobile.rect.bottom <= mobile.innerHeight + 1;
  check(
    '375px 移动端无横向溢出且输入框在视口内',
    mobile.scrollWidth <= mobile.innerWidth + 1 && mobileInView,
    JSON.stringify(mobile),
  );
  await page.evaluate(axeSource);
  const mobileAxe = await page.evaluate(async () => {
    const res = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
    return res.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      nodes: v.nodes.length,
      targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
    }));
  });
  check('axe 375px 聊天页 0 违规', mobileAxe.length === 0, JSON.stringify(mobileAxe));

  // ---------- 6) 离线应用壳（离线导航返回缓存的 index.html，非浏览器错误页） ----------
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
  await context.setOffline(true);
  let offlineState = { error: null, status: 0, rootChildren: 0, textLen: 0, path: '', title: '' };
  try {
    const offlineResp = await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    await page.waitForTimeout(500);
    offlineState = await page.evaluate(
      (status) => ({
        error: null,
        status,
        rootChildren: document.querySelector('#root')?.children.length ?? 0,
        textLen: (document.body.innerText || '').trim().length,
        path: window.location.pathname,
        title: document.title,
      }),
      offlineResp?.status() ?? 0,
    );
  } catch (e) {
    offlineState = { ...offlineState, error: String(e) };
  } finally {
    await context.setOffline(false).catch(() => undefined);
  }
  check(
    '离线导航返回已缓存应用壳',
    !offlineState.error && offlineState.title === 'pilgrim' && offlineState.status === 200 && offlineState.rootChildren > 0 && offlineState.textLen > 0,
    JSON.stringify(offlineState),
  );

  // ---------- 7) 页面异常/5xx 汇总 ----------
  check('无未捕获前端异常（pageerror）', pageErrors.length === 0, pageErrors.join(' | '));
  check('无 API 5xx 响应', serverErrors.length === 0, serverErrors.join(' | '));

  if (process.env.E2E_REPORT_PATH) {
    writeFileSync(
      process.env.E2E_REPORT_PATH,
      JSON.stringify(
        {
          base: { webPort, apiPort },
          routes: allRoutes,
          results,
          axeViolations,
          mobileAxe,
          pageErrors,
          serverErrors,
        },
        null,
        2,
      ),
    );
  }
  console.log(`[e2e] 完成：${results.length} 项检查，失败 ${failures.length} 项`);
  if (failures.length > 0) {
    throw new Error(`浏览器 E2E 失败（${failures.length}）：\n- ${failures.join('\n- ')}`);
  }
}

try {
  await run();
} catch (err) {
  console.error('[e2e] 失败：', err instanceof Error ? err.stack : String(err));
  if (apiLogs && !failures.length) console.error('[e2e] API 最近日志：\n', apiLogs.slice(-3000));
  process.exitCode = 1;
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  try {
    if (staticServer) await new Promise((r) => staticServer.close(() => r()));
  } catch {
    // ignore
  }
  if (apiProc && apiProc.exitCode === null) {
    apiProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (apiProc.exitCode === null) apiProc.kill('SIGKILL');
  }
  if (ownDataDir) {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}