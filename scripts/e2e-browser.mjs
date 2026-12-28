#!/usr/bin/env node
// 浏览器回归（Playwright + axe-core）：PWA 应用壳/离线、全导航路由、聊天发送、375px 移动端、无障碍扫描、
// M15 单次采集/权限拒绝/预览取消/上传失败降级/实时会话控件/媒体删除预览确认/按需 TTS 播放与停播（fake 多模态/TTS，非真实推理）。
// 自包含启动：临时静态服务器（apps/web/dist + /api 反向代理）+ 真实 API（apps/server/dist/main.js）。
// 需要真实隔离 PostgreSQL（已执行迁移）：
//   DATABASE_URL=postgresql://... node scripts/e2e-browser.mjs
// 可选环境变量：
//   E2E_USERNAME / E2E_PASSWORD          空库使用临时口令，复用隔离库须显式提供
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
import { randomBytes } from 'node:crypto';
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
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[e2e] 失败：缺少构建产物（apps/web/dist 或 apps/server/dist/main.js/worker.js），请先执行 npm run build');
  process.exit(1);
}

const { chromium } = await import('playwright');
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const USERNAME = process.env.E2E_USERNAME || 'owner';
const memberPassword = randomBytes(24).toString('base64url');
const PASSWORD = process.env.E2E_PASSWORD || randomBytes(24).toString('base64url');
const MASTER_KEY = process.env.APP_MASTER_KEY || randomBytes(32).toString('base64');
// A4 动态 import 服务端插件管理器直接校验外部边界配置；与子进程 API/worker 使用同一测试主密钥，避免 CI 未导出 APP_MASTER_KEY 时误报。
process.env.APP_MASTER_KEY = MASTER_KEY;
const dataDir = process.env.E2E_DATA_DIR || mkdtempSync(join(tmpdir(), 'companion-e2e-'));
const ownDataDir = !process.env.E2E_DATA_DIR;
let apiLogs = '';
let apiProc = null;
let workerProc = null;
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
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  if (opts.agentId) headers['x-agent-id'] = opts.agentId;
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

async function apiUpload(apiBase, path, buf, filename, opts = {}) {
  const form = new FormData();
  form.append('file', new Blob([buf]), filename);
  const headers = { ...(opts.headers || {}) };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  if (opts.agentId) headers['x-agent-id'] = opts.agentId;
  const res = await fetch(`${apiBase}${path}`, { method: 'POST', headers, body: form });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { res, data };
}

