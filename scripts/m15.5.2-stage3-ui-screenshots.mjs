#!/usr/bin/env node
// M15.5.2 第三阶段：正式工程真实运行截图与页面冒烟（隔离真实 PostgreSQL + API/Worker + Chromium + 构建后的正式 Web）。
// 受控本地模型/静态代理；非真实 QQ/B站/OpenAI/Mihomo 平台验收。
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
if (!process.env.DATABASE_URL) { console.log('[m1552-stage3-ui] 未设置 DATABASE_URL，跳过'); process.exit(0); }
const webDist = join(root, 'apps/web/dist');
const apiEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(apiEntry)) { console.error('缺少构建产物，请先 npm run build'); process.exit(1); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const { chromium } = await import('playwright');
const { default: pg } = await import('pg');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shotDir = process.env.M1552_STAGE3_SCREENSHOT_DIR || join(root, 'docs/screenshots/m15.5.2-stage3');
mkdirSync(shotDir, { recursive: true });
const reportPath = process.env.M1552_STAGE3_UI_REPORT || join(root, 'docs/progress/m15.5.2-stage3-ui.json');
const checks = [], pageErrors = [], shots = [];
const check = (id, name, ok, detail = '') => { checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 1500) }); console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 500)}`}`); };
async function shot(page, name) { const file = join(shotDir, name); await page.screenshot({ path: file, fullPage: true }); shots.push(file); }
const EXE = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || (existsSync('/usr/local/bin/chromium') ? '/usr/local/bin/chromium' : undefined);

