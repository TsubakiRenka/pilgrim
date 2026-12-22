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
  console.log('[m1532-verify] 未设置 DATABASE_URL，跳过 M15.3.2 真实环境联调。');
  process.exit(0);
}
const webDist = join(root, 'apps/web/dist');
const serverEntry = join(root, 'apps/server/dist/main.js');
const workerEntry = join(root, 'apps/server/dist/worker.js');
if (!existsSync(join(webDist, 'index.html')) || !existsSync(serverEntry) || !existsSync(workerEntry)) {
  console.error('[m1532-verify] 缺少构建产物，请先 npm run build');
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
  if (ok) console.log(`[m1532-verify] PASS ${name}`);
  else {
    failures.push(`${name}: ${String(detail).slice(0, 600)}`);
    console.error(`[m1532-verify] FAIL ${name} — ${String(detail).slice(0, 1500)}`);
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
    args: ['--no-sandbox'],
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
  // 1. 聊天来源前缀展示分离：真实 DB → API → Chromium，保留正文/附件/引用/详情
  // ============================================================
  try {
    const convResp = await apiCall(apiBase, `/api/agents/${agentId}/conversation`, { cookie, csrf, agentId });
    const conversationId = convResp.data?.conversation?.id;
    if (!conversationId) throw new Error(`未能取得规范会话：${JSON.stringify(convResp.data).slice(0, 300)}`);
    const msgId = randomUUID();
    const fileMediaId = randomUUID();
    const sourceId = randomUUID();
    const knowledgeId = randomUUID();
    const evidenceId = randomUUID();
    const content = `[来源：AI生成 | 消息:${msgId}]\n\n历史正文第一段：引用与附件都应保留。\n\n历史正文第二段：不得只显示摘要。`;
    await db.query(
      `INSERT INTO messages (id, tenant_id, conversation_id, role, content, meta, created_at, owner_user_id, source_channel, visibility_scope)
       VALUES ($1,$2,$3,'assistant',$4,$5::jsonb,now() + interval '2 seconds',$6,'web','private')`,
      [msgId, tenantId, conversationId, content, JSON.stringify({ attachments: [{ mediaId: fileMediaId, mimeType: 'text/plain', kind: 'file', sizeBytes: 321 }] }), ownerId],
    );
    await db.query(
      `INSERT INTO external_sources (id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title, visibility_scope, source_status)
       VALUES ($1,$2,$3,$4,'user','document','https://example.invalid/m1532-source','M1532 来源文档','tenant','available')`,
      [sourceId, tenantId, agentId, ownerId],
    );
    await db.query(
      `INSERT INTO knowledge_items (id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, statement, epistemic_status, visibility_scope, dedupe_key)
       VALUES ($1,$2,$3,$4,$4,'fact','M1532 引用证据陈述','supported','tenant',$5)`,
      [knowledgeId, tenantId, agentId, ownerId, `m1532-cite-${suffix}`],
    );
    await db.query(
      `INSERT INTO knowledge_evidence (id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, locator, independence_group)
       VALUES ($1,$2,$3,$4,'supports','m1532-hash','第 3 页','m1532-group')`,
      [evidenceId, tenantId, knowledgeId, sourceId],
    );
    await db.query(
      `INSERT INTO message_citations (id, tenant_id, agent_id, user_id, message_id, knowledge_item_id, knowledge_evidence_id, external_source_id, citation_index, evidence_role, knowledge_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'support','supported')`,
      [randomUUID(), tenantId, agentId, ownerId, msgId, knowledgeId, evidenceId, sourceId],
    );
    await page.goto(`${webBase}/chat`, { waitUntil: 'domcontentloaded' });
    await page.getByText('历史正文第一段：引用与附件都应保留。', { exact: false }).first().waitFor({ timeout: 15000 });
    const bubble = page.locator(`[data-message-id="${msgId}"]`).first();
    await bubble.waitFor({ timeout: 10000 });
    const visibleBubbleText = await bubble.innerText();
    const bodyText = await page.locator('body').innerText();
    const attachmentLink = bubble.getByRole('link', { name: /查看附件/ });
    const attachmentHref = (await attachmentLink.count()) ? await attachmentLink.getAttribute('href') : null;
    const citationSummary = bubble.getByText(/^参考来源（1）$/);
    const citationSummaryVisible = (await citationSummary.count()) > 0;
    if (citationSummaryVisible) await citationSummary.click();
    await page.waitForTimeout(200);
    const expandedBubbleText = await bubble.innerText();
    // 打开消息操作 → 消息详情，来源前缀与消息 ID 应只在此处展示
    await bubble.getByLabel('消息操作').click();
    await bubble.getByText('消息详情', { exact: true }).click();
    await page.waitForTimeout(200);
    const detailBubbleText = await bubble.innerText();
    const apiConv = await apiCall(apiBase, `/api/agents/${agentId}/conversation`, { cookie, csrf, agentId });
    const apiMsg = (apiConv.data?.messages ?? []).find((m) => m.id === msgId);
    const dbRow = (await db.query(`SELECT content FROM messages WHERE id=$1`, [msgId])).rows[0];
    check(
      'M15.3.2 聊天：来源前缀从气泡正文分离，正文两段/附件链接/引用来源完整可见',
      visibleBubbleText.includes('历史正文第一段：引用与附件都应保留。') &&
        visibleBubbleText.includes('历史正文第二段：不得只显示摘要。') &&
        !visibleBubbleText.includes('[来源：AI生成') &&
        !bodyText.includes(`[来源：AI生成 | 消息:${msgId}]`) &&
        attachmentHref === `/api/media/${fileMediaId}` &&
        citationSummaryVisible && expandedBubbleText.includes('M1532 引用证据陈述') && expandedBubbleText.includes('M1532 来源文档'),
      JSON.stringify({ visibleBubbleText: visibleBubbleText.slice(0, 500), attachmentHref, citationSummaryVisible, expandedBubbleText: expandedBubbleText.slice(-500) }),
    );
    check(
      'M15.3.2 聊天：消息详情仍展示消息 ID 与原始来源前缀，API/DB 持久化内容未被改写',
      detailBubbleText.includes(`消息 ID：${msgId}`) && detailBubbleText.includes(`[来源：AI生成 | 消息:${msgId}]`) &&
        apiMsg?.content === content && dbRow?.content === content && (apiMsg?.citations ?? []).length === 1 && (apiMsg?.meta?.attachments ?? []).length === 1,
      JSON.stringify({ detailBubbleText: detailBubbleText.slice(-500), apiContentMatch: apiMsg?.content === content, citations: apiMsg?.citations?.length, attachments: apiMsg?.meta?.attachments?.length }),
    );
  } catch (e) {
    check('M15.3.2 聊天来源前缀真实环境联调', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 2. 通用插件 schema：枚举/数字/布尔/数组/敏感项/对象；不支持复杂 schema 明确报错且不丢数据
  // ============================================================
  try {
    const installZipPlugin = async (manifest, fileName) => {
      const zipBuf = makeStoredZip({ 'plugin.json': JSON.stringify(manifest), 'index.js': '// m15.3.2 schema fixture\n' });
      const fd = new FormData();
      fd.append('file', new Blob([zipBuf], { type: 'application/zip' }), fileName);
      const res = await fetch(`${apiBase}/api/plugins/install`, {
        method: 'POST', headers: { cookie, 'x-csrf-token': csrf }, body: fd,
      });
      const text = await res.text();
      let data = null; try { data = JSON.parse(text); } catch { data = text; }
      if (!res.ok) throw new Error(`安装 ${fileName} 失败 ${res.status}: ${text.slice(0, 500)}`);
      const insId = data?.installation?.id ?? data?.id;
      if (!insId) throw new Error(`安装响应缺少 installation id: ${text.slice(0, 400)}`);
      const ap = await apiCall(apiBase, `/api/plugins/installations/${insId}/approve`, { method: 'POST', body: {}, cookie, csrf });
      if (!ap.res.ok) throw new Error(`批准失败 ${ap.res.status}: ${ap.text.slice(0, 400)}`);
      return insId;
    };
    const createPluginInstance = async (insId, key, displayName, config) => {
      const created = await apiCall(apiBase, '/api/plugins/instances', {
        method: 'POST', cookie, csrf,
        body: { installationId: insId, instanceKey: key, displayName, config, clientRequestId: randomUUID() },
      });
      if (!created.res.ok) throw new Error(`创建实例失败 ${created.res.status}: ${created.text.slice(0, 500)}`);
      return created.data?.id ?? created.data?.instance?.id;
    };

    const schemaManifest = {
      manifestVersion: 1,
      id: `m1532-schema-${suffix}`,
      name: 'M1532 Schema 插件',
      version: '1.0.0',
      apiVersion: '1',
      kind: 'input_processor',
      author: 'M15.3.2 联调',
      entry: { type: 'process', command: 'node', args: ['index.js'] },
      requires: { capabilities: [] },
      permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 30000 },
      configSchema: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: { type: 'string', title: '运行模式', enum: ['fast', 'safe'], enumNames: ['快速', '安全'], default: 'safe' },
          retries: { type: 'integer', title: '重试次数', minimum: 1, maximum: 5, default: 2 },
          enabledFlag: { type: 'boolean', title: '启用附加处理', default: true },
          tags: { type: 'array', title: '标签', items: { type: 'string' }, default: ['alpha', 'beta'] },
          apiToken: { type: 'string', title: 'API 密钥', writeOnly: true },
          extra: { type: 'object', title: '扩展参数', properties: { threshold: { type: 'number' } } },
        },
      },
      limits: { timeoutMs: 30000 },
    };
    const schemaInsId = await installZipPlugin(schemaManifest, 'm1532-schema.zip');
    const schemaKey = `m1532-schema-${suffix}`;
    const schemaInstId = await createPluginInstance(schemaInsId, schemaKey, 'M1532 Schema 实例', {});
    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const schemaCard = page.locator('section[aria-label="插件目录"] div.rounded-2xl').filter({ hasText: 'M1532 Schema 插件' }).first();
    await schemaCard.waitFor({ timeout: 12000 });
    await schemaCard.getByRole('button', { name: '配置', exact: true }).click();
    const schemaModal = page.locator('[role="dialog"]');
    await schemaModal.getByText('M1532 Schema 插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    const configEditor = schemaModal.locator('[data-testid="plugin-instance-config"]');
    await configEditor.waitFor({ timeout: 10000 });
    const modeSelect = configEditor.getByLabel('运行模式');
    const retriesInput = configEditor.getByLabel('重试次数');
    const flagCheck = configEditor.getByLabel('启用附加处理');
    const tagsInput = configEditor.getByLabel('标签');
    const extraInput = configEditor.getByLabel('扩展参数');
    const defaultsOk =
      (await modeSelect.inputValue()) === 'safe' &&
      (await retriesInput.inputValue()) === '2' &&
      (await flagCheck.isChecked()) === true &&
      (await tagsInput.inputValue()) === 'alpha, beta' &&
      (await extraInput.inputValue()).trim() === '{}';
    const sensitiveNoteOk = (await configEditor.getByText('敏感凭据必须通过受支持的安全连接表单保存', { exact: false }).count()) > 0 &&
      (await configEditor.getByLabel('API 密钥').count()) === 0;
    check('M15.3.2 Schema：枚举/整数/布尔/数组默认值渲染，敏感字段不进入普通配置表单', defaultsOk && sensitiveNoteOk, JSON.stringify({ defaultsOk, sensitiveNoteOk }));

    // 越界整数：前端校验明确报错且不写库
    await retriesInput.fill('99');
    await configEditor.getByRole('button', { name: '保存配置' }).click();
    await configEditor.getByText('重试次数 不能大于 5', { exact: false }).waitFor({ timeout: 5000 });
    const afterBadNumber = (await db.query(`SELECT config FROM plugin_instances WHERE id=$1`, [schemaInstId])).rows[0]?.config ?? {};
    check('M15.3.2 Schema：整数越界明确报错且不会静默保存', Object.keys(afterBadNumber).length === 0, JSON.stringify(afterBadNumber));

    // 非法 JSON 对象：明确报错且不覆盖已保存配置
    await modeSelect.selectOption('fast');
    await retriesInput.fill('4');
    await flagCheck.uncheck();
    await tagsInput.fill('x, y');
    await extraInput.fill('{"threshold":0.5}');
    await extraInput.blur();
    await configEditor.getByRole('button', { name: '保存配置' }).click();
    await configEditor.getByText('配置已保存，下次启用时生效。', { exact: false }).waitFor({ timeout: 10000 });
    const savedSchema = (await db.query(`SELECT config FROM plugin_instances WHERE id=$1`, [schemaInstId])).rows[0]?.config ?? {};
    check(
      'M15.3.2 Schema：枚举/整数/布尔/数组/对象真实点击保存落库且不含敏感字段',
      savedSchema.mode === 'fast' && savedSchema.retries === 4 && savedSchema.enabledFlag === false &&
        JSON.stringify(savedSchema.tags) === JSON.stringify(['x', 'y']) && savedSchema.extra?.threshold === 0.5 &&
        !('apiToken' in savedSchema) && !JSON.stringify(savedSchema).includes('M1532-SECRET'),
      JSON.stringify(savedSchema),
    );
    await extraInput.fill('{bad json');
    await extraInput.blur();
    await configEditor.getByRole('button', { name: '保存配置' }).click();
    await configEditor.getByText('扩展参数 必须是有效的 JSON 对象', { exact: false }).waitFor({ timeout: 5000 });
    const afterBadJson = (await db.query(`SELECT config FROM plugin_instances WHERE id=$1`, [schemaInstId])).rows[0]?.config ?? {};
    check('M15.3.2 Schema：非法对象 JSON 明确报错，不静默保存旧值', afterBadJson.extra?.threshold === 0.5, JSON.stringify(afterBadJson));
    await schemaModal.getByTestId('modal-close').click();

    // 不支持的复杂 schema：oneOf
    const complexManifest = {
      ...schemaManifest,
      id: `m1532-complex-${suffix}`,
      name: 'M1532 Complex 插件',
      configSchema: {
        type: 'object',
        properties: {
          legacy: { type: 'string', title: '遗留字段' },
          target: { type: 'object', title: '复杂目标', oneOf: [{ type: 'object' }, { type: 'string' }] },
        },
      },
    };
    const complexInsId = await installZipPlugin(complexManifest, 'm1532-complex.zip');
    const complexKey = `m1532-complex-${suffix}`;
    const complexInstId = await createPluginInstance(complexInsId, complexKey, 'M1532 Complex 实例', { legacy: 'old-value' });
    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const complexCard = page.locator('section[aria-label="插件目录"] div.rounded-2xl').filter({ hasText: 'M1532 Complex 插件' }).first();
    await complexCard.getByRole('button', { name: '配置', exact: true }).click();
    const complexModal = page.locator('[role="dialog"]');
    await complexModal.getByText('M1532 Complex 插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    const complexEditor = complexModal.locator('[data-testid="plugin-instance-config"]');
    const complexAlert = complexEditor.getByRole('alert');
    await complexAlert.waitFor({ timeout: 8000 });
    const alertText = await complexAlert.innerText();
    await complexEditor.getByRole('button', { name: '保存配置' }).click();
    await complexEditor.getByRole('alert').filter({ hasText: '暂不支持的 schema 关键字 oneOf' }).first().waitFor({ timeout: 5000 });
    const complexAfter = (await db.query(`SELECT config FROM plugin_instances WHERE id=$1`, [complexInstId])).rows[0]?.config ?? {};
    check(
      'M15.3.2 Schema：不支持复杂 schema（oneOf）明确报错，停止编辑且数据库旧配置不变',
      alertText.includes('暂不支持的复杂结构') && alertText.includes('oneOf') && (await complexEditor.getByLabel('复杂目标').count()) === 0 &&
        complexAfter.legacy === 'old-value' && Object.keys(complexAfter).length === 1,
      JSON.stringify({ alertText: alertText.slice(0, 400), complexAfter }),
    );
    await complexModal.getByTestId('modal-close').click();
  } catch (e) {
    check('M15.3.2 通用插件 schema 真实环境联调', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 3. 模型中心：自动连接标识、默认用途、复杂路由不被简化表单覆盖、高级路由仍可编辑
  // ============================================================
  try {
    // 共享隔离库中若前置 E2E 已为 vision.analyze 建了带自定义模型的默认路由，先经真实 API 还原为简单默认路由；
    // 这样简化表单可验证“切换默认服务”成功，而不会因删除最后一个启用默认路由被服务端正确拒绝。
    const priorRoutes = await apiCall(apiBase, '/api/capability-routes', { cookie, csrf, agentId });
    const priorVisionDefault = (priorRoutes.data?.items ?? []).find(
      (x) => x.capabilityKey === 'vision.analyze' && x.isDefault && !x.taskType,
    );
    if (priorVisionDefault) {
      const simplified = await apiCall(apiBase, `/api/capability-routes/${priorVisionDefault.id}`, {
        method: 'PUT', cookie, csrf,
        body: {
          expectedVersion: priorVisionDefault.version,
          primaryModel: null, primaryParams: {}, fallbackChain: [], constraints: {},
          isDefault: true, enabled: true,
        },
      });
      if (!simplified.res.ok) throw new Error(`重置前置 vision 简单路由失败 ${simplified.res.status}: ${simplified.text.slice(0, 400)}`);
    }
    const modelDisplayName = `M1532 模型服务 ${suffix}`;
    await page.goto(`${webBase}/settings`, { waitUntil: 'domcontentloaded' });
    await page.getByText('模型服务商', { exact: true }).waitFor({ timeout: 12000 });
    await page.getByRole('button', { name: '添加服务商' }).click();
    await page.getByLabel('显示名称', { exact: true }).fill(modelDisplayName);
    await page.getByLabel('Base URL', { exact: false }).fill('https://example.invalid/v1');
    await page.getByLabel('API Key / Secret', { exact: false }).fill('M1532-SECRET-TOKEN');
    await page.getByLabel('对话模型名', { exact: true }).fill('m1532-model');
    await page.getByRole('checkbox', { name: '图像理解', exact: true }).check();
    await page.getByRole('button', { name: '创建连接', exact: true }).click();
    await page.getByText('服务商已添加。请在「模型用途」中选择它作为默认服务。', { exact: false }).waitFor({ timeout: 10000 });
    const connRow = (await db.query(
      `SELECT id, connection_key, base_url, secret_encrypted, secret_hint, config, declared_capabilities, version
       FROM connections WHERE tenant_id=$1 AND display_name=$2 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [tenantId, modelDisplayName],
    )).rows[0];
    const keyAutoOk = !!connRow && /^model-[0-9a-f]{16}$/.test(String(connRow.connection_key));
    const secretOk = !!connRow?.secret_encrypted && !String(connRow.secret_encrypted).includes('M1532-SECRET-TOKEN') && !!connRow?.secret_hint;
    const cfgOk = connRow?.base_url === 'https://example.invalid/v1' && connRow?.config?.chatModel === 'm1532-model' &&
      Array.isArray(connRow?.declared_capabilities) && connRow.declared_capabilities.includes('llm.chat') && connRow.declared_capabilities.includes('vision.analyze');
    check('M15.3.2 模型中心：新增服务商自动生成内部连接标识，密钥加密保存不回显', keyAutoOk && secretOk && cfgOk, JSON.stringify({ connRow: { ...connRow, secret_encrypted: connRow?.secret_encrypted ? '[encrypted]' : null } }));

    // 种子库已含内置 fake 的 llm.chat / embedding 默认路由；选用尚无默认路由的 vision.analyze 验证真实新建默认路由。
    await page.getByLabel('设置用途').selectOption('vision.analyze');
    await page.getByLabel('选择服务商').selectOption(connRow.id);
    await page.getByRole('button', { name: '保存默认服务' }).click();
    await page.getByText('默认模型用途已保存', { exact: true }).waitFor({ timeout: 10000 });
    const visionRoute = (await db.query(
      `SELECT id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled, version
       FROM capability_routes WHERE tenant_id=$1 AND capability_key='vision.analyze' AND is_default=true AND task_type IS NULL LIMIT 1`,
      [tenantId],
    )).rows[0];
    check(
      'M15.3.2 模型中心：真实点击保存默认服务（无路由时新建，已有简单路由时切换）',
      visionRoute?.primary_connection_id === connRow.id && visionRoute?.is_default === true && visionRoute?.enabled === true &&
        (priorVisionDefault ? true : visionRoute?.route_name === '图像理解'),
      JSON.stringify({ visionRoute, priorVisionDefault: priorVisionDefault?.id ?? null }),
    );
    const routeRow = (await db.query(
      `SELECT id, route_name, capability_key, primary_connection_id, primary_model, primary_params, fallback_chain, constraints, is_default, enabled, version
       FROM capability_routes WHERE tenant_id=$1 AND capability_key='llm.chat' AND is_default=true AND task_type IS NULL LIMIT 1`,
      [tenantId],
    )).rows[0];
    if (!routeRow) throw new Error('种子库缺少默认对话路由');

    // 建立第二个服务商并升级为“旧复杂路由”：自定义模型 + 回退 + 参数 + 约束
    const fallbackConn = await apiCall(apiBase, '/api/connections', {
      method: 'POST', cookie, csrf,
      body: {
        connectionKey: `model-fallback-${suffix}`, displayName: 'M1532 回退服务', kind: 'model_api', adapter: 'openai_compatible',
        baseUrl: 'https://fallback.invalid/v1', authType: 'bearer', secret: 'FALLBACK-SECRET',
        declaredCapabilities: ['llm.chat'], config: { chatModel: 'fallback-model' },
        dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false }, enabled: true,
      },
    });
    if (!fallbackConn.res.ok) throw new Error(`创建回退连接失败 ${fallbackConn.res.status}: ${fallbackConn.text.slice(0, 400)}`);
    const fallbackConnId = fallbackConn.data?.id;
    const complexRouteResp = await apiCall(apiBase, `/api/capability-routes/${routeRow.id}`, {
      method: 'PUT', cookie, csrf,
      body: {
        expectedVersion: routeRow.version,
        primaryModel: 'legacy-custom-model',
        primaryParams: { temperature: 0.2 },
        fallbackChain: [{ connectionId: fallbackConnId }],
        constraints: { timeoutMs: 12345 },
      },
    });
    if (!complexRouteResp.res.ok) throw new Error(`更新复杂路由失败 ${complexRouteResp.res.status}: ${complexRouteResp.text.slice(0, 500)}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('模型服务商', { exact: true }).waitFor({ timeout: 12000 });
    await page.getByLabel('设置用途').selectOption('llm.chat');
    await page.getByLabel('选择服务商').selectOption(fallbackConnId);
    await page.getByRole('button', { name: '保存默认服务' }).click();
    await page.getByText('该默认路由包含自定义模型、回退链或参数，请使用高级路由编辑，避免覆盖现有设置', { exact: false }).waitFor({ timeout: 8000 });
    const preservedRoute = (await db.query(
      `SELECT route_name, primary_connection_id, primary_model, primary_params, fallback_chain, constraints, version
       FROM capability_routes WHERE id=$1`, [routeRow.id],
    )).rows[0];
    check(
      'M15.3.2 模型中心：简化表单拒绝覆盖旧复杂默认路由（自定义模型/回退/参数/约束完整保留）',
      preservedRoute?.primary_connection_id === routeRow.primary_connection_id && preservedRoute?.primary_model === 'legacy-custom-model' &&
        preservedRoute?.primary_params?.temperature === 0.2 && preservedRoute?.fallback_chain?.length === 1 &&
        preservedRoute?.fallback_chain?.[0]?.connectionId === fallbackConnId && preservedRoute?.constraints?.timeoutMs === 12345,
      JSON.stringify(preservedRoute),
    );

    await page.getByText('高级路由 · 任务覆盖、回退与参数', { exact: true }).click();
    await page.waitForTimeout(250);
    const advanced = page.locator('#model-routes');
    const routeRowLoc = advanced.locator('div.rounded-lg').filter({ hasText: routeRow.route_name }).filter({ has: page.getByRole('button', { name: '编辑', exact: true }) }).last();
    await routeRowLoc.getByRole('button', { name: '编辑', exact: true }).click();
    const newName = `${routeRow.route_name}（保留）`;
    const routeNameInput = advanced.getByLabel('路由名称');
    await routeNameInput.fill(newName);
    await advanced.getByRole('button', { name: '保存路由' }).click();
    await page.getByText('能力路由已更新', { exact: true }).waitFor({ timeout: 10000 });
    const editedRoute = (await db.query(
      `SELECT route_name, primary_connection_id, primary_model, primary_params, fallback_chain, constraints
       FROM capability_routes WHERE id=$1`, [routeRow.id],
    )).rows[0];
    check(
      'M15.3.2 模型中心：高级路由仍可真实编辑，保存不丢自定义模型/回退/参数/约束',
      editedRoute?.route_name === newName && editedRoute?.primary_model === 'legacy-custom-model' &&
        editedRoute?.primary_params?.temperature === 0.2 && editedRoute?.fallback_chain?.[0]?.connectionId === fallbackConnId &&
        editedRoute?.constraints?.timeoutMs === 12345,
      JSON.stringify(editedRoute),
    );
  } catch (e) {
    check('M15.3.2 模型中心真实环境联调', false, e instanceof Error ? e.stack : String(e));
  }

  // ============================================================
  // 4. QQ 插件：OneBot 凭据/更新/冲突/清除失效/持久化/伙伴账号绑定/预检启用/重启/API 重启
  // ============================================================
  try {
    let plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
    let qqInstallation = (plugins.data?.installations ?? []).find((i) => i.pluginId === 'qq-onebot');
    if (!qqInstallation) {
      const install = await apiCall(apiBase, '/api/plugins/install', { method: 'POST', cookie, csrf, body: { source: 'builtin', pluginId: 'qq-onebot' } });
      if (!install.res.ok) throw new Error(`安装 QQ 插件失败 ${install.res.status}: ${install.text.slice(0, 400)}`);
      plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      qqInstallation = (plugins.data?.installations ?? []).find((i) => i.pluginId === 'qq-onebot');
    }
    if (!qqInstallation) throw new Error('未找到 qq-onebot 安装记录');
    let qqInstance = (plugins.data?.instances ?? []).find((i) => i.installationId === qqInstallation.id);
    if (!qqInstance) {
      const created = await apiCall(apiBase, '/api/plugins/instances', {
        method: 'POST', cookie, csrf,
        body: { installationId: qqInstallation.id, instanceKey: 'builtin-qq-onebot', displayName: 'QQ插件', config: { accountKey: 'main', listenHost: '127.0.0.1', listenPort: 8090, wsPath: '/onebot/v11/ws', selfId: '' }, clientRequestId: randomUUID() },
      });
      if (!created.res.ok) throw new Error(`创建 QQ 实例失败 ${created.res.status}: ${created.text.slice(0, 400)}`);
      plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      qqInstance = (plugins.data?.instances ?? []).find((i) => i.installationId === qqInstallation.id);
    }
    if (!qqInstance) throw new Error('未找到 qq-onebot 实例');
    if (qqInstance.enabled) {
      const disabled = await apiCall(apiBase, `/api/plugins/instances/${qqInstance.id}`, {
        method: 'PUT', cookie, csrf,
        body: { expectedVersion: qqInstance.version, enabled: false },
      });
      if (!disabled.res.ok) throw new Error(`测试前停用旧 QQ 实例失败 ${disabled.res.status}: ${disabled.text.slice(0, 300)}`);
      plugins = await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId });
      qqInstance = (plugins.data?.instances ?? []).find((i) => i.id === qqInstance.id);
    }
    const qqInstanceId = qqInstance.id;
    const qqInstanceKey = qqInstance.instanceKey;
    const listenPort = await freePort();
    const qqExternalUser = String(10000000 + (Date.now() % 89999999));

    await page.goto(`${webBase}/plugins`, { waitUntil: 'domcontentloaded' });
    const qqCard = page.locator('section[aria-label="插件目录"] div.rounded-2xl').filter({ hasText: 'QQ插件' }).first();
    await qqCard.waitFor({ timeout: 12000 });
    const qqPrimary = qqCard.getByRole('button', { name: '配置', exact: true });
    await qqPrimary.click();
    const qqModal = page.locator('[role="dialog"]');
    await qqModal.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });

    // 4.1 QQ 插件配置 schema：填写机器人 QQ 号与随机监听端口
    const qqConfigEditor = qqModal.locator('[data-testid="plugin-instance-config"]');
    await qqConfigEditor.waitFor({ timeout: 10000 });
    await qqConfigEditor.getByLabel('机器人 QQ 号').fill('87654321');
    await qqConfigEditor.getByText('高级配置', { exact: true }).click();
    await qqConfigEditor.getByLabel('反向连接监听端口').fill(String(listenPort));
    await qqConfigEditor.getByRole('button', { name: '保存配置' }).click();
    await qqConfigEditor.getByText('配置已保存，下次启用时生效。', { exact: false }).waitFor({ timeout: 10000 });
    const qqCfgRow = (await db.query(`SELECT config, enabled, version FROM plugin_instances WHERE id=$1`, [qqInstanceId])).rows[0];
    check(
      'M15.3.2 QQ：schema 表单保存机器人 QQ 号与监听端口，实例仍保持停用',
      qqCfgRow?.config?.selfId === '87654321' && Number(qqCfgRow?.config?.listenPort) === listenPort && qqCfgRow?.enabled === false,
      JSON.stringify({ config: qqCfgRow?.config, enabled: qqCfgRow?.enabled }),
    );

    // 4.2 首次保存凭据 + 伙伴绑定 + 账号绑定
    await qqModal.getByLabel('OneBot HTTP 地址').fill('http://127.0.0.1:3010');
    await qqModal.getByLabel('Access Token').fill('QQ-TEST-TOKEN-1');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('连接已保存并绑定。启用前仍需通过预检。', { exact: false }).waitFor({ timeout: 10000 });
    let bindingInst = (await db.query(`SELECT platform_binding, version FROM plugin_instances WHERE id=$1`, [qqInstanceId])).rows[0];
    const boundConnectionId = bindingInst?.platform_binding?.connectionId;
    let conn = (await db.query(
      `SELECT id, connection_key, base_url, auth_type, secret_encrypted, secret_hint, config, version
       FROM connections WHERE tenant_id=$1 AND id=$2 AND kind='channel' AND deleted_at IS NULL`, [tenantId, boundConnectionId],
    )).rows[0];
    let connVersion = Number(conn?.version ?? 0);
    check(
      'M15.3.2 QQ：保存凭据生成/更新加密连接并版本化绑定实例，令牌不落普通配置',
      !!conn && conn.base_url === 'http://127.0.0.1:3010' && conn.auth_type === 'bearer' &&
        !!conn.secret_encrypted && !String(conn.secret_encrypted).includes('QQ-TEST-TOKEN-1') &&
        bindingInst?.platform_binding?.connectionId === conn.id && connVersion >= 1 &&
        !JSON.stringify(qqCfgRow?.config ?? {}).includes('QQ-TEST-TOKEN'),
      JSON.stringify({ conn: conn ? { ...conn, secret_encrypted: '[encrypted]' } : null, bindingInst, qqCfgRow }),
    );
    check('M15.3.2 QQ：页面/API 响应不泄露明文令牌', !((await page.locator('body').innerText()).includes('QQ-TEST-TOKEN-1')));

    const partnerSelect = qqModal.getByLabel('选择伙伴');
    if ((await partnerSelect.inputValue()) !== agentId) await partnerSelect.selectOption(agentId);
    await qqModal.getByRole('button', { name: '保存伙伴绑定' }).click();
    await qqModal.getByText('伙伴绑定已保存', { exact: true }).waitFor({ timeout: 8000 });
    const partnerBinding = (await db.query(
      `SELECT channel_key, agent_id, enabled FROM channel_agent_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, qqInstanceId],
    )).rows[0];
    check('M15.3.2 QQ：伙伴绑定真实保存，channel_key 使用 qq:<accountKey>', partnerBinding?.channel_key === 'qq:main' && partnerBinding?.agent_id === agentId && partnerBinding?.enabled === true, JSON.stringify(partnerBinding));

    await qqModal.getByLabel('你的 QQ 号').fill(qqExternalUser);
    await qqModal.getByRole('button', { name: '绑定我的账号' }).click();
    await qqModal.getByText('账号已绑定', { exact: true }).waitFor({ timeout: 8000 });
    const identity = (await db.query(
      `SELECT external_user_id, user_id FROM channel_identity_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2 AND external_user_id=$3`,
      [tenantId, qqInstanceId, qqExternalUser],
    )).rows[0];
    check('M15.3.2 QQ：账号绑定真实保存且指向当前登录用户', identity?.external_user_id === qqExternalUser && identity?.user_id === ownerId, JSON.stringify(identity));

    // 4.3 重新打开后持久化（不显示明文令牌）
    await qqModal.getByTestId('modal-close').click();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await qqCard.waitFor({ timeout: 12000 });
    await qqCard.getByRole('button', { name: '配置', exact: true }).click();
    await qqModal.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    await qqModal.getByLabel('OneBot HTTP 地址').waitFor({ timeout: 10000 });
    const reopenedUrl = await qqModal.getByLabel('OneBot HTTP 地址').inputValue();
    const reopenedToken = await qqModal.getByLabel('Access Token').inputValue();
    const reopenedBody = await qqModal.innerText();
    check(
      'M15.3.2 QQ：重新打开后地址/绑定/账号持久化，令牌框为空且提示留空保持',
      reopenedUrl === 'http://127.0.0.1:3010' && reopenedToken === '' && reopenedBody.includes('已保存，留空保持不变') &&
        reopenedBody.includes(qqExternalUser) && !reopenedBody.includes('QQ-TEST-TOKEN-1'),
      JSON.stringify({ reopenedUrl, reopenedToken, snippet: reopenedBody.slice(0, 700) }),
    );

    // 4.4 修改 URL 必须重新填写令牌或明确清除
    await qqModal.getByLabel('OneBot HTTP 地址').fill('http://127.0.0.1:3011');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('服务地址已改变，请重新填写访问令牌或明确清除旧令牌', { exact: false }).waitFor({ timeout: 5000 });
    const afterUrlGuard = (await db.query(`SELECT base_url, version FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：修改 URL 时必须重新填写令牌或明确清除旧令牌', afterUrlGuard?.base_url === 'http://127.0.0.1:3010' && afterUrlGuard?.version === connVersion, JSON.stringify(afterUrlGuard));

    await qqModal.getByLabel('OneBot HTTP 地址').fill('ftp://127.0.0.1:3011');
    await qqModal.getByLabel('Access Token').fill('QQ-INVALID-SCHEME');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('HTTP 地址须以 http:// 或 https:// 开头', { exact: false }).waitFor({ timeout: 5000 });
    const afterSchemeGuard = (await db.query(`SELECT base_url, version FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：非法凭据地址协议被拒绝且不写库', afterSchemeGuard?.base_url === 'http://127.0.0.1:3010' && afterSchemeGuard?.version === connVersion, JSON.stringify(afterSchemeGuard));

    // 4.5 版本冲突：外部先更新版本，当前页面保存触发 409
    const externalUpdate = await apiCall(apiBase, `/api/connections/${conn.id}`, {
      method: 'PUT', cookie, csrf,
      body: { expectedVersion: connVersion, baseUrl: 'http://127.0.0.1:3012', secret: 'QQ-TEST-TOKEN-2', authType: 'bearer', config: { wsUrl: '' } },
    });
    if (!externalUpdate.res.ok) throw new Error(`外部更新连接失败 ${externalUpdate.res.status}: ${externalUpdate.text.slice(0, 400)}`);
    await qqModal.getByLabel('OneBot HTTP 地址').fill('http://127.0.0.1:3013');
    await qqModal.getByLabel('Access Token').fill('QQ-UI-TOKEN-3');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('连接已被其他操作修改，请刷新后重试', { exact: false }).waitFor({ timeout: 8000 });
    const afterConflict = (await db.query(`SELECT base_url, version, secret_encrypted FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：并发版本冲突被真实 API 409 拒绝，页面显示冲突且不覆盖他人修改',
      afterConflict?.base_url === 'http://127.0.0.1:3012' && afterConflict?.version === connVersion + 1, JSON.stringify({ ...afterConflict, secret_encrypted: '[encrypted]' }));
    connVersion = Number(afterConflict.version);

    // 刷新后再次更新成功
    await qqModal.getByTestId('modal-close').click();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await qqCard.waitFor({ timeout: 12000 });
    await qqCard.getByRole('button', { name: '配置', exact: true }).click();
    await qqModal.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    await qqModal.getByLabel('OneBot HTTP 地址').fill('http://127.0.0.1:3013');
    await qqModal.getByLabel('Access Token').fill('QQ-TEST-TOKEN-3');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('连接已保存并绑定', { exact: false }).waitFor({ timeout: 10000 });
    connVersion += 1;
    const afterUpdate = (await db.query(`SELECT base_url, version, auth_type, secret_encrypted FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：刷新取得新版本后更新已有凭据成功（URL/密钥/版本递增，仍加密）',
      afterUpdate?.base_url === 'http://127.0.0.1:3013' && afterUpdate?.version === connVersion && afterUpdate?.auth_type === 'bearer' &&
        !!afterUpdate?.secret_encrypted && afterUpdate.secret_encrypted !== conn.secret_encrypted && !afterUpdate.secret_encrypted.includes('QQ-TEST-TOKEN-3'),
      JSON.stringify({ ...afterUpdate, secret_encrypted: '[encrypted]' }));

    // 4.6 明确清除旧令牌（使旧凭据失效），再重新设置
    await qqModal.getByText('清除已保存令牌', { exact: false }).click();
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('连接已保存并绑定', { exact: false }).waitFor({ timeout: 10000 });
    connVersion += 1;
    const afterClear = (await db.query(`SELECT base_url, version, auth_type, secret_encrypted FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：勾选清除旧令牌后真实清除密钥（失效旧凭据，auth_type=none）',
      afterClear?.auth_type === 'none' && afterClear?.secret_encrypted === null && afterClear?.version === connVersion, JSON.stringify({ ...afterClear, secret_encrypted: afterClear?.secret_encrypted ? '[encrypted]' : null }));
    await qqModal.getByLabel('Access Token').fill('QQ-TEST-TOKEN-4');
    await qqModal.getByRole('button', { name: '保存并绑定连接' }).click();
    await qqModal.getByText('连接已保存并绑定', { exact: false }).waitFor({ timeout: 10000 });
    connVersion += 1;
    const afterReset = (await db.query(`SELECT base_url, version, auth_type, secret_encrypted FROM connections WHERE id=$1`, [conn.id])).rows[0];
    check('M15.3.2 QQ：清除后重新填写令牌成功，凭据恢复 bearer 加密保存',
      afterReset?.auth_type === 'bearer' && !!afterReset?.secret_encrypted && afterReset?.version === connVersion, JSON.stringify({ ...afterReset, secret_encrypted: afterReset?.secret_encrypted ? '[encrypted]' : null }));

    // 4.7 预检 → 启用真实第一方插件进程 → 端口监听/凭据注入审计 → 连接诊断失败 → 重启 → 停用
    await qqModal.getByTestId('modal-close').click();
    const maintenanceSummary = page.locator('summary').filter({ hasText: '高级维护 · 安装版本、实例与额度' }).first();
    const maintenanceDetails = page.locator('details').filter({ has: maintenanceSummary }).first();
    if (!(await maintenanceDetails.evaluate((el) => el.open).catch(() => false))) await maintenanceSummary.click();
    const instCard = page.locator(`[data-instance-key="${qqInstanceKey}"]`).first();
    await instCard.waitFor({ timeout: 10000 });
    await instCard.getByRole('button', { name: '启用预检' }).click();
    const preflightPanel = instCard.locator('[data-testid^="preflight-"]');
    await preflightPanel.waitFor({ timeout: 10000 });
    const preflightText = await preflightPanel.innerText();
    check('M15.3.2 QQ：启用预检在第一方插件入口存在时通过', preflightText.includes('可启用') && !preflightText.includes('禁止启动'), preflightText.slice(0, 500));
    await instCard.getByRole('button', { name: '启用', exact: true }).click();
    await page.waitForFunction(
      (key) => {
        const card = document.querySelector(`[data-instance-key="${key}"]`);
        return !!card && (card.textContent || '').includes('已启用');
      },
      qqInstanceKey,
      { timeout: 15000 },
    );
    const enabledRow = (await db.query(`SELECT enabled, health FROM plugin_instances WHERE id=$1`, [qqInstanceId])).rows[0];
    const portOpen = await waitTcp(listenPort, true, 8000);
    const injectAudit = (await db.query(
      `SELECT metadata_redacted AS metadata FROM audit_records WHERE tenant_id=$1 AND action='channel.credential.injected' AND target_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, qqInstanceId],
    )).rows[0];
    check(
      'M15.3.2 QQ：启用后真实插件子进程运行并监听反向 WS 端口，凭据由宿主加密注入且审计不含密钥',
      enabledRow?.enabled === true && enabledRow?.health?.status === 'ok' && portOpen &&
        injectAudit?.metadata?.connectionId === conn.id && !JSON.stringify(injectAudit?.metadata ?? {}).includes('QQ-TEST-TOKEN-4'),
      JSON.stringify({ enabledRow, listenPort, portOpen, injectAudit }),
    );

    // 连接诊断：使用不可达端点，应返回失败而非伪装发送成功
    await qqCard.getByRole('button', { name: '配置', exact: true }).click();
    await qqModal.getByText('QQ插件 · 插件详情', { exact: true }).waitFor({ timeout: 10000 });
    await qqModal.getByText('连接诊断与测试', { exact: true }).click();
    await qqModal.getByLabel('目标 QQ 号或群号').fill('12345678');
    await qqModal.getByLabel('测试消息').fill('M1532 失败诊断测试');
    await qqModal.getByRole('button', { name: '测试发送' }).click();
    await qqModal.getByText('测试发送失败', { exact: false }).waitFor({ timeout: 20000 });
    const failedAudit = (await db.query(
      `SELECT outcome, reason_code FROM audit_records WHERE tenant_id=$1 AND action='channel.test_send' AND target_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, qqInstanceId],
    )).rows[0];
    const diagText = await qqModal.innerText();
    check('M15.3.2 QQ：不可达 OneBot 端点测试发送明确失败并写失败审计，不伪装成功',
      failedAudit?.outcome === 'failure' && !diagText.includes('服务端报告测试发送成功'), JSON.stringify({ failedAudit, diagText: diagText.slice(-600) }));

    // 真实重启插件
    const restartBtn = qqModal.getByRole('button', { name: '重启插件', exact: true });
    await restartBtn.waitFor({ timeout: 10000 });
    await restartBtn.click();
    await qqModal.getByText('重启请求已完成，请检查连接状态。', { exact: false }).waitFor({ timeout: 15000 });
    const portOpenAfterRestart = await waitTcp(listenPort, true, 8000);
    const healthResp = await apiCall(apiBase, `/api/plugins/instances/${qqInstanceId}/health`, { method: 'POST', cookie, csrf, body: {} });
    const enabledAfterRestart = (await db.query(`SELECT enabled, health FROM plugin_instances WHERE id=$1`, [qqInstanceId])).rows[0];
    check('M15.3.2 QQ：启用状态下真实重启插件成功，重启后端口仍监听且健康',
      portOpenAfterRestart && healthResp.res.ok && enabledAfterRestart?.enabled === true && enabledAfterRestart?.health?.status === 'ok',
      JSON.stringify({ portOpenAfterRestart, healthStatus: healthResp.status, health: healthResp.data, enabledAfterRestart }));

    // 停用
    await qqModal.getByTestId('modal-close').click();
    if (!(await maintenanceDetails.evaluate((el) => el.open).catch(() => false))) await maintenanceSummary.click();
    await instCard.getByRole('button', { name: '停用', exact: true }).click();
    await page.waitForFunction(
      (key) => {
        const card = document.querySelector(`[data-instance-key="${key}"]`);
        return !!card && (card.textContent || '').includes('已停用');
      },
      qqInstanceKey,
      { timeout: 15000 },
    );
    const disabledRow = (await db.query(`SELECT enabled FROM plugin_instances WHERE id=$1`, [qqInstanceId])).rows[0];
    const portClosed = await waitTcp(listenPort, false, 8000);
    check('M15.3.2 QQ：停用后插件进程停止监听', disabledRow?.enabled === false && portClosed, JSON.stringify({ disabledRow, portClosed }));

    // 4.8 API 真实重启后持久化（同一数据库与凭据，重新登录或沿用 cookie）
    stopApi();
    await sleep(600);
    await startServices();
    let postRestart = await apiCall(apiBase, '/api/auth/me', { cookie });
    if (!postRestart.res.ok) {
      const relogin = await apiCall(apiBase, '/api/auth/login', { method: 'POST', body: { username: USERNAME, password: PASSWORD } });
      if (relogin.res.ok) { cookie = relogin.cookie; csrf = relogin.data?.csrfToken || ''; }
      postRestart = await apiCall(apiBase, '/api/auth/me', { cookie });
    }
    const persistedConn = (await apiCall(apiBase, `/api/connections`, { cookie, csrf, agentId })).data?.items?.find((c) => c.id === conn.id);
    const persistedChannels = await apiCall(apiBase, '/api/channels/overview', { cookie, csrf, agentId });
    const persistedInst = (await apiCall(apiBase, '/api/plugins', { cookie, csrf, agentId })).data?.instances?.find((i) => i.id === qqInstanceId);
    const persistedBinding = (persistedChannels.data?.bindings ?? []).find((b) => b.plugin_instance_id === qqInstanceId);
    const persistedIdentity = (persistedChannels.data?.identities ?? []).find((i) => i.plugin_instance_id === qqInstanceId);
    check(
      'M15.3.2 QQ：真实重启 API 后凭据 URL/加密密钥、停用状态、伙伴绑定与账号绑定仍持久化',
      persistedConn?.baseUrl === 'http://127.0.0.1:3013' && persistedConn?.hasSecret === true &&
        persistedInst?.enabled === false && Number(persistedInst?.config?.listenPort) === listenPort &&
        persistedBinding?.channel_key === 'qq:main' && persistedIdentity?.external_user_id === qqExternalUser,
      JSON.stringify({ persistedConn, inst: persistedInst && { enabled: persistedInst.enabled, config: persistedInst.config }, persistedBinding, persistedIdentity }),
    );
  } catch (e) {
    check('M15.3.2 QQ 真实环境联调', false, e instanceof Error ? e.stack : String(e));
  }

  check('M15.3.2 无未捕获前端异常（pageerror）', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 5)));
  check('M15.3.2 无 API 5xx 响应', api5xx.length === 0, JSON.stringify(api5xx.slice(0, 5)));

  await ownerCtx.close().catch(() => undefined);
  const report = {
    generatedAt: new Date().toISOString(),
    head: process.env.GIT_HEAD || null,
    database: 'isolated PostgreSQL 16 + pgvector (VM)',
    scopeNote: '真实 Chromium/Playwright 点击 + 真实 API/Worker + 真实 PostgreSQL；模型为 fake/local 或 example.invalid 占位，OneBot/QQ 真实账号、真实模型/账单、真实 TTS、真实第三方容器沙箱未验证。',
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    failures,
    pageErrors,
    api5xx,
    results,
  };
  const reportPath = process.env.M1532_VERIFY_REPORT_PATH || join(root, 'docs/progress/m15.3.2-ui-verify.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[m1532-verify] 完成：${report.total} 项检查，失败 ${report.failed} 项`);
  if (failures.length) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error('[m1532-verify] 异常：', err);
  console.error(apiLogs.slice(-4000));
  process.exitCode = 1;
} finally {
  cleanup();
}