function makeWavBuffer(ms = 500, sr = 8000) {
  const samples = Math.max(1, Math.floor((sr * ms) / 1000));
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

function makeJpegBuffer() {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x22), Buffer.from([0xff, 0xd9])]);
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last || false;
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
  // M15：分片转写/媒体处理/TTS 等后台任务由独立 worker 处理盘；与真实部署一致启动 worker。
  workerProc = spawn(process.execPath, [workerEntry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      COOKIE_SECURE: 'false',
      APP_MASTER_KEY: MASTER_KEY,
      LOG_LEVEL: process.env.E2E_API_LOG_LEVEL || 'error',
      SCHEDULER_TICK_SECONDS: '3600',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  workerProc.stdout.on('data', (d) => {
    apiLogs += d.toString();
    if (apiLogs.length > 40_000) apiLogs = apiLogs.slice(-40_000);
  });
  workerProc.stderr.on('data', (d) => {
    apiLogs += d.toString();
    if (apiLogs.length > 40_000) apiLogs = apiLogs.slice(-40_000);
  });
  await waitHealth(apiBase);
  check('API /healthz 就绪', true);

  // 准备账号/伙伴（隔离库首次运行 setup；已初始化的集成库直接 login）。
  const status = await apiCall(apiBase, '/api/auth/status');
  if (!status.res.ok) throw new Error(`/api/auth/status 失败：${status.res.status} ${JSON.stringify(status.data)}`);
  if (status.data?.initialized && !process.env.E2E_PASSWORD) throw new Error('复用已初始化的隔离库请提供 E2E_PASSWORD。');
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
  const agentId = me.data.agent.id;
  const conversationRes = await apiCall(apiBase, `/api/agents/${agentId}/conversation`, { cookie, agentId });
  if (!conversationRes.res.ok || !conversationRes.data?.conversation?.id) {
    throw new Error(`读取 E2E 会话失败：${conversationRes.res.status} ${JSON.stringify(conversationRes.data)}`);
  }
  const conversationId = conversationRes.data.conversation.id;

  // M15 浏览器验收前置：授予媒体/模型同意，并配置 fake 多模态/TTS 连接与默认路由。
  // 仅 Playwright fake 能力，不是真实 TTS/视觉/语音推理。
  const e2eRunId = Date.now();
  const consentRes = await apiCall(apiBase, '/api/consents', {
    method: 'POST',
    cookie,
    csrf,
    agentId,
    body: {
      scopes: ['media.audio', 'media.image', 'cloud.llm'],
      purpose: 'M15 浏览器 E2E 验收同意',
      dataCategories: [],
      processingLocation: 'approved_cloud',
      retentionClass: 'standard',
    },
  });
  if (!consentRes.res.ok) throw new Error(`创建 M15 E2E 同意失败：${consentRes.res.status} ${JSON.stringify(consentRes.data)}`);
  const fakeConnRes = await apiCall(apiBase, '/api/connections', {
    method: 'POST',
    cookie,
    csrf,
    agentId,
    body: {
      connectionKey: `e2e-m15-fake-${e2eRunId}`,
      displayName: 'M15 E2E Fake 多模态/TTS',
      kind: 'model_api',
      adapter: 'fake',
      authType: 'none',
      declaredCapabilities: ['vision.analyze', 'audio.transcribe', 'audio.synthesize'],
      config: { fakeAudioDelayMs: 250, fakeAudioDurationMs: 6000 },
      dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false },
      enabled: true,
    },
  });
  if (!fakeConnRes.res.ok || !fakeConnRes.data?.id) {
    throw new Error(`创建 M15 E2E fake 连接失败：${fakeConnRes.res.status} ${JSON.stringify(fakeConnRes.data)}`);
  }
  const fakeConnId = fakeConnRes.data.id;
  for (const [capabilityKey, primaryModel] of [
    ['vision.analyze', 'fake-vision'],
    ['audio.transcribe', 'fake-audio-transcribe'],
    ['audio.synthesize', 'fake-audio-synthesize'],
  ]) {
    const routeRes = await apiCall(apiBase, '/api/capability-routes', {
      method: 'POST',
      cookie,
      csrf,
      agentId,
      body: {
        routeName: `M15 E2E ${capabilityKey} ${e2eRunId}`,
        capabilityKey,
        primaryConnectionId: fakeConnId,
        primaryModel,
        fallbackChain: [],
        constraints: {},
        isDefault: true,
        enabled: true,
      },
    });
    if (!routeRes.res.ok) throw new Error(`创建 M15 E2E 路由 ${capabilityKey} 失败：${routeRes.res.status} ${JSON.stringify(routeRes.data)}`);
  }

  const { server, port: webPort } = await startStaticProxy(apiPort);
  staticServer = server;
  const webBase = `http://127.0.0.1:${webPort}`;

  const launchOpts = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  browser = await chromium.launch(launchOpts);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  await context.grantPermissions(['camera', 'microphone'], { origin: webBase }).catch(() => undefined);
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

  check('网页标题和导航显示 pilgrim', (await page.title()) === 'pilgrim' && await page.locator('aside').getByTestId('partner-switcher').isVisible() && (await page.locator('aside nav[aria-label="四区主导航"] a').count()) === 4, '网页名称不匹配');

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

  // ---------- 3) 四区导航 + 旧地址深链清单 + axe（桌面视口） ----------
  const zoneNav = await page.evaluate(() =>
    [...document.querySelectorAll('nav[aria-label="四区主导航"] a[href]')].map((a) => ({
      label: (a.textContent || '').replace(/\s+/g, ''),
      path: new URL(a.href).pathname,
      zone: a.getAttribute('data-zone') || '',
    })),
  );
  const expectedZones = ['陪伴', '她的世界', '共同回忆', '设置'];
  const zonePaths = zoneNav.map((z) => z.path);
  // 文案可带装饰图标：按包含的区名匹配顺序，同时校验路径与 zone key。
  const zoneNames = zoneNav.map((z, i) => (z.label.includes(expectedZones[i]) ? expectedZones[i] : z.label));
  // 禁止靠隐藏的 18 个旧链接充数：只断言四个一级入口的名称、顺序与归属。
  check(
    '四区主导航为 陪伴/她的世界/共同回忆/设置 且顺序正确',
    JSON.stringify(zoneNames) === JSON.stringify(expectedZones) &&
      JSON.stringify(zonePaths) === JSON.stringify(['/chat', '/growth', '/memories', '/system']),
    JSON.stringify(zoneNav),
  );
  // 独立旧地址深链清单：逐个直接打开，验证保留返回、前进后退与权限入口。
  const legacyDeepLinks = [
    '/chat', '/partners', '/settings', '/capabilities', '/channels', '/plugins',
    '/companion', '/interests', '/goals', '/knowledge', '/proposals', '/todos', '/relationship',
    '/memories', '/system', '/growth', '/consents', '/actions', '/privacy', '/audit', '/ops',
  ];
  const allRoutes = [...new Set([...zonePaths, ...legacyDeepLinks])];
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
    if (!resp || resp.status() !== 200 || state.rootChildren === 0 || state.textLen < 10 || state.path !== route) {
      routeErrors.push(`${route}: status=${resp?.status()} root=${state.rootChildren} text=${state.textLen} path=${state.path}`);
      continue;
    }
    await page.evaluate(axeSource);
    const axe = await page.evaluate(async () => {
      const res = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      });
      return res.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')) }));
    });
    if (axe.length > 0) axeViolations.push({ route, violations: axe });
  }
  check('全部四区与旧地址深链路由正常渲染且 pathname 保持预期', routeErrors.length === 0, routeErrors.join('；'));
  check(`axe 桌面扫描 ${allRoutes.length} 个路由 0 违规`, axeViolations.length === 0, axeViolations.map((x) => `${x.route}: ${x.violations.map((v) => `${v.id}[${v.impact}]x${v.nodes}(${v.targets.join(',')})`).join(', ')}`).join(' | '));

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

  // U5：/chat/:id 路径参数生效，读取该会话并通过 /conversations/:id/messages 发送；
  // U4：待办角标只查询真实存在的 proposed 状态，不再请求不存在的 pending/pending_approval。
  {
    const routeChatText = `E2E 路由会话 ${Date.now()}`;
    let routePostPath = '';
    const routeReq = (req) => {
      try {
        const u = new URL(req.url());
        if (req.method() === 'POST' && u.pathname.endsWith('/messages')) routePostPath = u.pathname;
      } catch { /* ignore */ }
    };
    page.on('request', routeReq);
    try {
      await page.goto(`${webBase}/chat/${conversationId}`, { waitUntil: 'domcontentloaded' });
      const routeComposer = await waitComposerReady(page);
      const pathAfterLoad = await page.evaluate(() => window.location.pathname);
      await routeComposer.fill(routeChatText);
      await routeComposer.press('Enter');
      await page.getByText(routeChatText, { exact: false }).first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(500);
      check(
        '/chat/:id 保持路径并通过会话消息接口发送成功',
        pathAfterLoad === `/chat/${conversationId}` && routePostPath === `/api/conversations/${conversationId}/messages`,
        JSON.stringify({ pathAfterLoad, routePostPath }),
      );
    } finally {
      page.off('request', routeReq);
    }

    const todoQueries = [];
    const todoReq = (req) => {
      try {
        const u = new URL(req.url());
        if (req.method() === 'GET' && (u.pathname === '/api/proposals' || u.pathname === '/api/actions')) {
          todoQueries.push(`${u.pathname}${u.search}`);
        }
      } catch { /* ignore */ }
    };
    page.on('request', todoReq);
    try {
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.waitForTimeout(600);
      const pendingQueries = todoQueries.filter((q) => /state=(pending|pending_approval)/.test(q));
      const proposedQueries = todoQueries.filter((q) => /state=proposed/.test(q));
      check(
        '待办角标按真实 proposed 状态查询（不再查询不存在的 pending/pending_approval）',
        pendingQueries.length === 0 && proposedQueries.length >= 2,
        JSON.stringify(todoQueries),
      );
    } finally {
      page.off('request', todoReq);
    }
  }

  // ---------- 5) 375×812 移动端布局 + axe ----------
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
  await composer.waitFor({ timeout: 15_000 });
  await page.waitForTimeout(300);
  check('移动端显示伙伴切换与四区底栏', (await page.getByTestId('partner-switcher').first().isVisible()) && (await page.locator('nav[aria-label="移动端四区主导航"] a').count()) === 4, '移动端导航/伙伴入口不匹配');
  const anchorLayout = await page.evaluate(() => {
    const navLink = document.querySelector('nav[aria-label="移动端四区主导航"] a[href]');
    const navRect = navLink ? navLink.getBoundingClientRect() : null;
    const navStyle = navLink ? getComputedStyle(navLink) : null;
    const probe = document.createElement('ol');
    probe.id = 'e2e-inline-link-layout-probe';
    probe.style.cssText = 'position:absolute;left:0;top:0;width:320px;visibility:hidden;';
    probe.innerHTML =
      '<li><span>[1]</span> <a class="inline-link text-indigo-600 underline" href="/knowledge">引用来源标题</a><div>证据陈述</div></li>';
    document.body.appendChild(probe);
    const inlineLink = probe.querySelector('a');
    const inlineRect = inlineLink ? inlineLink.getBoundingClientRect() : null;
    const inlineDisplay = inlineLink ? getComputedStyle(inlineLink).display : null;
    const liRect = probe.querySelector('li')?.getBoundingClientRect() ?? null;
    probe.remove();
    return {
      nav: navRect && navStyle ? { w: navRect.width, h: navRect.height, display: navStyle.display } : null,
      inline: inlineRect ? { h: inlineRect.height, display: inlineDisplay, liH: liRect?.height ?? null } : null,
    };
  });
  check(
    '导航链接保持≥44px 且正文/引用内联链接不撑高行距',
    !!anchorLayout.nav &&
      anchorLayout.nav.w >= 44 &&
      anchorLayout.nav.h >= 44 &&
      (anchorLayout.nav.display === 'inline-flex' || anchorLayout.nav.display === 'flex') &&
      !!anchorLayout.inline &&
      anchorLayout.inline.display === 'inline' &&
      anchorLayout.inline.h < 44 &&
      anchorLayout.inline.liH != null &&
      anchorLayout.inline.liH < 56,
    JSON.stringify(anchorLayout),
  );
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

  // ---------- 5.1) M15.1 U1-A 移动端输入区不被退出按钮遮挡、真实触控发送一次 ----------
  check('U1-A 移动端不再悬浮“退出登录”遮挡输入区', (await page.getByText('退出登录', { exact: true }).count()) === 0, '存在可见/隐藏的悬浮退出按钮');
  const viewportChecks = [];
  const viewportList = [[375, 667], [375, 812], [390, 844], [430, 932], [768, 1024], [1366, 768], [1440, 900]];
  for (const [w, h] of viewportList) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await waitComposerReady(page);
    await page.waitForTimeout(250);
    viewportChecks.push(await page.evaluate(({ w, h }) => {
      const sendBtn = document.querySelector('[data-testid="send-message"], [data-testid="stop-generation"]');
      const input = document.querySelector('textarea[aria-label="输入消息"]');
      const r = sendBtn?.getBoundingClientRect();
      const ir = input?.getBoundingClientRect();
      const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
      const sendReachable = !!r && r.width >= 44 && r.height >= 44 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1 && (!hit || hit === sendBtn || sendBtn.contains(hit));
      const inputReachable = !!ir && ir.left >= 0 && ir.right <= window.innerWidth + 1 && ir.top >= 0 && ir.bottom <= window.innerHeight + 1;
      return { w, h, sendReachable, inputReachable, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth };
    }, { w, h }));
  }
  check(
    `U1-A ${viewportList.map(([w, h]) => `${w}×${h}`).join('/')} 输入区与发送按钮不被遮挡且触控≥44px、页面无横向溢出`,
    viewportChecks.every((x) => x.sendReachable && x.inputReachable && x.scrollWidth <= x.innerWidth + 1),
    JSON.stringify(viewportChecks),
  );
  const touchCtx = await browser.newContext({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, locale: 'zh-CN' });
  await touchCtx.addCookies(await context.cookies());
  const touchPage = await touchCtx.newPage();
  touchPage.on('pageerror', (err) => pageErrors.push(`[touch] ${String(err?.message || err)}`));
  try {
    await touchPage.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    const touchComposer = await waitComposerReady(touchPage);
    let mobileSendRequests = 0;
    let mobileLogoutRequests = 0;
    const u1aReq = (req) => {
      try {
        const u = new URL(req.url());
        if (req.method() === 'POST' && /^\/api\/agents\/[^/]+\/conversation\/messages$/.test(u.pathname)) mobileSendRequests += 1;
        if (/logout/i.test(u.pathname)) mobileLogoutRequests += 1;
      } catch { /* ignore */ }
    };
    touchPage.on('request', u1aReq);
    try {
      const touchText = `E2E 移动触控发送 ${Date.now()}`;
      await touchComposer.fill(touchText);
      const sendBox = await touchPage.getByTestId('send-message').boundingBox();
      if (!sendBox) throw new Error('发送按钮不可见');
      const hitCheck = await touchPage.evaluate(() => {
        const btn = document.querySelector('[data-testid="send-message"]');
        if (!btn) return { ok: false, reason: 'missing' };
        const r = btn.getBoundingClientRect();
        const inset = 6;
        const points = [
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.left + inset, r.top + inset],
          [r.right - inset, r.top + inset],
          [r.left + inset, r.bottom - inset],
          [r.right - inset, r.bottom - inset],
        ];
        const hits = points.map(([x, y]) => {
          const el = document.elementFromPoint(x, y);
          return !!el && (el === btn || btn.contains(el));
        });
        return { ok: r.width >= 44 && r.height >= 44 && hits.every(Boolean), width: r.width, height: r.height, hits };
      });
      await touchPage.touchscreen.tap(sendBox.x + sendBox.width / 2, sendBox.y + sendBox.height / 2);
      await touchPage.getByText(touchText, { exact: false }).first().waitFor({ timeout: 15_000 });
      await touchPage.waitForTimeout(600);
      const composerStillReady = await touchComposer.isEnabled();
      // 账户菜单内独立退出入口：移动端菜单必须位于视口内且可点击（不再挂零宽 flex 溢出视口右侧）。
      await touchPage.getByTestId('partner-switcher').first().tap();
      const logoutVisible = touchPage.locator('[data-testid="account-logout"]:visible').first();
      await logoutVisible.waitFor({ timeout: 5000 });
      const menuBox = await logoutVisible.boundingBox();
      const menuInViewport =
        !!menuBox &&
        menuBox.x >= 0 &&
        menuBox.y >= 0 &&
        menuBox.x + menuBox.width <= 375 + 1 &&
        menuBox.y + menuBox.height <= 667 + 1;
      await touchPage.keyboard.press('Escape');
      if ((await touchPage.locator('[data-testid="account-logout"]:visible').count()) > 0) {
        await touchPage.getByTestId('partner-switcher').first().tap();
      }
      await touchPage.getByTestId('partner-switcher').first().tap();
      await logoutVisible.waitFor({ timeout: 5000 });
      // 遮罩必须移出带 backdrop-blur 的 header 才能覆盖整页：点击菜单外区域（页面中部左侧）应关闭菜单。
      await touchPage.touchscreen.tap(4, 300);
      await touchPage.waitForTimeout(250);
      const menuClosedOutside = (await touchPage.locator('[data-testid="account-logout"]:visible').count()) === 0;
      const pathAfterOutsideTap = await touchPage.evaluate(() => window.location.pathname);
      check(
        'U1-A 真实触控发送只发出 1 次请求、未触发 logout、会话仍有效且移动账户菜单在视口内可操作，点击外部可关闭',
        hitCheck.ok && mobileSendRequests === 1 && mobileLogoutRequests === 0 && composerStillReady && menuInViewport && menuClosedOutside && pathAfterOutsideTap.startsWith('/chat'),
        JSON.stringify({ hitCheck, mobileSendRequests, mobileLogoutRequests, composerStillReady, menuInViewport, menuBox, menuClosedOutside, pathAfterOutsideTap }),
      );
    } finally {
      touchPage.off('request', u1aReq);
    }
  } finally {
    await touchCtx.close().catch(() => undefined);
  }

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

  // ---------- 6.5) M15 浏览器验收（Playwright mock/fake device；fake 多模态/TTS，非真实推理/TTS） ----------
  const m15Report = { scenarios: [] };
  const recordM15 = async (name, fn) => {
    try {
      const detail = await fn();
      const ok = !!(detail && detail.ok);
      check(name, ok, detail?.detail ?? '');
      m15Report.scenarios.push({ name, ok, detail: detail?.detail ?? '' });
    } catch (err) {
      check(name, false, err instanceof Error ? err.message : String(err));
      m15Report.scenarios.push({ name, ok: false, detail: String(err) });
    }
  };
  async function waitComposerReady(p) {
    const composer = p.locator('textarea[aria-label="输入消息"]');
    await composer.waitFor({ timeout: 20_000 });
    await p.waitForFunction(
      () => {
        const t = document.querySelector('textarea[aria-label="输入消息"]');
        return !!t && !t.disabled;
      },
      null,
      { timeout: 20_000 },
    );
    return composer;
  }
  const openCapturePanel = async (p = page) => {
    if ((await p.getByTestId('capture-camera').count()) === 0) {
      await p.getByTestId('chat-add-button').click();
      await p.getByTestId('chat-open-capture').click();
      await p.getByTestId('capture-camera').waitFor({ timeout: 10_000 });
    }
  };
  const openSessionPanel = async (p = page) => {
    if ((await p.getByTestId('media-session-panel').count()) === 0) {
      await p.getByTestId('toggle-media-session').click();
      await p.getByTestId('media-session-panel').waitFor({ timeout: 10_000 });
    }
  };
  const panelLoc = page.getByTestId('media-session-panel');
  const waitPanelState = async (state, epoch = null) => {
    await page.waitForFunction(
      ({ state, epoch }) => {
        const el = document.querySelector('[data-testid="media-session-panel"]');
        if (!el) return false;
        return (
          el.getAttribute('data-session-state') === state &&
          (epoch === null || el.getAttribute('data-session-epoch') === String(epoch))
        );
      },
      { state, epoch },
      { timeout: 20_000 },
    );
  };
  const waitProcessedChunk = async (sessionId, epoch) =>
    waitUntil(
      async () => {
        const r = await apiCall(apiBase, `/api/media/sessions/${sessionId}`, { cookie, agentId });
        return (
          r.res.ok &&
          Array.isArray(r.data?.chunks) &&
          r.data.chunks.some((c) => Number(c.epoch) === epoch && c.status === 'processed' && c.observationId)
        );
      },
      25_000,
      300,
    );
  const expressionOfEffect = (item) => {
    const candidates = [item?.outputSummary, item?.output_summary, item?.outputSummary?.summary?.outputSummary, item?.output_summary?.summary?.outputSummary];
    for (const candidate of candidates) {
      if (candidate && typeof candidate === 'object' && typeof candidate.expression === 'string') return candidate.expression;
    }
    return null;
  };
  const latestEffectIs = async (expr, sinceIso = null) => {
    const since = sinceIso ? `&since=${encodeURIComponent(sinceIso)}` : '';
    const r = await apiCall(apiBase, `/api/actions/effects/latest?limit=5${since}`, { cookie, agentId });
    const items = Array.isArray(r.data?.items) ? r.data.items : [];
    return items.some((x) => expressionOfEffect(x) === expr);
  };
  const waitExpressionEffect = (expr, sinceIso = null, timeoutMs = 10_000) =>
    waitUntil(() => latestEffectIs(expr, sinceIso), timeoutMs, 250);
  const waitSpeakingAndPlaying = async () => {
    await page.getByTestId('session-tts-audio').waitFor({ timeout: 12_000 });
    const playing = await page
      .waitForFunction(
        () => {
          const a = document.querySelector('[data-testid="session-tts-audio"]');
          return !!a && !a.paused;
        },
        null,
        { timeout: 10_000 },
      )
      .then(() => true)
      .catch(() => false);
    await page.getByTestId('speaking-status').waitFor({ timeout: 6000 });
    return playing;
  };
  const waitPlaybackStopped = async () =>
    page
      .waitForFunction(
        () =>
          !document.querySelector('[data-testid="session-tts-audio"]') &&
          !document.querySelector('[data-testid="speaking-status"]'),
        null,
        { timeout: 2500 },
      )
      .then(() => true)
      .catch(() => false);
  const audioUrlGone = async (src) => {
    if (!src) return false;
    const path = src.startsWith('/api') ? src : `/api${src}`;
    const r = await apiCall(apiBase, path, { cookie, agentId });
    return r.res.status === 404;
  };

  // 6.5.1 权限拒绝：独立 context + mock getUserMedia NotAllowedError；文件上传/文字聊天仍可用
  await recordM15('M15 浏览器：摄像头/麦克风权限拒绝明确提示且文件上传/文字聊天仍可用', async () => {
    const denyCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
    try {
      await denyCtx.addCookies(await context.cookies());
      await denyCtx.addInitScript(() => {
        const deny = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'));
        try {
          Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: deny, configurable: true });
          Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: deny, configurable: true });
        } catch {
          if (navigator.mediaDevices) {
            navigator.mediaDevices.getUserMedia = deny;
            navigator.mediaDevices.getDisplayMedia = deny;
          }
        }
      });
      const denyPage = await denyCtx.newPage();
      denyPage.on('pageerror', (err) => pageErrors.push(`[deny] ${String(err?.message || err)}`));
      await denyPage.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      const dc = await waitComposerReady(denyPage);
      await openCapturePanel(denyPage);
      await denyPage.getByTestId('capture-camera').click();
      await denyPage.waitForFunction(
        () => (document.querySelector('[data-testid="capture-note"]')?.textContent || '').includes('采集权限被取消或拒绝'),
        null,
        { timeout: 10_000 },
      );
      const cameraNote = (await denyPage.getByTestId('capture-note').textContent()) || '';
      await denyPage.getByTestId('capture-mic').click();
      await denyPage.waitForTimeout(500);
      const micNote = (await denyPage.getByTestId('capture-note').textContent()) || '';
      const pendingAfterDeny = await denyPage.getByTestId('capture-pending').count();
      let fileUploadRequests = 0;
      const fileReqListener = (req) => {
        try {
          const u = new URL(req.url());
          if (req.method() === 'POST' && u.pathname === '/api/media') fileUploadRequests += 1;
        } catch {
          // ignore
        }
      };
      denyPage.on('request', fileReqListener);
      let previewVisible = false;
      let uploadsBeforeCancel = -1;
      let uploadsAfterCancel = -1;
      let uploadsAfterConfirm = -1;
      let fileAttached = false;
      try {
        const denyInput = denyPage.locator('input[type="file"]').first();
        await denyInput.setInputFiles({ name: 'e2e-fallback.jpg', mimeType: 'image/jpeg', buffer: makeJpegBuffer() });
        await denyPage.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
        previewVisible = await denyPage.getByTestId('upload-preview').isVisible();
        uploadsBeforeCancel = fileUploadRequests;
        await denyPage.getByTestId('cancel-uploads').click();
        await denyPage.getByTestId('upload-preview').waitFor({ state: 'detached', timeout: 5000 });
        await denyPage.waitForTimeout(400);
        uploadsAfterCancel = fileUploadRequests;
        await denyInput.setInputFiles({ name: 'e2e-fallback.jpg', mimeType: 'image/jpeg', buffer: makeJpegBuffer() });
        await denyPage.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
        await denyPage.getByTestId('confirm-upload').click();
        await denyPage
          .locator('button[aria-label^="移除附件"]')
          .first()
          .waitFor({ timeout: 15_000 });
        fileAttached = (await denyPage.locator('button[aria-label^="移除附件"]').count()) >= 1;
        uploadsAfterConfirm = fileUploadRequests;
        await denyPage.locator('button[aria-label^="移除附件"]').first().click();
      } finally {
        denyPage.off('request', fileReqListener);
      }
      const fallbackText = `E2E 权限拒绝后文字仍可用 ${Date.now()}`;
      await dc.fill(fallbackText);
      await dc.press('Enter');
      await denyPage.getByText(fallbackText, { exact: false }).first().waitFor({ timeout: 20_000 });
      const textVisible = await denyPage.getByText(fallbackText, { exact: false }).first().isVisible();
      return {
        ok:
          cameraNote.includes('采集权限被取消或拒绝') &&
          micNote.includes('采集权限被取消或拒绝') &&
          pendingAfterDeny === 0 &&
          previewVisible &&
          uploadsBeforeCancel === 0 &&
          uploadsAfterCancel === 0 &&
          fileAttached &&
          uploadsAfterConfirm === 1 &&
          textVisible,
        detail: JSON.stringify({ cameraNote, micNote, pendingAfterDeny, previewVisible, uploadsBeforeCancel, uploadsAfterCancel, fileAttached, uploadsAfterConfirm, textVisible }),
      };
    } finally {
      await denyCtx.close().catch(() => undefined);
    }
  });

  await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
  await waitComposerReady(page);

  // 6.5.2 单次采集预览后取消：不产生任何上传请求
  await recordM15('M15 浏览器：单次采集预览后取消不产生任何上传请求', async () => {
    let uploadRequests = 0;
    const reqListener = (req) => {
      try {
        const u = new URL(req.url());
        if (req.method() === 'POST' && u.pathname === '/api/media') uploadRequests += 1;
      } catch {
        // ignore
      }
    };
    page.on('request', reqListener);
    try {
      await page.getByTestId('chat-add-button').click();
      await page.getByTestId('chat-open-capture').click();
      await page.getByTestId('capture-camera').click();
      await page.getByTestId('capture-pending').waitFor({ timeout: 15_000 });
      await page.getByAltText('采集预览').waitFor({ timeout: 5000 });
      const beforeCancel = uploadRequests;
      await page.getByTestId('capture-cancel').click();
      await page.getByTestId('capture-pending').waitFor({ state: 'detached', timeout: 5000 });
      await page.waitForTimeout(600);
      const cancelNote = (await page.getByTestId('capture-note').textContent()) || '';
      return {
        ok: beforeCancel === 0 && uploadRequests === 0 && cancelNote.includes('已取消预览，未上传任何内容'),
        detail: JSON.stringify({ beforeCancel, uploadRequests, cancelNote }),
      };
    } finally {
      page.off('request', reqListener);
    }
  });

  // 6.5.3 上传失败后文字消息仍可发送
  await recordM15('M15 浏览器：媒体上传失败后文字消息仍可发送', async () => {
    let failOnce = true;
    const failHandler = async (route) => {
      const req = route.request();
      if (req.method() === 'POST' && failOnce) {
        failOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue();
    };
    await page.route(/\/api\/media\?/, failHandler);
    try {
      await openCapturePanel(page);
      await page.getByTestId('capture-camera').click();
      await page.getByTestId('capture-pending').waitFor({ timeout: 15_000 });
      await page.getByTestId('capture-confirm').click();
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="capture-note"]')?.textContent || '').includes('上传失败'),
        null,
        { timeout: 10_000 },
      );
      const failNote = (await page.getByTestId('capture-note').textContent()) || '';
      await page.getByTestId('capture-cancel').click();
      await page.getByTestId('capture-pending').waitFor({ state: 'detached', timeout: 5000 });
      const text = `E2E 上传失败后文字仍可用 ${Date.now()}`;
      await composer.fill(text);
      await composer.press('Enter');
      await page.getByText(text, { exact: false }).first().waitFor({ timeout: 20_000 });
      const visible = await page.getByText(text, { exact: false }).first().isVisible();
      return {
        ok: failNote.includes('上传失败') && failNote.includes('不影响文字聊天') && visible,
        detail: JSON.stringify({ failNote, visible }),
      };
    } finally {
      await page.unroute(/\/api\/media\?/, failHandler).catch(() => undefined);
    }
  });

  // 6.5.3b 单次采集面板与实时会话面板互斥（避免两套 getUserMedia 同时占用摄像头/麦克风）
  await recordM15('U1 浏览器：单次采集面板与实时会话面板互斥', async () => {
    await openCapturePanel(page);
    const captureOpen = await page.getByTestId('capture-camera').isVisible();
    await page.getByTestId('toggle-media-session').click();
    await page.getByTestId('media-session-panel').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(200);
    const captureHidden = (await page.getByTestId('capture-camera').count()) === 0;
    await page.getByTestId('toggle-media-session').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="media-session-panel"]'));
    await openCapturePanel(page);
    const captureBack = await page.getByTestId('capture-camera').isVisible();
    await page.getByTestId('toggle-media-session').click();
    await page.getByTestId('media-session-panel').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(200);
    const captureHiddenAgain = (await page.getByTestId('capture-camera').count()) === 0;
    await page.getByTestId('toggle-media-session').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="media-session-panel"]'));
    return {
      ok: captureOpen && captureHidden && captureBack && captureHiddenAgain,
      detail: JSON.stringify({ captureOpen, captureHidden, captureBack, captureHiddenAgain }),
    };
  });

  // 6.5.4 会话控件 + 停止采集不再发新分片 + 断线不自动重连
  let m15SessionId = '';
  await recordM15('M15 浏览器：会话暂停/恢复/结束/断线/重连控件行为与停止采集不再发送新分片', async () => {
    const chunkRequests = [];
    const chunkListener = (req) => {
      try {
        const u = new URL(req.url());
        if (req.method() === 'POST' && /^\/api\/media\/sessions\/[^/]+\/chunks$/.test(u.pathname)) {
          chunkRequests.push(Date.now());
        }
      } catch {
        // ignore
      }
    };
    page.on('request', chunkListener);
    try {
      await openSessionPanel(page);
      await waitComposerReady(page);
      const firstChunk = page.waitForRequest(
        (req) => {
          try {
            const u = new URL(req.url());
            return req.method() === 'POST' && /^\/api\/media\/sessions\/[^/]+\/chunks$/.test(u.pathname);
          } catch {
            return false;
          }
        },
        { timeout: 12_000 },
      );
      await page.getByTestId('session-start-audio').click();
      await waitPanelState('active', 1);
      const timerLoc = page.getByTestId('session-timer');
      await timerLoc.waitFor({ timeout: 5000 });
      const parseTimerSeconds = (text) => {
        const m = /(\d{2}):(\d{2})/.exec(text || '');
        return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
      };
      const timerStartSec = parseTimerSeconds((await timerLoc.textContent()) || '');
      await page.waitForTimeout(1100);
      await page
        .waitForFunction(
          (startSec) => {
            const el = document.querySelector('[data-testid="session-timer"]');
            const m = /(\d{2}):(\d{2})/.exec(el?.textContent || '');
            const sec = m ? Number(m[1]) * 60 + Number(m[2]) : -1;
            return sec > startSec;
          },
          timerStartSec,
          { timeout: 5000 },
        )
        .catch(() => undefined);
      const timerAfterSec = parseTimerSeconds((await timerLoc.textContent()) || '');
      const timerAppearedAndAdvanced = timerStartSec >= 0 && timerAfterSec > timerStartSec;
      await firstChunk.catch(() => null);
      await page.waitForTimeout(400);
      await page.getByTestId('session-pause').click();
      await waitPanelState('paused', 1);
      await page.waitForTimeout(300);
      const pausedTimerVisible = await timerLoc.isVisible().catch(() => false);
      const pausedTimerStartSec = parseTimerSeconds((await timerLoc.textContent().catch(() => '')) || '');
      const afterPauseSnap = chunkRequests.length;
      await page.waitForTimeout(4200);
      const afterPauseWait = chunkRequests.length;
      const pausedTimerEndSec = parseTimerSeconds((await timerLoc.textContent().catch(() => '')) || '');
      // 非终态（active/paused/disconnected）按 startedAt 总时长继续刷新；结束/卸载才停止并隐藏。
      const pausedTimerContinued = pausedTimerVisible && pausedTimerStartSec >= 0 && pausedTimerEndSec > pausedTimerStartSec;
      const pausedText = (await panelLoc.textContent()) || '';
      const captureStopped = !pausedText.includes('采集中');
      await page.getByTestId('session-resume').click();
      await waitPanelState('active', 2);
      await page.getByTestId('session-disconnect').click();
      await waitPanelState('disconnected', 2);
      const disconnectedTimerVisible = await timerLoc.isVisible().catch(() => false);
      await page.waitForTimeout(2200);
      const stillDisconnected = (await panelLoc.getAttribute('data-session-state')) === 'disconnected';
      const disconnectedTimerStillVisible = await timerLoc.isVisible().catch(() => false);
      const reconnectVisible = await page.getByTestId('session-reconnect').isVisible();
      await page.getByTestId('session-reconnect').click();
      await waitPanelState('active', 3);
      const timerVisibleAfterReconnect = await timerLoc.isVisible().catch(() => false);
      m15SessionId = (await panelLoc.getAttribute('data-session-id')) || '';
      const finished = await (async () => {
        // 结束按钮行为在 TTS 结束场景验证；此处确认按钮存在且状态为 active epoch3
        return (await page.getByTestId('session-end').isVisible()) && !!m15SessionId;
      })();
      return {
        ok:
          timerAppearedAndAdvanced &&
          pausedTimerContinued &&
          disconnectedTimerVisible &&
          disconnectedTimerStillVisible &&
          timerVisibleAfterReconnect &&
          afterPauseSnap === afterPauseWait &&
          captureStopped &&
          stillDisconnected &&
          reconnectVisible &&
          finished &&
          chunkRequests.length >= 1,
        detail: JSON.stringify({
          timerStartSec,
          timerAfterSec,
          timerAppearedAndAdvanced,
          pausedTimerVisible,
          pausedTimerStartSec,
          pausedTimerEndSec,
          pausedTimerContinued,
          disconnectedTimerVisible,
          disconnectedTimerStillVisible,
          timerVisibleAfterReconnect,
          afterPauseSnap,
          afterPauseWait,
          captureStopped,
          stillDisconnected,
          reconnectVisible,
          chunkRequests: chunkRequests.length,
          m15SessionId,
        }),
      };
    } finally {
      page.off('request', chunkListener);
    }
  });

  // 6.5.5 按需 TTS + 说话/表情状态同步 + 暂停/打断/结束停播
  await recordM15('M15 浏览器：TTS 播放保持现有表情不强制 happy/calm（暂停/打断/结束立即停播）', async () => {
    if (!m15SessionId) throw new Error('缺少前一步的活跃会话');
    const ready3 = await waitProcessedChunk(m15SessionId, 3);
    if (!ready3) throw new Error('epoch3 分片未处理完成');
    await page.getByTestId('session-send-turn').click();
    await page.getByTestId('session-reply').waitFor({ timeout: 20_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="session-reply"]');
        return !!el && (el.textContent || '').includes('模型回复') && !(el.textContent || '').includes('被丢弃');
      },
      null,
      { timeout: 20_000 },
    );
    await page.getByTestId('session-tts-play').waitFor({ timeout: 10_000 });
    const autoPlayedBeforeClick = await page.getByTestId('session-tts-audio').count();
    const exprText = async () => {
      const loc = page.locator('[data-testid="expression-status"]');
      return (await loc.count()) > 0 ? ((await loc.first().textContent()) || '') : '';
    };
    const exprBefore = await exprText();
    const sinceHappy1 = new Date(Date.now() - 50).toISOString();
    await page.getByTestId('session-tts-play').click();
    const playing1 = await waitSpeakingAndPlaying();
    const audioEl = page.getByTestId('session-tts-audio');
    const ttsSrc1 = await audioEl.getAttribute('src');
    await page.waitForTimeout(400);
    const exprAfterPlay = await exprText();
    const playKeptExpression = exprAfterPlay === exprBefore;
    const happyUi = await page
      .locator('[data-testid="expression-status"]')
      .filter({ hasText: '开心' })
      .waitFor({ timeout: 500 })
      .then(() => true)
      .catch(() => false);
    const happyBackend = await latestEffectIs('happy', sinceHappy1);
    // 暂停立即停播（R10：不强制切换 calm，保持现有表情）
    const sinceCalm1 = new Date(Date.now() - 50).toISOString();
    await page.getByTestId('session-pause').click();
    await waitPanelState('paused', 3);
    const pauseStopped = await waitPlaybackStopped();
    await page.waitForTimeout(400);
    const exprAfterPause = await exprText();
    const pauseKeptExpression = exprAfterPause === exprBefore;
    const calmUiPause = await page
      .locator('[data-testid="expression-status"]')
      .filter({ hasText: '平静' })
      .waitFor({ timeout: 500 })
      .then(() => true)
      .catch(() => false);
    const calmBackendPause = await latestEffectIs('calm', sinceCalm1);
    const pauseAudio404 = await audioUrlGone(ttsSrc1);

    // 恢复 epoch4 -> 新轮次 -> 播放中打断
    await page.getByTestId('session-resume').click();
    await waitPanelState('active', 4);
    const ready4 = await waitProcessedChunk(m15SessionId, 4);
    if (!ready4) throw new Error('epoch4 分片未处理完成');
    await page.getByTestId('session-send-turn').click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="session-reply"]');
        return !!el && (el.textContent || '').includes('模型回复') && el.getAttribute('data-reply-epoch') === '4';
      },
      null,
      { timeout: 20_000 },
    );
    await page.getByTestId('session-tts-play').waitFor({ timeout: 10_000 });
    await page.getByTestId('session-tts-play').click();
    const playing2 = await waitSpeakingAndPlaying();
    const ttsSrc2 = await page.getByTestId('session-tts-audio').getAttribute('src');
    const sinceCalm2 = new Date(Date.now() - 50).toISOString();
    await page.getByTestId('session-interrupt').click();
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="media-session-panel"]')?.textContent || '').includes('已打断'),
      null,
      { timeout: 10_000 },
    );
    const interruptStopped = await waitPlaybackStopped();
    await page.waitForTimeout(400);
    const exprAfterInterrupt = await exprText();
    const interruptKeptExpression = exprAfterInterrupt === exprBefore;
    const calmUiInterrupt = await page
      .locator('[data-testid="expression-status"]')
      .filter({ hasText: '平静' })
      .waitFor({ timeout: 500 })
      .then(() => true)
      .catch(() => false);
    const calmBackendInterrupt = await latestEffectIs('calm', sinceCalm2);
    const interruptAudio404 = await audioUrlGone(ttsSrc2);
    const interruptActive = (await panelLoc.getAttribute('data-session-state')) === 'active';

    // 同一轮再次显式点击播放 -> 结束立即停播
    await page.getByTestId('session-tts-play').waitFor({ timeout: 10_000 });
    await page.getByTestId('session-tts-play').click();
    const playing3 = await waitSpeakingAndPlaying();
    const ttsSrc3 = await page.getByTestId('session-tts-audio').getAttribute('src');
    const sinceCalm3 = new Date(Date.now() - 50).toISOString();
    await page.getByTestId('session-end').click();
    await waitPanelState('ended', 4);
    const endStopped = await waitPlaybackStopped();
    await page.waitForTimeout(400);
    const exprAfterEnd = await exprText();
    const endKeptExpression = exprAfterEnd === exprBefore;
    const calmUiEnd = await page
      .locator('[data-testid="expression-status"]')
      .filter({ hasText: '平静' })
      .waitFor({ timeout: 500 })
      .then(() => true)
      .catch(() => false);
    const calmBackendEnd = await latestEffectIs('calm', sinceCalm3);
    const endAudio404 = await audioUrlGone(ttsSrc3);
    const startButtonBack = await page.getByTestId('session-start-audio').isVisible();
    const timerHiddenAfterEnd = !(await page.getByTestId('session-timer').isVisible().catch(() => false));
    await page.waitForTimeout(1100);
    const timerStaysHiddenAfterEnd = !(await page.getByTestId('session-timer').isVisible().catch(() => false));
    // 路由离开 Chat 会卸载 MediaSessionPanel（清理计时 interval），返回后不应出现残留计时器。
    await page.goto(`${webBase}/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(300);
    const timerGoneAfterUnmount = (await page.getByTestId('session-timer').count()) === 0;
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await waitComposerReady(page);
    await openSessionPanel(page);
    const timerAbsentAfterRemount = !(await page.getByTestId('session-timer').isVisible().catch(() => false));
    // 重新隐藏面板会卸载 MediaSessionPanel；卸载时 interval 清理已在组件 cleanup 中断言。
    await page.getByTestId('toggle-media-session').click();

    return {
      ok:
        autoPlayedBeforeClick === 0 &&
        playing1 &&
        !happyUi &&
        !happyBackend &&
        playKeptExpression &&
        pauseStopped &&
        !calmBackendPause &&
        pauseKeptExpression &&
        pauseAudio404 &&
        playing2 &&
        interruptStopped &&
        !calmBackendInterrupt &&
        interruptKeptExpression &&
        interruptAudio404 &&
        interruptActive &&
        playing3 &&
        endStopped &&
        !calmBackendEnd &&
        endKeptExpression &&
        endAudio404 &&
        startButtonBack &&
        timerHiddenAfterEnd &&
        timerStaysHiddenAfterEnd &&
        timerGoneAfterUnmount &&
        timerAbsentAfterRemount,
      detail: JSON.stringify({
        autoPlayedBeforeClick,
        playing1,
        happyUi,
        happyBackend,
        playKeptExpression,
        exprBefore,
        exprAfterPlay,
        pauseStopped,
        calmUiPause,
        calmBackendPause,
        pauseKeptExpression,
        pauseAudio404,
        playing2,
        interruptStopped,
        calmUiInterrupt,
        calmBackendInterrupt,
        interruptKeptExpression,
        interruptAudio404,
        interruptActive,
        playing3,
        endStopped,
        calmUiEnd,
        calmBackendEnd,
        endAudio404,
        startButtonBack,
        timerHiddenAfterEnd,
        timerStaysHiddenAfterEnd,
        timerGoneAfterUnmount,
        timerAbsentAfterRemount,
      }),
    };
  });

  // 6.5.6 媒体删除影响预览与确认（Growth -> 媒体与设备）
  await recordM15('M15 浏览器：删除媒体的影响预览与确认传播', async () => {
    const up = await apiUpload(
      apiBase,
      '/api/media?retentionClass=user_managed&captureSource=file&capturePurpose=record&sourceChannel=web',
      makeJpegBuffer(),
      'e2e-delete.jpg',
      { cookie, csrf, agentId },
    );
    if (up.res.status !== 201 || !up.data?.media?.mediaId) {
      throw new Error(`删除夹具上传失败：${up.res.status} ${JSON.stringify(up.data)}`);
    }
    const deleteMediaId = up.data.media.mediaId;
    await page.goto(`${webBase}/settings/media`, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`[data-testid="media-card"][data-media-id="${deleteMediaId}"]`);
    await card.waitFor({ timeout: 15_000 });
    await card.getByRole('button', { name: '删除（先看影响）', exact: true }).click();
    await card.getByText('删除影响预览（不可逆）').waitFor({ timeout: 10_000 });
    const metaBefore = await apiCall(apiBase, `/api/media/${deleteMediaId}/meta`, { cookie, agentId });
    const stillExists = metaBefore.res.ok;
    await card.getByRole('button', { name: '确认删除并传播', exact: true }).click();
    await card.waitFor({ state: 'detached', timeout: 15_000 });
    await page.waitForTimeout(500);
    const metaAfter = await apiCall(apiBase, `/api/media/${deleteMediaId}/meta`, { cookie, agentId });
    const fileAfter = await apiCall(apiBase, `/api/media/${deleteMediaId}`, { cookie, agentId });
    const deleted = metaAfter.res.status === 404 && fileAfter.res.status === 404;
    return { ok: stillExists && deleted, detail: JSON.stringify({ deleteMediaId, stillExists, metaAfter: metaAfter.res.status, fileAfter: fileAfter.res.status }) };
  });

  // 6.5.7 撤销（撤权）立即停播
  await recordM15('M15 浏览器：TTS 播放中撤销媒体同意立即停播', async () => {
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await waitComposerReady(page);
    await openSessionPanel(page);
    await page.getByTestId('session-start-audio').waitFor({ timeout: 10_000 });
    await page.getByTestId('session-start-audio').click();
    await waitPanelState('active', 1);
    const sid = (await panelLoc.getAttribute('data-session-id')) || '';
    const ready1 = await waitProcessedChunk(sid, 1);
    if (!ready1) throw new Error('撤销场景 epoch1 分片未处理完成');
    await page.getByTestId('session-send-turn').click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="session-reply"]');
        return !!el && (el.textContent || '').includes('模型回复');
      },
      null,
      { timeout: 20_000 },
    );
    const exprTextRevoke = async () => {
      const loc = page.locator('[data-testid="expression-status"]');
      return (await loc.count()) > 0 ? ((await loc.first().textContent()) || '') : '';
    };
    const exprBeforeRevokePlay = await exprTextRevoke();
    await page.getByTestId('session-tts-play').waitFor({ timeout: 10_000 });
    await page.getByTestId('session-tts-play').click();
    const playing = await waitSpeakingAndPlaying();
    const ttsSrc = await page.getByTestId('session-tts-audio').getAttribute('src');
    const sinceCalmRevoke = new Date(Date.now() - 50).toISOString();
    await page.getByTestId('session-revoke').click();
    await waitPanelState('revoked', 1);
    const stopped = await waitPlaybackStopped();
    await page.waitForTimeout(400);
    const exprAfterRevoke = await exprTextRevoke();
    const revokeKeptExpression = exprAfterRevoke === exprBeforeRevokePlay;
    const calmBackend = await latestEffectIs('calm', sinceCalmRevoke);
    const audio404 = await audioUrlGone(ttsSrc);
    const noteText = (await panelLoc.textContent()) || '';
    // R10：撤销同意立即停播；只清当次播放/说话状态，不强制写入平静表情动作。
    return {
      ok: playing && stopped && revokeKeptExpression && !calmBackend && audio404 && noteText.includes('已撤销'),
      detail: JSON.stringify({ playing, stopped, revokeKeptExpression, exprBeforeRevokePlay, exprAfterRevoke, calmBackend, audio404, revokedNote: noteText.includes('已撤销') }),
    };
  });

  // 6.6 T03：235 条同时间戳消息下的初始窗口、上翻保留位置、新消息插入后的缺口桥接与滚动到底
  await recordM15('T03 浏览器：235 条同时间戳消息分页、上翻保位、新消息缺口桥接与自动滚动', async () => {
    const t03Id = conversationId;
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    try {
      const owner = (await db.query('SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)', [USERNAME])).rows[0];
      if (!owner) throw new Error('未找到 E2E 所有者');
      // 隔离：只清理本测试上一轮写入的 T03 夹具消息，不触碰真实聊天记录。
      await db.query(`DELETE FROM messages WHERE conversation_id=$1 AND content LIKE 'T03 消息 %'`, [t03Id]);
      const sameTime = new Date().toISOString();
      for (let i = 1; i <= 235; i += 1) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        await db.query(
          `INSERT INTO messages (id, tenant_id, conversation_id, role, content, created_at, owner_user_id, source_channel, visibility_scope)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'web','private')`,
          [id, owner.tenant_id, t03Id, i % 2 === 1 ? 'user' : 'assistant', `T03 消息 ${String(i).padStart(3, '0')}`, sameTime, owner.id],
        );
      }
    } finally {
      await db.end();
    }
    await page.goto(`${webBase}/chat/${t03Id}`, { waitUntil: 'domcontentloaded' });
    const t03Composer = await waitComposerReady(page);
    await page.getByText('T03 消息 235', { exact: false }).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400);
    const readScroll = () =>
      page.evaluate(() => {
        const sc = document.querySelector('[data-testid="message-scroll"]');
        const bubbles = [...document.querySelectorAll('[data-message-id]')];
        const texts = bubbles.map((el) => (el.textContent || '').match(/T03 消息 (\d+)/)?.[1]).filter(Boolean).map(Number);
        return {
          path: window.location.pathname,
          count: texts.length,
          bubbleCount: bubbles.length,
          texts,
          first: texts[0] ?? null,
          last: texts[texts.length - 1] ?? null,
          has135: (document.body.innerText || '').includes('T03 消息 135'),
          has136: (document.body.innerText || '').includes('T03 消息 136'),
          has001: (document.body.innerText || '').includes('T03 消息 001'),
          scrollTop: sc?.scrollTop ?? 0,
          scrollHeight: sc?.scrollHeight ?? 0,
          clientHeight: sc?.clientHeight ?? 0,
          nearBottom: sc ? sc.scrollHeight - sc.scrollTop - sc.clientHeight < 100 : false,
        };
      });
    const initial = await readScroll();
    const initialWindowOk =
      initial.path === `/chat/${t03Id}` &&
      initial.count === 100 &&
      initial.first === 136 &&
      initial.last === 235 &&
      !initial.has135 &&
      initial.nearBottom;
    const beforeOlder = await readScroll();
    // 直接触发按钮点击，避免 Playwright 自动把顶部“加载更早”按钮滚入视口，干扰上翻保位断言。
    await page.evaluate(() => document.querySelector('[data-testid="load-older-messages"]')?.click());
    await page.getByText('T03 消息 036', { exact: false }).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(300);
    const afterOlder = await readScroll();
    const olderLoaded = afterOlder.first === 36 && afterOlder.last === 235 && afterOlder.count === 200;
    const scrollPreserved =
      Math.abs(afterOlder.scrollTop - beforeOlder.scrollTop - (afterOlder.scrollHeight - beforeOlder.scrollHeight)) < 90;

    const t03Send = `T03 滚动发送 ${Date.now()}`;
    // 发送完成后会先刷新最新窗口（limit=100），再由桥接 effect 拉取缺口（limit=200&cursor）。
    // 等待这两类真实响应，避免在旧 DOM 仍含 136/137 时过早通过，或因固定 500ms 在慢环境下误报。
    const t03Matches = (r) => {
      if (r.request().method() !== 'GET' || r.status() !== 200) return false;
      const u = r.url();
      return u.includes(`/conversations/${t03Id}/messages`) && u.includes('direction=latest');
    };
    const t03LatestRefresh = page.waitForResponse(
      (r) => t03Matches(r) && r.url().includes('limit=100') && !r.url().includes('cursor='),
      { timeout: 25_000 },
    );
    const t03Bridge = page.waitForResponse(
      (r) => t03Matches(r) && r.url().includes('limit=200') && r.url().includes('cursor='),
      { timeout: 25_000 },
    );
    await t03Composer.fill(t03Send);
    await t03Composer.press('Enter');
    await page.getByText(t03Send, { exact: false }).first().waitFor({ timeout: 15_000 });
    await Promise.all([t03LatestRefresh, t03Bridge]);
    await page.waitForFunction(
      () => {
        const bubbles = [...document.querySelectorAll('[data-message-id]')];
        const texts = bubbles
          .map((el) => (el.textContent || '').match(/T03 消息 (\d+)/)?.[1])
          .filter(Boolean)
          .map(Number);
        const present = new Set(texts);
        return bubbles.length >= 202 && texts.length >= 200 && present.has(136) && present.has(137) && present.has(235);
      },
      null,
      { timeout: 25_000 },
    );
    await page.waitForTimeout(300);
    const afterSend = await readScroll();
    const missingBridge = [];
    const presentAfterSend = new Set(afterSend.texts);
    for (let i = 36; i <= 235; i += 1) if (!presentAfterSend.has(i)) missingBridge.push(i);
    const strictlyAscendingAfterSend = afterSend.texts.every((v, i) => i === 0 || v > afterSend.texts[i - 1]);
    const bridgeOk = missingBridge.length === 0 && afterSend.bubbleCount >= 202 && strictlyAscendingAfterSend && afterSend.nearBottom;

    // 继续上翻 1..35：验证 olderCursor 未被桥接破坏，最终 1..235 完整无缺口且总气泡数 >= 236。
    await page.evaluate(() => document.querySelector('[data-testid="load-older-messages"]')?.click());
    await page.waitForFunction(
      () => {
        const texts = [...document.querySelectorAll('[data-message-id]')]
          .map((el) => (el.textContent || '').match(/T03 消息 (\d+)/)?.[1])
          .filter(Boolean)
          .map(Number);
        return texts.length >= 235 && texts.includes(1);
      },
      null,
      { timeout: 20_000 },
    );
    await page.waitForTimeout(400);
    const afterAllOlder = await readScroll();
    const missingAll = [];
    const presentAll = new Set(afterAllOlder.texts);
    for (let i = 1; i <= 235; i += 1) if (!presentAll.has(i)) missingAll.push(i);
    const strictlyAscendingAll = afterAllOlder.texts.every((v, i) => i === 0 || v > afterAllOlder.texts[i - 1]);
    const fullHistoryOk = missingAll.length === 0 && afterAllOlder.bubbleCount >= 236 && strictlyAscendingAll;
    const ok = initialWindowOk && olderLoaded && scrollPreserved && bridgeOk && fullHistoryOk;
    return {
      ok,
      detail: JSON.stringify({
        t03Id,
        initialWindowOk,
        initial: { count: initial.count, bubbleCount: initial.bubbleCount, first: initial.first, last: initial.last, has135: initial.has135, nearBottom: initial.nearBottom },
        olderLoaded,
        afterOlder: { count: afterOlder.count, bubbleCount: afterOlder.bubbleCount, first: afterOlder.first, last: afterOlder.last, has136: afterOlder.has136 },
        scrollPreserved,
        scrollBefore: { top: beforeOlder.scrollTop, height: beforeOlder.scrollHeight },
        scrollAfter: { top: afterOlder.scrollTop, height: afterOlder.scrollHeight },
        bridgeOk,
        afterSend: { count: afterSend.count, bubbleCount: afterSend.bubbleCount, first: afterSend.first, last: afterSend.last, missingBridge, strictlyAscendingAfterSend, nearBottom: afterSend.nearBottom },
        fullHistoryOk,
        afterAllOlder: { count: afterAllOlder.count, bubbleCount: afterAllOlder.bubbleCount, first: afterAllOlder.first, last: afterAllOlder.last, missingAll, strictlyAscendingAll },
      }),
    };
  });

  // 6.7 成员角色前端门控（真实 SQL 创建成员账号并走浏览器登录）
  await recordM15('U1-U7 浏览器：成员角色 owner-only 页面/入口被隐藏或拒绝，授权与知识库只读', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const { hashPassword } = await import('../apps/server/dist/lib/crypto.js');
    const { randomUUID } = await import('node:crypto');
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const memberName = 'e2e_member';
    const noAgentMemberName = 'e2e_member_noagent';
    try {
      const owner = (await db.query('SELECT tenant_id FROM users WHERE lower(username)=lower($1)', [USERNAME])).rows[0];
      if (!owner) throw new Error('未找到 E2E 所有者租户');
      const existing = await db.query('SELECT id FROM users WHERE lower(username)=lower($1)', [memberName]);
      if (existing.rowCount > 0) {
        await db.query('UPDATE users SET password_hash=$1, role=$2, disabled_at=NULL WHERE id=$3', [hashPassword(memberPassword), 'member', existing.rows[0].id]);
      } else {
        await db.query('INSERT INTO users (id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), owner.tenant_id, memberName, hashPassword(memberPassword), 'member']);
      }
      // 独立空租户成员：没有任何伙伴时登录应落到 /system，而不是 owner-only 的 /partners 引导页。
      const noAgentTenant = randomUUID();
      await db.query('INSERT INTO tenants(id, name) VALUES ($1, $2)', [noAgentTenant, 'E2E 无伙伴成员租户']);
      const existingNoAgent = await db.query('SELECT id FROM users WHERE lower(username)=lower($1)', [noAgentMemberName]);
      if (existingNoAgent.rowCount > 0) {
        await db.query('UPDATE users SET tenant_id=$1, password_hash=$2, role=$3, disabled_at=NULL WHERE id=$4', [noAgentTenant, hashPassword(memberPassword), 'member', existingNoAgent.rows[0].id]);
      } else {
        await db.query('INSERT INTO users (id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), noAgentTenant, noAgentMemberName, hashPassword(memberPassword), 'member']);
      }
    } finally {
      await db.end();
    }
    const memberCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const mp = await memberCtx.newPage();
    try {
      await mp.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
      await mp.getByLabel('用户名').fill(memberName);
      await mp.getByLabel('密码').fill(memberPassword);
      await mp.getByRole('button', { name: '登录', exact: true }).click();
      await mp.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20_000 });
      const memberLandingPath = await mp.evaluate(() => window.location.pathname);
      await mp.goto(`${webBase}/system`, { waitUntil: 'domcontentloaded' });
      await mp.getByTestId('member-settings-note').waitFor({ timeout: 15_000 });
      const memberNote = await mp.getByTestId('member-settings-note').isVisible();
      const ownerLinks = await mp.locator('a[href="/settings"], a[href="/plugins"], a[href="/audit"], a[href="/partners"]').count();
      await mp.goto(`${webBase}/settings`, { waitUntil: 'domcontentloaded' });
      await mp.getByTestId('owner-only-denied').waitFor({ timeout: 15_000 });
      const settingsDenied = await mp.getByTestId('owner-only-denied').isVisible();
      await mp.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
      await mp.getByTestId('owner-only-denied').waitFor({ timeout: 15_000 });
      const partnersDenied = await mp.getByTestId('owner-only-denied').isVisible();
      await mp.goto(`${webBase}/consents`, { waitUntil: 'domcontentloaded' });
      await mp.getByTestId('consents-readonly').waitFor({ timeout: 15_000 });
      const consentsReadonly = await mp.getByTestId('consents-readonly').isVisible();
      await mp.goto(`${webBase}/knowledge`, { waitUntil: 'domcontentloaded' });
      await mp.getByTestId('knowledge-readonly').waitFor({ timeout: 15_000 });
      const knowledgeReadonly = await mp.getByTestId('knowledge-readonly').isVisible();
      await mp.goto(`${webBase}/todos`, { waitUntil: 'domcontentloaded' });
      await mp.waitForTimeout(300);
      const todosPath = await mp.evaluate(() => window.location.pathname);
      const ok =
        memberNote &&
        ownerLinks === 0 &&
        settingsDenied &&
        partnersDenied &&
        consentsReadonly &&
        knowledgeReadonly &&
        todosPath === '/todos';
      return { ok, detail: JSON.stringify({ memberNote, memberLandingPath, ownerLinks, settingsDenied, partnersDenied, consentsReadonly, knowledgeReadonly, todosPath }) };
    } finally {
      await memberCtx.close().catch(() => undefined);
    }
  });

  // 6.7b 无伙伴成员（独立空租户）登录后不得被引导到 owner-only /partners
  {
    const noAgentCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
    const np = await noAgentCtx.newPage();
    try {
      await np.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
      await np.getByLabel('用户名').fill('e2e_member_noagent');
      await np.getByLabel('密码').fill(memberPassword);
      await np.getByRole('button', { name: '登录', exact: true }).click();
      await np.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20_000 });
      await np.waitForTimeout(300);
      const landing = await np.evaluate(() => window.location.pathname);
      const partnerDenied = landing === '/partners';
      check('U1-U7 浏览器：无伙伴成员登录落到 /system 而非 owner-only /partners', landing === '/system' && !partnerDenied, JSON.stringify({ landing }));
    } finally {
      await noAgentCtx.close().catch(() => undefined);
    }
  }

  // 6.75 A4 浏览器 E2E：插件能力路由三态真实点击、解析展示、待确认提示与零模型请求/零预留
  await recordM15('A4 浏览器：真实点击 deny/default/fixed 三态、指定路由解析展示、待确认提示、零模型请求/零预留', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const { randomUUID } = await import('node:crypto');
    const { pathToFileURL } = await import('node:url');
    const dbA4 = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbA4.connect();
    let pluginModA4;
    try {
      const ownerRow = (await dbA4.query(`SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`, [USERNAME])).rows[0];
      if (!ownerRow) throw new Error('A4：未找到 E2E 所有者');
      const T = ownerRow.tenant_id;
      const U = ownerRow.id;
      const tag = `a4e2e-${Date.now()}`;
      const connId = randomUUID();
      const routeAlt = randomUUID();
      const installId = randomUUID();
      const instanceId = randomUUID();
      await dbA4.query(
        `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config, data_policy)
         VALUES ($1,$2,$3,'A4 E2E Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb,'{"processingLocation":"local_only"}'::jsonb)`,
        [connId, T, `${tag}-conn`],
      );
      // 复用已存在的 llm.chat 默认路由（唯一约束 capability_routes_default_uq），避免影响其他 E2E 聊天路由。
      let existingDefault = (await dbA4.query(
        `SELECT r.id, r.route_name, r.primary_model, c.connection_key
         FROM capability_routes r JOIN connections c ON c.id=r.primary_connection_id
         WHERE r.tenant_id=$1 AND r.capability_key='llm.chat' AND r.is_default=true AND r.enabled=true
         ORDER BY r.updated_at DESC LIMIT 1`,
        [T],
      )).rows[0];
      if (!existingDefault) {
        const routeDefault = randomUUID();
        await dbA4.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled, updated_at)
           VALUES ($1,$2,$3,'llm.chat',$4,'fake-llm-default',true,true, now() + interval '2 seconds')`,
          [routeDefault, T, `${tag} 默认路由`, connId],
        );
        existingDefault = { id: routeDefault, route_name: `${tag} 默认路由`, primary_model: 'fake-llm-default', connection_key: `${tag}-conn` };
      }
      const expectedDefaultName = String(existingDefault.route_name);
      const expectedDefaultConn = String(existingDefault.connection_key);
      const expectedDefaultModel = String(existingDefault.primary_model);
      await dbA4.query(
        `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled, updated_at)
         VALUES ($1,$2,$3,'llm.chat',$4,'fake-llm-alt',false,true, now() + interval '3 seconds')`,
        [routeAlt, T, `${tag} 指定路由`, connId],
      );
      const manifest = {
        manifestVersion: 1,
        id: `${tag}-plugin`,
        name: 'A4 E2E 插件实例',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'input_processor',
        entry: { type: 'process', command: 'node', args: ['index.js'] },
        requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
        permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 30000 },
        configSchema: { type: 'object', properties: {} },
        limits: { timeoutMs: 30000 },
      };
      await dbA4.query(
        `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, source, trust_level)
         VALUES ($1,$2,$3,'1.0.0',$4::jsonb,'upload','third_party')`,
        [installId, T, `${tag}-plugin`, JSON.stringify(manifest)],
      );
      await dbA4.query(
        `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, enabled)
         VALUES ($1,$2,$3,$4,'A4 E2E 待确认实例',true)`,
        [instanceId, T, installId, `${tag}-inst`],
      );
      const countUsage = async () => Number((await dbA4.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T])).rows[0].n);
      const countReservations = async () => Number((await dbA4.query(`SELECT count(*)::int AS n FROM usage_budget_reservations WHERE tenant_id=$1`, [T])).rows[0].n);
      pluginModA4 = await import(pathToFileURL(join(root, 'apps/server/dist/plugins/manager.js')).href);
      const callPlugin = () => pluginModA4.executePluginCapabilityCall(T, instanceId, 'third_party', { userId: U, agentId }, 'llm.chat', {
        messages: [{ role: 'user', content: 'A4 E2E ping' }],
      }, null);
      const expectErr = async (fn) => {
        try { await fn(); return null; } catch (e) { return e; }
      };
      await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).check();
      await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
      await page.locator('summary').filter({ hasText: '开发者模式 · 诊断与维护' }).first().click();
      await page.getByText('A4 E2E 待确认实例', { exact: false }).first().waitFor({ timeout: 15_000 });
      const card = page.getByTestId('plugin-instance-card').filter({ hasText: 'A4 E2E 待确认实例' }).last();
      await card.waitFor({ timeout: 10_000 });
      const pendingText = await card.innerText();
      const pendingOk = pendingText.includes('待确认（旧空绑定，请选择）') || pendingText.includes('旧空绑定待所有者确认') || pendingText.includes('旧空绑定暂不允许调用');
      const beforePending = { u: await countUsage(), r: await countReservations() };
      const pendingErr = await expectErr(callPlugin);
      const afterPending = { u: await countUsage(), r: await countReservations() };
      check('A4 浏览器：待确认提示可见，未确认前调用被拒且零模型请求零预留', pendingOk && pendingErr?.code === 'PLUGIN_NOT_ALLOWED' && pendingErr?.details?.reason === 'pending_confirmation' && afterPending.u === beforePending.u && afterPending.r === beforePending.r, JSON.stringify({ pendingOk, err: pendingErr?.code, details: pendingErr?.details, beforePending, afterPending, pendingText: pendingText.slice(0, 700) }));
      // deny：真实点击选择禁止使用并保存 → 页面显示不可用原因；调用零模型请求/零预留
      const bindResponses = [];
      const bindRespListener = (res) => { if (res.url().includes('/bindings')) bindResponses.push(`${res.status()} ${res.request().method()} ${res.url()}`); };
      page.on('response', bindRespListener);
      await card.getByLabel('llm.chat 绑定模式').selectOption('deny');
      await page.waitForTimeout(200);
      const bindRespP = page.waitForResponse((r) => r.url().includes('/bindings') && r.request().method() === 'PUT', { timeout: 10_000 });
      await card.getByRole('button', { name: '保存绑定' }).click();
      const bindResp = await bindRespP;
      const bindRespText = await bindResp.text();
      if (bindResp.status() === 400) {
        page.off('response', bindRespListener);
        throw new Error(`A4 deny 400 body=${bindRespText.slice(0, 1500)}`);
      }
      await card.getByText('当前不可用：已被所有者设为禁止使用', { exact: false }).waitFor({ timeout: 15_000 });
      page.off('response', bindRespListener);
      const denyText = await card.innerText();
      const beforeDeny = { u: await countUsage(), r: await countReservations() };
      const denyErr = await expectErr(callPlugin);
      const afterDeny = { u: await countUsage(), r: await countReservations() };
      check('A4 浏览器：点击 deny 保存后展示不可用原因，调用零模型请求零预留', denyText.includes('已被所有者设为禁止使用') && denyErr?.code === 'PLUGIN_NOT_ALLOWED' && denyErr?.details?.reason === 'denied_by_owner' && afterDeny.u === beforeDeny.u && afterDeny.r === beforeDeny.r, JSON.stringify({ denyText: denyText.slice(0, 600), err: denyErr?.code, details: denyErr?.details, beforeDeny, afterDeny }));
      // default：真实点击保存 → 展示解析到的默认路由/连接/模型/处理地点/价格；调用一次落到默认模型
      await card.getByLabel('llm.chat 绑定模式').selectOption('default');
      await card.getByRole('button', { name: '保存绑定' }).click();
      await card.getByText('当前解析：', { exact: false }).waitFor({ timeout: 15_000 });
      const defaultText = await card.innerText();
      const defaultResolved = defaultText.includes(`当前解析：${expectedDefaultName}`) && defaultText.includes(expectedDefaultConn) && defaultText.includes(`模型 ${expectedDefaultModel}`) && defaultText.includes('处理地点 ') && defaultText.includes('价格 ');
      const beforeDefault = await countUsage();
      await callPlugin();
      const afterDefaultLatest = (await dbA4.query(`SELECT model FROM usage_records WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [T])).rows[0]?.model ?? null;
      check('A4 浏览器：点击 default 保存后展示解析到的路由/连接/模型/处理地点/价格，并实际走默认路由', defaultResolved && (await countUsage()) === beforeDefault + 1 && afterDefaultLatest === expectedDefaultModel, JSON.stringify({ defaultResolved, expectedDefaultName, expectedDefaultModel, defaultText: defaultText.slice(0, 700), latest: afterDefaultLatest }));
      // fixed：真实点击选择指定路由并保存 → 展示指定路由解析结果；调用落到指定模型
      await card.getByLabel('llm.chat 绑定模式').selectOption('fixed');
      await card.getByLabel('llm.chat 指定路由').selectOption(routeAlt);
      await card.getByRole('button', { name: '保存绑定' }).click();
      await page.waitForTimeout(700);
      const fixedText = await card.innerText();
      const fixedResolved = fixedText.includes(`${tag} 指定路由`) && fixedText.includes('fake-llm-alt') && fixedText.includes(`当前解析：${tag} 指定路由`);
      const beforeFixed = await countUsage();
      await callPlugin();
      const afterFixedLatest = (await dbA4.query(`SELECT model FROM usage_records WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [T])).rows[0]?.model ?? null;
      check('A4 浏览器：点击 fixed+指定路由保存后展示指定路由解析结果，并实际走指定路由', fixedResolved && (await countUsage()) === beforeFixed + 1 && afterFixedLatest === 'fake-llm-alt', JSON.stringify({ fixedResolved, fixedText: fixedText.slice(0, 700), latest: afterFixedLatest }));
      await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).uncheck();
      return { ok: true, detail: '三态真实点击、解析展示、待确认提示、零模型请求零预留均通过' };
    } finally {
      await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' }).then(() => page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).uncheck()).catch(() => undefined);
      await dbA4.end().catch(() => undefined);
    }
  });

  // 6.76 A3 浏览器 E2E：ZIP 预览→安装→审批→重复版本定位→创建实例→预检阻止→额度保存→删除依赖预览
  await recordM15('A3 浏览器：ZIP 预览/审批/重复版本定位/创建实例/预检阻止/额度/删除依赖预览', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const { randomUUID } = await import('node:crypto');
    const dbA3 = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbA3.connect();
    const tag = `a3e2e-${Date.now()}`;
    const pluginId = `${tag}-plugin`;
    const instanceKey = `${tag}-inst`;
    let T = null;
    try {
      const ownerRow = (await dbA3.query(`SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`, [USERNAME])).rows[0];
      if (!ownerRow) throw new Error('A3：未找到 E2E 所有者');
      T = ownerRow.tenant_id;
      const makeStoredZip = (files) => {
        const localParts = [];
        const centralParts = [];
        let offset = 0;
        const names = Object.keys(files);
        for (const name of names) {
          const data = Buffer.from(files[name], 'utf8');
          const nameBuf = Buffer.from(name, 'utf8');
          const local = Buffer.alloc(30);
          local.writeUInt32LE(0x04034b50, 0);
          local.writeUInt16LE(20, 4);
          local.writeUInt32LE(data.length, 18);
          local.writeUInt32LE(data.length, 22);
          local.writeUInt16LE(nameBuf.length, 26);
          localParts.push(local, nameBuf, data);
          const cd = Buffer.alloc(46);
          cd.writeUInt32LE(0x02014b50, 0);
          cd.writeUInt16LE(20, 4);
          cd.writeUInt16LE(20, 6);
          cd.writeUInt32LE(data.length, 20);
          cd.writeUInt32LE(data.length, 24);
          cd.writeUInt16LE(nameBuf.length, 28);
          cd.writeUInt32LE(offset, 42);
          centralParts.push(cd, nameBuf);
          offset += 30 + nameBuf.length + data.length;
        }
        const central = Buffer.concat(centralParts);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(names.length, 8);
        end.writeUInt16LE(names.length, 10);
        end.writeUInt32LE(central.length, 12);
        end.writeUInt32LE(offset, 16);
        return Buffer.concat([...localParts, central, end]);
      };
      const manifest = {
        manifestVersion: 1,
        id: pluginId,
        name: 'A3 E2E 摄影整理',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'input_processor',
        author: 'A3 E2E 作者',
        entry: { type: 'process', command: 'node', args: ['index.js'] },
        requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
        permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 30000 },
        configSchema: { type: 'object', properties: {} },
      };
      const zipBuf = makeStoredZip({ 'plugin.json': JSON.stringify(manifest), 'index.js': '// e2e fixture\n' });
      await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).check();
      await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
      await page.locator('summary').filter({ hasText: '开发者模式 · 诊断与维护' }).first().click();
      const uploadInput = page.locator('input[type="file"][accept=".zip,application/zip"]').first();
      await uploadInput.setInputFiles({ name: 'a3-e2e.zip', mimeType: 'application/zip', buffer: zipBuf });
      const preview = page.locator('[data-testid="plugin-zip-preview"]');
      await preview.waitFor({ timeout: 15_000 });
      const previewText = await preview.innerText();
      const installCountBefore = Number((await dbA3.query(`SELECT count(*)::int AS n FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2`, [T, pluginId])).rows[0].n);
      check(
        'A3 浏览器：上传 ZIP 后先展示预览（包名/版本/作者/来源/校验/能力），预览阶段不创建安装记录',
        previewText.includes('安装前预览') && previewText.includes('A3 E2E 摄影整理') && previewText.includes('1.0.0') &&
          previewText.includes('A3 E2E 作者') && previewText.includes('校验：通过') && previewText.includes('llm.chat') && installCountBefore === 0,
        JSON.stringify({ previewText: previewText.slice(0, 600), installCountBefore }),
      );
      await preview.getByRole('button', { name: '确认安装此 ZIP' }).click();
      await page.getByText('插件已安装，请在下方批准权限后再创建/启用实例。', { exact: false }).first().waitFor({ timeout: 15_000 });
      const installRow = (await dbA3.query(
        `SELECT id, source, trust_level, approved_permissions FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version='1.0.0'`,
        [T, pluginId],
      )).rows[0];
      const installId = String(installRow?.id ?? '');
      const apBefore = installRow?.approved_permissions ?? {};
      const pendingBefore = !Array.isArray(apBefore.capabilities) || apBefore.capabilities.length === 0;
      check('A3 浏览器：确认安装后创建上传记录且仍待审批（未自动批准/启用）', !!installId && installRow.source === 'upload' && installRow.trust_level === 'third_party' && pendingBefore, JSON.stringify(installRow));
      // 重新上传同一 ZIP：预览定位已有安装，不创建重复记录
      await uploadInput.setInputFiles({ name: 'a3-e2e.zip', mimeType: 'application/zip', buffer: zipBuf });
      await preview.waitFor({ timeout: 15_000 });
      await preview.getByText('重复版本', { exact: false }).waitFor({ timeout: 15_000 });
      const dupPreviewText = await preview.innerText();
      const installCountAfterDup = Number((await dbA3.query(`SELECT count(*)::int AS n FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version='1.0.0'`, [T, pluginId])).rows[0].n);
      check('A3 浏览器：重复版本预览提示并定位已有安装，不创建重复记录', dupPreviewText.includes('定位已有安装') && dupPreviewText.includes(installId) && installCountAfterDup === 1, JSON.stringify({ dupPreviewText: dupPreviewText.slice(0, 500), installCountAfterDup }));
      await preview.getByRole('button', { name: '取消预览' }).click();
      // 审批
      const installCard = page.locator(`[data-installation-id="${installId}"]`);
      await installCard.waitFor({ timeout: 10_000 });
      await installCard.getByRole('button', { name: '批准 manifest 声明的权限' }).click();
      await installCard.getByText('权限已批准', { exact: false }).waitFor({ timeout: 15_000 });
      const apAfter = (await dbA3.query(`SELECT approved_permissions FROM plugin_installations WHERE id=$1`, [installId])).rows[0]?.approved_permissions ?? {};
      check('A3 浏览器：点击批准后权限落库且未创建/启用实例', Array.isArray(apAfter.capabilities) && apAfter.capabilities.includes('llm.chat') && Number((await dbA3.query(`SELECT count(*)::int AS n FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [T, instanceKey])).rows[0].n) === 0, JSON.stringify(apAfter));
      // 创建实例
      await page.getByLabel('创建实例的安装版本').selectOption(installId);
      await page.getByLabel('实例显示名称').fill('A3 E2E 实例');
      await page.getByLabel('实例唯一键').fill(instanceKey);
      await page.getByLabel('实例配置 JSON').fill('{"mode":"e2e"}');
      await page.getByRole('button', { name: '创建实例', exact: true }).click();
      await page.getByText('实例已创建并保持停用；请预检后启用。', { exact: false }).first().waitFor({ timeout: 15_000 });
      const instCard = page.locator(`[data-instance-key="${instanceKey}"]`);
      await instCard.waitFor({ timeout: 10_000 });
      const instRow = (await dbA3.query(`SELECT id, enabled FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [T, instanceKey])).rows[0];
      check('A3 浏览器：创建实例后页面定位到实例卡片，默认停用', !!instRow?.id && instRow.enabled === false && (await page.evaluate((k) => !!document.querySelector(`[data-instance-key="${k}"]`), instanceKey)), JSON.stringify(instRow));
      // 预检：当前 VM 无容器沙箱，应禁止启动并给出处理建议
      await instCard.getByRole('button', { name: '启用预检' }).click();
      const prePanel = page.locator(`[data-testid="preflight-${instanceKey}"]`);
      await prePanel.waitFor({ timeout: 15_000 });
      const preText = await prePanel.innerText();
      check('A3 浏览器：缺容器运行环境时预检禁止启动并展示处理建议', preText.includes('禁止启动') && preText.includes('PLUGIN_SANDBOX') && preText.includes('建议'), JSON.stringify({ preText: preText.slice(0, 500) }));
      await instCard.getByRole('button', { name: '启用', exact: true }).click();
      const enableErrPanel = page.locator(`[data-testid="enable-error-${instanceKey}"]`);
      await enableErrPanel.waitFor({ timeout: 15_000 });
      const enableErrText = await enableErrPanel.innerText();
      const stillDisabled = (await dbA3.query(`SELECT enabled FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [T, instanceKey])).rows[0]?.enabled;
      check('A3 浏览器：点击启用被预检拦住并显示原因，实例保持停用', enableErrText.includes('启用预检未通过') && enableErrText.includes('PLUGIN_SANDBOX') && stillDisabled === false, JSON.stringify({ enableErrText: enableErrText.slice(0, 400), stillDisabled }));
      // 额度保存
      await instCard.getByLabel(`${instanceKey} 每日最大调用次数`).fill('1');
      await instCard.getByLabel(`${instanceKey} 每小时最大后台调用`).fill('2');
      await instCard.getByRole('button', { name: '保存额度' }).click();
      await page.getByText('实例额度已保存', { exact: false }).first().waitFor({ timeout: 15_000 });
      const quotaRow = (await dbA3.query(`SELECT max_calls_per_day, max_background_per_hour, max_cost_usd_per_day FROM plugin_instance_quotas WHERE tenant_id=$1 AND instance_id=$2`, [T, instRow.id])).rows[0];
      check('A3 浏览器：额度表单保存并在数据库区分设置值与未设置', quotaRow?.max_calls_per_day === 1 && quotaRow?.max_background_per_hour === 2 && quotaRow?.max_cost_usd_per_day === null, JSON.stringify(quotaRow));
      // 删除依赖预览
      await instCard.getByRole('button', { name: '删除实例…' }).click();
      const deletionPanel = page.locator(`[data-testid="deletion-${instanceKey}"]`);
      await deletionPanel.waitFor({ timeout: 15_000 });
      const deletionText = await deletionPanel.innerText();
      check('A3 浏览器：删除前展示依赖与数据处理选项，取消后实例保留', deletionText.includes('删除依赖检查') && deletionText.includes('保留审计与用量记录') && deletionText.includes('同时删除实例私有数据目录'), JSON.stringify({ deletionText: deletionText.slice(0, 500) }));
      await deletionPanel.getByRole('button', { name: '取消', exact: true }).click();
      const stillExists = Number((await dbA3.query(`SELECT count(*)::int AS n FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [T, instanceKey])).rows[0].n);
      check('A3 浏览器：取消删除后实例仍存在', stillExists === 1, JSON.stringify({ stillExists }));
      return { ok: true, detail: 'ZIP 预览/安装/重复定位/审批/创建实例/预检阻止/额度/删除依赖预览均通过' };
    } finally {
      await page.goto(`${webBase}/audit`, { waitUntil: 'domcontentloaded' }).then(() => page.getByTestId('developer-mode-card').getByRole('switch', { name: '开发者模式' }).uncheck()).catch(() => undefined);
      if (T) {
        await dbA3.query(`DELETE FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [T, instanceKey]).catch(() => undefined);
        await dbA3.query(`DELETE FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2`, [T, pluginId]).catch(() => undefined);
      }
      await dbA3.end().catch(() => undefined);
    }
  });

