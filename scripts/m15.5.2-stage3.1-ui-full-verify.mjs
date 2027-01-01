#!/usr/bin/env node
// M15.5.2 Stage 3.1：正式工程全部用户可见路由的真实截图 + 多视口/深浅色/状态审计。
// 隔离真实 PostgreSQL + API/Worker 进程 + 构建后的正式 Web + Chromium；不连接真实 QQ/B站/OpenAI/Mihomo。
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
if (!process.env.DATABASE_URL) { console.log('[m1552-stage3.1-ui] 未设置 DATABASE_URL，跳过'); process.exit(0); }
const webDist = join(root, 'apps/web/dist');
const apiEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(apiEntry) || !existsSync(workerEntry)) { console.error('缺少构建产物，请先 npm run build'); process.exit(1); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const { chromium } = await import('playwright');
const { default: pg } = await import('pg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shotDir = process.env.M1552_STAGE31_SCREENSHOT_DIR || join(root, 'docs/screenshots/m15.5.2-stage3.1');
mkdirSync(shotDir, { recursive: true });
const reportPath = process.env.M1552_STAGE31_UI_REPORT || join(root, 'docs/progress/m15.5.2-stage3.1-ui-full.json');
const ROUTES = [
  ['/preferences','preferences'], ['/plugins?section=mcp','tools'],
  ['/plugins?plugin=qq-onebot&tab=overview','qq'], ['/plugins?plugin=bilibili&tab=overview','bilibili'],
  ['/chat', 'chat'], ['/partners', 'partners'], ['/proposals', 'proposals'], ['/growth', 'growth'],
  ['/growth/moments', 'growth-moments'], ['/growth/diary', 'growth-diary'], ['/knowledge', 'knowledge'],
  ['/channels', 'channels'], ['/consents', 'consents'], ['/actions', 'actions'], ['/todos', 'todos'],
  ['/settings/network', 'settings-network'], ['/settings/media', 'settings-media'], ['/settings', 'settings'],
  ['/capabilities', 'capabilities'], ['/plugins', 'plugins'], ['/privacy', 'privacy'], ['/audit', 'audit'],
  ['/ops', 'ops'], ['/system', 'system'], ['/companion', 'companion'], ['/memories', 'memories'],
  ['/goals', 'goals'], ['/interests', 'interests'], ['/relationship', 'relationship'],
  ['/memories/experiences', 'memories-experiences'], ['/memories/album', 'memories-album'],
];
const VIEWPORTS = [
  { width: 1440, height: 900, light: true, dark: true, key: '1440' },
  { width: 390, height: 844, light: true, dark: true, key: '390' },
  { width: 1024, height: 768, light: true, dark: true, key: '1024' },
  { width: 768, height: 1024, light: true, dark: true, key: '768' },
  { width: 320, height: 720, light: true, dark: true, key: '320' },
];
const THEME_COMBINATIONS = VIEWPORTS.reduce((n, vp) => n + Number(vp.light) + Number(vp.dark), 0);
const checks = [], pageErrors = [], routeAudit = [];
const check = (id, name, ok, detail = '') => { checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 1800) }); console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 700)}`}`); };
const EXE = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || (existsSync('/usr/local/bin/chromium') ? '/usr/local/bin/chromium' : undefined);

