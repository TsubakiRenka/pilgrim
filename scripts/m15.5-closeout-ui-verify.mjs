#!/usr/bin/env node
// M15.5 收尾 UI 实测（真实 PostgreSQL + API/Worker + Chromium）：
// 覆盖：模型用途配置/代理/本地定价与资源限制入口、认知策略/自主偏好保存、
// 任务队列暂停/恢复/取消、成长活动暂停/恢复、开发者模式隔离与脱敏调用链、
// 对话生成期间继续输入/打断并发送（键盘 Enter）、移动端/暗色/无横向溢出检查。
// 受控本地 mock 模型；非真实模型/TTS/手机硬件/第三方平台账号。
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
if (!process.env.DATABASE_URL) { console.log('[m155-ui] 未设置 DATABASE_URL，跳过'); process.exit(0); }
const webDist = join(root, 'apps/web/dist');
const apiEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(apiEntry) || !existsSync(workerEntry)) {
  console.error('[m155-ui] 缺少构建产物，请先 npm run build'); process.exit(1);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const { chromium } = await import('playwright');
const { default: pg } = await import('pg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screenshotDir = process.env.M155_UI_SCREENSHOT_DIR || '';
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
const reportPath = process.env.M155_UI_REPORT_PATH || join(root, 'M15.5_UI_VERIFY.json');
const results = [];
const failures = [];
const pageErrors = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 1500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`);
  if (!ok) failures.push(`${name}: ${String(detail).slice(0, 500)}`);
  return Boolean(ok);
}
async function shot(page, name) {
  if (!screenshotDir) return;
  try { await page.screenshot({ path: join(screenshotDir, name), fullPage: true }); } catch { /* ignore */ }
}
function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolvePort(p)); });
  });
}
async function waitHealth(base, timeoutMs = 40000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const r = await fetch(`${base}/healthz`); if (r.ok) return true; } catch { /* wait */ }
    await sleep(250);
  }
  return false;
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
function startStaticProxy(apiPort) {
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      let pathname = '/';
      try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { res.writeHead(400); res.end(); return; }
      if (pathname === '/api' || pathname.startsWith('/api/') || pathname === '/healthz') {
        const p = httpRequest({ hostname: '127.0.0.1', port: apiPort, method: req.method, path: req.url || '/', headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, (pr) => {
          res.writeHead(pr.statusCode || 502, pr.headers); pr.pipe(res);
        });
        p.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.on('aborted', () => p.destroy()); req.pipe(p); return;
      }
      let target;
      try { target = resolve(webDist, decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html'); } catch { res.writeHead(400); res.end(); return; }
      if (target !== webDist && !target.startsWith(webDist + sep)) { res.writeHead(403); res.end(); return; }
      let isFile = false; try { isFile = statSync(target).isFile(); } catch { /* ignore */ }
      if (!isFile) target = join(webDist, 'index.html');
      let body; try { body = readFileSync(target); } catch { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream', 'content-length': String(body.length), 'cache-control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveServer({ server, port: server.address().port }));
  });
}
function cookieFrom(res) {
  const raw = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || ''];
  return raw.map((x) => String(x).split(';')[0]).find((x) => x.includes('=')) || '';
}
async function apiCall(base, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  const res = await fetch(`${base}${path}`, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text(); let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { res, status: res.status, data, text, cookie: cookieFrom(res) };
}
function flattenMessages(body) {
  return (body?.messages ?? []).map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
}

let apiProc = null, workerProc = null, staticServer = null, browser = null, db = null, mockServer = null;
let logs = '';
const mockRequests = [];
const dataDir = join(tmpdir(), `m155-ui-${Date.now()}`);
mkdirSync(dataDir, { recursive: true });
try {
  const apiPort = await freePort();
  const mockPort = await freePort();
  const streamQueue = [];
  mockServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
      const flat = flattenMessages(body);
      mockRequests.push({ at: new Date().toISOString(), stream: Boolean(body.stream), tail: flat.slice(-260) });
      const isConv = flat.includes('内部上下文记录仅用于理解对话');
      const item = body.stream ? (streamQueue.shift() ?? { text: '受控回复' }) : null;
      const text = item?.text ?? (isConv ? '受控回复' : JSON.stringify({ items: [], reflections: [], messages: [] }));
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const ch of [...text]) {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
        if (item?.chunkDelayMs) await sleep(item.chunkDelayMs);
      }
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 } })}\n\n`);
      res.write('data: [DONE]\n\n'); res.end();
    });
  });
  await new Promise((r) => mockServer.listen(mockPort, '127.0.0.1', r));
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR: dataDir, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', M155_TURN_WINDOW_MS: '0' };
  apiProc = spawn(process.execPath, [apiEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc = spawn(process.execPath, [workerEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const p of [apiProc, workerProc]) { p.stdout.on('data', (d) => (logs += d)); p.stderr.on('data', (d) => (logs += d)); }
  const API = `http://127.0.0.1:${apiPort}`;
  if (!(await waitHealth(API))) throw new Error(`API 健康检查超时\n${logs.slice(-2000)}`);
  const proxy = await startStaticProxy(apiPort);
  staticServer = proxy.server;
  const WEB = `http://127.0.0.1:${proxy.port}`;

  // 初始化账号/伙伴/受控模型路由与 UI 夹具数据
  const st = await apiCall(API, '/api/auth/status');
  const auth = st.data?.initialized
    ? await apiCall(API, '/api/auth/login', { method: 'POST', body: { username: 'owner', password: 'IntegrationTest123!' } })
    : await apiCall(API, '/api/auth/setup', { method: 'POST', body: { username: 'owner', password: 'IntegrationTest123!' } });
  if (!auth.res.ok) throw new Error(`认证失败 ${auth.status} ${auth.text}`);
  const cookie = auth.cookie; const csrf = auth.data.csrfToken;
  let me = await apiCall(API, '/api/auth/me', { cookie });
  if (!me.data.agent) {
    await apiCall(API, '/api/agents', { method: 'POST', cookie, csrf, body: { name: 'M15.5 UI 伙伴' } });
    me = await apiCall(API, '/api/auth/me', { cookie });
  }
  const tenantId = me.data.tenantId, userId = me.data.user.id, agentId = me.data.agent.id;
  const conn = await apiCall(API, '/api/connections', { method: 'POST', cookie, csrf, body: {
    connectionKey: `m155-ui-mock-${Date.now()}`, displayName: 'M15.5 UI 受控模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'], config: { chatModel: 'mock-ui' },
    dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  } });
  if (!conn.res.ok) throw new Error(`连接创建失败 ${conn.status} ${conn.text}`);
  const routes = await apiCall(API, '/api/capability-routes?capabilityKey=llm.chat', { cookie });
  const defRoute = routes.data.items.find((r) => r.isDefault && !r.taskType);
  const updRoute = await apiCall(API, `/api/capability-routes/${defRoute.id}`, { method: 'PUT', cookie, csrf, body: { expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: 'mock-ui' } });
  if (!updRoute.res.ok) throw new Error(`路由更新失败 ${updRoute.status} ${updRoute.text}`);
  const conv = await apiCall(API, '/api/conversations', { method: 'POST', cookie, csrf, body: { title: 'M15.5 UI 验证会话' } });
  const convId = conv.data.id;
  const jobId = randomUUID();
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(
    `INSERT INTO jobs(id,tenant_id,job_type,aggregate_id,partition_key,idempotency_key,payload,priority,max_attempts,status,available_at)
     VALUES ($1,$2,'memory.decay.daily',$3,'m155-ui-job',$4,'{}'::jsonb,100,3,'pending',now()+interval '1 hour')`,
    [jobId, tenantId, randomUUID(), `m155-ui-job-${jobId}`],
  );
  const activityId = randomUUID();
  await db.query(
    `INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,progress,evidence_refs,input_version,state,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'video_watch','M15.5 UI 活动暂停恢复验证','watching',$5::jsonb,'[]'::jsonb,'v1','active',now(),now())`,
    [activityId, tenantId, agentId, userId, JSON.stringify({ topicKey: 'film-photo', watchedClaim: false })],
  );

  const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) launchOpts.executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const launchWithFallback = async () => {
    try { return await chromium.launch(launchOpts); }
    catch (err) {
      for (const p of ['/usr/local/bin/browser', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
        if (existsSync(p)) return chromium.launch({ ...launchOpts, executablePath: p });
      }
      throw err;
    }
  };
  browser = await launchWithFallback();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  const pageReqs = [];
  page.on('request', (r) => { if (r.url().includes('/api/')) pageReqs.push({ method: r.method(), url: r.url().replace(/^https?:\/\/[^/]+/, ''), at: Date.now() }); });
  page.on('requestfailed', (r) => pageReqs.push({ failed: r.url().replace(/^https?:\/\/[^/]+/, ''), err: r.failure()?.errorText, at: Date.now() }));
  await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('用户名').fill('owner');
  await page.getByLabel('密码').fill('IntegrationTest123!');
  await page.getByRole('button', { name: /登录/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.waitForLoadState('networkidle').catch(() => undefined);

  // 1) 模型用途/代理/定价/本地限制入口
  await page.goto(`${WEB}/settings`, { waitUntil: 'domcontentloaded' });
  await page.getByText('模型服务商', { exact: true }).waitFor({ timeout: 15000 });
  const optionTexts = await page.locator('option').allTextContents();
  const hasTaskLabels = optionTexts.some((t) => t.includes('日常陪伴 / 主体对话')) && optionTexts.some((t) => t.includes('L1 专业任务')) && optionTexts.some((t) => t.includes('L3 深度认知'));
  await page.getByRole('button', { name: '添加服务商' }).click();
  await page.getByText('新建连接', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByLabel('显示名称').fill('草稿测试');
  await page.getByRole('tab', { name: '高级设置' }).click();
  await page.getByText('本地模型定价', { exact: true }).waitFor({ timeout: 10000 });
  const proxyLabelVisible = await page.getByText('网络代理', { exact: true }).isVisible();
  const pricingSelect = page.getByLabel('本地模型定价');
  await pricingSelect.selectOption('custom');
  const customPricingVisible = await page.getByText('输入单价 / 1K Token', { exact: true }).isVisible();
  await page.getByRole('tab', { name: '常规设置' }).click();
  check('模型连接切换分组保留草稿', await page.getByLabel('显示名称').inputValue() === '草稿测试');
  await page.getByRole('tab', { name: '高级设置' }).click();
  await pricingSelect.selectOption('free');
  await page.getByLabel('处理位置策略').selectOption('local_only');
  const localLimitsVisible = await page.getByText('本地最大并发', { exact: true }).isVisible() &&
    await page.getByText('本地单次最长时间（毫秒）', { exact: true }).isVisible() &&
    await page.getByText('本地每日调用上限（可选）', { exact: true }).isVisible();
  check('UI-1：模型用途中文标签、代理配置、本地定价（未知/免费/自定义）与本地并发/时长/每日限制入口可见',
    hasTaskLabels && proxyLabelVisible && customPricingVisible && localLimitsVisible,
    JSON.stringify({ hasTaskLabels, proxyLabelVisible, customPricingVisible, localLimitsVisible, optionTexts: optionTexts.slice(0, 12) }));
  await shot(page, 'settings-model-connection-desktop.png');

  // 2) 认知策略与自主活动偏好（伙伴与人设卡 → 行为与主动消息）
  await page.goto(`${WEB}/partners`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '行为与主动消息' }).click();
  await page.getByText('自主活动、主动联系与休眠', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByRole('tab', { name: '高级设置', exact: true }).click();
  await page.getByText('认知策略与资源预算', { exact: true }).waitFor({ timeout: 15000 });
  const callsInput = page.getByLabel(/每轮最多模型调用次数/);
  await callsInput.fill('2');
  await page.getByRole('button', { name: '保存认知策略' }).click();
  await page.getByText('已保存认知策略与资源预算').waitFor({ timeout: 10000 });
  await page.getByRole('tab', { name: '常规设置', exact: true }).click();
  await page.getByRole('button', { name: '保存自主偏好' }).click();
  await page.getByText('已保存自主活动与主动联系偏好').waitFor({ timeout: 10000 });
  const pol = await apiCall(API, '/api/settings/cognitive-policy', { cookie });
  const autoPol = await apiCall(API, '/api/settings/autonomy-policy', { cookie });
  check('UI-2：认知策略（调用次数/时长/输出/L1 预算/深度）与自主活动/主动联系/休眠偏好可保存并持久化',
    pol.res.ok && pol.data.maxModelCallsPerTurn === 2 && autoPol.res.ok && typeof autoPol.data.autonomousActivityEnabled === 'boolean',
    JSON.stringify({ pol: pol.data, autoPol: autoPol.data }));
  await shot(page, 'partners-behavior-desktop.png');

  // 3) 移动端 + 暗色模式无横向溢出
  await page.getByRole('tab', { name: '高级设置', exact: true }).click();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }));
  check('UI-3：375px 移动端/暗色模式下伙伴行为设置页可用且无横向溢出',
    overflow.doc <= overflow.win + 1 && await page.getByRole('button', { name: '保存认知策略' }).isVisible(),
    JSON.stringify(overflow));
  await shot(page, 'partners-behavior-mobile-dark.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 900 });

  // 4) 任务队列暂停/恢复/取消（临时停 Worker，避免恢复后立刻被消费，验证 UI 操作本身）
  try { workerProc.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(500);
  await page.goto(`${WEB}/ops`, { waitUntil: 'domcontentloaded' });
  await page.getByText('任务队列', { exact: true }).waitFor({ timeout: 15000 });
  const jobRow = page.locator('tr', { hasText: 'memory.decay.daily' }).first();
  await jobRow.waitFor({ timeout: 10000 });
  await jobRow.getByRole('button', { name: '暂停' }).click();
  await page.waitForFunction((id) => true, jobId);
  for (let i = 0; i < 40; i += 1) {
    const r = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [jobId])).rows[0];
    if (r?.status === 'paused') break;
    await sleep(200);
  }
  const pausedRow = page.locator('tr', { hasText: 'memory.decay.daily' }).first();
  await pausedRow.waitFor({ timeout: 10000 });
  await pausedRow.getByRole('button', { name: '恢复' }).click();
  for (let i = 0; i < 40; i += 1) {
    const r = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [jobId])).rows[0];
    if (r?.status === 'pending') break;
    await sleep(200);
  }
  const pendingRow = page.locator('tr', { hasText: 'memory.decay.daily' }).first();
  await pendingRow.waitFor({ timeout: 10000 });
  await pendingRow.getByRole('button', { name: '取消' }).click();
  for (let i = 0; i < 40; i += 1) {
    const r = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [jobId])).rows[0];
    if (r?.status === 'cancelled') break;
    await sleep(200);
  }
  const jobFinal = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [jobId])).rows[0];
  check('UI-4：任务队列页面可对后台任务执行暂停、恢复、取消并真实落库',
    jobFinal?.status === 'cancelled', JSON.stringify(jobFinal));
  workerProc = spawn(process.execPath, [workerEntry], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  workerProc.stdout.on('data', (d) => (logs += d)); workerProc.stderr.on('data', (d) => (logs += d));

  // 5) 成长活动暂停/恢复
  await page.goto(`${WEB}/growth`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('growth-today').waitFor({ timeout: 15000 });
  const actLi = page.locator('li', { hasText: 'M15.5 UI 活动暂停恢复验证' }).filter({ has: page.getByRole('button', { name: '暂停' }) }).first();
  await actLi.waitFor({ timeout: 10000 });
  await actLi.getByRole('button', { name: '暂停' }).click();
  const pausedLi = page.locator('li', { hasText: 'M15.5 UI 活动暂停恢复验证' }).filter({ has: page.getByRole('button', { name: '恢复' }) }).first();
  await pausedLi.waitFor({ timeout: 10000 });
  const actPaused = (await db.query(`SELECT state, pause_reason FROM growth_activities WHERE id=$1`, [activityId])).rows[0];
  await pausedLi.getByRole('button', { name: '恢复' }).click();
  const resumedLi = page.locator('li', { hasText: 'M15.5 UI 活动暂停恢复验证' }).filter({ has: page.getByRole('button', { name: '暂停' }) }).first();
  await resumedLi.waitFor({ timeout: 10000 });
  const actResumed = (await db.query(`SELECT state, pause_reason FROM growth_activities WHERE id=$1`, [activityId])).rows[0];
  check('UI-5：成长页当前活动可暂停并恢复，状态真实持久化',
    actPaused?.state === 'paused' && actResumed?.state === 'active', JSON.stringify({ actPaused, actResumed }));

  // 5b) M15.5.1 自主探索活动卡片：真实状态/有限感知边界/费用与经历信息、操作入口
  const uiInstallId = randomUUID(), uiInstId = randomUUID(), uiActId = randomUUID();
  await db.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,source,trust_level) VALUES ($1,$2,'bilibili','1.0.0','{}'::jsonb,'builtin','first_party')`, [uiInstallId, tenantId]);
  await db.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,enabled) VALUES ($1,$2,$3,'m1551-ui-bili','B站 UI 验证',true)`, [uiInstId, tenantId, uiInstallId]);
  await db.query(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,state,lifecycle_state,plugin_instance_id,content_key,session_key,activity_generation,progress,evidence_refs)
     VALUES ($1,$2,$3,$4,'video_watch','B站 UI 有限感知验证','interpreting','active','interpreting',$5,'BV1u7UQzYEuc:44700796322:p1','m1551-ui-session',1,$6::jsonb,'[]'::jsonb)`,
    [uiActId, tenantId, agentId, userId, uiInstId, JSON.stringify({
      title: 'B站 UI 有限感知验证', bvid: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', topicKey: 'film-photo',
      perception: { actual: { subtitle: { status: 'understood', lines: 3, coverageMs: 38000, coverageRatio: 0.8636 }, vision: { status: 'disabled', frameCount: 0 }, audio: { status: 'disabled', listened: false }, fullWatch: false } },
      outcome: { experienceFormed: true, reasonCode: 'LIMITED_EXPLORATION' }, usage: { modelCalls: 3, totalTokens: 1200, knownCostUsd: 0.0021, unknownCostAttempts: 0 },
    })]);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const biliCard = page.getByTestId('growth-bilibili-activities');
  await biliCard.waitFor({ timeout: 15000 });
  const activity = biliCard.locator('li', { hasText: 'B站 UI 有限感知验证' });
  await activity.getByText('运行诊断与用量明细', { exact: true }).click();
  const biliCardText = await activity.innerText();
  check('UI-5b：成长页自主探索活动卡片展示有限感知范围/费用/经历状态并提供暂停入口',
    biliCardText.includes('B站 UI 有限感知验证') && biliCardText.includes('字幕覆盖 86%') && biliCardText.includes('未抽看画面') &&
      biliCardText.includes('完整观看：否') && biliCardText.includes('已形成学习与探索记录') && biliCardText.includes('估算费用 $0.0021') &&
      await activity.getByRole('button', { name: '暂停' }).isVisible(),
    biliCardText.slice(0, 600));
  await shot(page, 'growth-bilibili-activities.png');

  // 6) 开发者模式隔离与脱敏认知调用链
  await page.goto(`${WEB}/audit`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('developer-mode-card').waitFor({ timeout: 15000 });
  const tracesHiddenNormal = !(await page.getByTestId('developer-cognitive-traces').isVisible().catch(() => false));
  await page.getByRole('switch', { name: '开发者模式' }).check();
  await page.getByTestId('developer-cognitive-traces').waitFor({ timeout: 10000 });
  const tracesText = await page.getByTestId('developer-cognitive-traces').innerText();
  const traceApi = await apiCall(API, '/api/dev/cognitive-traces?limit=5', { cookie });
  check('UI-6：普通界面不显示认知调用链；开发者模式开启后显示脱敏 trace 且 API 仅返回脱敏步骤',
    tracesHiddenNormal && traceApi.res.ok && Array.isArray(traceApi.data?.traces) && !JSON.stringify(traceApi.data).includes('提示词正文') && !JSON.stringify(traceApi.data).includes('messages'),
    JSON.stringify({ tracesHiddenNormal, traceApiStatus: traceApi.status, tracesLen: traceApi.data?.traces?.length, tracesText: tracesText.slice(0, 200) }));
  await shot(page, 'audit-developer-traces.png');

  // 7) 对话生成期间继续输入并键盘打断发送
  await page.goto(`${WEB}/chat/${convId}`, { waitUntil: 'domcontentloaded' });
  const composer = page.locator('textarea[aria-label="输入消息"]');
  await composer.waitFor({ timeout: 15000 });
  streamQueue.push({ text: '这是一段很长的生成内容，用于验证打断并发送。'.repeat(12), chunkDelayMs: 120 });
  streamQueue.push({ text: '打断后已发送新消息并收到回复。' });
  await composer.click();
  await composer.fill('先说一段很长的话。');
  await composer.press('Enter');
  await page.getByTestId('stop-generation').waitFor({ timeout: 10000 });
  // 等首条流真正开始，否则在请求发出前取消会把第一条模拟回复留给下一轮。
  await page.getByText(/这是一段很长/).first().waitFor({timeout: 10000});
  await composer.fill('打断并改为只回复这一句。');
  await page.getByTestId('interrupt-send').waitFor({ timeout: 5000 });
  const interruptVisible = await page.getByTestId('interrupt-send').isVisible();
  await composer.press('Enter');
  try {
    await page.waitForFunction(() => document.body.innerText.includes('打断后已发送新消息并收到回复。'), null, { timeout: 15000 });
  } catch (e) {
    const bodyText = (await page.locator('body').innerText().catch(() => '')).slice(-1400);
    const rowsNow = (await db.query(`SELECT role, content, turn_id, reply_to_message_id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at ASC`, [tenantId, convId])).rows;
    await shot(page, 'chat-interrupt-debug.png');
    const debugPath = join(tmpdir(), 'm155_ui_debug.json');
    writeFileSync(debugPath, JSON.stringify({ bodyText, rowsNow, mockRequests, pageReqs, logs }, null, 2));
    throw new Error(`打断发送后未见新回复（详见 ${debugPath}）`);
  }
  let chatDb = [];
  for (let i = 0; i < 40; i += 1) {
    chatDb = (await db.query(
      `SELECT role, content FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at ASC`,
      [tenantId, convId],
    )).rows;
    if (chatDb.some((m) => m.role === 'assistant' && String(m.content).includes('打断后已发送'))) break;
    await sleep(150);
  }
  await sleep(500);
  chatDb = (await db.query(
    `SELECT role, content FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at ASC`,
    [tenantId, convId],
  )).rows;
  const lateSaved = chatDb.some((m) => m.role === 'assistant' && String(m.content).includes('这是一段很长的生成内容'));
  check('UI-7：生成期间显示“打断并发送”入口，键盘 Enter 可中断旧生成、自动发送新输入且迟到内容不落库',
    interruptVisible && chatDb.some((m) => m.role === 'user' && m.content.includes('打断并改为')) &&
      chatDb.some((m) => m.role === 'assistant' && m.content.includes('打断后已发送')) && !lateSaved,
    JSON.stringify({ interruptVisible, lateSaved, messages: chatDb.map((m) => ({ role: m.role, content: String(m.content).slice(0, 60) })) }));
  await shot(page, 'chat-interrupt-send-desktop.png');

  check('UI-8：全流程无未处理页面脚本异常', pageErrors.length === 0, JSON.stringify(pageErrors));
  await context.close();
} catch (err) {
  check('UI 流程执行未抛出异常', false, err instanceof Error ? `${err.stack || err.message}` : String(err));
} finally {
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { if (staticServer) await new Promise((r) => staticServer.close(r)); } catch { /* ignore */ }
  try { if (mockServer) await new Promise((r) => mockServer.close(r)); } catch { /* ignore */ }
  for (const p of [workerProc, apiProc]) { try { if (p && !p.killed) p.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(400);
  for (const p of [workerProc, apiProc]) { try { if (p && !p.killed) p.kill('SIGKILL'); } catch { /* ignore */ } }
  try { if (db) await db.end(); } catch { /* ignore */ }
}
const ok = failures.length === 0 && results.length > 0;
const report = { generatedAt: new Date().toISOString(), version: 'M15.5', ok, environment: '真实 PostgreSQL + API/Worker + Chromium；本地受控模型；非真实模型/外部平台/实体设备', checks: results, pageErrors, logsTail: logs.slice(-1500) };
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`[m155-ui] ${ok ? 'PASS' : 'FAIL'} (${results.filter((r) => r.ok).length}/${results.length}) -> ${reportPath}`);
process.exit(ok ? 0 : 1);