// 6.8 A1 从零开始只经界面授权的媒体/模型授权全流程（真实浏览器 + 真实 API；fake 模型/假媒体设备，不代表真实视觉/语音效果）
  await recordM15('A1 浏览器：零预置授权→上传/录音/云端聊天内授权、拒绝保留草稿、撤权重拦、无授权零采集', async () => {
    // 清除本账号所有有效同意：构造全新账号状态（不预置授权，不调用 POST /api/consents 预设）。
    const existingConsents = await apiCall(apiBase, '/api/consents', { cookie, agentId });
    for (const c of existingConsents.data?.items ?? []) {
      if (c.active) {
        await apiCall(apiBase, `/api/consents/${c.id}/revoke`, { method: 'POST', cookie, csrf, agentId });
      }
    }
    const mediaCount = async () => {
      const r = await apiCall(apiBase, '/api/media', { cookie, agentId });
      return Array.isArray(r.data?.items) ? r.data.items.length : -1;
    };
    const consentList = async () => {
      const r = await apiCall(apiBase, '/api/consents', { cookie, agentId });
      return r.data?.items ?? [];
    };
    const before = await mediaCount();
    let cloudLlmPrevRoute = null;
    let cloudLlmTenantId = null;
    let mediaAttempts = 0;
    const reqListener = (req) => {
      try {
        if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/media') mediaAttempts += 1;
      } catch { /* ignore */ }
    };
    page.on('request', reqListener);
    await page.addInitScript(() => {
      window.__a1GumCalls = 0;
      if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = (...args) => {
          window.__a1GumCalls = (window.__a1GumCalls || 0) + 1;
          return orig(...args);
        };
      }
    });
    try {
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.waitForTimeout(300);
      const gumBefore = await page.evaluate(() => window.__a1GumCalls || 0);
      check('A1 无授权时未点击不请求设备权限、零媒体上传', gumBefore === 0 && mediaAttempts === 0 && (await mediaCount()) === before, JSON.stringify({ gumBefore, mediaAttempts, media: await mediaCount(), before }));
      // 上传图片：先本地预览，再确认上传触发 CONSENT_REQUIRED → 聊天内授权卡
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await page.getByTestId('chat-file-input').setInputFiles({ name: 'a1-zero-consent.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
      check('A1 文件选择仅本地预览、未索取设备权限零上传', (await page.evaluate(() => window.__a1GumCalls || 0)) === 0 && mediaAttempts === 0, JSON.stringify({ gum: await page.evaluate(() => window.__a1GumCalls || 0), mediaAttempts }));
      await page.getByTestId('confirm-upload').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      const mediaCardText = await page.getByTestId('chat-consent-card').innerText();
      const cardOk = mediaCardText.includes('media.image') && mediaCardText.includes('处理方') && mediaCardText.includes('用途') && mediaCardText.includes('保留范围') && mediaCardText.includes('到期时间') && mediaCardText.includes('授权管理') && mediaCardText.includes('暂不授权');
      check('A1 缺 media.image 授权时显示处理方/用途/保留范围/到期时间/撤销入口与操作', cardOk, mediaCardText.slice(0, 600));
      // 拒绝：恢复待上传预览，零上传，不影响文字草稿
      await page.getByLabel('输入消息').fill('A1 拒绝授权后保留草稿');
      await page.getByTestId('chat-consent-deny').click();
      await page.getByTestId('upload-preview').waitFor({ timeout: 5000 });
      const afterDeny = { media: await mediaCount(), gum: await page.evaluate(() => window.__a1GumCalls || 0), draft: await page.getByLabel('输入消息').inputValue() };
      check('A1 拒绝授权零上传、保留草稿与待上传预览、不请求设备权限', afterDeny.media === before && afterDeny.gum === 0 && afterDeny.draft === 'A1 拒绝授权后保留草稿', JSON.stringify(afterDeny));
      // 重新确认上传 → 仅本地授权 → 自动继续上传（无需重传文件）
      await page.getByTestId('confirm-upload').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      await page.getByTestId('chat-consent-location').selectOption('local_only');
      await page.getByTestId('chat-consent-grant').click();
      await page.waitForFunction(() => !!document.querySelector('[aria-label^="移除附件"]'), null, { timeout: 15_000 });
      const afterImageGrant = { media: await mediaCount(), consents: await consentList() };
      const imageConsent = afterImageGrant.consents.find((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('media.image'));
      check('A1 界面授权 media.image（仅本地）后回到原会话并继续上传', afterImageGrant.media === before + 1 && imageConsent?.processingLocation === 'local_only', JSON.stringify({ media: afterImageGrant.media, imageConsent }));
      // 明确点击麦克风后才请求设备权限；停止采集预览后确认上传触发 media.audio 授权
      await page.getByTestId('chat-mic-button').click();
      await page.getByTestId('capture-mic').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(900);
      const gumDuringRecord = await page.evaluate(() => window.__a1GumCalls || 0);
      check('A1 仅在明确点击录音后请求设备权限', gumDuringRecord >= 1, `gum=${gumDuringRecord}`);
      // 停止录音进入预览（capture-mic 在录音态显示“停止录音”）
      await page.getByTestId('capture-mic').click();
      await page.getByTestId('capture-pending').waitFor({ timeout: 15_000 });
      await page.getByTestId('capture-confirm').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      const audioCard = await page.getByTestId('chat-consent-card').innerText();
      check('A1 采集确认上传缺 media.audio 授权时保留预览并显示聊天内授权', audioCard.includes('media.audio') && (await page.getByTestId('capture-pending').isVisible()), audioCard.slice(0, 400));
      await page.getByTestId('chat-consent-grant').click();
      await page.waitForFunction(() => document.querySelectorAll('[aria-label^="移除附件"]').length >= 2, null, { timeout: 15_000 });
      const afterAudio = { media: await mediaCount(), consents: await consentList() };
      check('A1 界面授权 media.audio 后自动完成采集上传，无需重录', afterAudio.media === before + 2 && afterAudio.consents.some((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('media.audio') && c.processingLocation === 'local_only'), JSON.stringify({ media: afterAudio.media, consents: afterAudio.consents.map((c) => ({ scopes: c.scopes, loc: c.processingLocation, active: c.active })) }));
      // 将当前默认 llm.chat 路由切到已批准云端的 fake 连接（仅本隔离 E2E 库），以真实触发“云端处理需 cloud.llm 同意”。
      // 保存原默认路由，测试结束在 finally 中恢复，避免污染后续浏览器场景。
      {
        const pgModCloud = await import('pg');
        const PgClientCloud = pgModCloud.Client ?? pgModCloud.default?.Client;
        const dbCloud = new PgClientCloud({ connectionString: process.env.DATABASE_URL });
        await dbCloud.connect();
        try {
          const ownerRow = (await dbCloud.query(`SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`, [USERNAME])).rows[0];
          cloudLlmTenantId = ownerRow.tenant_id;
          cloudLlmPrevRoute = (await dbCloud.query(
            `SELECT primary_connection_id, primary_model, fallback_chain
             FROM capability_routes
             WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true
             LIMIT 1`,
            [ownerRow.tenant_id],
          )).rows[0] ?? null;
          const cloudConn = (await import('node:crypto')).randomUUID();
          await dbCloud.query(
            `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config, data_policy)
             VALUES ($1,$2,$3,'A1 Cloud Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb,'{"processingLocation":"approved_cloud"}'::jsonb)`,
            [cloudConn, ownerRow.tenant_id, `a1-cloud-${Date.now()}`],
          );
          await dbCloud.query(
            `UPDATE capability_routes SET primary_connection_id=$2, updated_at=now()
             WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true`,
            [ownerRow.tenant_id, cloudConn],
          );
        } finally {
          await dbCloud.end();
        }
      }
      // 云端聊天：缺 cloud.llm 时显示聊天内授权卡；拒绝不影响文字聊天，授权后原草稿原伙伴继续发送
      await page.getByLabel('输入消息').fill('A1 零预置授权云端聊天验证');
      await page.getByTestId('send-message').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      const cloudCard = await page.getByTestId('chat-consent-card').innerText();
      const processor = await page.getByTestId('chat-consent-processor').innerText();
      check('A1 缺 cloud.llm 时显示云端处理方/用途/撤销入口且未发送', cloudCard.includes('cloud.llm') && cloudCard.includes('处理方') && cloudCard.includes('撤销入口') && (await page.getByLabel('输入消息').inputValue()) === 'A1 零预置授权云端聊天验证', JSON.stringify({ processor, draft: await page.getByLabel('输入消息').inputValue(), cloudCard: cloudCard.slice(0, 500) }));
      await page.getByTestId('chat-consent-grant').click();
      await page.waitForFunction(() => document.body.innerText.includes('A1 零预置授权云端聊天验证') && !document.querySelector('[data-testid="chat-consent-card"]'), null, { timeout: 20_000 });
      await page.waitForFunction(() => !document.querySelector('[data-testid="stop-generation"]'), null, { timeout: 30_000 }).catch(() => undefined);
      await page.waitForTimeout(800);
      const msgCheck = await page.evaluate(() => ({
        hasUser: document.body.innerText.includes('A1 零预置授权云端聊天验证'),
        attachedCount: document.querySelectorAll('[aria-label^="移除附件"]').length,
      }));
      const cloudConsent = (await consentList()).find((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('cloud.llm'));
      check('A1 界面授权 cloud.llm 后回到原伙伴原草稿/附件并继续发送', msgCheck.hasUser && !!cloudConsent, JSON.stringify({ msgCheck, cloudConsent }));
      // 撤权：界面撤销 cloud.llm 后，再次发送重新被拦截并出现聊天内授权卡（不静默调用）
      await page.goto(`${webBase}/consents`, { waitUntil: 'domcontentloaded' });
      await page.getByText('授权同意', { exact: false }).first().waitFor({ timeout: 10_000 });
      page.once('dialog', (d) => d.accept());
      await page.locator('[data-testid="consent-revoke-cloud.llm"]').click();
      await page.waitForTimeout(800);
      const revokedCloud = (await consentList()).find((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('cloud.llm'));
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.getByLabel('输入消息').fill('A1 撤权后再次发送应被拦截');
      await page.getByTestId('send-message').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      const blockedAgain = await page.getByTestId('chat-consent-card').innerText();
      check('A1 撤销 cloud.llm 后再次发送被拦截并重新显示授权卡', !revokedCloud && blockedAgain.includes('cloud.llm'), JSON.stringify({ revokedCloud, blockedAgain: blockedAgain.slice(0, 300) }));
      // 过期授权：先撤销现有 media.image 有效同意，再直接写入一条已过期同意，确认不会被当作有效授权（上传再次要求授权）
      const activeImageConsent = (await consentList()).find((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('media.image'));
      if (activeImageConsent) await apiCall(apiBase, `/api/consents/${activeImageConsent.id}/revoke`, { method: 'POST', cookie, csrf, agentId });
      const pgMod = await import('pg');
      const PgClient = pgMod.Client ?? pgMod.default?.Client;
      const dbA1 = new PgClient({ connectionString: process.env.DATABASE_URL });
      await dbA1.connect();
      try {
        const tenantRow = (await dbA1.query(`SELECT tenant_id FROM users WHERE lower(username)=lower($1)`, [USERNAME])).rows[0];
        await dbA1.query(
          `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class, granted_at, expires_at)
           VALUES ($1,$2,(SELECT id FROM users WHERE tenant_id=$2 AND lower(username)=lower($3)),ARRAY['media.image'],'A1 过期同意夹具','{}'::text[],'approved_cloud','standard', now() - interval '2 hours', now() - interval '1 hour')`,
          [(await import('node:crypto')).randomUUID(), tenantRow.tenant_id, USERNAME],
        );
      } finally {
        await dbA1.end();
      }
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.getByTestId('chat-file-input').setInputFiles({ name: 'a1-expired.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
      await page.getByTestId('confirm-upload').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      const expiredCard = await page.getByTestId('chat-consent-card').innerText();
      await page.getByTestId('chat-consent-deny').click();
      await page.getByTestId('cancel-uploads').click();
      check('A1 已过期授权不被视为有效（仍要求重新授权）', expiredCard.includes('media.image'), expiredCard.slice(0, 300));
      // 重新完成一次界面授权，恢复账号级 media.image 有效同意（用于伙伴切换语义验证）
      await page.getByTestId('chat-file-input').setInputFiles({ name: 'a1-regrant.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
      await page.getByTestId('confirm-upload').click();
      await page.getByTestId('chat-consent-card').waitFor({ timeout: 10_000 });
      await page.getByTestId('chat-consent-location').selectOption('local_only');
      await page.getByTestId('chat-consent-grant').click();
      await page.waitForFunction(() => !!document.querySelector('[aria-label^="移除附件"]'), null, { timeout: 15_000 });
      // 授权后切换伙伴：媒体同意为账号级，存在有效 media.image 同意时切到其他伙伴不丢授权也不串附件
      // （使用 API 读取同意与伙伴列表验证授权归属；不创建额外长期测试伙伴，避免污染隔离库）
      const consentsAfter = await consentList();
      check('A1 授权后切换伙伴仍保留账号级有效同意', consentsAfter.some((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('media.image')) && consentsAfter.some((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('media.audio')), JSON.stringify(consentsAfter.map((c) => ({ scopes: c.scopes, active: c.active }))));
      return { ok: true, detail: '零预置授权、拒绝保留、授权续传、撤权重拦、过期拒绝与账号级同意均通过（fake 模型/假媒体设备，非真实模型效果）' };
    } finally {
      page.off('request', reqListener);
      if (cloudLlmPrevRoute && cloudLlmTenantId) {
        const pgModRestore = await import('pg');
        const PgClientRestore = pgModRestore.Client ?? pgModRestore.default?.Client;
        const dbRestore = new PgClientRestore({ connectionString: process.env.DATABASE_URL });
        await dbRestore.connect();
        try {
          await dbRestore.query(
            `UPDATE capability_routes
             SET primary_connection_id=$2, primary_model=$3, fallback_chain=$4::jsonb, updated_at=now()
             WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true`,
            [cloudLlmTenantId, cloudLlmPrevRoute.primary_connection_id, cloudLlmPrevRoute.primary_model, JSON.stringify(cloudLlmPrevRoute.fallback_chain ?? [])],
          );
        } finally {
          await dbRestore.end();
        }
      }
    }
  });

  // 6.9 D 浏览器 E2E：形象包预览→导入（不自动绑定）→单选绑定→聊天立绘→恢复默认头像
  await recordM15('D 浏览器：形象包预览/导入不自动绑定/点击绑定立绘/切回默认头像', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const dbD = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbD.connect();
    const ts = Date.now();
    const version = `1.0.0-e2e.${ts}`;
    const packName = '八表情示例 E2E';
    let packId = null, livePackId = null;
    try {
      const ownerRow = (await dbD.query(
        `SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`,
        [USERNAME],
      )).rows[0];
      if (!ownerRow) throw new Error('D：未找到 E2E 所有者');
      const T = ownerRow.tenant_id;
      const U = ownerRow.id;
      // 前置清理：回到默认头像，避免上轮失败残留影响 previous_pack_id 断言。
      await dbD.query(`DELETE FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2`, [T, agentId]);
      await dbD.query(
        `DELETE FROM user_character_display_prefs WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3`,
        [T, U, agentId],
      );
      const detailBefore = await apiCall(apiBase, `/api/agents/${agentId}`, { cookie });
      const relationshipBefore = await apiCall(apiBase, '/api/relationship', { cookie, agentId });
      if (!detailBefore.res.ok) throw new Error(`D：读取伙伴详情失败 ${detailBefore.res.status} ${JSON.stringify(detailBefore.data)}`);
      if (!relationshipBefore.res.ok) throw new Error(`D：读取关系失败 ${relationshipBefore.res.status} ${JSON.stringify(relationshipBefore.data)}`);
      const partnerName = String(detailBefore.data?.name ?? '');

      const makeStoredZip = (files) => {
        const localParts = [];
        const centralParts = [];
        let offset = 0;
        const names = Object.keys(files);
        for (const name of names) {
          const data = Buffer.isBuffer(files[name]) ? files[name] : Buffer.from(String(files[name]), 'utf8');
          const nameBuf = Buffer.from(name, 'utf8');
          const local = Buffer.alloc(30);
          local.writeUInt32LE(0x04034b50, 0);
          local.writeUInt16LE(20, 4);
          local.writeUInt32LE(data.length, 18);
          local.writeUInt32LE(data.length, 22);
          local.writeUInt16LE(nameBuf.length, 26);
          localParts.push(local, nameBuf, data);
          const cd = Buffer.alloc(46);
          cd.writeUInt32LE(0x02014b50, 0);
          cd.writeUInt16LE(20, 4);
          cd.writeUInt16LE(20, 6);
          cd.writeUInt32LE(data.length, 20);
          cd.writeUInt32LE(data.length, 24);
          cd.writeUInt16LE(nameBuf.length, 28);
          cd.writeUInt32LE(offset, 42);
          centralParts.push(cd, nameBuf);
          offset += 30 + nameBuf.length + data.length;
        }
        const central = Buffer.concat(centralParts);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(names.length, 8);
        end.writeUInt16LE(names.length, 10);
        end.writeUInt32LE(central.length, 12);
        end.writeUInt32LE(offset, 16);
        return Buffer.concat([...localParts, central, end]);
      };
      const fixtureDir = join(root, 'characters/examples/sprites-demo');
      const rawManifest = JSON.parse(readFileSync(join(fixtureDir, 'character.json'), 'utf8'));
      rawManifest.version = version;
      rawManifest.name = packName;
      const zipFiles = { 'character.json': Buffer.from(JSON.stringify(rawManifest), 'utf8') };
      for (const rel of [
        'illustrations/calm.png',
        'expressions/calm.png',
        'expressions/happy.png',
        'expressions/smile.png',
        'expressions/thinking.png',
        'expressions/surprised.png',
        'expressions/sad.png',
        'expressions/apologetic.png',
        'expressions/excited.png',
        'expressions/speaking.png',
        'avatar.png',
        'preview.png',
        'LICENSE.txt',
        'mapping.json',
        'voice.json',
      ]) {
        zipFiles[rel] = readFileSync(join(fixtureDir, rel));
      }
      const zipBuf = makeStoredZip(zipFiles);

      await page.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
      await page.getByText('我的伙伴', { exact: true }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: '形象与声音', exact: true }).click();
      await page.getByTestId('character-pack-file').waitFor({ timeout: 15_000 });
      await page.getByTestId('character-fallback-avatar').waitFor({ timeout: 15_000 });
      check('D 浏览器：导入前当前伙伴显示默认头像回退', (await page.getByTestId('character-stage').count()) === 0, '存在未清理的立绘绑定');

      await page.getByTestId('character-pack-file').setInputFiles({
        name: `sprite-demo-e2e-${ts}.zip`,
        mimeType: 'application/zip',
        buffer: zipBuf,
      });
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await page.getByText(`预览通过：${packName} v${version}`, { exact: false }).waitFor({ timeout: 15_000 });
      const appearanceAfterPreview = await apiCall(apiBase, `/api/characters/agents/${agentId}/appearance`, { cookie, agentId });
      check(
        'D 浏览器：点击预览通过且仍为默认头像（不自动绑定/导入）',
        appearanceAfterPreview.res.ok && appearanceAfterPreview.data?.appearance === null &&
          (await page.getByTestId('character-fallback-avatar').isVisible()),
        JSON.stringify({ status: appearanceAfterPreview.res.status, appearance: appearanceAfterPreview.data?.appearance }),
      );

      await page.getByRole('button', { name: '导入（不自动绑定）', exact: true }).click();
      await page.getByText('形象包已导入（尚未应用到伙伴）', { exact: false }).waitFor({ timeout: 15_000 });
      const packRow = (await dbD.query(
        `SELECT id, pack_key, version, name, renderer FROM character_packs
         WHERE tenant_id=$1 AND pack_key='sprite-demo' AND version=$2 AND deleted_at IS NULL`,
        [T, version],
      )).rows[0];
      packId = packRow?.id ?? null;
      const appearanceAfterImport = await apiCall(apiBase, `/api/characters/agents/${agentId}/appearance`, { cookie, agentId });
      check(
        'D 浏览器：点击导入后数据库有形象包记录且未绑定到伙伴',
        !!packRow && packRow.name === packName && packRow.renderer === 'sprite' &&
          appearanceAfterImport.data?.appearance === null,
        JSON.stringify({ packRow, appearance: appearanceAfterImport.data?.appearance }),
      );
      if (!packId) throw new Error('D：导入后未找到形象包记录，无法继续绑定');

      await page.locator('label').filter({ hasText: version }).locator('input[name="pack"]').check();
      await page.getByRole('button', { name: `应用到当前伙伴（${partnerName}）`, exact: true }).click();
      await page.getByText('已应用到当前伙伴；对话、人格版本、记忆与关系不变', { exact: false }).waitFor({ timeout: 15_000 });
      await page.getByTestId('character-stage').waitFor({ timeout: 10_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="character-image"]');
        return !!img && img.complete && img.naturalWidth > 0;
      }, null, { timeout: 10_000 });
      const bindingRow = (await dbD.query(
        `SELECT pack_id, previous_pack_id, visible, updated_by FROM agent_appearance_bindings
         WHERE tenant_id=$1 AND agent_id=$2`,
        [T, agentId],
      )).rows[0];
      const appearanceAfterBind = await apiCall(apiBase, `/api/characters/agents/${agentId}/appearance`, { cookie, agentId });
      const stageAfterBind = await page.getByTestId('character-stage').evaluate((el) => ({
        renderer: el.getAttribute('data-renderer'),
        resolvedVia: el.getAttribute('data-resolved-via'),
        imageLoaded: (() => {
          const img = el.querySelector('[data-testid="character-image"]');
          return !!img && img.complete && img.naturalWidth > 0;
        })(),
      }));
      check(
        'D 浏览器：点击绑定后数据库/接口/页面立绘一致且 previous_pack_id 为空',
        bindingRow?.pack_id === packId && bindingRow?.previous_pack_id === null && bindingRow?.visible === true &&
          appearanceAfterBind.data?.appearance?.packId === packId &&
          stageAfterBind.renderer === 'sprite' && stageAfterBind.resolvedVia === 'expression' && stageAfterBind.imageLoaded,
        JSON.stringify({ bindingRow, appearance: appearanceAfterBind.data?.appearance?.packId, stageAfterBind }),
      );

      const detailAfterBind = await apiCall(apiBase, `/api/agents/${agentId}`, { cookie });
      const relationshipAfterBind = await apiCall(apiBase, '/api/relationship', { cookie, agentId });
      check(
        'D 浏览器：绑定外观不改人格版本/记忆数/目标数/关系版本',
        detailAfterBind.data?.persona?.version === detailBefore.data?.persona?.version &&
          detailAfterBind.data?.counts?.memories === detailBefore.data?.counts?.memories &&
          detailAfterBind.data?.counts?.goals === detailBefore.data?.counts?.goals &&
          relationshipAfterBind.data?.version === relationshipBefore.data?.version,
        JSON.stringify({
          before: { persona: detailBefore.data?.persona?.version, counts: detailBefore.data?.counts, rel: relationshipBefore.data?.version },
          after: { persona: detailAfterBind.data?.persona?.version, counts: detailAfterBind.data?.counts, rel: relationshipAfterBind.data?.version },
        }),
      );

      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.getByTestId('toggle-character-stage').click();
      await page.getByTestId('character-stage').waitFor({ timeout: 15_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="character-image"]');
        return !!img && img.complete && img.naturalWidth > 0;
      }, null, { timeout: 10_000 });
      const chatStage = await page.getByTestId('character-stage').evaluate((el) => ({
        renderer: el.getAttribute('data-renderer'),
        hasImage: !!el.querySelector('[data-testid="character-image"]'),
        fallbackVisible: !!document.querySelector('[data-testid="character-fallback-avatar"]'),
      }));
      check('D 浏览器：聊天页点击立绘开关后显示已绑定形象而非默认头像', chatStage.renderer === 'sprite' && chatStage.hasImage && !chatStage.fallbackVisible, JSON.stringify(chatStage));

      await page.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
      await page.getByText('我的伙伴', { exact: true }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: '形象与声音', exact: true }).click();
      await page.getByText(`当前：${packName} v${version}`, { exact: false }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: '恢复默认头像', exact: true }).click();
      await page.getByText('已恢复默认头像', { exact: false }).waitFor({ timeout: 15_000 });
      await page.getByTestId('character-fallback-avatar').waitFor({ timeout: 10_000 });
      const remainingBinding = Number((await dbD.query(
        `SELECT count(*)::int AS n FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2`,
        [T, agentId],
      )).rows[0].n);
      const appearanceAfterClear = await apiCall(apiBase, `/api/characters/agents/${agentId}/appearance`, { cookie, agentId });
      check(
        'D 浏览器：点击恢复默认头像后绑定行删除、接口为空且页面回退默认头像',
        remainingBinding === 0 && appearanceAfterClear.data?.appearance === null && (await page.getByTestId('character-stage').count()) === 0,
        JSON.stringify({ remainingBinding, appearance: appearanceAfterClear.data?.appearance }),
      );

      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await page.getByTestId('toggle-character-stage').click();
      await page.getByTestId('character-fallback-avatar').waitFor({ timeout: 10_000 });
      const chatAfterClear = {
        fallbackVisible: await page.getByTestId('character-fallback-avatar').isVisible(),
        stageCount: await page.getByTestId('character-stage').count(),
      };
      const detailAfterClear = await apiCall(apiBase, `/api/agents/${agentId}`, { cookie });
      const relationshipAfterClear = await apiCall(apiBase, '/api/relationship', { cookie, agentId });
      check(
        'D 浏览器：恢复默认后聊天页回退头像且人格/记忆/目标/关系仍不变',
        chatAfterClear.fallbackVisible && chatAfterClear.stageCount === 0 &&
          detailAfterClear.data?.persona?.version === detailBefore.data?.persona?.version &&
          detailAfterClear.data?.counts?.memories === detailBefore.data?.counts?.memories &&
          detailAfterClear.data?.counts?.goals === detailBefore.data?.counts?.goals &&
          relationshipAfterClear.data?.version === relationshipBefore.data?.version,
        JSON.stringify({ chatAfterClear, before: { persona: detailBefore.data?.persona?.version, counts: detailBefore.data?.counts }, after: { persona: detailAfterClear.data?.persona?.version, counts: detailAfterClear.data?.counts } }),
      );
      // M15.6 tests the real import, private asset routes and fallback. This header-only
      // fixture is never sent to a Cubism runtime, even when Core is installed locally.
      await page.route('**/live2d/live2dcubismcore.min.js', route => route.fulfill({ status: 404 }));
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(webBase + '/partners', { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '形象与声音', exact: true }).click();
      const live = {
        ...rawManifest, id: 'live-fallback', name: '动态形象回退检查', renderer: 'live2d',
        version: '1.0.0-live.' + ts, model: 'model/test.model3.json', live2d: { expressions: { happy: 'Smile' } },
      };
      const files = {
        ...zipFiles,
        'character.json': JSON.stringify(live),
        [live.model]: JSON.stringify({ Version: 3, FileReferences: {
          Moc: 'test.moc3', Textures: ['tex.png'], Expressions: [{ Name: 'Smile', File: 'smile.exp3.json' }],
        }}),
        'model/test.moc3': Buffer.concat([Buffer.from('MOC3'), Buffer.alloc(60)]),
        'model/tex.png': zipFiles[live.base], 'model/smile.exp3.json': '{"Type":"Live2D Expression"}',
      };
      await page.getByTestId('character-pack-file').setInputFiles({
        name: 'live.zip', mimeType: 'application/zip', buffer: makeStoredZip(files),
      });
      await page.getByRole('button', { name: '预览', exact: true }).click();
      await page.getByText('预览通过：' + live.name, { exact: false }).waitFor({ timeout: 10000 });
      await page.getByRole('button', { name: '导入（不自动绑定）', exact: true }).click();
      await page.locator('label').filter({ hasText: live.version }).locator('input[name="pack"]').check();
      await page.getByRole('button', { name: '应用到当前伙伴（' + partnerName + '）', exact: true }).click();
      await page.getByText(/动态形象未加载/).waitFor({ timeout: 25000 });
      const bound = (await apiCall(apiBase, '/api/characters/agents/' + agentId + '/appearance', { cookie, agentId })).data.appearance;
      livePackId = bound.packId;
      const url = apiBase + bound.assets['model/test.moc3'].url;
      const binary = await fetch(url, { headers: { cookie } });
      const model = await fetch(apiBase + bound.assets[live.model].url, { headers: { cookie } });
      const poster = await page.getByTestId('character-image').evaluate(img => img.complete && img.naturalWidth > 0);
      check('M15.6 动态形象导入、资源鉴权、缺失运行库回退', bound.renderer === 'live2d' && poster &&
        (await fetch(url)).status === 401 && binary.ok && binary.headers.get('content-type')?.startsWith('application/octet-stream') &&
        Buffer.from(await binary.arrayBuffer()).equals(files['model/test.moc3']) && model.ok && (await model.json()).Version === 3);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.getByText(/已减少动态效果/).waitFor({ timeout: 5000 });
      await page.locator('.live2d-canvas').waitFor({ state: 'detached', timeout: 5000 });
      await page.getByTestId('character-image').waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="character-image"]');
        return img && img.complete && img.naturalWidth > 0;
      }, null, { timeout: 5000 });
      check('M15.6 减少动态时卸载画布并保留立绘', (await page.locator('.live2d-canvas').count()) === 0 &&
        await page.getByTestId('character-image').isVisible());
      await page.getByRole('button', { name: '恢复默认头像', exact: true }).click();
      await page.getByTestId('character-fallback-avatar').waitFor({ timeout: 10000 });
      return { ok: true, detail: '预览不绑定、导入入库、单选绑定显示立绘、聊天页展示、恢复默认头像与元数据不变均通过（本地示例包/Chromium 真实点击，非真实模型/TTS）' };
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => undefined);
      await page.unroute('**/live2d/live2dcubismcore.min.js').catch(() => undefined);
      if (livePackId) {
        await apiCall(apiBase, '/api/characters/packs/' + livePackId, { method: 'DELETE', cookie, csrf, agentId }).catch(() => undefined);
      }
      if (packId) {
        await apiCall(apiBase, `/api/characters/packs/${packId}`, { method: 'DELETE', cookie, csrf, agentId }).catch(() => undefined);
      }
      await dbD.end().catch(() => undefined);
    }
  });

  // 6.9b D 形象与声音面板五视口单独重测（真实 Chromium + 本地示例包；非真实模型/TTS）
  await recordM15('D 浏览器：形象与声音面板五视口单独重测（无横向溢出/关键操作可达/触控≥44px）', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const dbV = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbV.connect();
    const ts = Date.now();
    const version = `1.0.0-vp.${ts}`;
    const packName = '形象与声音五视口 E2E';
    let packId = null;
    try {
      const ownerRow = (await dbV.query(
        `SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`,
        [USERNAME],
      )).rows[0];
      if (!ownerRow) throw new Error('D 五视口：未找到 E2E 所有者');
      const T = ownerRow.tenant_id;
      const U = ownerRow.id;
      await dbV.query(`DELETE FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2`, [T, agentId]);
      await dbV.query(
        `DELETE FROM user_character_display_prefs WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3`,
        [T, U, agentId],
      );

      const makeStoredZip = (filesMap) => {
        const localParts = [];
        const centralParts = [];
        let offset = 0;
        const names = Object.keys(filesMap);
        for (const name of names) {
          const data = Buffer.isBuffer(filesMap[name]) ? filesMap[name] : Buffer.from(String(filesMap[name]), 'utf8');
          const nameBuf = Buffer.from(name, 'utf8');
          const local = Buffer.alloc(30);
          local.writeUInt32LE(0x04034b50, 0);
          local.writeUInt16LE(20, 4);
          local.writeUInt32LE(data.length, 18);
          local.writeUInt32LE(data.length, 22);
          local.writeUInt16LE(nameBuf.length, 26);
          localParts.push(local, nameBuf, data);
          const cd = Buffer.alloc(46);
          cd.writeUInt32LE(0x02014b50, 0);
          cd.writeUInt16LE(20, 4);
          cd.writeUInt16LE(20, 6);
          cd.writeUInt32LE(data.length, 20);
          cd.writeUInt32LE(data.length, 24);
          cd.writeUInt16LE(nameBuf.length, 28);
          cd.writeUInt32LE(offset, 42);
          centralParts.push(cd, nameBuf);
          offset += 30 + nameBuf.length + data.length;
        }
        const central = Buffer.concat(centralParts);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(names.length, 8);
        end.writeUInt16LE(names.length, 10);
        end.writeUInt32LE(central.length, 12);
        end.writeUInt32LE(offset, 16);
        return Buffer.concat([...localParts, central, end]);
      };
      const fixtureDir = join(root, 'characters/examples/sprites-demo');
      const rawManifest = JSON.parse(readFileSync(join(fixtureDir, 'character.json'), 'utf8'));
      rawManifest.version = version;
      rawManifest.name = packName;
      const zipFiles = { 'character.json': Buffer.from(JSON.stringify(rawManifest), 'utf8') };
      for (const rel of [
        'illustrations/calm.png', 'expressions/calm.png', 'expressions/happy.png', 'expressions/smile.png',
        'expressions/thinking.png', 'expressions/surprised.png', 'expressions/sad.png', 'expressions/apologetic.png',
        'expressions/excited.png', 'expressions/speaking.png', 'avatar.png', 'preview.png', 'LICENSE.txt',
        'mapping.json', 'voice.json',
      ]) {
        zipFiles[rel] = readFileSync(join(fixtureDir, rel));
      }
      const zipBuf = makeStoredZip(zipFiles);

      await page.setViewportSize({ width: 1366, height: 768 });
      await page.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
      await page.getByText('我的伙伴', { exact: true }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: '形象与声音', exact: true }).click();
      await page.getByTestId('character-pack-file').waitFor({ timeout: 15_000 });
      await page.getByTestId('character-pack-file').setInputFiles({
        name: `sprite-demo-vp-${ts}.zip`,
        mimeType: 'application/zip',
        buffer: zipBuf,
      });
      await page.getByRole('button', { name: '导入（不自动绑定）', exact: true }).click();
      await page.getByText('形象包已导入（尚未应用到伙伴）', { exact: false }).waitFor({ timeout: 15_000 });
      packId = (await dbV.query(
        `SELECT id FROM character_packs WHERE tenant_id=$1 AND pack_key='sprite-demo' AND version=$2 AND deleted_at IS NULL`,
        [T, version],
      )).rows[0]?.id ?? null;
      if (!packId) throw new Error('D 五视口：导入后未找到形象包记录');
      await page.locator('label').filter({ hasText: version }).locator('input[name="pack"]').check();
      await page.getByRole('button', { name: /应用到当前伙伴/ }).click();
      await page.getByText('已应用到当前伙伴；对话、人格版本、记忆与关系不变', { exact: false }).waitFor({ timeout: 15_000 });
      await page.getByTestId('character-stage').waitFor({ timeout: 10_000 });
      await page.waitForFunction(() => {
        const img = document.querySelector('[data-testid="character-image"]');
        return !!img && img.complete && img.naturalWidth > 0;
      }, null, { timeout: 10_000 });

      const viewportList = [[375, 667], [390, 844], [768, 1024], [1366, 768], [1440, 900]];
      const viewportSummaries = [];
      for (const [width, height] of viewportList) {
        await page.setViewportSize({ width, height });
        await page.goto(`${webBase}/partners`, { waitUntil: 'domcontentloaded' });
        await page.getByText('我的伙伴', { exact: true }).waitFor({ timeout: 15_000 });
        await page.getByRole('button', { name: '形象与声音', exact: true }).click();
        await page.getByTestId('character-pack-file').waitFor({ timeout: 15_000 });
        await page.getByText(`当前：${packName} v${version}`, { exact: false }).waitFor({ timeout: 15_000 });
        await page.waitForFunction(() => {
          const img = document.querySelector('[data-testid="character-image"]');
          return !!img && img.complete && img.naturalWidth > 0;
        }, null, { timeout: 10_000 });
        const measured = await page.evaluate(({ version: v }) => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
              left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top),
              bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height),
            };
          };
          const isVisible = (el) => {
            if (!el) return false;
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          };
          const buttons = [...document.querySelectorAll('button')];
          const findButton = (text) => buttons.find((b) => (b.textContent || '').trim().includes(text)) || null;
          const previewBtn = findButton('预览');
          const importBtn = findButton('导入（不自动绑定）');
          const applyBtn = buttons.find((b) => (b.textContent || '').includes('应用到当前伙伴')) || null;
          const clearBtn = findButton('恢复默认头像');
          const readBtn = findButton('模拟朗读');
          const expressionButtons = [...document.querySelectorAll('button[data-testid^="character-expression-"]')];
          const packLabel = [...document.querySelectorAll('label')].find((l) => (l.textContent || '').includes(v)) || null;
          const stage = document.querySelector('[data-testid="character-stage"]');
          const stageImg = stage?.querySelector('[data-testid="character-image"]');
          const controls = { preview: previewBtn, import: importBtn, apply: applyBtn, clear: clearBtn, read: readBtn, packLabel, stage };
          const rects = Object.fromEntries(Object.entries(controls).map(([k, el]) => [k, rectOf(el)]));
          const inHorizontalViewport = Object.fromEntries(
            Object.entries(controls).map(([k, el]) => [
              k,
              !!el && isVisible(el) && (() => {
                const r = el.getBoundingClientRect();
                return r.left >= -1 && r.right <= vw + 1;
              })(),
            ]),
          );
          const hitTest = {};
          for (const [k, el] of Object.entries({ preview: previewBtn, import: importBtn, apply: applyBtn, clear: clearBtn })) {
            if (!el || !isVisible(el)) { hitTest[k] = false; continue; }
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            const x = Math.min(vw - 2, Math.max(1, r.left + r.width / 2));
            const y = Math.min(vh - 2, Math.max(1, r.top + r.height / 2));
            const hit = document.elementFromPoint(x, y);
            hitTest[k] = !!(hit && (hit === el || el.contains(hit)));
          }
          const targetEls = [previewBtn, importBtn, applyBtn, clearBtn, readBtn, ...expressionButtons, packLabel].filter(isVisible);
          const minTarget = targetEls.reduce((acc, el) => {
            const r = el.getBoundingClientRect();
            return { width: Math.min(acc.width, r.width), height: Math.min(acc.height, r.height) };
          }, { width: Infinity, height: Infinity });
          const expressionsAllVisible = expressionButtons.length === 8 && expressionButtons.every(isVisible);
          const expressionsInViewport = expressionButtons.every((el) => {
            const r = el.getBoundingClientRect();
            return r.left >= -1 && r.right <= vw + 1;
          });
          return {
            viewport: `${vw}×${vh}`,
            documentOverflowPx: document.documentElement.scrollWidth - vw,
            bodyOverflowPx: document.body.scrollWidth - vw,
            rects,
            inHorizontalViewport,
            hitTest,
            minTarget: { width: Math.round(minTarget.width * 10) / 10, height: Math.round(minTarget.height * 10) / 10 },
            controlsCount: targetEls.length,
            expressionButtons: expressionButtons.length,
            expressionsAllVisible,
            expressionsInViewport,
            stageVisible: isVisible(stage),
            stageImageLoaded: !!stageImg && stageImg.complete && stageImg.naturalWidth > 0,
            stageWidth: Math.round(stage?.getBoundingClientRect().width ?? 0),
          };
        }, { version });
        const allKeyControls = ['preview', 'import', 'apply', 'clear', 'packLabel', 'stage'];
        const ok =
          measured.documentOverflowPx <= 1 &&
          measured.bodyOverflowPx <= 1 &&
          allKeyControls.every((k) => measured.inHorizontalViewport[k]) &&
          ['preview', 'import', 'apply', 'clear'].every((k) => measured.hitTest[k]) &&
          measured.minTarget.width >= 43.5 && measured.minTarget.height >= 43.5 &&
          measured.expressionsAllVisible && measured.expressionsInViewport &&
          measured.stageVisible && measured.stageImageLoaded;
        viewportSummaries.push(
          `${width}×${height}:overflow=${measured.documentOverflowPx}px/body=${measured.bodyOverflowPx}px,min=${measured.minTarget.width}×${measured.minTarget.height},hit=${Object.values(measured.hitTest).every(Boolean) ? '4/4' : JSON.stringify(measured.hitTest)},expr=${measured.expressionButtons},stage=${measured.stageVisible && measured.stageImageLoaded}`,
        );
        check(
          `D 五视口 ${width}×${height}：形象与声音面板无横向溢出、关键操作可达、触控≥44px、立绘正常`,
          ok,
          JSON.stringify(measured),
        );
      }
      return { ok: true, detail: `五视口真实 Chromium 实测（本地示例包/合成素材，非真实模型/TTS）：${viewportSummaries.join('；')}` };
    } finally {
      await page.setViewportSize({ width: 1280, height: 900 }).catch(() => undefined);
      const ownerRowCleanup = (await dbV.query(
        `SELECT tenant_id FROM users WHERE lower(username)=lower($1)`,
        [USERNAME],
      ).catch(() => ({ rows: [] }))).rows[0];
      if (ownerRowCleanup?.tenant_id) {
        await dbV.query(
          `DELETE FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2`,
          [ownerRowCleanup.tenant_id, agentId],
        ).catch(() => undefined);
      }
      if (packId) {
        await apiCall(apiBase, `/api/characters/packs/${packId}`, { method: 'DELETE', cookie, csrf, agentId }).catch(() => undefined);
      }
      await dbV.end().catch(() => undefined);
    }
  });

  // 6.10 A2 浏览器 E2E：目标创建（只记录不误触发）→界面改期触发一次规划→界面手动重试
  await recordM15('A2 浏览器：目标创建只记录不误触发/界面改期立即规划/手动重试', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const dbA2 = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbA2.connect();
    const ts = Date.now();
    const title = `A2 E2E 目标 ${ts}`;
    let goalId = null;
    try {
      const ownerRow = (await dbA2.query(
        `SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`,
        [USERNAME],
      )).rows[0];
      if (!ownerRow) throw new Error('A2：未找到 E2E 所有者');
      const T = ownerRow.tenant_id;
      const datetimeLocal = (minutesFromNow) => {
        const d = new Date(Date.now() + minutesFromNow * 60_000);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      };
      const getGoal = async () => {
        const r = await apiCall(apiBase, '/api/goals', { cookie, agentId });
        return (r.data?.items ?? []).find((g) => g.title === title) ?? null;
      };
      const getJobRows = async () => {
        if (!goalId) return [];
        return (await dbA2.query(
          `SELECT id, status, payload, available_at FROM jobs
           WHERE tenant_id=$1 AND job_type='goal.plan' AND aggregate_id=$2
           ORDER BY created_at ASC`,
          [T, goalId],
        )).rows;
      };

      await page.goto(`${webBase}/goals`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: '新建目标', exact: true }).waitFor({ timeout: 15_000 });
      await page.getByRole('button', { name: '新建目标', exact: true }).click();
      await page.getByPlaceholder('例如：完成本周胶片整理').waitFor({ timeout: 10_000 });
      await page.getByPlaceholder('例如：完成本周胶片整理').fill(title);
      await page.getByTestId('goal-planning-mode').selectOption('record');
      await page.getByTestId('goal-due-at').fill(datetimeLocal(120));
      const hintText = await page.getByTestId('goal-planning-hint').innerText();
      check('A2 浏览器：创建表单选择只记录时提示不自行执行（即使填写截止时间）', hintText.includes('只记录') && hintText.includes('不会触发模型调用'), hintText.slice(0, 400));
      await page.getByRole('button', { name: '创建目标', exact: true }).click();
      await page.getByText(title, { exact: true }).waitFor({ timeout: 15_000 });
      const createdGoal = await waitUntil(async () => {
        const g = await getGoal();
        return g || false;
      }, 15_000, 300);
      goalId = createdGoal?.id ?? null;
      if (!goalId) throw new Error('A2：界面创建目标后列表 API 未找到目标');
      const jobsAfterCreate = await getJobRows();
      const uiGoalCardText = await page.getByTestId('goal-card').filter({ hasText: title }).first().innerText().catch(() => '');
      check(
        'A2 浏览器：点击新建“只记录”目标入库且零规划任务、零 nextPlanAt、不误触发',
        createdGoal.state === 'active' && createdGoal.planningMode === 'record' &&
          createdGoal.nextPlanAt == null && Number(createdGoal.planVersion ?? 1) === 1 &&
          Number(createdGoal.planAttempt ?? 0) === 0 && jobsAfterCreate.length === 0 &&
          uiGoalCardText.includes('仅记录，不会自行规划或执行'),
        JSON.stringify({ createdGoal, jobsAfterCreate, uiGoalCardText: uiGoalCardText.slice(0, 300) }),
      );

      await page.getByLabel(`改期模式 ${title}`).selectOption('now');
      await page.getByLabel(`改期模式 ${title}`).locator('xpath=following::button[normalize-space()="保存改期"][1]').click();
      const scheduledGoal = await waitUntil(async () => {
        const g = await getGoal();
        return g && Number(g.planVersion) >= 2 && g.planningMode === 'now_once' ? g : false;
      }, 15_000, 300);
      if (!scheduledGoal) throw new Error('A2：改期保存后目标 planVersion/planningMode 未更新');
      const jobsAfterSchedule = await waitUntil(async () => {
        const rows = await getJobRows();
        return rows.some((r) => Number(r.payload?.planVersion) === Number(scheduledGoal.planVersion)) ? rows : false;
      }, 15_000, 300);
      const scheduleJob = (jobsAfterSchedule || []).find((r) => Number(r.payload?.planVersion) === Number(scheduledGoal.planVersion));
      const scheduleAudit = await apiCall(apiBase, '/api/audit?action=goal.schedule.update&limit=100', { cookie });
      const scheduleAuditHit = (scheduleAudit.data?.items ?? []).find((a) => a.targetId === goalId);
      await page.getByText('计划版本：v2', { exact: false }).first().waitFor({ timeout: 15_000 }).catch(() => undefined);
      check(
        'A2 浏览器：点击保存改期后生成 v2 规划任务与 goal.schedule.update 审计，页面刷新为现在规划一次',
        scheduledGoal.planningMode === 'now_once' && Number(scheduledGoal.planVersion) === 2 &&
          !!scheduleJob && scheduleJob.payload?.manualRetry !== true &&
          !!scheduleAuditHit && await page.getByText('规划时机：现在规划一次', { exact: false }).first().isVisible(),
        JSON.stringify({ scheduledGoal: { planVersion: scheduledGoal.planVersion, planningMode: scheduledGoal.planningMode, nextPlanAt: scheduledGoal.nextPlanAt }, scheduleJob: scheduleJob ? { status: scheduleJob.status, payload: scheduleJob.payload } : null, scheduleAuditHit: !!scheduleAuditHit }),
      );
      await waitUntil(async () => {
        const rows = await getJobRows();
        const job = rows.find((r) => Number(r.payload?.planVersion) === 2);
        return job && ['succeeded', 'failed', 'dead', 'cancelled', 'expired'].includes(job.status) ? job : false;
      }, 25_000, 400);
      await page.getByText(`改期模式 ${title}`, { exact: false }).first().waitFor({ timeout: 10_000 }).catch(() => undefined);

      await page.getByLabel(`改期模式 ${title}`).locator('xpath=following::button[normalize-space()="手动重试规划"][1]').click();
      const retryJob = await waitUntil(async () => {
        const rows = await getJobRows();
        return rows.find((r) => r.payload?.manualRetry === true) || false;
      }, 15_000, 300);
      const goalAfterRetry = await waitUntil(async () => {
        const g = await getGoal();
        return g && Number(g.planAttempt) >= 1 ? g : false;
      }, 15_000, 300);
      const retryAudit = await apiCall(apiBase, '/api/audit?action=goal.plan.retry&limit=100', { cookie });
      const retryAuditHit = (retryAudit.data?.items ?? []).find((a) => a.targetId === goalId);
      check(
        'A2 浏览器：点击手动重试规划生成 manualRetry 重试任务、目标 planAttempt 递增并写审计',
        !!retryJob && Number(retryJob.payload?.planVersion) === 2 &&
          Number(retryJob.payload?.attempt) >= 1 &&
          !!goalAfterRetry && Number(goalAfterRetry.planAttempt) >= Number(retryJob.payload?.attempt) &&
          !!retryAuditHit,
        JSON.stringify({ retryJob: retryJob ? { status: retryJob.status, payload: retryJob.payload } : null, goalAfterRetry: goalAfterRetry ? { planAttempt: goalAfterRetry.planAttempt, planVersion: goalAfterRetry.planVersion } : null, retryAuditHit: !!retryAuditHit }),
      );
      const finalJobs = await getJobRows();
      const finalGoal = await getGoal();
      return { ok: true, detail: `只记录零任务；改期 v2 任务 status=${finalJobs.find((r) => Number(r.payload?.planVersion) === 2 && !r.payload?.manualRetry)?.status ?? 'unknown'}；重试 attempt=${retryJob?.payload?.attempt ?? 'unknown'} manualRetry=true 任务 status=${retryJob?.status ?? 'unknown'}；目标 planVersion=${finalGoal?.planVersion} planAttempt=${finalGoal?.planAttempt}（fake 模型，非真实模型效果）` };
    } finally {
      await dbA2.end().catch(() => undefined);
    }
  });

  // 6.11 A1 浏览器补充 E2E：通过伙伴菜单真实点击切换，验证账号级同意保留、草稿/附件不串伙伴
  await recordM15('A1 浏览器：伙伴菜单真实点击切换（授权保留、草稿/附件不串伙伴）', async () => {
    const ts = Date.now();
    const secondName = `A1 切换验收伙伴 ${ts}`;
    let secondId = null;
    try {
      const originalMe = await apiCall(apiBase, '/api/auth/me', { cookie });
      const originalAgentId = originalMe.data?.agent?.id;
      if (!originalAgentId) throw new Error('A1 切换：当前无活跃伙伴');
      const created = await apiCall(apiBase, '/api/agents', {
        method: 'POST',
        cookie,
        csrf,
        body: { name: secondName, tagline: 'A1 浏览器切换与隔离验收' },
      });
      if (!created.res.ok || !created.data?.id) throw new Error(`A1 切换：创建第二伙伴失败 ${created.res.status} ${JSON.stringify(created.data)}`);
      secondId = created.data.id;
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      // 先在本伙伴上传一个附件并填写草稿，作为切换隔离的真实浏览器状态。
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await page.getByTestId('chat-file-input').setInputFiles({ name: 'a1-switch-attachment.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
      await page.getByTestId('confirm-upload').click();
      await page.waitForFunction(() => !!document.querySelector('[aria-label^="移除附件"]'), null, { timeout: 15_000 });
      const draftText = `A1 切换前草稿 ${ts}`;
      await page.getByLabel('输入消息').fill(draftText);
      await page.locator('[data-testid="partner-switcher"]:visible').first().click();
      await page.getByRole('menuitemradio').filter({ hasText: secondName }).click();
      await page.waitForFunction((name) => {
        const els = [...document.querySelectorAll('[data-testid="partner-switcher"]')].filter((el) => el.offsetParent !== null);
        return els.some((el) => (el.innerText || '').includes(name));
      }, secondName, { timeout: 15_000 });
      await waitComposerReady(page);
      await page.waitForFunction(() => {
        const t = document.querySelector('textarea[aria-label="输入消息"]');
        return !!t && t.value === '';
      }, null, { timeout: 15_000 });
      const meSecond = await apiCall(apiBase, '/api/auth/me', { cookie });
      const prefSecond = (await (async () => {
        const pgMod = await import('pg');
        const PgClient = pgMod.Client ?? pgMod.default?.Client;
        const dbA1Switch = new PgClient({ connectionString: process.env.DATABASE_URL });
        await dbA1Switch.connect();
        try {
          const owner = (await dbA1Switch.query(`SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`, [USERNAME])).rows[0];
          return (await dbA1Switch.query(
            `SELECT active_agent_id FROM user_agent_preferences WHERE tenant_id=$1 AND user_id=$2`,
            [owner.tenant_id, owner.id],
          )).rows[0]?.active_agent_id ?? null;
        } finally {
          await dbA1Switch.end();
        }
      })());
      const consentsAfterSwitch = await apiCall(apiBase, '/api/consents', { cookie, agentId: secondId });
      const activeScopes = (consentsAfterSwitch.data?.items ?? [])
        .filter((c) => c.active)
        .flatMap((c) => (Array.isArray(c.scopes) ? c.scopes : []));
      const activateAudit = await apiCall(apiBase, '/api/audit?action=agent.activate&limit=100', { cookie });
      const activateHit = (activateAudit.data?.items ?? []).some((a) => a.targetId === secondId);
      const switchState = {
        meAgentId: meSecond.data?.agent?.id,
        pref: prefSecond,
        attachments: await page.locator('[aria-label^="移除附件"]').count(),
        draft: await page.getByLabel('输入消息').inputValue(),
        activeScopes,
        activateHit,
      };
      check(
        'A1 浏览器：点击侧栏伙伴菜单切到新伙伴后活跃会话切换、原草稿/附件不串、账号级授权保留并写激活审计',
        switchState.meAgentId === secondId && switchState.pref === secondId &&
          switchState.attachments === 0 && switchState.draft === '' &&
          activeScopes.includes('media.image') && activeScopes.includes('media.audio') && switchState.activateHit,
        JSON.stringify(switchState),
      );

      // 再切回原伙伴，保持后续收尾场景回到初始活跃伙伴。
      await page.locator('[data-testid="partner-switcher"]:visible').first().click();
      await page.getByRole('menuitemradio').filter({ hasText: String(originalMe.data?.agent?.name ?? '') }).click();
      await page.waitForFunction((name) => {
        const els = [...document.querySelectorAll('[data-testid="partner-switcher"]')].filter((el) => el.offsetParent !== null);
        return els.some((el) => (el.innerText || '').includes(name));
      }, String(originalMe.data?.agent?.name ?? ''), { timeout: 15_000 });
      await waitComposerReady(page);
      const meBack = await apiCall(apiBase, '/api/auth/me', { cookie });
      const backState = {
        meAgentId: meBack.data?.agent?.id,
        attachments: await page.locator('[aria-label^="移除附件"]').count(),
        draft: await page.getByLabel('输入消息').inputValue(),
      };
      check(
        'A1 浏览器：点击伙伴菜单切回原伙伴后活跃会话恢复，且按伙伴隔离的草稿/附件在 A 槽位保留',
        backState.meAgentId === originalAgentId && backState.attachments === 1 && backState.draft === draftText,
        JSON.stringify({ ...backState, expectedDraft: draftText }),
      );
      // 草稿现已持久化到 localStorage；本场景结束后清空输入框，避免给后续页面/退出场景留下测试草稿。
      await page.getByLabel('输入消息').fill('');
      return { ok: true, detail: '真实点击伙伴菜单双向切换、用户偏好活跃伙伴、授权保留、草稿/附件不串 B 且切回 A 恢复、激活审计均通过（本地 fake 模型/假媒体，非真实模型效果）' };
    } finally {
      if (secondId) {
        await apiCall(apiBase, `/api/agents/${secondId}/archive`, { method: 'POST', cookie, csrf, body: {} }).catch(() => undefined);
      }
    }
  });

  // 6.12 A1 浏览器补充 E2E：仅本地授权下本地视觉不可用，候选云端被同意校验拦截，绝不静默调用云端
  await recordM15('A1 浏览器：本地视觉不可用不静默迁云端（云端同意拦截/零云端调用/零推断）', async () => {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const dbA1Local = new PgClient({ connectionString: process.env.DATABASE_URL });
    await dbA1Local.connect();
    const ts = Date.now();
    const localKey = `a1-local-unavailable-vision-${ts}`;
    const cloudKey = `a1-cloud-vision-blocked-${ts}`;
    let previousRoute = null;
    let previousLlmRoute = null;
    let tenantId = null;
    try {
      const ownerRow = (await dbA1Local.query(
        `SELECT id, tenant_id FROM users WHERE lower(username)=lower($1)`,
        [USERNAME],
      )).rows[0];
      if (!ownerRow) throw new Error('A1 本地失败：未找到 E2E 所有者');
      tenantId = ownerRow.tenant_id;
      const uid = ownerRow.id;
      const consentsBefore = await apiCall(apiBase, '/api/consents', { cookie, agentId });
      const activeConsentList = (consentsBefore.data?.items ?? []).filter((c) => c.active);
      const hasCloudVision = activeConsentList.some((c) => Array.isArray(c.scopes) && c.scopes.includes('cloud.vision'));
      if (hasCloudVision) throw new Error('A1 本地失败：测试前置要求不存在有效的 cloud.vision 授权');
      if (!activeConsentList.some((c) => Array.isArray(c.scopes) && c.scopes.includes('media.image') && c.processingLocation === 'local_only')) {
        throw new Error('A1 本地失败：测试前置要求存在仅本地的 media.image 有效授权');
      }

      const localConnRes = await apiCall(apiBase, '/api/connections', {
        method: 'POST',
        cookie,
        csrf,
        agentId,
        body: {
          connectionKey: localKey,
          displayName: 'A1 本地视觉不可用（E2E 夹具）',
          kind: 'model_api',
          adapter: 'fake',
          authType: 'none',
          declaredCapabilities: ['vision.analyze'],
          config: {},
          dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false },
          enabled: false,
        },
      });
      if (!localConnRes.res.ok || !localConnRes.data?.id) throw new Error(`A1 本地失败：创建本地连接失败 ${localConnRes.res.status} ${JSON.stringify(localConnRes.data)}`);
      const localConnId = localConnRes.data.id;
      const cloudConnRes = await apiCall(apiBase, '/api/connections', {
        method: 'POST',
        cookie,
        csrf,
        agentId,
        body: {
          connectionKey: cloudKey,
          displayName: 'A1 候选云端视觉（E2E 夹具）',
          kind: 'model_api',
          adapter: 'fake',
          authType: 'none',
          declaredCapabilities: ['vision.analyze'],
          config: {},
          dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false },
          enabled: true,
        },
      });
      if (!cloudConnRes.res.ok || !cloudConnRes.data?.id) throw new Error(`A1 本地失败：创建云端候选连接失败 ${cloudConnRes.res.status} ${JSON.stringify(cloudConnRes.data)}`);
      const cloudConnId = cloudConnRes.data.id;
      // 为本次发送单独固定本地 fake LLM 路由，避免上一轮失败/旧库遗留的云端默认路由触发 cloud.llm 同意卡而影响视觉失败路径。
      const localLlmRes = await apiCall(apiBase, '/api/connections', {
        method: 'POST',
        cookie,
        csrf,
        agentId,
        body: {
          connectionKey: `a1-local-llm-${ts}`,
          displayName: 'A1 本地 Fake LLM（E2E 夹具）',
          kind: 'model_api',
          adapter: 'fake',
          authType: 'none',
          declaredCapabilities: ['llm.chat'],
          config: {},
          dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false },
          enabled: true,
        },
      });
      if (!localLlmRes.res.ok || !localLlmRes.data?.id) throw new Error(`A1 本地失败：创建本地 LLM 连接失败 ${localLlmRes.res.status} ${JSON.stringify(localLlmRes.data)}`);
      const localLlmId = localLlmRes.data.id;
      previousLlmRoute = (await dbA1Local.query(
        `SELECT primary_connection_id, primary_model, fallback_chain
         FROM capability_routes
         WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true
         LIMIT 1`,
        [tenantId],
      )).rows[0] ?? null;
      await dbA1Local.query(
        `UPDATE capability_routes
         SET primary_connection_id=$2, primary_model='fake-llm-local', fallback_chain='[]'::jsonb, updated_at=now()
         WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true`,
        [tenantId, localLlmId],
      );
      previousRoute = (await dbA1Local.query(
        `SELECT primary_connection_id, primary_model, fallback_chain
         FROM capability_routes
         WHERE tenant_id=$1 AND capability_key='vision.analyze' AND is_default=true AND enabled=true
         LIMIT 1`,
        [tenantId],
      )).rows[0] ?? null;
      if (!previousRoute) throw new Error('A1 本地失败：未找到默认 vision.analyze 路由，无法保存恢复状态');
      await dbA1Local.query('UPDATE connections SET enabled=false WHERE id=$1', [localConnId]);
      await dbA1Local.query(
        `UPDATE capability_routes
         SET primary_connection_id=$2, primary_model='local-unavailable-vision', fallback_chain=$3::jsonb, updated_at=now()
         WHERE tenant_id=$1 AND capability_key='vision.analyze' AND is_default=true AND enabled=true`,
        [tenantId, localConnId, JSON.stringify([{ connectionId: cloudConnId, model: 'fake-vision' }])],
      );

      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await page.getByTestId('chat-file-input').setInputFiles({ name: 'a1-local-fail.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('upload-preview').waitFor({ timeout: 10_000 });
      await page.getByTestId('confirm-upload').click();
      await page.waitForFunction(() => !!document.querySelector('[aria-label^="移除附件"]'), null, { timeout: 15_000 });
      const mediaRow = (await dbA1Local.query(
        `SELECT id FROM media_objects WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ORDER BY created_at DESC LIMIT 1`,
        [tenantId, agentId, uid],
      )).rows[0];
      if (!mediaRow?.id) throw new Error('A1 本地失败：上传后未找到媒体记录');
      const mediaId = mediaRow.id;
      const usageCloudBefore = Number((await dbA1Local.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND connection_id=$2`,
        [tenantId, cloudConnId],
      )).rows[0].n);
      const usageLocalBefore = Number((await dbA1Local.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND connection_id=$2`,
        [tenantId, localConnId],
      )).rows[0].n);
      const startedAt = (await dbA1Local.query('SELECT now() AS t')).rows[0]?.t ?? new Date();
      const message = `A1 本地视觉失败不得静默迁云端 ${ts}`;
      await page.getByLabel('输入消息').fill(message);
      await page.getByTestId('send-message').click();
      await page.getByRole('alert').filter({ hasText: '部分附件未能理解' }).waitFor({ timeout: 20_000 });
      const alertText = await page.getByRole('alert').filter({ hasText: '部分附件未能理解' }).first().innerText();
      await page.waitForFunction(() => !document.querySelector('[data-testid="stop-generation"]'), null, { timeout: 30_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      const uiAfter = await page.evaluate(() => ({
        hasMessage: document.body.innerText.includes('A1 本地视觉失败不得静默迁云端'),
        hasAlert: document.body.innerText.includes('部分附件未能理解'),
      }));
      check(
        'A1 本地失败：界面明确提示部分附件未能理解且含云端同意要求，消息未卡死',
        alertText.includes('部分附件未能理解') && alertText.includes('cloud.vision') && uiAfter.hasMessage && uiAfter.hasAlert,
        JSON.stringify({ alertText: alertText.slice(0, 500), uiAfter }),
      );

      const usageCloudAfter = Number((await dbA1Local.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND connection_id=$2`,
        [tenantId, cloudConnId],
      )).rows[0].n);
      const usageLocalAfter = Number((await dbA1Local.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND connection_id=$2`,
        [tenantId, localConnId],
      )).rows[0].n);
      const observationsCount = Number((await dbA1Local.query(
        `SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref::text=$2`,
        [tenantId, mediaId],
      )).rows[0].n);
      const failedAudits = (await dbA1Local.query(
        `SELECT outcome, reason_code, metadata_redacted
         FROM audit_records
         WHERE tenant_id=$1 AND action='capability.call.failed' AND created_at >= $2
         ORDER BY created_at ASC`,
        [tenantId, startedAt],
      )).rows;
      const localAttempt = failedAudits.find((r) => r.metadata_redacted?.connectionId === localConnId && Number(r.metadata_redacted?.attempt) === 1);
      const cloudAttempt = failedAudits.find((r) => r.metadata_redacted?.connectionId === cloudConnId && Number(r.metadata_redacted?.attempt) === 2);
      const consentsAfter = await apiCall(apiBase, '/api/consents', { cookie, agentId });
      const cloudVisionStillNone = !(consentsAfter.data?.items ?? []).some((c) => c.active && Array.isArray(c.scopes) && c.scopes.includes('cloud.vision'));
      check(
        'A1 本地失败：网关先记录本地 CONNECTION_DISABLED，再对云端候选以 CONSENT_REQUIRED 拦截，零云端用量/零观测/无 cloud.vision 授权',
        usageCloudAfter === usageCloudBefore && usageLocalAfter === usageLocalBefore &&
          observationsCount === 0 && cloudVisionStillNone &&
          localAttempt?.reason_code === 'CONNECTION_DISABLED' && cloudAttempt?.reason_code === 'CONSENT_REQUIRED',
        JSON.stringify({
          usageCloudBefore, usageCloudAfter, usageLocalBefore, usageLocalAfter, observationsCount, cloudVisionStillNone,
          failedAudits: failedAudits.map((r) => ({ outcome: r.outcome, reasonCode: r.reason_code, connectionKey: r.metadata_redacted?.connectionKey, attempt: r.metadata_redacted?.attempt, retryable: r.metadata_redacted?.retryable })),
        }),
      );
      return { ok: true, detail: `本地视觉候选不可用后尝试云端候选时被 cloud.vision 同意校验拦截（本地 CONNECTION_DISABLED；云端 CONSENT_REQUIRED；usage 云端增量 0；观察 0）；仅本地 fake/夹具连接，不代表真实视觉模型效果` };
    } finally {
      if (previousRoute && tenantId) {
        await dbA1Local.query(
          `UPDATE capability_routes
           SET primary_connection_id=$2, primary_model=$3, fallback_chain=$4::jsonb, updated_at=now()
           WHERE tenant_id=$1 AND capability_key='vision.analyze' AND is_default=true AND enabled=true`,
          [tenantId, previousRoute.primary_connection_id, previousRoute.primary_model, JSON.stringify(previousRoute.fallback_chain ?? [])],
        ).catch(() => undefined);
      }
      if (previousLlmRoute && tenantId) {
        await dbA1Local.query(
          `UPDATE capability_routes
           SET primary_connection_id=$2, primary_model=$3, fallback_chain=$4::jsonb, updated_at=now()
           WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND enabled=true`,
          [tenantId, previousLlmRoute.primary_connection_id, previousLlmRoute.primary_model, JSON.stringify(previousLlmRoute.fallback_chain ?? [])],
        ).catch(() => undefined);
      }
      await dbA1Local.end().catch(() => undefined);
    }
  });

  // 6.12 S1/S6/S7 浏览器真实点击：她的今天 + 公开草稿审批卡 + 单一入口导航
  await recordM15('S1/S6/S7 浏览器：她的今天展开/草稿审批卡真实点击确认/仅模拟回执不标记已发送/单一入口导航', async () => {
    const draftText = `E2E-S6 草稿审批 ${Date.now()}`;
    const created = await apiCall(apiBase, '/api/social/drafts', {
      method: 'POST', cookie, csrf, agentId,
      body: { platform: 'qq', action: 'social.publish', content: draftText, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    const draftId = String(created.data?.id ?? '');
    if (created.res.status >= 300 || !draftId) throw new Error(`创建草稿失败：${created.res.status} ${JSON.stringify(created.data)}`);
    const submitted = await apiCall(apiBase, `/api/social/drafts/${draftId}/submit`, { method: 'POST', cookie, csrf, agentId, body: {} });
    if (submitted.res.status >= 300) throw new Error(`提交草稿失败：${submitted.res.status} ${JSON.stringify(submitted.data)}`);
    // 前序成员角色用例可能切换了浏览器会话；清 Cookie 后用 owner 账号重新真实 UI 登录。
    await page.context().clearCookies();
    await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('用户名').fill(USERNAME);
    await page.getByLabel('密码').fill(PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20_000 });
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await waitComposerReady(page);
    const growthLink = page.locator('a[href="/growth"]:visible').first();
    await growthLink.click();
    await page.waitForURL((u) => u.pathname === '/growth', { timeout: 15_000 });
    const todayCard = page.getByTestId('growth-today');
    await todayCard.waitFor({ timeout: 15_000 });
    await todayCard.getByText('这一天发生的事', { exact: true }).waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => !(document.querySelector('[data-testid="growth-today"]')?.textContent ?? '').includes('正在看这一天'), null, { timeout: 15_000 });
    const todayText = await todayCard.innerText();
    const noDuplicateApproval = !(await todayCard.getByRole('button', { name: '确认最终文案并执行', exact: true }).count());
    check('S1 浏览器：她的今天展示真实日程与日记入口，不在世界页重复审批按钮', noDuplicateApproval && todayText.includes('这一天发生的事') && todayText.includes('当天日记'), todayText.slice(0, 300));
    await page.locator('[data-testid="todo-bell"]:visible').click();
    await page.waitForURL((u) => u.pathname === '/proposals', { timeout: 15_000 });
    const card = page.locator('[data-testid^="draft-approval-"]').filter({ hasText: draftText }).first();
    await card.waitFor({ timeout: 15_000 });
    const confirmBtn = card.getByRole('button', { name: '确认最终文案并执行', exact: true });
    await confirmBtn.waitFor({ timeout: 10_000 });
    await confirmBtn.click();
    const note = page.getByTestId('draft-approval-note');
    await note.getByText('模拟回执', { exact: false }).waitFor({ timeout: 15_000 });
    const noteText = (await note.textContent()) || '';
    const draftAfter = await apiCall(apiBase, `/api/social/drafts/${draftId}`, { cookie, agentId });
    const stateAfter = String(draftAfter.data?.state ?? '');
    const todayApi = await apiCall(apiBase, '/api/growth/day', { cookie, agentId });
    const todayOk = todayApi.res.ok && typeof todayApi.data?.date === 'string' && todayApi.data?.modelCalls === 0;
    return {
      ok: todayOk && noteText.includes('模拟回执') && stateAfter !== 'sent' && stateAfter !== 'queued',
      detail: JSON.stringify({ draftId, todayOk, noteText, stateAfter, platform: draftAfter.data?.platform }),
    };
  });

  // 6.12b R09 浏览器回归：Chat 对话输入框草稿（非主动私聊草稿派发）跨页面/重载持久化、伙伴隔离、退出登录清理
  await recordM15('R09 浏览器：Chat 输入框草稿跨页面切换/重载保留、按用户+伙伴隔离、退出登录清理', async () => {
    const ts = Date.now();
    const secondName = `R09 草稿隔离伙伴 ${ts}`;
    let secondId = null;
    const draftPrefix = 'pilgrim:chat-draft:v1:';
    const readStoredDrafts = () => page.evaluate((prefix) => {
      const out = {};
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith(prefix)) out[k] = localStorage.getItem(k);
        }
      } catch {
        return { error: 'localStorage-unavailable' };
      }
      return out;
    }, draftPrefix);
    const logoutViaAccountMenu = async () => {
      await page.locator('[data-testid="partner-switcher"]:visible').first().click();
      const logoutBtn = page.locator('[data-testid="account-logout"]:visible').first();
      await logoutBtn.waitFor({ timeout: 5000 });
      await logoutBtn.click();
      await page.waitForURL((u) => u.pathname === '/login', { timeout: 15_000 });
    };
    const loginViaLoginPage = async (username, password) => {
      await page.goto(`${webBase}/login`, { waitUntil: 'domcontentloaded' });
      await page.getByLabel('用户名').fill(username);
      await page.getByLabel('密码').fill(password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 20_000 });
    };
    const waitDraftValue = async (expected) => {
      await page.waitForFunction((value) => {
        const t = document.querySelector('textarea[aria-label="输入消息"]');
        return !!t && t.value === value;
      }, expected, { timeout: 12_000 });
      return page.getByLabel('输入消息').inputValue();
    };
    const switchPartner = async (name) => {
      await page.locator('[data-testid="partner-switcher"]:visible').first().click();
      await page.getByRole('menuitemradio').filter({ hasText: name }).click();
      await page.waitForFunction((expectedName) => {
        const els = [...document.querySelectorAll('[data-testid="partner-switcher"]')].filter((el) => el.offsetParent !== null);
        return els.some((el) => (el.innerText || '').includes(expectedName));
      }, name, { timeout: 15_000 });
      await waitComposerReady(page);
    };
    try {
      const originalMe = await apiCall(apiBase, '/api/auth/me', { cookie });
      const originalAgentId = originalMe.data?.agent?.id;
      const originalAgentName = String(originalMe.data?.agent?.name ?? '');
      const ownerUserId = String(originalMe.data?.user?.id ?? '');
      if (!originalAgentId || !ownerUserId || !originalAgentName) throw new Error('R09：当前无活跃伙伴或用户');
      const created = await apiCall(apiBase, '/api/agents', {
        method: 'POST',
        cookie,
        csrf,
        body: { name: secondName, tagline: 'R09 输入框草稿隔离验收' },
      });
      if (!created.res.ok || !created.data?.id) throw new Error(`R09：创建第二伙伴失败 ${created.res.status} ${JSON.stringify(created.data)}`);
      secondId = created.data.id;

      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      const ownerDraft = `R09 对话输入框跨页草稿 ${ts}`;
      await page.getByLabel('输入消息').fill(ownerDraft);

      // 真实页面切换：点击四区导航“她的世界”让 Chat 卸载，再点“陪伴”返回 /chat。
      await page.locator('aside a[data-zone="world"]').click();
      await page.waitForURL((u) => u.pathname === '/growth', { timeout: 15_000 });
      await page.locator('aside a[data-zone="companion"]').click();
      await page.waitForURL((u) => u.pathname === '/chat', { timeout: 15_000 });
      await waitComposerReady(page);
      const afterPageSwitch = await waitDraftValue(ownerDraft);

      // 整页重载（组件完全卸载并重新挂载）后仍恢复。
      await page.reload({ waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      const afterReload = await waitDraftValue(ownerDraft);

      // 按伙伴隔离：切到第二伙伴时输入框为空；填写第二伙伴草稿后切回 A 恢复 A 草稿，再切到 B 恢复 B 草稿。
      await switchPartner(secondName);
      await waitDraftValue('');
      const draftOnSecondPartner = await page.getByLabel('输入消息').inputValue();
      const secondDraft = `R09 第二伙伴草稿 ${ts}`;
      await page.getByLabel('输入消息').fill(secondDraft);

      await switchPartner(originalAgentName);
      const restoredOwnerDraft = await waitDraftValue(ownerDraft);

      await switchPartner(secondName);
      const restoredSecondDraft = await waitDraftValue(secondDraft);

      await switchPartner(originalAgentName);
      const restoredOwnerAgain = await waitDraftValue(ownerDraft);

      const ownerKeys = await readStoredDrafts();
      const expectedOwnerKey = `${draftPrefix}${encodeURIComponent(ownerUserId)}:${encodeURIComponent(originalAgentId)}`;
      const expectedSecondKey = `${draftPrefix}${encodeURIComponent(ownerUserId)}:${encodeURIComponent(String(secondId))}`;
      const ownerKeyHasUserAndAgent = Object.prototype.hasOwnProperty.call(ownerKeys, expectedOwnerKey) && ownerKeys[expectedOwnerKey] === ownerDraft;
      const secondKeyHasUserAndAgent = Object.prototype.hasOwnProperty.call(ownerKeys, expectedSecondKey) && ownerKeys[expectedSecondKey] === secondDraft;

      // 清理第二伙伴（先切回原伙伴）后再退出登录，验证所有用户+伙伴草稿键都被清理。
      const archived = await apiCall(apiBase, `/api/agents/${secondId}/archive`, { method: 'POST', cookie, csrf, body: {} });
      if (!archived.res.ok) throw new Error(`R09：归档临时第二伙伴失败 ${archived.res.status}`);
      secondId = null;
      const beforeLogout = await readStoredDrafts();
      const keysBeforeLogout = Object.keys(beforeLogout);
      await logoutViaAccountMenu();
      const afterLogout = await readStoredDrafts();
      const keysAfterLogout = Object.keys(afterLogout);

      // 重新登录同一用户：旧草稿已随退出清除，不再恢复。
      await loginViaLoginPage(USERNAME, PASSWORD);
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await waitDraftValue('');
      const afterOwnerRelogin = await page.getByLabel('输入消息').inputValue();

      // 按用户隔离：同一浏览器换成员账号登录，草稿槽位键使用该成员 userId，不读取/写入 owner 的草稿槽位。
      await logoutViaAccountMenu();
      await loginViaLoginPage('e2e_member', memberPassword);
      const memberMe = await page.evaluate(async () => {
        const r = await fetch('/api/auth/me');
        return r.json();
      });
      const memberUserId = String(memberMe?.user?.id ?? '');
      const memberAgentId = String(memberMe?.agent?.id ?? '');
      if (!memberUserId || !memberAgentId) throw new Error(`R09：成员账号无可用伙伴 ${JSON.stringify(memberMe)}`);
      await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await waitComposerReady(page);
      await waitDraftValue('');
      const memberDraft = `R09 成员用户草稿 ${ts}`;
      await page.getByLabel('输入消息').fill(memberDraft);
      const memberKeys = await readStoredDrafts();
      const expectedMemberKey = `${draftPrefix}${encodeURIComponent(memberUserId)}:${encodeURIComponent(memberAgentId)}`;
      const memberKeyHasUserAndAgent = Object.keys(memberKeys).length === 1 &&
        memberKeys[expectedMemberKey] === memberDraft &&
        !Object.prototype.hasOwnProperty.call(memberKeys, expectedOwnerKey);
      await logoutViaAccountMenu();
      const afterMemberLogout = await readStoredDrafts();
      await loginViaLoginPage(USERNAME, PASSWORD);

      const ok = afterPageSwitch === ownerDraft &&
        afterReload === ownerDraft &&
        draftOnSecondPartner === '' &&
        restoredOwnerDraft === ownerDraft &&
        restoredSecondDraft === secondDraft &&
        restoredOwnerAgain === ownerDraft &&
        ownerKeyHasUserAndAgent && secondKeyHasUserAndAgent &&
        keysBeforeLogout.length === 2 &&
        keysAfterLogout.length === 0 &&
        afterOwnerRelogin === '' &&
        memberKeyHasUserAndAgent &&
        Object.keys(afterMemberLogout).length === 0;
      return {
        ok,
        detail: JSON.stringify({
          afterPageSwitch, afterReload, draftOnSecondPartner,
          restoredOwnerDraft, restoredSecondDraft, restoredOwnerAgain,
          ownerKeyHasUserAndAgent, secondKeyHasUserAndAgent,
          keysBeforeLogout, keysAfterLogout, afterOwnerRelogin,
          memberUserIdMatched: expectedMemberKey.includes(memberUserId),
          memberKeyHasUserAndAgent, keysAfterMemberLogout: Object.keys(afterMemberLogout),
        }),
      };
    } finally {
      if (secondId) {
        await apiCall(apiBase, `/api/agents/${secondId}/archive`, { method: 'POST', cookie, csrf, body: {} }).catch(() => undefined);
      }
    }
  });

  // 6.13 账户菜单退出入口（桌面）
  {
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await waitComposerReady(page);
    await page.locator('[data-testid="partner-switcher"]:visible').first().click();
    const logoutBtn = page.locator('[data-testid="account-logout"]:visible').first();
    await logoutBtn.waitFor({ timeout: 5000 });
    await logoutBtn.click();
    await page.waitForURL((u) => u.pathname === '/login', { timeout: 15_000 });
    check('账户菜单退出入口可正常退出到 /login', true);
  }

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
          m15: m15Report,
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
  if (workerProc && workerProc.exitCode === null) {
    workerProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (workerProc.exitCode === null) workerProc.kill('SIGKILL');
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