function freePort() { return new Promise((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
async function waitHealth(base, ms = 45000) { const t = Date.now(); while (Date.now() - t < ms) { try { const r = await fetch(`${base}/healthz`); if (r.ok) return true; } catch { /* wait */ } await sleep(250); } return false; }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
function startStaticProxy(apiPort) {
  return new Promise((res, rej) => {
    const server = createServer((req, rsp) => {
      let pathname = '/'; try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { rsp.writeHead(400); rsp.end(); return; }
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/healthz') {
        const p = httpRequest({ hostname: '127.0.0.1', port: apiPort, method: req.method, path: req.url || '/', headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (pr) => { rsp.writeHead(pr.statusCode || 502, pr.headers); pr.pipe(rsp); });
        p.on('error', () => { if (!rsp.headersSent) rsp.writeHead(502); rsp.end(); }); req.on('aborted', () => p.destroy()); req.pipe(p); return;
      }
      let target; try { target = resolve(webDist, decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html'); } catch { rsp.writeHead(400); rsp.end(); return; }
      if (target !== webDist && !target.startsWith(webDist + sep)) { rsp.writeHead(403); rsp.end(); return; }
      let isFile = false; try { isFile = statSync(target).isFile(); } catch { /* ignore */ }
      if (!isFile) target = join(webDist, 'index.html');
      let body; try { body = readFileSync(target); } catch { rsp.writeHead(404); rsp.end(); return; }
      rsp.writeHead(200, { 'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream', 'content-length': String(body.length), 'cache-control': 'no-cache' });
      rsp.end(req.method === 'HEAD' ? undefined : body);
    });
    server.once('error', rej); server.listen(0, '127.0.0.1', () => res({ server, port: server.address().port }));
  });
}
function cookieFrom(res) { const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || '']; return raw.map((x) => String(x).split(';')[0]).find((x) => x.includes('=')) || ''; }
async function apiCall(base, path, opts = {}) {
  const headers = { ...(opts.headers || {}) }; if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie; if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  const res = await fetch(`${base}${path}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, status: res.status, data, text, cookie: cookieFrom(res) };
}

let apiProc = null, workerProc = null, staticServer = null, browser = null, db = null, logs = '';
const dataDir = join(tmpdir(), `m1552-stage31-ui-${Date.now()}`); mkdirSync(dataDir, { recursive: true });
const seedLog = [];
try {
  const apiPort = await freePort();
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR: dataDir, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '60' };
  apiProc = spawn(process.execPath, [apiEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc = spawn(process.execPath, [workerEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const p of [apiProc, workerProc]) { p.stdout.on('data', (d) => (logs += d)); p.stderr.on('data', (d) => (logs += d)); }
  const API = `http://127.0.0.1:${apiPort}`;
  if (!(await waitHealth(API))) throw new Error(`API 健康检查超时\n${logs.slice(-2000)}`);
  const proxy = await startStaticProxy(apiPort); staticServer = proxy.server; const WEB = `http://127.0.0.1:${proxy.port}`;

  const st = await apiCall(API, '/api/auth/status');
  const auth = st.data?.initialized ? await apiCall(API, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'IntegrationTest123!' } }) : await apiCall(API, '/api/auth/setup', { method: 'POST', body: { username: 'owner', password: 'IntegrationTest123!' } });
  if (!auth.res.ok) throw new Error(`认证失败 ${auth.status} ${auth.text}`);
  const cookie = auth.cookie, csrf = auth.data.csrfToken;
  let me = await apiCall(API, '/api/auth/me', { cookie });
  if (!me.data.agent) { await apiCall(API, '/api/agents', { method: 'POST', cookie, csrf, body: { name: '久远彼方' } }); me = await apiCall(API, '/api/auth/me', { cookie }); }
  const tenantId = me.data.tenantId, agentId = me.data.agent.id, userId = me.data.user.id;
  const api = (path, opts = {}) => apiCall(API, path, { cookie, csrf, ...opts });
  const seed = async (name, fn) => { try { const d = await fn(); seedLog.push({ name, ok: true }); return d; } catch (e) { seedLog.push({ name, ok: false, error: String(e).slice(0, 300) }); return null; } };

  await seed('second-partner', async () => { const r = await api('/api/agents', { method: 'POST', body: { name: '雾岛澪' } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('memory-1', async () => { const r = await api('/api/memories', { method: 'POST', body: { content: '我们约定每周五晚上一起整理这一周的胶片照片。', memoryType: 'preference', confidence: 0.9, importance: 0.7 } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('memory-2', async () => { const r = await api('/api/memories', { method: 'POST', body: { content: '她喜欢在雨后的傍晚散步，并会把沿途的光线记下来。', memoryType: 'episodic', confidence: 0.85, importance: 0.6 } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('goal-1', async () => { const r = await api('/api/goals', { method: 'POST', body: { title: '整理 2026 年春季胶片', description: '把冲扫后的照片按主题归档，并挑出九张做年度相册。', priority: 3, planningMode: 'record', timezone: 'Asia/Shanghai' } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('goal-2', async () => { const r = await api('/api/goals', { method: 'POST', body: { title: '准备周末的线下摄影分享', description: '整理三组作品与拍摄手记，用于和朋友交流。', priority: 2, planningMode: 'scheduled', timezone: 'Asia/Shanghai', firstPlanAt: new Date(Date.now() + 86400000).toISOString(), dueAt: new Date(Date.now() + 3 * 86400000).toISOString() } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('interest-1', async () => { const r = await api('/api/interests', { method: 'POST', body: { topicKey: 'film-photography', displayName: '胶片摄影', evidenceRefs: [] } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('growth-moment-1', async () => { const r = await api('/api/life/growth-moments', { method: 'POST', body: { title: '第一次一起完成摄影复盘', summary: '从真实对话记录归纳出的成长瞬间，保留来源证据与可见范围。', occurredAt: new Date().toISOString(), visibility: 'shared' } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  await seed('growth-moment-2', async () => { const r = await api('/api/life/growth-moments', { method: 'POST', body: { title: '学会在忙碌时保留一点空白', summary: '这周主动减少了信息摄入，把注意力放回眼前的照片与散步。', occurredAt: new Date(Date.now() - 86400000).toISOString(), visibility: 'private' } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });

  const ensureBuiltin = async (pluginId, instanceKey, displayName, config) => {
    let plugins = await api('/api/plugins');
    let installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
    if (!installation) { const install = await api('/api/plugins/install', { method: 'POST', body: { source: 'builtin', pluginId } }); if (!install.res.ok) throw new Error(`安装 ${pluginId} 失败 ${install.status} ${install.text.slice(0, 200)}`); plugins = await api('/api/plugins'); installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId); }
    let instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
    if (!instance) { const created = await api('/api/plugins/instances', { method: 'POST', body: { installationId: installation.id, instanceKey, displayName, config, clientRequestId: randomUUID() } }); if (!created.res.ok) throw new Error(`创建 ${pluginId} 实例失败 ${created.status} ${created.text.slice(0, 200)}`); plugins = await api('/api/plugins'); instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id); }
    return instance;
  };
  const qq = await seed('qq-instance', () => ensureBuiltin('qq-onebot', 'm1552-qq-main', 'QQ插件', { accountKey: 'main', selfId: '87654321' }));
  const bili = await seed('bili-instance', () => ensureBuiltin('bilibili', 'm1552-bili-main', 'B站插件', { accountKey: 'main', activityMode: 'manual', interestTerms: ['胶片摄影', '城市散步'] }));
  if (qq) {
    await seed('qq-friend', async () => { const r = await api(`/api/plugins/instances/${qq.id}/qq/friends/20001`, { method: 'PUT', body: { displayName: '小樱', receivePrivate: true, replyPrivate: true, initiatePrivate: true, expectedVersion: 0 } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
    await seed('qq-group', async () => { const r = await api(`/api/plugins/instances/${qq.id}/qq/groups/88012`, { method: 'PUT', body: { mode: 'natural', enabled: true, displayName: '摄影同好群', allowText: true, allowImage: true, allowAudio: false, proactiveMaxPerHour: 2, proactiveMaxPerDay: 6, proactiveCooldownSeconds: 120, dailyTokenBudget: 6000 } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  }
  if (bili) {
    await seed('bili-permission', async () => { const r = await api(`/api/plugins/instances/${bili.id}/permissions`, { method: 'PUT', body: { capabilityKey: 'bilibili.video.browse', subjectType: 'global', subjectRef: '*', mode: 'allow', config: { maxPerDay: 20 }, expectedVersion: 0 } }); if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`); return r.data; });
  }
  await seed('conversation-greeting', async () => {
    const conv = await api('/api/conversations', { method: 'POST', body: { title: '周五的胶片整理' } });
    if (!conv.res.ok) throw new Error(`${conv.status} ${conv.text.slice(0, 160)}`);
    const msg = await api(`/api/conversations/${conv.data.id}/messages`, { method: 'POST', body: { content: '今晚一起整理这周的胶片照片吧。', clientMessageId: randomUUID() } });
    if (!msg.res.ok) throw new Error(`${msg.status} ${msg.text.slice(0, 160)}`);
    return conv.data;
  });
  await seed('model-connection', async () => {
    const r = await api('/api/connections', { method: 'POST', body: { connectionKey: 'demo-cloud', displayName: '演示模型服务', kind: 'model_api', adapter: 'openai_compatible', baseUrl: 'https://api.example.com/v1', authType: 'bearer', secret: 'sk-demo-not-real', declaredCapabilities: ['llm.chat'], config: { chatModel: 'gpt-4o-mini' }, dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false }, enabled: true } });
    if (!r.res.ok) throw new Error(`${r.status} ${r.text.slice(0, 160)}`);
    const connId = r.data.id;
    const rr = await api('/api/capability-routes', { method: 'POST', body: { routeName: '日常对话', capabilityKey: 'llm.chat', primaryConnectionId: connId, primaryModel: 'gpt-4o-mini', fallbackChain: [], constraints: {}, isDefault: true, enabled: true } });
    if (!rr.res.ok) throw new Error(`route ${rr.status} ${rr.text.slice(0, 160)}`);
    return { connId };
  });

  db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  await seed('diary-and-publish-request', async () => {
    const diaryId = randomUUID();
    await db.query(`INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content,version,visibility) VALUES ($1,$2,$3,$4,'2026-12-25','Asia/Shanghai','今天完成了 M15.5.2 第三阶段正式集成，并检查了日记可见范围的原子版本校验。',1,'private')`, [diaryId, tenantId, agentId, userId]);
    const preq = await api(`/api/life/diary/${diaryId}/publish-request`, { method: 'POST', body: { expectedJournalVersion: 1, reason: '希望公开这一天的日记' } });
    if (!preq.res.ok) throw new Error(`${preq.status} ${preq.text.slice(0, 200)}`);
    return { diaryId };
  });

  // 成员账号（owner-only 拒绝态）与待确认/错误/加载态使用，不修改业务权限。
  let memberName = 'stage31_member'; const memberPassword = 'MemberTest123!';
  await seed('member-user', async () => {
    const { hashPassword } = await import('../apps/server/dist/lib/crypto.js');
    const existing = await db.query('SELECT id FROM users WHERE lower(username)=lower($1)', [memberName]);
    if (existing.rowCount) await db.query('UPDATE users SET password_hash=$1, role=$2, disabled_at=NULL WHERE id=$3', [hashPassword(memberPassword), 'member', existing.rows[0].id]);
    else await db.query('INSERT INTO users (id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,$5)', [randomUUID(), tenantId, memberName, hashPassword(memberPassword), 'member']);
  });

  browser = await chromium.launch({ headless: true, executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const login = async (page, username = 'owner', password = 'IntegrationTest123!') => {
    await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('用户名').fill(username);
    await page.getByLabel('密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/setup'), { timeout: 25000 });
  };
  const newAuthedContext = async (theme) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: theme === 'dark' ? 'dark' : 'light' });
    await ctx.addInitScript((t) => { try { window.localStorage.setItem('pilgrim:theme', t); } catch { /* ignore */ } }, theme);
    const pg = await ctx.newPage();
    pg.on('pageerror', (e) => pageErrors.push(String(e)));
    await login(pg);
    return { ctx, pg };
  };

  const shots = [];
  async function capture(pg, route, key, filename) {
    const errs = []; const onErr = (e) => errs.push(String(e)); pg.on('pageerror', onErr);
    await pg.goto(`${WEB}${route}`, { waitUntil: 'domcontentloaded' });
    // A fixed delay can capture an empty root during session hydration. Keep the
    // minimum settling time and require visible content before measuring.
    await Promise.all([
      sleep(650),
      pg.waitForFunction(() => !!(document.querySelector('main') || document.body)?.innerText.trim(), null, { timeout: 8000 }),
    ]);
    const info = await pg.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const text = (main.innerText || '').trim();
      const buttons = [...document.querySelectorAll('button')];
      const disabled = buttons.filter((b) => b.disabled).length;
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const bodyOverflow = document.body.scrollWidth - window.innerWidth;
      const badClasses = [...document.querySelectorAll('[class]')].filter((el) => /(?:^|\s)(?:bg-slate-|text-slate-|border-slate-|bg-white\b|shadow-(?:sm|md|lg|xl)\b)/.test(String(el.className || ''))).length;
      const hasError = /(?:页面出错|出错了|Something went wrong)/.test(text);
      return { pathname: location.pathname, length: text.length, text: text.slice(0, 140), buttons: buttons.length, disabled, docOverflow, bodyOverflow, badClasses, hasError };
    }).catch(() => ({ error: 'eval-failed' }));
    const rel = `${key}/${filename}.png`; const file = join(shotDir, rel);
    mkdirSync(dirname(file), { recursive: true });
    await pg.screenshot({ path: file, fullPage: true });
    shots.push(rel);
    pg.off('pageerror', onErr);
    const rec = { route, key, file: rel, ...info, pageErrors: errs };
    routeAudit.push(rec);
    return rec;
  }

  // 1) 全部正式路由 × 桌面/移动/典型宽度 × 深浅色
  await Promise.all(['light', 'dark'].map(async (theme) => {
    const { ctx, pg } = await newAuthedContext(theme);
    for (const vp of VIEWPORTS) {
      const want = theme === 'light' ? vp.light : vp.dark;
      if (!want) continue;
      await pg.setViewportSize({ width: vp.width, height: vp.height });
      for (const [route, slug] of ROUTES) {
        await capture(pg, route, `${theme}-${vp.key}`, slug);
      }
    }
    await ctx.close();
  }));
  const mainAudit = routeAudit.filter((r) => r.route !== '/login' && r.route !== '/setup');
  // F047：任何 seed 步骤失败一律硬失败，严禁静默吞错。
  const seedFailed = seedLog.filter((s) => !s.ok);
  check('UI31-SEED', '全部 UI 测试种子数据成功写入', seedFailed.length === 0, JSON.stringify(seedFailed));
  const overflowRoutes = mainAudit.filter((r) => (r.docOverflow ?? 0) > 1 || (r.bodyOverflow ?? 0) > 1);
  // F048：eval-failed 必须视为硬失败，不再漏判为通过。
  const errorRoutes = mainAudit.filter((r) => r.error === 'eval-failed' || r.hasError || !r.length || (r.pageErrors || []).length);
  const legacyClassRoutes = mainAudit.filter((r) => (r.badClasses ?? 0) > 0);
  const auditedKeys = new Set(mainAudit.map((r) => r.key));
  const expectedKeys = VIEWPORTS.flatMap((vp) => [
    ...(vp.light ? [`light-${vp.key}`] : []),
    ...(vp.dark ? [`dark-${vp.key}`] : []),
  ]);
  const missingThemeViews = expectedKeys.filter((key) => !auditedKeys.has(key));
  check('UI31-ROUTES', `全部正式路由完成 ${mainAudit.length} 次多视口/主题截图（${ROUTES.length} 路由 × ${THEME_COMBINATIONS} 组合，含 1024/768/320 深色）`, mainAudit.length === ROUTES.length * THEME_COMBINATIONS && missingThemeViews.length === 0, `actual=${mainAudit.length} missing=${missingThemeViews.join(',')}`);
  const darkSmallRoutes = mainAudit.filter((r) => ['dark-1024', 'dark-768', 'dark-320'].includes(r.key));
  const darkSmallErrors = darkSmallRoutes.filter((r) => (r.docOverflow ?? 0) > 1 || (r.bodyOverflow ?? 0) > 1 || r.hasError || r.length === 0 || (r.pageErrors || []).length);
  check('UI31-DARK-SMALL', `1024/768/320px 深色正式路由完成 ${darkSmallRoutes.length} 次截图且无溢出/异常（期望 ${ROUTES.length * 3}）`, darkSmallRoutes.length === ROUTES.length * 3 && darkSmallErrors.length === 0, JSON.stringify(darkSmallErrors.slice(0, 10).map((r) => ({ route: r.route, key: r.key, doc: r.docOverflow, body: r.bodyOverflow }))));
  check('UI31-OVERFLOW', '所有正式路由/视口/主题无横向溢出', overflowRoutes.length === 0, JSON.stringify(overflowRoutes.slice(0, 12).map((r) => ({ route: r.route, key: r.key, doc: r.docOverflow, body: r.bodyOverflow }))));
  check('UI31-ERRORS', '所有正式路由无页面异常/白屏/错误边界', errorRoutes.length === 0, JSON.stringify(errorRoutes.slice(0, 10).map((r) => ({ route: r.route, key: r.key, length: r.length, err: r.text, pe: r.pageErrors }))));
  check('UI31-LEGACY-VISUAL', '所有正式路由无旧 Tailwind 视觉类残留（背景/文字/边框/阴影）', legacyClassRoutes.length === 0, JSON.stringify(legacyClassRoutes.slice(0, 8).map((r) => ({ route: r.route, key: r.key, bad: r.badClasses }))));

  // 2) 未登录认证路由（login/setup）浅色/深色、桌面/移动（F050：显式断言路由与页面标记，不放过静默跳转或 eval-failed）
  const authChecks = [];
  for (const theme of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', colorScheme: theme === 'dark' ? 'dark' : 'light' });
    await ctx.addInitScript((t) => { try { window.localStorage.setItem('pilgrim:theme', t); } catch { /* ignore */ } }, theme);
    const pg = await ctx.newPage(); pg.on('pageerror', (e) => pageErrors.push(String(e)));
    for (const [route, slug] of [['/login', 'login'], ['/setup', 'setup']]) {
      for (const vp of VIEWPORTS) {
        await pg.setViewportSize({ width: vp.width, height: vp.height });
        const r = await capture(pg, route, `${theme}-${vp.key}`, `auth-${slug}`);
        authChecks.push(r);
        if ((r.docOverflow ?? 0) > 1 || r.error === 'eval-failed') {
          check(`UI31-AUTH-OVERFLOW-${theme}-${vp.key}-${slug}`, `认证页 ${route} ${theme} ${vp.key} 无横向溢出与评估异常`, false, JSON.stringify(r));
        }
      }
    }
    await ctx.close();
  }
  const authFailures = authChecks.filter((r) => r.error === 'eval-failed' || !r.length || (r.route === '/login' && r.pathname !== '/login'));
  check('UI31-AUTH-ROUTES', '未登录认证页（/login 与已初始化态 /setup 重定向）渲染完整且无评估失败', authFailures.length === 0, JSON.stringify(authFailures.slice(0, 6)));

  // 3) 状态审计：真实数据/空状态/加载/错误/禁用/权限不足
  const states = {};
  {
    const { ctx, pg } = await newAuthedContext('light');
    await pg.setViewportSize({ width: 1440, height: 900 });
    // 空状态：分享/相册与媒体库未造数据
    await pg.goto(`${WEB}/memories/album`, { waitUntil: 'domcontentloaded' }); await sleep(550);
    states.emptyAlbum = { checked: true, path: await pg.evaluate(() => location.pathname), shot: await capture(pg, '/memories/album', 'state-empty', 'album') };
    await pg.goto(`${WEB}/settings/media`, { waitUntil: 'domcontentloaded' }); await sleep(550);
    states.emptyMedia = await pg.evaluate(() => ({ text: (document.querySelector('main')?.innerText || '').slice(0, 300), buttons: document.querySelectorAll('main button').length }));
    // QQ/B站插件卡片普通用户描述与真实几何对齐校验（F001/F049：同行卡片等高、按钮贴底对齐、状态徽章不折行）
    await pg.goto(`${WEB}/plugins`, { waitUntil: 'domcontentloaded' }); await sleep(900);
    await pg.locator('main .item-card').filter({ hasText: 'B站插件' }).first().waitFor({ state: 'visible', timeout: 10000 });
    states.pluginCopy = await pg.evaluate(() => {
      const cards = [...document.querySelectorAll('main [data-testid="plugin-store-card"]')];
      const fallbackCards = cards.length ? cards : [...document.querySelectorAll('main .item-card')];
      const cardText = (name) => fallbackCards.find((el) => (el.innerText || '').includes(name))?.innerText || '';
      const qq = cardText('QQ插件');
      const bili = cardText('B站插件');
      // 几何检查：按行（rect.top 差 <= 4px）分组检查卡片高度差、按钮底部差与徽章单行高度
      const rows = new Map();
      let wrappedBadgeCount = 0;
      for (const el of cards) {
        const rect = el.getBoundingClientRect();
        const rowKey = Math.round(rect.top / 10) * 10;
        const btn = el.querySelector('[data-testid="plugin-card-actions"]');
        const badge = el.querySelector('[data-testid="plugin-card-status"]');
        if (badge && badge.getBoundingClientRect().height > 36) wrappedBadgeCount += 1;
        const list = rows.get(rowKey) || [];
        list.push({ h: rect.height, btnBottom: btn ? btn.getBoundingClientRect().bottom : rect.bottom });
        rows.set(rowKey, list);
      }
      let maxHeightDelta = 0;
      let maxButtonDelta = 0;
      for (const list of rows.values()) {
        if (list.length < 2) continue;
        const hs = list.map((x) => x.h);
        const bs = list.map((x) => x.btnBottom);
        maxHeightDelta = Math.max(maxHeightDelta, Math.max(...hs) - Math.min(...hs));
        maxButtonDelta = Math.max(maxButtonDelta, Math.max(...bs) - Math.min(...bs));
      }
      return {
        qq, bili,
        cardCount: cards.length,
        visibleRows: cards.every(el=>{const b=el.getBoundingClientRect(), parent=el.parentElement.getBoundingClientRect();return b.height<=168&&b.top>=parent.top-1&&b.bottom<=parent.bottom+1}),
        maxHeightDelta: Math.round(maxHeightDelta),
        maxButtonDelta: Math.round(maxButtonDelta),
        wrappedBadgeCount,
        qqSimple: qq.includes('连接 QQ 账号') && !/OneBot|WebSocket|结构化消息段/i.test(qq),
        biliSimple: bili.includes('连接 B 站账号') && !/适配器|扫码|字幕|证据|游标/.test(bili),
      };
    });
    // 禁用态：打开 B站插件详情，检查未实现/未验证能力处于真实禁用且明确标注
    await pg.goto(`${WEB}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' }); await sleep(1100);
    // The detail route loads capabilities asynchronously after the catalog.
    const levels = pg.getByRole('tablist', {name: '插件详情分组'});
    await levels.getByRole('tab', {name: '常规设置', selected: true}).waitFor();
    check('UI31-DEFAULT', '常规页不展示技术说明和诊断原文', !/高级说明 · 技术实现|高级诊断|manifest 技术说明/.test(await pg.getByRole('dialog').innerText()));
    await levels.getByRole('tab', {name: '高级设置'}).click();
    await pg.locator('[role="dialog"] details summary').first().waitFor({ state: 'visible', timeout: 10000 });
    states.disabled = await pg.evaluate(() => {
      const dis = [...document.querySelectorAll('input:disabled, select:disabled, textarea:disabled, button:disabled')];
      const text = document.querySelector('main')?.innerText || document.body.innerText || '';
      const dialogText = document.querySelector('[role="dialog"]')?.innerText || '';
      const scope = dialogText || text;
      const dialog = document.querySelector('[role="dialog"]');
      const detailsText = dialog?.querySelector('details')?.textContent || '';
      return {
        disabledCount: dis.length,
        unsupportedMention: /unsupported|未实现|平台不支持|暂未开放|未验证/.test(scope),
        advancedNotePresent: /高级说明 · 技术实现与验证边界/.test(dialog?.innerText || '') && /宿主受控适配器/.test(detailsText) && /manifest 技术说明/.test(detailsText),
        disabledLabels: dis.slice(0, 12).map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60)),
      };
    });
    states.disabledShot = await capture(pg, '/plugins?plugin=bilibili&tab=options', 'state-disabled', 'plugins-bilibili');
    // 加载态：正则拦截 /api/memories 延迟 1800ms
    const memoriesRe = /\/api\/memories(\?|$)/;
    await pg.route(memoriesRe, async (route) => { await sleep(1800); await route.continue(); });
    await pg.goto(`${WEB}/memories`, { waitUntil: 'domcontentloaded' }); await sleep(320);
    states.loading = { text: await pg.evaluate(() => (document.querySelector('main')?.innerText || '').slice(0, 180)), shot: await capture(pg, '/memories', 'state-loading', 'memories') };
    await sleep(1900); await pg.unroute(memoriesRe);
    // 错误态：中止 /api/memories，等待自动重试结束并进入错误态
    await pg.route(memoriesRe, (route) => route.abort());
    await pg.goto(`${WEB}/memories`, { waitUntil: 'domcontentloaded' });
    await pg.waitForFunction(() => /失败|错误|不可用|读取失败|重试/.test((document.querySelector('main')?.innerText || '')), null, { timeout: 20000 }).catch(() => undefined);
    await sleep(250);
    states.error = { text: await pg.evaluate(() => (document.querySelector('main')?.innerText || '').slice(0, 300)), shot: await capture(pg, '/memories', 'state-error', 'memories') };
    await pg.unroute(memoriesRe);
    await ctx.close();
  }
  {
    // 权限不足态：成员账号访问 owner-only 页面
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' }); const pg = await ctx.newPage();
    await login(pg, memberName, memberPassword);
    await pg.goto(`${WEB}/settings`, { waitUntil: 'domcontentloaded' }); await sleep(500);
    const denied = await pg.getByTestId('owner-only-denied').isVisible().catch(() => false);
    const rec = await capture(pg, '/settings', 'state-permission', 'member-owner-only-denied');
    states.permissionDenied = { denied, path: rec.pathname, shot: rec.file };
    await pg.goto(`${WEB}/system`, { waitUntil: 'domcontentloaded' }); await sleep(500);
    states.memberSystemNote = await pg.getByTestId('member-settings-note').isVisible().catch(() => false);
    await ctx.close();
  }
  check('UI31-STATE-PERMISSION', '成员访问 owner-only 页面显示无权限说明', states.permissionDenied?.denied === true && states.permissionDenied?.path === '/settings', JSON.stringify(states.permissionDenied));
  check('UI31-STATE-DISABLED', '插件页存在真实禁用控件并明确标注未实现/不支持', (states.disabled?.disabledCount ?? 0) > 0 && states.disabled?.unsupportedMention === true, JSON.stringify(states.disabled));
  check('UI31-PLUGIN-COPY', 'QQ/B站插件卡片使用简明普通用户描述，技术实现细节位于高级说明', states.pluginCopy?.qqSimple === true && states.pluginCopy?.biliSimple === true && states.disabled?.advancedNotePresent === true, JSON.stringify({ pluginCopy: states.pluginCopy, advancedNotePresent: states.disabled?.advancedNotePresent }));
  check('UI31-PLUGIN-GEOMETRY', '插件列表逐行可见，操作按钮对齐，状态不折行', states.pluginCopy?.visibleRows===true && (states.pluginCopy?.cardCount ?? 0) >= 2 && (states.pluginCopy?.maxHeightDelta ?? 999) <= 2 && (states.pluginCopy?.maxButtonDelta ?? 999) <= 2 && (states.pluginCopy?.wrappedBadgeCount ?? 1) === 0, JSON.stringify(states.pluginCopy));
  check('UI31-STATE-ERROR', 'API 失败时页面显示错误状态而非白屏', /失败|错误|不可用|Error|读取/.test(states.error?.text || ''), JSON.stringify(states.error?.text));
  check('UI31-STATE-LOADING', 'API 延迟时页面显示加载状态', /加载|读取|正在|…|\.\.\./.test(states.loading?.text || ''), JSON.stringify(states.loading?.text));
  check('UI31-PAGEERRORS', '全流程无未捕获前端异常', pageErrors.length === 0, pageErrors.slice(0, 10).join(' | '));
  const failed = checks.filter((c) => !c.ok);
  const report = { generatedAt: new Date().toISOString(), routes: ROUTES.map(([route, slug]) => ({ route, slug })), viewports: VIEWPORTS, themeCombinations: THEME_COMBINATIONS, shotsCount: shots.length, checks, failed: failed.length, pageErrors, seedLog, states, routeAudit };
  mkdirSync(dirname(reportPath), { recursive: true }); writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m1552-stage3.1-ui] ${failed.length ? 'FAIL' : 'PASS'} · checks=${checks.length} failed=${failed.length} shots=${shots.length} report=${reportPath}`);
  if (failed.length) process.exitCode = 1;
} catch (err) {
  console.error('[m1552-stage3.1-ui] 异常：', err instanceof Error ? err.stack : String(err));
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  try { await db?.end(); } catch { /* ignore */ }
  try { await new Promise((r) => staticServer?.close(() => r())); } catch { /* ignore */ }
  for (const p of [workerProc, apiProc]) { try { if (p && p.exitCode === null) p.kill('SIGTERM'); } catch { /* ignore */ } }
}
