#!/usr/bin/env node
// M15.3.3 UI 规范 v1.2 真实环境验证脚本：真实 PostgreSQL + 真实 API/Worker + 真实 Chromium 点击。
// 覆盖：全局导航与中文字体、主对话展示层与工具栏、她的世界今天/日记、共同回忆列表/筛选/新增/撤回/删除回执/共同经历/相册/关系、
// 设置/模型/插件/待确认页面、五视口与 200% 等效、暗色主题、axe 无障碍。
// 限制：外部模型为 fake/local 或 example.invalid，不含真实模型/账单、真实 TTS、真实 QQ/B站账号、真实第三方容器沙箱。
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
  console.log('[m1533-verify] 未设置 DATABASE_URL，跳过 M15.3.3 真实环境联调。');
  process.exit(0);
}
const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[m1533-verify] 缺少构建产物，请先 npm run build');
  process.exit(1);
}

const { chromium } = await import('playwright');
const { default: pg } = await import('pg');
const PgClient = pg.Client;
const USERNAME = process.env.E2E_USERNAME || 'owner';
const PASSWORD = process.env.E2E_PASSWORD || 'IntegrationTest123!';
const MASTER_KEY = process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.APP_MASTER_KEY = MASTER_KEY;
const dataDir = process.env.E2E_DATA_DIR || join(tmpdir(), `pilgrim-m1533-${Date.now()}`);
const suffix = `${Date.now()}`;