function freePort() {
  const UNSAFE = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
  return new Promise((res, rej) => {
    const attempt = () => {
      const s = createServer();
      s.once('error', rej);
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => (UNSAFE.has(p) ? attempt() : res(p)));
      });
    };
    attempt();
  });
}
async function waitHealth(base, ms = 45000) { const t = Date.now(); while (Date.now() - t < ms) { try { const r = await fetch(`${base}/healthz`); if (r.ok) return true; } catch { /* wait */ } await sleep(250); } return false; }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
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
const dataDir = join(tmpdir(), `m1552-stage3-ui-${Date.now()}`); mkdirSync(dataDir, { recursive: true });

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
  if (!me.data.agent) { await apiCall(API, '/api/agents', { method: 'POST', cookie, csrf, body: { name: 'M15.5.2 第三阶段伙伴' } }); me = await apiCall(API, '/api/auth/me', { cookie }); }
  const tenantId = me.data.tenantId, agentId = me.data.agent.id;
  const ensureBuiltin = async (pluginId, instanceKey, displayName, config) => {
    let plugins = await apiCall(API, '/api/plugins', { cookie, csrf });
    let installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
    if (!installation) {
      const install = await apiCall(API, '/api/plugins/install', { method: 'POST', cookie, csrf, body: { source: 'builtin', pluginId } });
      if (!install.res.ok) throw new Error(`安装 ${pluginId} 失败 ${install.status} ${install.text.slice(0, 300)}`);
      plugins = await apiCall(API, '/api/plugins', { cookie, csrf });
      installation = (plugins.data?.installations ?? []).find((i) => i.pluginId === pluginId);
    }
    let instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
    if (!instance) {
      const created = await apiCall(API, '/api/plugins/instances', { method: 'POST', cookie, csrf, body: { installationId: installation.id, instanceKey, displayName, config, clientRequestId: randomUUID() } });
      if (!created.res.ok) throw new Error(`创建 ${pluginId} 实例失败 ${created.status} ${created.text.slice(0, 300)}`);
      plugins = await apiCall(API, '/api/plugins', { cookie, csrf });
      instance = (plugins.data?.instances ?? []).find((i) => i.installationId === installation.id);
    }
    return instance;
  };
  const qq = await ensureBuiltin('qq-onebot', 'm1552-qq-main', 'QQ插件', { accountKey: 'main', selfId: '87654321' });
  const bili = await ensureBuiltin('bilibili', 'm1552-bili-main', 'B站插件', { accountKey: 'main', activityMode: 'manual', interestTerms: ['摄影'] });
  // 真实 API 造业务数据：逐好友权限、逐群策略、成长瞬间、日记与待审批公开申请。
  const friend = '20001';
  for (const [body, ver] of [[{ displayName: '小樱', receivePrivate: true, replyPrivate: true, initiatePrivate: true }, 0]]) {
    const r = await apiCall(API, `/api/plugins/instances/${qq.id}/qq/friends/${friend}`, { method: 'PUT', cookie, csrf, body: { ...body, expectedVersion: ver } });
    if (!r.res.ok) throw new Error(`好友权限写入失败 ${r.status} ${r.text.slice(0, 200)}`);
  }
  const grp = await apiCall(API, `/api/plugins/instances/${qq.id}/qq/groups/88012`, { method: 'PUT', cookie, csrf, body: { mode: 'natural', enabled: true, displayName: '摄影同好群', allowText: true, allowImage: true, allowAudio: false, proactiveMaxPerHour: 2, proactiveMaxPerDay: 6, proactiveCooldownSeconds: 120, dailyTokenBudget: 6000 } });
  if (!grp.res.ok) throw new Error(`群设置写入失败 ${grp.status} ${grp.text.slice(0, 200)}`);
  const capPut = await apiCall(API, `/api/plugins/instances/${bili.id}/permissions`, { method: 'PUT', cookie, csrf, body: { capabilityKey: 'bilibili.video.browse', subjectType: 'global', subjectRef: '*', mode: 'allow', config: { maxPerDay: 20 }, expectedVersion: 0 } });
  if (!capPut.res.ok) throw new Error(`B站权限写入失败 ${capPut.status} ${capPut.text.slice(0, 200)}`);
  const moment = await apiCall(API, '/api/life/growth-moments', { method: 'POST', cookie, csrf, body: { title: '第一次一起完成摄影复盘', summary: '从真实对话记录归纳出的成长瞬间，保留来源证据与可见范围。', occurredAt: new Date().toISOString(), visibility: 'shared' } });
  if (!moment.res.ok) throw new Error(`成长瞬间写入失败 ${moment.status} ${moment.text.slice(0, 200)}`);
  db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const diaryId = randomUUID();
  await db.query(`INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content,version,visibility) VALUES ($1,$2,$3,$4,'2026-12-25','Asia/Shanghai','今天完成了 M15.5.2 第三阶段正式集成，并检查了日记可见范围的原子版本校验。',1,'private')`, [diaryId, tenantId, agentId, me.data.user.id]);
  const preq = await apiCall(API, `/api/life/diary/${diaryId}/publish-request`, { method: 'POST', cookie, csrf, body: { expectedJournalVersion: 1, reason: '希望公开这一天的日记' } });
  if (!preq.res.ok) throw new Error(`公开申请写入失败 ${preq.status} ${preq.text.slice(0, 300)}`);

  browser = await chromium.launch({ headless: true, executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1360, height: 920 }, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${WEB}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('用户名').fill('owner');
  await page.getByLabel('密码').fill('IntegrationTest123!');
  await page.getByRole('button', { name: /登录/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
  await page.waitForLoadState('networkidle').catch(() => undefined);

  // 1) QQ 插件权限面板（真实 API）
  await page.goto(`${WEB}/plugins?plugin=qq-onebot&tab=overview`, { waitUntil: 'domcontentloaded' });
  const modal = page.getByRole('dialog');
  await modal.getByRole('tab', { name: '高级设置', exact: true }).click();
  const qqTabs = modal.getByRole('tablist', { name: 'QQ 权限分组' });
  await qqTabs.getByRole('tab', { name: /^普通好友/ }).click();
  const friendSelect = modal.getByLabel('选择要配置权限的 QQ 好友');
  await friendSelect.selectOption(friend);
  const friendName = await friendSelect.locator('option:checked').innerText();
  await modal.getByText('全局好友默认策略', { exact: false }).click();
  const friendText = await modal.innerText();
  await qqTabs.getByRole('tab', { name: 'QQ 空间' }).click();
  const spaceText = await modal.innerText();
  await qqTabs.getByRole('tab', { name: /^群聊/ }).click();
  const groupSelect = modal.getByLabel('选择要管理的 QQ 群');
  await groupSelect.selectOption('88012');
  const groupName = await groupSelect.locator('option:checked').innerText();
  await modal.getByText('群聊全局默认策略', { exact: false }).click();
  const qqText = await modal.innerText();
  check('UI-S3-01', 'QQ 好友及群权限来自实际配置，空间桥接保持禁用',
    friendName.includes('小樱') && groupName.includes('摄影同好群') &&
    friendText.includes('有效权限：') && qqText.includes('有效权限：') &&
    spaceText.includes('未接入与禁用') &&
    ['插件状态', '账号与连接', '自主行动模式', '安静与休眠'].every(label => qqText.includes(label)),
    JSON.stringify({ friendName, groupName, friendText: friendText.slice(-600), groupText: qqText.slice(-600) }));
  await shot(page, '01-plugins-qq-permissions-desktop.png');
  // 移动端 + 深色
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(400);
  const overflowQQ = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }));
  check('UI-S3-02', '390px 移动端/深色主题下 QQ 权限面板无横向溢出', overflowQQ.doc <= overflowQQ.win + 1, JSON.stringify(overflowQQ));
  await shot(page, '02-plugins-qq-permissions-mobile-dark.png');
  await page.setViewportSize({ width: 1360, height: 920 }); await page.emulateMedia({ colorScheme: 'light' }); await page.waitForTimeout(300);

  const pluginTabs = modal.getByRole('tablist', { name: '插件详情分组' });
  await pluginTabs.getByRole('tab', { name: '常规设置', exact: true }).click();
  await modal.getByRole('button', {name: 'QQ 空间', exact:true}).click();
  await modal.getByRole('heading', { name: 'QQ 空间设置' }).waitFor();
  check('UI-S3-01b', '空间直达页在桥接未配置时显示接入说明且不开放读写',
    (await modal.innerText()).includes('未接入与禁用') &&
    await modal.getByText('接入说明与 QQ 插件实例编号', { exact: true }).isVisible() &&
    await modal.locator('[aria-label="我的 QQ 空间"]').count() === 0 &&
    await modal.getByRole('button', { name: /读取动态|写评论|发布动态/ }).count() === 0);

  // 2) B站插件
  await page.goto(`${WEB}/plugins?plugin=bilibili&tab=overview`, { waitUntil: 'domcontentloaded' });
  await modal.getByRole('tab', { name: '高级设置', exact: true }).click();
  const biliTabs = modal.getByRole('tablist', { name: 'B站权限分组' });
  await biliTabs.getByRole('tab', { name: /^浏览与学习/ }).click();
  const biliText = await modal.innerText();
  await biliTabs.getByRole('tab', { name: /^互动与发布/ }).click();
  const socialText = await modal.innerText();
  check('UI-S3-03', '正式 Plugins 页渲染 B站探索/社交能力、有效权限与运行状态',
    biliText.includes('只读') && biliText.includes('有效权限：') && biliText.includes('插件状态') &&
    socialText.includes('逐稿审批') && socialText.includes('未接入'), socialText.slice(-900));
  await shot(page, '03-plugins-bilibili-permissions-desktop.png');

  // 3) 成长瞬间
  await page.goto(`${WEB}/growth/moments`, { waitUntil: 'domcontentloaded' });
  await page.getByText('成长瞬间', { exact: false }).first().waitFor({ timeout: 20000 });
  await page.getByText('第一次一起完成摄影复盘', { exact: false }).first().waitFor({ timeout: 15000 });
  const momentText = await page.locator('body').innerText();
  check('UI-S3-04', '正式 GrowthMoments 页展示真实成长瞬间及来源/可见范围', /第一次一起完成摄影复盘/.test(momentText) && /来源|可见/.test(momentText), momentText.slice(0, 1000));
  await shot(page, '04-growth-moments-desktop.png');

  // 4) 成长 → 日记原文与可见范围
  await page.goto(`${WEB}/growth/diary`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '她的日记', exact: true }).first().waitFor({ timeout: 20000 });
  await page.getByText('今天完成了 M15.5.2 第三阶段正式集成', { exact: false }).first().waitFor({ timeout: 15000 });
  await page.getByText('管理这篇日记', { exact: true }).first().click();
  await page.getByRole('button', { name: /历史版本（当前 v/ }).first().waitFor();
  await page.getByRole('button', { name: '设为仅自己可见' }).first().waitFor();
  const growthText = await page.locator('body').innerText();
  check('UI-S3-05', '正式 Growth 页展示真实日记及服务端原子版本可见范围控制', /今天完成了 M15.5.2 第三阶段正式集成/.test(growthText) && /版本/.test(growthText), growthText.slice(0, 1000));
  await shot(page, '05-growth-diary-desktop.png');

  // 5) 待确认中心 → 日记审批卡片（版本/内容摘要绑定）
  await page.goto(`${WEB}/proposals`, { waitUntil: 'domcontentloaded' });
  await page.getByText('待确认', { exact: false }).first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(800);
  const propText = await page.locator('body').innerText();
  check('UI-S3-06', '正式 Proposals 待确认中心展示日记公开审批及绑定版本/摘要', /日记/.test(propText) && /公开/.test(propText) && /希望公开这一天的日记/.test(propText), propText.slice(0, 1500));
  await shot(page, '06-proposals-journal-approval-desktop.png');

  // 6) 网络与代理设置
  await page.goto(`${WEB}/settings/network`, { waitUntil: 'domcontentloaded' });
  await page.getByText('网络与代理', { exact: false }).first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  await page.getByRole('heading', {name: /代理节点/}).waitFor();
  await page.getByRole('tab', {name: '高级设置'}).click();
  const netText = await page.locator('body').innerText();
  check('UI-S3-07', '正式 NetworkSettings 页展示代理/订阅/Mihomo/迁移真实配置与状态', /代理/.test(netText) && /Mihomo|订阅/.test(netText) && /迁移/.test(netText), netText.slice(0, 1200));
  await shot(page, '07-network-settings-desktop.png');
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(400);
  const overflowNet = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }));
  check('UI-S3-08', '390px 移动端/深色主题下网络与代理页无横向溢出', overflowNet.doc <= overflowNet.win + 1, JSON.stringify(overflowNet));
  await shot(page, '08-network-settings-mobile-dark.png');
  await page.setViewportSize({ width: 1360, height: 920 }); await page.emulateMedia({ colorScheme: 'light' });

  // 7) 授权必须在常规页确认。验证切换分组不会清空草稿或扩大授权。
  await page.goto(WEB + '/consents');
  const consentTabs = page.getByRole('tablist', { name: '授权设置' });
  const grant = page.getByRole('button', { name: '授予同意' });
  const purpose = '分组切换测试，仅限隔离环境';
  const scope = page.getByRole('checkbox', { name: /云端视觉理解/ });
  await scope.check();
  await page.getByLabel('使用目的').fill(purpose);
  await consentTabs.getByRole('tab', {name: '常规设置'}).press('ArrowRight');
  await page.getByLabel('保留范围').selectOption('session');
  await page.getByLabel('限定服务商').selectOption(':custom:');
  await consentTabs.getByRole('tab', {name: '常规设置'}).click();
  check('UI-S3-10', '服务商未填写时无法提交不限服务商的授权', await grant.isDisabled());
  await page.getByRole('button', {name: '修改授权限制'}).click();
  await page.getByPlaceholder('请输入连接标识').fill('local_ui_test');
  await page.getByRole('button', {name: '返回确认授权范围'}).click();
  check('UI-S3-11', '回到常规页可核对范围、用途、保留限制和服务商',
    await scope.isChecked() && await page.getByLabel('使用目的').inputValue() === purpose &&
    await page.getByText(/会话期间.*限定 local_ui_test/).isVisible());
  const submitted = page.waitForResponse(r => r.url().endsWith('/api/consents') && r.request().method() === 'POST');
  await grant.click();
  const response = await submitted;
  const created = response.request().postDataJSON();
  check('UI-S3-12', '提交只包含选中权限，限制随表单一起保存', response.ok() &&
    created.scopes.join(',') === 'cloud.vision' && created.providerId === 'local_ui_test' && created.retentionClass === 'session');
  await page.getByText(purpose, {exact: true}).waitFor();
  const revoke = page.getByTestId('consent-revoke-cloud.vision').first();
  page.once('dialog', dialog => dialog.accept());
  await revoke.click();
  await page.getByText(/撤销于/).first().waitFor();
  check('UI-S3-13', '常规页能撤销刚保存的授权', !await revoke.isVisible());

  check('UI-S3-09', '正式工程页面无未捕获脚本错误', pageErrors.length === 0, pageErrors.join('\n'));
} catch (err) {
  check('UI-S3-FATAL', '截图脚本未捕获异常', false, err?.stack ?? err);
} finally {
  try { await db?.end(); } catch { /* ignore */ }
  for (const p of [apiProc, workerProc]) { try { p?.kill('SIGTERM'); } catch { /* ignore */ } }
  try { staticServer?.close(); } catch { /* ignore */ }
  try { await browser?.close(); } catch { /* ignore */ }
  const failed = checks.filter((c) => !c.ok);
  writeFileSync(reportPath, JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, total: checks.length, checks, screenshots: shots, pageErrors, generatedAt: new Date().toISOString(), logsTail: failed.length ? logs.slice(-3000) : undefined }, null, 2));
  console.log(`[m15.5.2-stage3-ui] ${failed.length ? 'FAIL' : 'PASS'} ${checks.length - failed.length}/${checks.length}，截图 ${shots.length} 张 -> ${shotDir}`);
  process.exit(failed.length ? 1 : 0);
}