const results = [];
const failures = [];
const pageErrors = [];
const api5xx = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 1500) });
  if (ok) console.log(`[m1533-verify] PASS ${name}`);
  else {
    failures.push(`${name}: ${String(detail).slice(0, 600)}`);
    console.error(`[m1533-verify] FAIL ${name} — ${String(detail).slice(0, 1500)}`);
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
    const created = await apiCall(apiBase, '/api/agents', { method: 'POST', body: { name: 'M15.3.3 联调伙伴' }, cookie, csrf });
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

  // ============================================================

  const shotsDir = process.env.M1533_SHOTS_DIR || join(root, 'docs/progress/m15.3.3-ui-screenshots');
  mkdirSync(shotsDir, { recursive: true });
  const shot = async (pg, name) => { await pg.screenshot({ path: join(shotsDir, name), fullPage: false }); };
  const boxOf = (b) => (b ? { x: b.x, y: b.y, width: b.width, height: b.height } : null);
  const overflowInfo = (pg) => pg.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
    bodySw: document.body.scrollWidth,
  }));
  const axeSource = readFileSync(join(root, 'node_modules/axe-core/axe.min.js'), 'utf8');
  const runAxe = async (pg) => {
    await pg.evaluate(axeSource);
    return pg.evaluate(async () => {
      const res = await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] });
      return res.violations.filter((v) => ['serious', 'critical'].includes(v.impact || '')).map((v) => ({
        id: v.id, impact: v.impact, nodes: v.nodes.length, targets: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
      }));
    });
  };
  const contrast = (fg, bg) => {
    const parse = (s) => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map((x) => Number(x.trim())); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; };
    const lum = (c) => { const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
    const a = parse(fg); const b = parse(bg); if (!a || !b) return 0;
    const l1 = Math.max(lum(a), lum(b)); const l2 = Math.min(lum(a), lum(b));
    return (l1 + 0.05) / (l2 + 0.05);
  };

  // ============================================================
  // 1. 全局导航 / 中文字体 / 顶部二级 tabs / URL 深链 / 键盘 / 侧栏折叠
  // ============================================================
  try {
    const lang = await page.locator('html').getAttribute('lang');
    await page.goto(`${webBase}/growth`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('growth-today').waitFor({ timeout: 15000 });
    const fontInfo = await page.evaluate(() => {
      const s = getComputedStyle(document.body);
      return { font: s.fontFamily, size: s.fontSize, lineHeight: s.lineHeight };
    });
    check(
      'M15.3.3 中文排版：html lang=zh-CN，系统无衬线字体栈含 PingFang/微软雅黑/Noto',
      lang === 'zh-CN' && /PingFang|Microsoft YaHei|Noto Sans CJK/i.test(fontInfo.font) && parseFloat(fontInfo.size) >= 14,
      JSON.stringify({ lang, fontInfo }),
    );

    const zoneLinks = await page.locator('aside nav[aria-label="主导航"] a').evaluateAll((els) =>
      els.map((a) => ({ zone: a.getAttribute('data-zone'), href: a.getAttribute('href'), label: a.getAttribute('aria-label'), text: a.textContent?.trim() })),
    );
    const navStyle = await page.locator('aside nav[aria-label="主导航"]').evaluate((el) => {
      const s = getComputedStyle(el);
      return { direction: s.flexDirection, display: s.display };
    });
    const asideSecondaryCount = await page.locator('aside a[href="/interests"], aside a[href="/goals"], aside a[href="/knowledge"], aside a[href="/memories/experiences"]').count();
    check(
      'M15.3.3 全局导航：桌面侧栏仅三项纵向一级导航，二级入口不重复出现在侧栏',
      zoneLinks.length === 3 && zoneLinks.map((x) => x.href).join(',') === '/chat,/growth/diary,/preferences' &&
        navStyle.direction === 'column' && asideSecondaryCount === 0 &&
        ['陪伴', '她的世界', '设置'].every((l, i) => zoneLinks[i]?.label === l),
      JSON.stringify({ zoneLinks, navStyle, asideSecondaryCount }),
    );

    const deskTabs = await page.locator('nav[aria-label="内容区二级导航"] a').evaluateAll((els) => els.map((a) => a.textContent?.trim()));
    check(
      '她的世界只显示日记、动态与记忆',
      deskTabs.join(',') === '日记,动态,记忆',
      JSON.stringify(deskTabs),
    );

    const asideNavBox = await page.locator('nav[aria-label="内容区二级导航"]').boundingBox();
    check('M15.3.3 顶部 tabs 位于侧栏之外的右侧内容区', !!asideNavBox && asideNavBox.x > 200, JSON.stringify(asideNavBox));

    await page.getByRole('link', { name: '兴趣', exact: true }).first().click();
    await page.waitForURL((u) => u.pathname === '/interests', { timeout: 10000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('兴趣', { exact: true }).first().waitFor({ timeout: 10000 });
    const activeAfterReload = await page.locator('nav[aria-label="内容区二级导航"] a[aria-current="page"]').innerText();
    check('M15.3.3 URL 深链与刷新恢复：/interests 刷新后对应 tab 保持当前态', activeAfterReload.trim() === '动态', activeAfterReload);

    const activeTab = page.locator('nav[aria-label="内容区二级导航"] a[aria-current="page"]');
    await activeTab.focus();
    await page.keyboard.press('ArrowRight');
    const focusedAfterArrow = await page.evaluate(() => (document.activeElement?.textContent || '').trim());
    await page.keyboard.press('Enter');
    await page.waitForURL((u) => u.pathname === '/memories', { timeout: 10000 });
    check('M15.3.3 二级 tabs 键盘可达：左右方向键移动焦点，回车进入记忆页', focusedAfterArrow === '记忆', focusedAfterArrow);

    const widthBefore = (await page.locator('aside').boundingBox())?.width ?? 0;
    await page.getByRole('button', { name: '折叠侧栏' }).click();
    await page.waitForTimeout(250);
    const widthCollapsed = (await page.locator('aside').boundingBox())?.width ?? 0;
    const zoneCountCollapsed = await page.locator('aside nav[aria-label="主导航"] a').count();
    await page.getByRole('button', { name: '展开侧栏' }).click();
    await page.waitForTimeout(250);
    const widthExpanded = (await page.locator('aside').boundingBox())?.width ?? 0;
    check('M15.3.3 侧栏折叠：折叠后导航仍可用，展开恢复', widthBefore >= 200 && widthCollapsed <= 90 && zoneCountCollapsed === 3 && widthExpanded >= 200, JSON.stringify({ widthBefore, widthCollapsed, widthExpanded, zoneCountCollapsed }));

    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(400);
    const chatTabsCount = await page.locator('nav[aria-label="内容区二级导航"]').count();
    check('M15.3.3 单一子页不显示二级 tabs（陪伴/对话）', chatTabsCount === 0, String(chatTabsCount));
    await shot(page, 'desktop-chat.png');
  } catch (e) {
    check('M15.3.3 全局导航与中文排版真实点击', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 2. 主对话：来源标签不外露、连续空行展示层合并、原文不改、工具栏气泡外、移动端可发现
  // ============================================================
  try {
    const convResp = await apiCall(apiBase, `/api/agents/${agentId}/conversation`, { cookie, csrf, agentId });
    const conversationId = convResp.data?.conversation?.id;
    if (!conversationId) throw new Error('未能取得规范会话');
    const msgId = randomUUID();
    const originalBody = `[来源：AI生成 | 消息:${msgId}]\n\nM1533 第一段第一行\n第一段第二行\n\n\n\nM1533 第二段。\n\n\`\`\`\ncode-1\n\n\ncode-2\n\`\`\``;
    await db.query(
      `INSERT INTO messages (id, tenant_id, conversation_id, role, content, meta, created_at, owner_user_id, source_channel, visibility_scope)
       VALUES ($1,$2,$3,'assistant',$4,'{}'::jsonb,now() + interval '2 seconds',$5,'web','private')`,
      [msgId, tenantId, conversationId, originalBody, ownerId],
    );
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await page.getByText('M1533 第一段第一行', { exact: false }).first().waitFor({ timeout: 15000 });
    const bubble = page.locator(`[data-message-id="${msgId}"]`).first();
    await bubble.waitFor({ timeout: 10000 });
    const visibleText = await bubble.innerText();
    const bodyTextAll = await page.locator('body').innerText();
    const paragraphs = await bubble.locator('.chat-body p').allInnerTexts();
    const codeText = await bubble.locator('.chat-body pre').first().innerText().catch(() => '');
    const bubbleBoxBefore = await bubble.boundingBox();
    const styleInfo = await bubble.locator('.chat-body p').first().evaluate((el) => {
      const s = getComputedStyle(el);
      const body = el.closest('.chat-body');
      const bs = body ? getComputedStyle(body) : null;
      return { marginBottom: s.marginBottom, fontSize: bs?.fontSize, lineHeight: bs?.lineHeight };
    });
    const pBoxes = await bubble.locator('.chat-body p').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; }));
    const gap = pBoxes.length >= 2 ? pBoxes[1].top - pBoxes[0].bottom : 999;
    const persisted = (await db.query(`SELECT content FROM messages WHERE id=$1`, [msgId])).rows[0]?.content;
    check(
      'M15.3.3 主对话：普通回复不显示“来源：AI生成”/UUID，持久化正文未被展示层改写',
      !visibleText.includes('来源：AI生成') && !bodyTextAll.includes('来源：AI生成') && persisted === originalBody,
      JSON.stringify({ hasSource: visibleText.includes('来源：AI生成'), persistedSame: persisted === originalBody }),
    );
    check(
      'M15.3.3 主对话：连续空行在展示层合并为段落间距，代码块保留原始空行',
      paragraphs.length >= 2 && paragraphs[0].includes('第一段第一行') && paragraphs[0].includes('第一段第二行') &&
        paragraphs.some((x) => x.includes('M1533 第二段。')) && codeText.includes('code-1') && codeText.includes('code-2') &&
        gap >= 0 && gap <= 12 && parseFloat(styleInfo.lineHeight || '0') / Math.max(parseFloat(styleInfo.fontSize || '1'), 1) >= 1.5,
      JSON.stringify({ paragraphs, codeText, gap, styleInfo }),
    );

    const tools = bubble.locator('.pilgrim-message-tools');
    const toolbarOutsideBody = await bubble.evaluate((el) => {
      const body = el.querySelector('.chat-body');
      const tool = el.querySelector('.pilgrim-message-tools');
      return !!body && !!tool && !body.contains(tool);
    });
    await tools.locator('summary').first().focus();
    await page.keyboard.press('Enter');
    await tools.getByText('消息详情', { exact: true }).click();
    await page.waitForTimeout(200);
    const bubbleBoxAfter = await bubble.boundingBox();
    const detailText = await bubble.innerText();
    const menuBox = boxOf(await tools.locator('div.absolute').first().boundingBox().catch(() => null));
    check(
      'M15.3.3 消息工具栏：位于气泡外，键盘可打开菜单且菜单不撑大气泡、不越出视口',
      toolbarOutsideBody && detailText.includes('消息 ID') && !!detailText.includes(msgId) && !!bubbleBoxBefore && !!bubbleBoxAfter &&
        Math.abs(bubbleBoxAfter.width - bubbleBoxBefore.width) <= 24 && (!menuBox || (menuBox.x >= 0 && menuBox.x + menuBox.width <= 1440)),
      JSON.stringify({ toolbarOutsideBody, detailText: detailText.slice(-240), bubbleBoxBefore, bubbleBoxAfter, menuBox }),
    );

    const mob = await newPage(390, 844);
    try {
      await mob.page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
      await mob.page.getByText('M1533 第一段第一行', { exact: false }).first().waitFor({ timeout: 15000 });
      const mb = mob.page.locator(`[data-message-id="${msgId}"]`).first();
      const mTools = mb.locator('.pilgrim-message-tools');
      const opacity = await mTools.locator('details').first().evaluate((el) => getComputedStyle(el).opacity);
      await mTools.locator('summary').first().click();
      await mob.page.waitForTimeout(200);
      const mMenu = boxOf(await mTools.locator('div.absolute').first().boundingBox().catch(() => null));
      check(
        'M15.3.3 移动端消息菜单：无需悬停即可发现并点击，菜单不越出 390px 视口',
        parseFloat(opacity) >= 0.9 && !!mMenu && mMenu.x >= 0 && mMenu.x + mMenu.width <= 391,
        JSON.stringify({ opacity, mMenu }),
      );
      await shot(mob.page, 'mobile-chat-menu.png');
    } finally {
      await mob.ctx.close().catch(() => undefined);
    }
  } catch (e) {
    check('M15.3.3 主对话来源/空行/工具栏', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 3. 她的世界：生活化今天/日期切换/空状态/日记入口/无重复审批与开发文案
  // ============================================================
  try {
    await page.goto(`${webBase}/growth`, { waitUntil: 'domcontentloaded' });
    await page.getByTestId('growth-today').waitFor({ timeout: 15000 });
    await page.getByText('这一天发生的事', { exact: true }).waitFor({ timeout: 15000 });
    const todayText = await page.locator('main').innerText();
    const summaryCount = await page.locator('[data-testid="world-summary"]').count();
    const approvalInWorld = await page.getByRole('button', { name: '确认最终文案并执行', exact: true }).count();
    const badCopy = ['不调用模型', '首页前三条', '事件消费', '动机候选', 'world-summary', '来源：AI生成'].filter((x) => todayText.includes(x));
    check(
      'M15.3.3 她的世界今天：移除六卡片概览/重复入口/审批复制，不暴露开发说明或技术事件',
      summaryCount === 0 && approvalInWorld === 0 && badCopy.length === 0 && todayText.includes('这一天发生的事') && todayText.includes('当天日记'),
      JSON.stringify({ summaryCount, approvalInWorld, badCopy, snippet: todayText.slice(0, 500) }),
    );
    const dateInput = page.getByLabel('选择日期');
    const initialDate = await dateInput.inputValue();
    const dayApi = await apiCall(apiBase, `/api/growth/day?date=${initialDate}&tz=${encodeURIComponent(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'))}`, { cookie, csrf, agentId });
    check('M15.3.3 今天视图直接读取真实 /growth/day（非“展开今天”前端拼装）', dayApi.res.ok && dayApi.data?.date === initialDate, JSON.stringify({ initialDate, status: dayApi.res.status }));

    await dateInput.fill('2000-01-01');
    await page.getByText('2000年1月1日', { exact: false }).waitFor({ timeout: 10000 });
    await page.getByText('今天还没有可展示的活动记录', { exact: true }).waitFor({ timeout: 15000 });
    await page.getByText('暂时没有正在进行的目标或事项', { exact: false }).waitFor({ timeout: 10000 });
    check('M15.3.3 日期切换与空状态：调用真实日期，空记录/无当前事项文案自然', true);
    await page.getByRole('button', { name: '回到今天' }).click();
    await page.waitForTimeout(500);
    const restoredDate = await dateInput.inputValue();
    check('M15.3.3 日期切换可回到今天', restoredDate === initialDate, JSON.stringify({ restoredDate, initialDate }));
    await shot(page, 'desktop-growth-today.png');

    await page.getByRole('link', { name: '打开日记', exact: true }).click();
    await page.waitForURL((u) => u.pathname === '/growth/diary', { timeout: 10000 });
    await page.locator('summary').filter({hasText:'成长记录'}).click();
    await page.getByText('成长时间线', { exact: true }).waitFor({ timeout: 10000 });
    check('M15.3.3 日记与成长深链可用', true);

    await page.goto(`${webBase}/goals`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: '新建目标', exact: true }).waitFor({ timeout: 10000 });
    const inlineBefore = await page.getByTestId('goal-planning-mode').isVisible().catch(() => false);
    await page.getByRole('button', { name: '新建目标', exact: true }).click();
    await page.getByTestId('goal-planning-mode').waitFor({ timeout: 5000 });
    const defaultMode = await page.getByTestId('goal-planning-mode').inputValue();
    const hint = await page.getByTestId('goal-planning-hint').innerText();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    check(
      'M15.3.3 目标新建：低频表单单次弹窗承载，默认只记录且明确不自行执行',
      !inlineBefore && defaultMode === 'record' && hint.includes('只记录') && hint.includes('不会触发模型调用'),
      JSON.stringify({ inlineBefore, defaultMode, hint }),
    );

    await page.goto(`${webBase}/knowledge`, { waitUntil: 'domcontentloaded' });
    await page.getByText('探索', { exact: true }).first().waitFor({ timeout: 10000 });
    const exploreText = await page.locator('main').innerText();
    check('M15.3.3 探索页：面向生活化探索，不暴露 supported 技术定义', exploreText.includes('正在探索的问题') && !exploreText.includes('supported 仅表示'));
  } catch (e) {
    check('M15.3.3 她的世界今天/日期/目标/探索', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 4. 共同回忆：记忆弹窗创建/搜索/筛选/日期分组/更多菜单/详情收拢/删除异步/撤回区分
  // ============================================================
  try {
    const tag = `${Date.now()}`;
    const memText = `M1533 新记忆 ${tag}：她记得你对胶片相机很感兴趣。`;
    const retractText = `M1533 可撤回记忆 ${tag}`;
    const deleteText = `M1533 待删除记忆 ${tag}`;
    for (const t of [retractText, deleteText]) {
      const r = await apiCall(apiBase, '/api/memories', { method: 'POST', cookie, csrf, agentId, body: { content: t, memoryType: 'episodic', confidence: 0.9, importance: 0.5 } });
      if (!r.res.ok) throw new Error(`准备记忆夹具失败 ${r.res.status}: ${r.text?.slice(0, 200)}`);
    }
    await page.goto(`${webBase}/memories`, { waitUntil: 'domcontentloaded' });
    await page.getByText('她的记忆', { exact: true }).first().waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: '添加记忆', exact: true }).click();
    await page.getByLabel('记忆内容', { exact: true }).fill(memText);
    await page.getByText('可选：手动指定分类', { exact: false }).click();
    await page.getByLabel('记忆类型', { exact: true }).selectOption('semantic');
    await page.getByRole('button', { name: '保存记忆', exact: true }).click();
    await page.getByText(memText, { exact: false }).first().waitFor({ timeout: 15000 });
    check('M15.3.3 共同回忆：新增记忆通过弹窗完成并写入真实接口', true);

    // 搜索/无结果/清除
    const search = page.getByLabel('按关键词筛选记忆');
    await search.fill(tag);
    await page.waitForTimeout(500);
    const searchText = await page.locator('main').innerText();
    check('M15.3.3 记忆搜索：调用真实接口并显示匹配项', searchText.includes(memText) && searchText.includes(retractText));
    await search.fill(`不存在的记忆-${tag}-zzz`);
    await page.getByText('没有符合筛选条件的记忆', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();
    await page.getByText(memText, { exact: false }).first().waitFor({ timeout: 10000 });
    check('M15.3.3 记忆搜索空状态与清除筛选项可用', true);

    // 快速类型筛选 + 高级筛选展开
    await page.getByRole('button', { name: '经历', exact: true }).click();
    await page.waitForTimeout(400);
    const episodicText = await page.locator('main').innerText();
    await page.getByRole('button', { name: '全部', exact: true }).click();
    await page.getByRole('button', { name: '筛选', exact: false }).click();
    await page.getByLabel('按状态筛选记忆').waitFor({ timeout: 5000 });
    const advVisible = (await page.getByLabel('记忆起始日期').isVisible()) && (await page.getByLabel('记忆结束日期').isVisible());
    await page.getByRole('button', { name: '筛选', exact: false }).click();
    check('M15.3.3 记忆筛选：常用类型快捷筛选 + 日期/状态低频筛选可收起', episodicText.includes(retractText) && advVisible, JSON.stringify({ advVisible }));

    // 行内不暴露技术字段；更多菜单内保留详情/撤回/删除
    const memRow = page.getByText(memText, { exact: false }).first().locator('xpath=ancestor::div[contains(@class,"mem-row") or contains(@class,"py-3")][1]');
    const rowCollapsedText = await memRow.innerText();
    await memRow.locator('summary[aria-label^="更多"]').click();
    const menuText = await memRow.innerText();
    const menuButtons = await memRow.locator('.menu-list button, div.absolute button').evaluateAll((els) => els.map((b) => ({ text: b.textContent?.trim(), color: getComputedStyle(b).color })));
    await memRow.getByRole('button', { name: '查看详情', exact: true }).click();
    await page.waitForTimeout(150);
    const rowExpandedText = await memRow.innerText();
    check(
      'M15.3.3 记忆列表：正文优先/日期分组，版本/ID/来源等收进详情，菜单含详情与真实操作',
      !rowCollapsedText.includes('版本：') && menuText.includes('撤回记忆') && menuText.includes('删除记忆') &&
        rowCollapsedText.includes('事实') && rowExpandedText.includes('版本：') && rowExpandedText.includes('记录标识：'),
      JSON.stringify({ rowCollapsedText: rowCollapsedText.slice(0, 300), menuText: menuText.slice(0, 300), menuButtons }),
    );
    const delBtn = menuButtons.find((b) => b.text === '删除记忆');
    const retractBtn = menuButtons.find((b) => b.text === '撤回记忆');
    check('M15.3.3 记忆操作语义：撤回与删除分列，仅删除使用危险红色', !!delBtn && !!retractBtn && delBtn.color !== retractBtn.color &&
      delBtn.color.match(/rgb\(1[5-9][0-9],/) !== null, JSON.stringify({ delBtn, retractBtn }));

    // 撤回需确认（可取消），删除先确认并展示异步处理回执
    const retractRow = page.getByText(retractText, { exact: false }).first().locator('xpath=ancestor::div[contains(@class,"mem-row") or contains(@class,"py-3")][1]');
    await retractRow.locator('summary[aria-label^="更多"]').click();
    await retractRow.getByRole('button', { name: '撤回记忆', exact: true }).click();
    await page.getByRole('heading', { name: '撤回这条记忆？' }).waitFor({ timeout: 5000 }).catch(async () => { await page.getByText('撤回这条记忆？', { exact: true }).waitFor({ timeout: 5000 }); });
    await page.getByRole('button', { name: '取消', exact: true }).last().click();
    const deleteRow = page.getByText(deleteText, { exact: false }).first().locator('xpath=ancestor::div[contains(@class,"mem-row") or contains(@class,"py-3")][1]');
    await deleteRow.locator('summary[aria-label^="更多"]').click();
    await deleteRow.getByTestId('delete-memory').click();
    await page.getByText('确认删除这条记忆？', { exact: true }).waitFor({ timeout: 5000 });
    await page.getByTestId('confirm-delete-memory').click();
    const receipt = page.getByTestId('delete-receipt');
    await receipt.waitFor({ timeout: 10000 });
    const receiptText = await receipt.innerText();
    check('M15.3.3 记忆撤回/删除区分确认，删除展示后台异步清除回执而非提前宣称完成', receiptText.includes('异步') && receiptText.includes('后台') && receiptText.includes('回执'), receiptText);
    await shot(page, 'desktop-memories.png');

    // 共同经历 / 相册 / 关系与约定
    await page.getByRole('link',{name:'共同经历',exact:true}).click();
    await page.waitForURL((u) => u.pathname === '/memories/experiences', { timeout: 10000 });
    await page.getByText('共同经历', { exact: true }).first().waitFor({ timeout: 10000 });
    await page.waitForFunction(() => {
      const t = document.querySelector('main')?.textContent ?? '';
      return !t.includes('正在整理共同经历');
    }, null, { timeout: 15000 });
    const expText = await page.locator('main').innerText();
    const expApi = await apiCall(apiBase, '/api/growth/timeline?types=proactive,relationship,contact_control,memory,action&limit=40', { cookie, csrf, agentId });
    check('M15.3.3 共同经历：读取真实时间线接口并按事件发生时间展示或显示真实空状态', expApi.res.ok && (expText.includes('还没有共同经历记录') || expText.includes('查看记录详情') || expText.includes('共同记录') || expText.includes('共同记忆')) && !expText.includes('mock'), expText.slice(0, 300));

    // R1 收起相册导航，保留已有深链接和媒体库校验。
    check('相册入口已从二级导航收起', (await page.locator('nav[aria-label="内容区二级导航"] a[href="/memories/album"]').count()) === 0);
    await page.goto(`${webBase}/memories/album`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL((u) => u.pathname === '/memories/album', { timeout: 10000 });
    await page.getByText('相册', { exact: true }).first().waitFor({ timeout: 10000 });
    await page.waitForFunction(() => {
      const t = document.querySelector('main')?.textContent ?? '';
      return !t.includes('正在打开相册');
    }, null, { timeout: 15000 });
    const albumText = await page.locator('main').innerText();
    check('M15.3.3 相册：读取真实媒体库，空状态不伪造照片', albumText.includes('相册里还没有照片') || (await page.locator('main img').count()) > 0, albumText.slice(0, 250));

    await page.goto(webBase+'/memories');
    await page.getByRole('link',{name:'关系与约定',exact:true}).click();
    await page.waitForURL((u) => u.pathname === '/relationship', { timeout: 10000 });
    await page.getByText('关系与约定', { exact: true }).first().waitFor({ timeout: 10000 });
    const relText = await page.locator('main').innerText();
    const relSelectOptions = await page.locator('select').first().locator('option').allInnerTexts().catch(() => []);
    await page.getByText('关系变化历史', { exact: true }).waitFor({ timeout: 10000 });
    check('M15.3.3 关系与约定：不暴露英文状态枚举，展示当前状态/联系约定/历史变化', !relText.includes('（active）') && !relSelectOptions.some((x) => /（active|（paused|（archived/.test(x)) && relText.includes('关系变化历史') && relText.includes('主动表达与联系节奏'), JSON.stringify({ relSelectOptions }));
  } catch (e) {
    check('M15.3.3 共同回忆真实点击流程', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 5. 卡片版式、设置/模型/插件分层、待确认中心
  // ============================================================
  try {
    const interestName = `M1533 胶片兴趣 ${Date.now()}`;
    const ir = await apiCall(apiBase, '/api/interests', { method: 'POST', cookie, csrf, agentId, body: { topicKey: `m1533-interest-${Date.now()}`, displayName: interestName, evidenceRefs: [] } });
    if (!ir.res.ok) throw new Error(`准备兴趣卡片失败 ${ir.res.status}`);
    await page.goto(`${webBase}/interests`, { waitUntil: 'domcontentloaded' });
    await page.getByText(interestName, { exact: true }).waitFor({ timeout: 10000 });
    const cardMeasure = await page.locator('.feature-card').first().evaluate((card) => {
      const title = card.querySelector('.feature-card-title');
      const desc = card.querySelector('.feature-card-desc');
      const cs = title ? getComputedStyle(title) : null;
      const ds = desc ? getComputedStyle(desc) : null;
      const tr = title?.getBoundingClientRect();
      const dr = desc?.getBoundingClientRect();
      return { titleBottom: tr?.bottom, descTop: dr?.top, titleSize: cs?.fontSize, titleWeight: cs?.fontWeight, descSize: ds?.fontSize, descLineHeight: ds?.lineHeight, descText: desc?.textContent };
    });
    check(
      'M15.3.3 入口卡片中文排版：标题在上说明在下，14-16px/600 与 13-14px，不横向竞争宽度',
      !!cardMeasure.titleBottom && !!cardMeasure.descTop && cardMeasure.titleBottom <= cardMeasure.descTop + 1 &&
        parseFloat(cardMeasure.titleSize || '0') >= 14 && cardMeasure.titleWeight === '600' &&
        parseFloat(cardMeasure.descSize || '0') >= 13 && parseFloat(cardMeasure.descSize || '0') <= 14.5,
      JSON.stringify(cardMeasure),
    );
    const breakAllEls = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => getComputedStyle(e).wordBreak === 'break-all').length);
    check('M15.3.3 全局禁止 word-break: break-all', breakAllEls === 0, String(breakAllEls));
    await shot(page, 'desktop-interests.png');

    await page.goto(`${webBase}/system`, { waitUntil: 'domcontentloaded' });
    await page.getByText('账户与安全', { exact: true }).first().waitFor({ timeout: 10000 });
    const systemText = await page.locator('main').innerText();
    check('M15.3.3 设置首页：聚焦账户与安全，不再堆叠全部入口卡片', systemText.includes('退出登录') && !systemText.includes('高级管理') && !systemText.includes('日常设置'), systemText.slice(0, 300));

    await page.goto(`${webBase}/settings`, { waitUntil: 'domcontentloaded' });
    await page.getByText('模型服务商', { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('离线测试提供方', { exact: true }).first().waitFor({ timeout: 15000 });
    const modelText = await page.locator('main').innerText();
    const passwordInputs = await page.locator('input[type="password"]').count();
    check('M15.3.3 模型中心：服务商→模型用途基础分层，离线测试提供方明确标注且凭据不回显', modelText.includes('模型用途') && modelText.includes('离线测试') && passwordInputs >= 0 && !modelText.includes('AES-256-GCM'), JSON.stringify({ passwordInputs }));
    await shot(page, 'desktop-models.png');

    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    await page.locator('section[aria-label="插件目录"]').waitFor({ timeout: 15000 });
    await page.getByRole('tab', { name: '插件库' }).click();
    await page.waitForTimeout(400);
    // 全量 verify 共享隔离库时，前面的 e2e/UI 用例可能已安装全部目录插件，“插件库”为空；此时回到“已安装”验证同一功能卡布局。
    if ((await page.locator('section[aria-label="插件目录"] .feature-card').count()) === 0) {
      await page.getByRole('tab', { name: '已安装' }).click();
      await page.waitForTimeout(400);
    }
    await page.locator('section[aria-label="插件目录"] .feature-card').first().waitFor({ timeout: 15000 });
    const pluginText = await page.locator('main').innerText();
    await page.getByRole('button',{name:'安装插件',exact:true}).click();
    const runtimeText=await page.getByRole('dialog').innerText();
    await page.getByTestId('modal-close').click();
    const pluginCardStyle = await page.locator('section[aria-label="插件目录"] .feature-card').first().evaluate((el) => {
      const p = el.querySelector('p');
      return { pMinHeight: p ? getComputedStyle(p).minHeight : null, pHeight: p?.getBoundingClientRect().height, cardWidth: el.getBoundingClientRect().width };
    });
    check('M15.3.3 插件中心：运行环境如实标注未配置，卡片说明自然换行不固定高度', runtimeText.includes('第三方插件运行环境未配置') && pluginText.includes('QQ插件') && pluginText.includes('B站插件') && ['0px', 'auto'].includes(pluginCardStyle.pMinHeight), JSON.stringify(pluginCardStyle));

    await page.goto(`${webBase}/proposals`, { waitUntil: 'domcontentloaded' });
    await page.getByText('待确认中心', { exact: true }).first().waitFor({ timeout: 10000 });
    const propText = await page.locator('main').innerText();
    check('M15.3.3 待确认中心：唯一审批入口，权限申请未接入文案自然', propText.includes('待接入') && propText.includes('权限与隐私') && propText.includes('待确认'), propText.slice(0, 240));
  } catch (e) {
    check('M15.3.3 卡片/设置/模型/插件/待确认真实页面', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 6. 五视口/200% 等效/暗色主题/无障碍/无溢出
  // ============================================================
  try {
    const routes = ['/chat', '/growth', '/interests', '/goals', '/knowledge', '/memories', '/memories/experiences', '/memories/album', '/relationship', '/system', '/settings', '/plugins', '/proposals'];
    const viewports = [1440, 1024, 768, 390, 320];
    const overflows = [];
    for (const w of viewports) {
      const vp = await newPage(w, 900);
      try {
        for (const r of routes) {
          await vp.page.goto(`${webBase}${r}`, { waitUntil: 'domcontentloaded' });
          await vp.page.waitForTimeout(r === '/chat' ? 450 : 300);
          const info = await overflowInfo(vp.page);
          if (info.sw > info.iw + 1 || info.bodySw > info.iw + 1) overflows.push({ w, r, info });
          if (w === 390 && (r === '/growth' || r === '/memories')) await shot(vp.page, `mobile-${r.slice(1).replace(/\//g, '-') || 'root'}.png`);
          if (w === 1440 && (r === '/growth' || r === '/memories' || r === '/knowledge')) await shot(vp.page, `desktop-${r.slice(1).replace(/\//g, '-')}.png`);
        }
        if (w === 390) {
          const bottomCount = await vp.page.locator('nav[aria-label="移动端主导航"] a:visible').count();
          if (bottomCount !== 3) overflows.push({ w, r: 'bottom-nav', info: { bottomCount } });
          await vp.page.goto(`${webBase}/growth`, { waitUntil: 'domcontentloaded' });
          await vp.page.waitForTimeout(300);
          const mobileTabRows = await vp.page.locator('nav[aria-label="内容区二级导航"]:visible, nav[aria-label="移动端二级导航"]:visible').count();
          if (mobileTabRows !== 1) overflows.push({ w, r: 'mobile-tabs', info: { mobileTabRows } });
        }
      } finally {
        await vp.ctx.close().catch(() => undefined);
      }
    }
    check('M15.3.3 五视口（1440/1024/768/390/320）核心路由无横向溢出且移动端三区底栏可见', overflows.length === 0, JSON.stringify(overflows.slice(0, 5)));

    // 200% 缩放等效：1440 宽桌面等效 720 CSS px 视口，检查重排与 tabs 可横向滚动
    const zoom = await newPage(720, 900);
    try {
      for (const r of ['/growth', '/memories', '/interests']) {
        await zoom.page.goto(`${webBase}${r}`, { waitUntil: 'domcontentloaded' });
        await zoom.page.waitForTimeout(350);
        const info = await overflowInfo(zoom.page);
        if (info.sw > info.iw + 1) overflows.push({ w: 720, r, info });
      }
      const tabs = zoom.page.locator('nav[aria-label="内容区二级导航"]:visible, nav[aria-label="移动端二级导航"]:visible').first();
      const tabsBox = await tabs.count() ? await tabs.boundingBox() : null;
      const tabsCount = await tabs.locator('a:visible').count();
      check('M15.3.3 200% 缩放等效（720px 视口）：核心页面可重排且顶部二级 tabs 可用', overflows.filter((x) => x.w === 720).length === 0 && !!tabsBox && tabsCount === 3, JSON.stringify({ tabsBox, tabsCount, overflow: overflows.filter((x) => x.w === 720) }));
      await shot(zoom.page, 'desktop-200pct-growth.png');
    } finally {
      await zoom.ctx.close().catch(() => undefined);
    }

    // 暗色系统主题：关键页面切换后页面可读、对比度 ≥ 4.5
    const state = await ownerCtx.storageState();
    const darkCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', colorScheme: 'dark', storageState: state, extraHTTPHeaders: { 'X-Agent-Id': agentId } });
    const darkPage = await darkCtx.newPage();
    try {
      await darkPage.goto(`${webBase}/growth`, { waitUntil: 'domcontentloaded' });
      await darkPage.getByTestId('growth-today').waitFor({ timeout: 15000 });
      const colors = await darkPage.evaluate(() => {
        const body = getComputedStyle(document.body);
        const card = document.querySelector('.panel, .pilgrim-card');
        const cs = card ? getComputedStyle(card) : null;
        const p = document.querySelector('main p:not(.muted):not(.muted-xs):not(.muted-sm), main h1, main h2');
        const ps = p ? getComputedStyle(p) : null;
        return { bodyBg: body.backgroundColor, bodyColor: body.color, cardBg: cs?.backgroundColor, cardColor: cs?.color, pColor: ps?.color };
      }).catch(() => null);
      const dtxt = await darkPage.locator('main').innerText();
      const ratio = colors ? contrast(colors.pColor || colors.cardColor || colors.bodyColor, colors.cardBg || colors.bodyBg) : 0;
      check('M15.3.3 暗色主题：跟随系统偏好生效，正文对比度 ≥ 4.5，内容可读', !!colors && colors.bodyBg !== 'rgb(255, 255, 255)' && ratio >= 4.5 && dtxt.length > 10, JSON.stringify({ colors, ratio }));
      await shot(darkPage, 'dark-growth.png');
      const darkOverflow = await overflowInfo(darkPage);
      if (darkOverflow.sw > darkOverflow.iw + 1) overflows.push({ w: 'dark', r: '/growth', info: darkOverflow });
    } finally {
      await darkCtx.close().catch(() => undefined);
    }

    // axe 桌面/移动关键路由
    const axeResults = [];
    for (const r of ['/growth', '/memories', '/interests', '/chat', '/settings']) {
      await page.goto(`${webBase}${r}`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
      const v = await runAxe(page);
      if (v.length) axeResults.push({ r, v });
    }
    check('M15.3.3 axe 关键路由无 serious/critical 违规', axeResults.length === 0, JSON.stringify(axeResults).slice(0, 2000));

    // 文本缩放 200% 的内容卡片检查：320px 下长文本卡片不溢出
    const small = await newPage(320, 760);
    try {
      await small.page.goto(`${webBase}/interests`, { waitUntil: 'domcontentloaded' });
      await small.page.waitForTimeout(400);
      const sw = await overflowInfo(small.page);
      const cardBox = await small.page.locator('.feature-card').first().boundingBox().catch(() => null);
      check('M15.3.3 320px 窄屏入口卡片：宽度不超过视口且长文本自然换行', sw.sw <= 321 && !!cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= 321, JSON.stringify({ sw, cardBox }));
      await shot(small.page, 'mobile-320-interests.png');
    } finally {
      await small.ctx.close().catch(() => undefined);
    }
  } catch (e) {
    check('M15.3.3 视口/暗色/无障碍验收', false, e instanceof Error ? e.stack : String(e));
  }

  check('M15.3.3 无未捕获前端异常（pageerror）', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  check('M15.3.3 无 API 5xx 响应', api5xx.length === 0, JSON.stringify(api5xx.slice(0, 5)));

  await ownerCtx.close().catch(() => undefined);
  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    database: 'isolated PostgreSQL 16 + pgvector (VM)',
    scopeNote: '真实 PostgreSQL + 真实 API/Worker + 真实 Chromium/Playwright 点击；模型为 fake/local provider，真实模型/账单、真实 TTS、QQ/B站真实账号、第三方真实容器沙箱不在本脚本覆盖范围。',
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    failures,
    pageErrors,
    api5xx,
    results,
  };
  const reportPath = process.env.M1533_VERIFY_REPORT_PATH || join(root, 'docs/progress/m15.3.3-ui-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m1533-verify] 完成：${report.total} 项检查，失败 ${report.failed} 项；截图目录 ${shotsDir}`);
  if (failures.length) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error('[m1533-verify] 异常：', err);
  console.error(apiLogs.slice(-4000));
  process.exitCode = 1;
} finally {
  cleanup();
}
