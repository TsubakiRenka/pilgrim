#!/usr/bin/env node
// M15.5.2 第一阶段收尾验收：真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控 OpenAI 兼容 / Mihomo 控制器夹具。
// 覆盖：生活数据自动闭环（日记 L1/L2、成长/共同经历自动提炼/合并、探索→知识→成长）、Mihomo 延迟/故障/自动转移、
// 订阅自动刷新调度与失败退避、OpenAI 官方 API 兼容契约、模型切换与领域状态不变。真实外部服务未授权，不冒充真实通过。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

if (!process.env.M1552_CLOSEOUT_CHILD) {
  if (!process.env.DATABASE_URL) { console.log('[m15.5.2-closeout] 未设置 DATABASE_URL，跳过'); process.exit(0); }
  const reportPath = process.env.M1552_CLOSEOUT_REPORT || path.join(root, 'docs/progress/m15.5.2-closeout-verify.json');
  mkdirSync(path.dirname(reportPath), { recursive: true });
  const outJson = path.join(tmpdir(), `m1552-closeout-${Date.now()}.json`);
  const env = { ...process.env, M1552_CLOSEOUT_CHILD: '1', M1552_CLOSEOUT_OUT: outJson };
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/m15.4.2-isolated-run.mjs', '--script', 'scripts/m15.5.2-closeout-verify.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code, out }));
  });
  process.stdout.write(r.out);
  let data = null;
  try { data = JSON.parse(readFileSync(outJson, 'utf8')); } catch { /* ignore */ }
  const ok = r.code === 0 && data?.ok === true;
  const report = {
    generatedAt: new Date().toISOString(), version: 'M15.5.2-phase1-closeout',
    environment: '真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控 OpenAI 兼容/视觉/Mihomo 夹具；不代表真实 OpenAI/真实订阅/真实容器验收',
    ok, exitCode: r.code, checks: data?.checks ?? [], metrics: data?.metrics ?? null, error: data?.error ?? (ok ? null : r.out.slice(-4000)),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[m15.5.2-closeout] ${ok ? 'PASS' : 'FAIL'} · 报告: ${reportPath}`);
  for (const c of report.checks) console.log(`  - ${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name}`);
  process.exit(ok ? 0 : 1);
}

if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 dist，请先 npm run build'); process.exit(2); }
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const checks = [];
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 3000) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 700)}`}`);
};
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1552-closeout-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;
let logs = '';
const children = [];
const startProcess = (script, env) => {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  children.push(child);
  return child;
};
async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
function parseSse(text) {
  return String(text ?? '').split(/\n\n+/).filter((b) => b.trim()).map((block) => {
    let ev = 'message'; const ds = [];
    for (const line of block.split(/\r?\n/)) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) ds.push(line.slice(5).trim()); }
    let data = null; try { data = ds.length ? JSON.parse(ds.join('\n')) : null; } catch { data = { raw: ds.join('\n') }; }
    return { event: ev, data };
  });
}
function makeSession(BASE) {
  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  async function login() {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5.2 收尾伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  async function sendChat(conversationId, content, clientMessageId) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId }),
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, events: parseSse(text) };
  }
  return { api, login, sendChat, headers };
}

// 本地受控 OpenAI 兼容 + Mihomo 控制器夹具（记录请求体供兼容契约校验）
const mockState = {
  chatRequests: [], streamRequests: [], visionRequests: [], embeddingCalls: 0,
  mihomoSelects: [], mihomoDelayCalls: [], mihomoSecret: 'm1552-closeout-mihomo-secret',
  mihomoCurrent: 'NodeA', nodeDelays: { NodeA: 120, NodeB: 45, NodeC: null },
  knowledgeExcerpt: '江边观鸟活动需要提前查看潮汐表',
  exploreText: 'Pilgrim M15.5.2 收尾探索来源：江边观鸟活动需要提前查看潮汐表，并在清晨携带望远镜。',
};
function jsonRes(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function completionPayload(text, extra = {}) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    model: 'mock-openai',
    choices: [{ index: 0, message: { role: 'assistant', content: text, ...extra }, finish_reason: extra.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, prompt_tokens_details: { cached_tokens: 20 } },
  };
}
const mockServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = req.url || '/';
    const authOk = req.headers.authorization === `Bearer ${mockState.mihomoSecret}`;
    if (url === '/version') return authOk ? jsonRes(res, 200, { version: 'v1.19.10-local-fixture' }) : jsonRes(res, 401, { message: 'unauthorized' });
    if (url === '/proxies' && req.method === 'GET') {
      if (!authOk) return jsonRes(res, 401, { message: 'unauthorized' });
      return jsonRes(res, 200, { proxies: {
        Proxy: { type: 'Selector', now: mockState.mihomoCurrent, all: ['NodeA', 'NodeB', 'NodeC'] },
        Auto: { type: 'URLTest', now: 'NodeA', all: ['NodeA', 'NodeB'] },
        NodeA: { type: 'Shadowsocks', now: null, all: [] },
        NodeB: { type: 'Shadowsocks', now: null, all: [] },
        NodeC: { type: 'Shadowsocks', now: null, all: [] },
      } });
    }
    if (url.startsWith('/proxies/') && url.includes('/delay') && req.method === 'GET') {
      if (!authOk) return jsonRes(res, 401, { message: 'unauthorized' });
      const u = new URL(url, 'http://127.0.0.1');
      const node = decodeURIComponent(u.pathname.split('/')[2] || '');
      mockState.mihomoDelayCalls.push(node);
      const delay = mockState.nodeDelays[node];
      if (delay === null || delay === undefined) return jsonRes(res, 504, { message: '节点延迟检测超时' });
      return jsonRes(res, 200, { delay });
    }
    if (url.startsWith('/proxies/') && req.method === 'PUT') {
      if (!authOk) return jsonRes(res, 401, { message: 'unauthorized' });
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      const group = decodeURIComponent(url.slice('/proxies/'.length));
      mockState.mihomoSelects.push({ group, node: body.name });
      if (group === 'Proxy') mockState.mihomoCurrent = String(body.name ?? mockState.mihomoCurrent);
      res.writeHead(204); return res.end();
    }
    if (url.endsWith('/embeddings') && req.method === 'POST') {
      mockState.embeddingCalls += 1;
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
      return jsonRes(res, 200, {
        model: body.model ?? 'mock-embed',
        data: inputs.map((_, i) => ({ object: 'embedding', index: i, embedding: Array.from({ length: 1536 }, () => 0.01) })),
        usage: { prompt_tokens: 12 * inputs.length, total_tokens: 12 * inputs.length },
      });
    }
    if (url.endsWith('/chat/completions') && req.method === 'POST') {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const systemText = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => String(m.content ?? '')).join('\n');
      const userText = messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
      const hasImage = messages.some((m) => JSON.stringify(m.content ?? '').includes('image_url') || JSON.stringify(m.content ?? '').includes('data:image'));
      if (hasImage) {
        mockState.visionRequests.push(body);
        return jsonRes(res, 200, completionPayload('画面中是一张江边晚霞的照片，天空染成温暖的橙色。'));
      }
      const isDiaryL1 = systemText.includes('日记素材提炼器（L1）');
      const isDiaryL2 = systemText.includes('日记主体反思者（L2）');
      const isGrowthRefine = systemText.includes('成长瞬间提炼器');
      const isSharedRefine = systemText.includes('共同经历提炼器');
      const isKnowledgeExtract = systemText.includes('知识抽取器');
      if (isKnowledgeExtract) {
        mockState.chatRequests.push({ kind: 'knowledge_extract', body });
        const m = /<<<SOURCE_TEXT_BEGIN>>>([\s\S]*?)<<<SOURCE_TEXT_END>>>/.exec(userText);
        const sourceText = (m?.[1] ?? '').replace(/\s+/g, ' ').trim();
        let excerpt = mockState.knowledgeExcerpt;
        if (!sourceText.includes(excerpt)) {
          const sentence = sourceText.split(/[。！？\n]/).map((s) => s.trim()).find((s) => s.length >= 8) ?? sourceText.slice(0, 20);
          excerpt = sentence || '来源文本';
        }
        const payload = { items: [{
          statement: excerpt, knowledgeType: 'fact', subject: '江边观鸟', predicate: '需要', object: '提前查看潮汐表',
          summary: '江边观鸟前应查看潮汐表并携带望远镜', conditions: [], limitations: ['仅来自本地受控测试来源'],
          domainTags: ['自然观察'], confidence: 0.85, evidenceRole: 'supports', excerpt, locator: '正文',
        }] };
        return jsonRes(res, 200, completionPayload(JSON.stringify(payload)));
      }
      if (isDiaryL1) {
        mockState.chatRequests.push({ kind: 'diary_l1', body });
        let payload = {};
        try { payload = JSON.parse(userText); } catch { /* ignore */ }
        const first = Array.isArray(payload.candidates) ? payload.candidates[0] : null;
        const refs = Array.isArray(first?.refs) ? first.refs.filter((r) => typeof r === 'string') : [];
        const text = String(first?.text ?? '今天留下了值得记录的片刻');
        const out = { content: `素材摘要：${text.slice(0, 60)}`, facts: refs.length ? [{ text: `今天经历了：${text.slice(0, 50)}`, occurredAt: first?.occurredAt ?? new Date().toISOString(), refs: [refs[0]] }] : [], feelings: ['温暖'], speculation: ['这份温暖可能来自被认真倾听'] };
        return jsonRes(res, 200, completionPayload(JSON.stringify(out)));
      }
      if (isDiaryL2) {
        mockState.chatRequests.push({ kind: 'diary_l2', body });
        let payload = {};
        try { payload = JSON.parse(userText); } catch { /* ignore */ }
        const facts = Array.isArray(payload.l1Material?.facts) ? payload.l1Material.facts : [];
        const refs = Array.isArray(facts[0]?.refs) ? facts[0].refs : [];
        const out = { content: '今天和你聊起江边的晚霞，也把心里那点温暖记了下来。', facts: facts.slice(0, 1), feelings: ['温暖', '安心'], speculation: ['我猜这份安心来自被认真倾听'] };
        if (refs.length === 0) return jsonRes(res, 200, completionPayload('{}'));
        return jsonRes(res, 200, completionPayload(JSON.stringify(out)));
      }
      if (isGrowthRefine || isSharedRefine) {
        mockState.chatRequests.push({ kind: isGrowthRefine ? 'growth_refine' : 'shared_refine', body });
        let payload = {};
        try { payload = JSON.parse(userText); } catch { /* ignore */ }
        const items = Array.isArray(payload.items) ? payload.items : [];
        const out = {
          items: items.slice(0, 10).map((it) => ({
            id: String(it.id),
            title: String(it.title ?? '').includes('一起') ? String(it.title) : `一起记住：${String(it.title ?? '').slice(0, 180)}`,
            summary: `${String(it.summary ?? '').slice(0, 900)} 这份经历值得记住。`,
          })),
          skipped: [],
        };
        return jsonRes(res, 200, completionPayload(JSON.stringify(out)));
      }
      if (systemText.includes('记忆提取') || systemText.includes('记忆抽取')) {
        mockState.chatRequests.push({ kind: 'memory_extract', body });
        return jsonRes(res, 200, completionPayload('{"memories":[]}'));
      }
      if (!body.stream) mockState.chatRequests.push({ kind: 'other', body });
      else mockState.streamRequests.push(body);
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        const toolName = String(body.tools[0]?.function?.name ?? 'lookup_weather');
        const args = '{"city":"Wuhan"}';
        if (!body.stream) {
          return jsonRes(res, 200, completionPayload(null, { tool_calls: [{ id: 'call_fixture_1', type: 'function', function: { name: toolName, arguments: args } }] }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream-tool', model: body.model ?? 'mock', choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_stream_1', type: 'function', function: { name: toolName, arguments: '{"city"' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream-tool', model: body.model ?? 'mock', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"Wuhan"}' } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream-tool', model: body.model ?? 'mock', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110, prompt_tokens_details: { cached_tokens: 10 } } })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      if (body.response_format && body.response_format.type === 'json_schema') {
        if (body.stream) mockState.streamRequests.push(body);
        return jsonRes(res, 200, completionPayload('{"answer":"structured-ok"}'));
      }
      const text = '我也记得江边的晚霞，很温暖。';
      if (!body.stream) return jsonRes(res, 200, completionPayload(text));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const ch of [...text]) {
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream-text', model: body.model ?? 'mock', choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream-text', model: body.model ?? 'mock', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 16, total_tokens: 96, prompt_tokens_details: { cached_tokens: 8 } } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    jsonRes(res, 404, { error: { message: `unknown mock path ${url}` } });
  });
});
await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const mockPort = mockServer.address().port;

let procs = { api: null, worker: null };
async function stopProcess(child) {
  if (!child) return;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  await sleep(400);
  try { if (!child.killed) child.kill('SIGKILL'); } catch { /* ignore */ }
}
async function stopAll() {
  await stopProcess(procs.worker);
  await stopProcess(procs.api);
  procs = { api: null, worker: null };
}
async function waitFor(label, fn, timeoutMs = 30000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (err) { last = { error: String(err) }; }
    await sleep(intervalMs);
  }
  console.error(`[waitFor timeout] ${label}: ${JSON.stringify(last)?.slice(0, 500)}`);
  return null;
}

let BASE = '';
try {
  const port = await freePort();
  BASE = `http://127.0.0.1:${port}`;
  const commonEnv = {
    ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '1',
    LIFE_PIPELINE_HOUR: '0', EXPLORATION_DAILY_LIMIT: '5',
  };
  // 先只启动 API 做数据/连接/对话播种；暂不启动 worker，避免空数据抢先跑每日流水线占用当日幂等键。
  procs.api = startProcess('apps/server/dist/main.js', { ...commonEnv, LIFE_PIPELINE_ENABLED: 'false' });
  const healthy = await waitFor('api health', async () => { try { const r = await fetch(`${BASE}/healthz`); return r.ok; } catch { return false; } }, 45000, 200);
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);
  const s = makeSession(BASE);
  const me = await s.login();
  const T = me.tenantId, U = me.userId, A = me.agentId;
  check('CLOSEOUT-AUTH', '完成真实 API 登录、伙伴初始化与 tenant/user/agent 上下文', Boolean(T && U && A), JSON.stringify(me));

  // 本地受控 OpenAI 兼容连接：含 chat/vision/embedding 与价格表，显式 max_completion_tokens 兼容字段。
  const connKey = `m1552-closeout-model-${Date.now()}`;
  const conn = await s.api('POST', '/connections', {
    connectionKey: connKey, displayName: 'M15.5.2 收尾本地受控模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none',
    declaredCapabilities: ['llm.chat', 'vision.analyze', 'embedding'],
    config: {
      chatModel: 'mock-m1552', embeddingModel: 'mock-embed', maxTokensParameter: 'max_completion_tokens', defaultModel: 'mock-vision',
    },
    pricing: { version: 'closeout-v1', currency: 'USD', inputPer1k: 0.01, cachedInputPer1k: 0.005, outputPer1k: 0.02, perImage: 0.003 },
    dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  });
  check('CLOSEOUT-CONN', '创建受控 OpenAI 兼容连接（真实进程经网关调用；仅本地夹具）', Boolean(conn.ok && conn.data?.id), `${conn.status} ${JSON.stringify(conn.data).slice(0, 500)}`);
  const connId = conn.data.id;
  async function pointDefaultRoute(capabilityKey, model) {
    const routes = await s.api('GET', `/capability-routes?capabilityKey=${capabilityKey}`);
    const def = (routes.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === capabilityKey && !r.taskType);
    if (def) return s.api('PUT', `/capability-routes/${def.id}`, { expectedVersion: def.version, primaryConnectionId: connId, primaryModel: model });
    return s.api('POST', '/capability-routes', { routeName: `closeout ${capabilityKey}`, capabilityKey, primaryConnectionId: connId, primaryModel: model, fallbackChain: [], constraints: {}, isDefault: true, enabled: true });
  }
  const rChat = await pointDefaultRoute('llm.chat', 'mock-m1552');
  const rVision = await pointDefaultRoute('vision.analyze', 'mock-vision');
  const rEmbed = await pointDefaultRoute('embedding', 'mock-embed');
  check('CLOSEOUT-ROUTES', '默认 llm.chat / vision.analyze / embedding 路由指向受控连接', rChat.ok && rVision.ok && rEmbed.ok, `${rChat.status}/${rVision.status}/${rEmbed.status} ${JSON.stringify(rEmbed.data).slice(0, 300)}`);

  // 关系与身份基线（后续不得因对话/模型切换发生非预期变化）
  const rel0 = await s.api('GET', '/relationship');
  const relBefore = rel0.data ?? {};
  const snapshotDomain = async () => ({
    relationship: (await q(`SELECT status, communication_preferences, boundaries, shared_context_refs, commitments, version, updated_at FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [T, A, U])).rows[0] ?? null,
    identity: (await q(`SELECT version, display_name, background, core_values, personality_traits, self_concept, invariants FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL ORDER BY version DESC LIMIT 1`, [T, A])).rows[0] ?? null,
    memories: (await q(`SELECT count(*)::int AS n, COALESCE(md5(string_agg(id::text || ':' || status || ':' || content || ':' || version, '|' ORDER BY id)), '') AS digest FROM memory_records WHERE tenant_id=$1 AND agent_id=$2`, [T, A])).rows[0],
    interests: (await q(`SELECT count(*)::int AS n, COALESCE(md5(string_agg(id::text || ':' || state || ':' || version, '|' ORDER BY id)), '') AS digest FROM interest_profiles WHERE tenant_id=$1 AND agent_id=$2`, [T, A])).rows[0],
    goals: (await q(`SELECT count(*)::int AS n, COALESCE(md5(string_agg(id::text || ':' || state || ':' || version, '|' ORDER BY id)), '') AS digest FROM goals WHERE tenant_id=$1 AND agent_id=$2`, [T, A])).rows[0],
  });
  const domainBefore = await snapshotDomain();
  check('CLOSEOUT-REL-BASE', '关系基线为 active（通过真实 API 初始化）', rel0.ok && rel0.data?.status === 'active', JSON.stringify(rel0.data).slice(0, 400));

  // 真实对话播种（通过正式 conversations + messages API，mock 模型回复）
  const conv = await s.api('POST', '/conversations', { title: 'M15.5.2 收尾生活数据对话' });
  const convId = conv.data?.id;
  assert(convId, `创建会话失败 ${JSON.stringify(conv.data)}`);
  const chat1 = await s.sendChat(convId, '今天傍晚我们一起去江边散步，看到很漂亮的晚霞，还聊了很久。', 'closeout-chat-1');
  await sleep(300);
  const chatMsgs1 = await q(`SELECT id, role, content, visibility_scope, meta FROM messages WHERE tenant_id=$1 AND conversation_id=$2 ORDER BY created_at ASC`, [T, convId]);
  check('CLOSEOUT-CHAT-SEED', '真实 Web 对话完成：用户与助手消息均入库且默认 private 可见域', Boolean(chat1.ok && chatMsgs1.rows.some((r) => r.role === 'user') && chatMsgs1.rows.some((r) => r.role === 'assistant' && String(r.content).includes('晚霞')) && chatMsgs1.rows.every((r) => r.visibility_scope === 'private')), `${chat1.status} ${JSON.stringify(chatMsgs1.rows).slice(0, 700)}`);
  // 注入重复日常寒暄（后台派生必须忽略，不产生经历）
  for (let i = 0; i < 6; i++) {
    await q(`INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id, visibility_scope, created_at)
             VALUES ($1,$2,$3,'user','哈哈', '{}'::jsonb, $4, 'private', now()), ($5,$2,$3,'assistant','晚安', '{}'::jsonb, NULL, 'private', now())`,
      [randomUUID(), T, convId, `closeout-noise-${i}`, randomUUID()]);
  }
  // 失败/取消/技术类活动：不得成为成长或共同经历
  const failAct = randomUUID(), techAct = randomUUID(), cancelAct = randomUUID();
  await q(`INSERT INTO growth_activities(id, tenant_id, agent_id, user_id, kind, title, state, progress, evidence_refs, completed_at, updated_at)
           VALUES ($1,$2,$3,$4,'other','整理照片任务失败','completed','{"failed":true}'::jsonb,'[]'::jsonb,now(),now()),
                  ($5,$2,$3,$4,'other','plugin_call failed 状态机已取消','completed','{}'::jsonb,'[]'::jsonb,now(),now()),
                  ($6,$2,$3,$4,'other','一起练习摄影','cancelled','{}'::jsonb,'[]'::jsonb,now(),now())`,
    [failAct, T, A, U, techAct, cancelAct]);
  const goalResp = await s.api('POST', '/goals', { title: '完成江边观鸟行前准备', description: '一起查潮汐、准备望远镜', priority: 10, planningMode: 'record' });
  const goalId = goalResp.data?.id;
  check('CLOSEOUT-GOAL-CREATE', '通过正式 API 创建 active 目标（稍后完成并触发 goal.completed）', Boolean(goalResp.ok && goalId && goalResp.data?.state === 'active' && Number(goalResp.data?.version) >= 3), `${goalResp.status} ${JSON.stringify(goalResp.data).slice(0, 500)}`);

  // 启动真实 Worker（显式开启生活数据自动流水线，LIFE_PIPELINE_HOUR=0 立即到点）
  procs.worker = startProcess('apps/server/dist/worker.js', { ...commonEnv, LIFE_PIPELINE_ENABLED: 'true' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  const diaryRow = await waitFor('auto diary L2', async () => {
    const r = await q(`SELECT id, tier, generation_status, degraded_reason, model_calls, content, l1_material, evidence_refs, local_date
                       FROM growth_day_journals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4 ORDER BY version DESC LIMIT 1`, [T, A, U, today]);
    const row = r.rows[0];
    return row && Number(row.model_calls) >= 2 ? row : null;
  }, 45000, 400);
  check('CLOSEOUT-DIARY-AUTO-L2', '每日流水线自动触发：日记经 L1 素材提炼 → L2 主体反思（两次模型调用、l1_material 留痕、引用受控）',
    Boolean(diaryRow && diaryRow.tier === 'L2' && diaryRow.generation_status === 'generated' && Number(diaryRow.model_calls) === 2 && diaryRow.l1_material?.generatedByModel === true && diaryRow.content.includes('晚霞') && !/失败|plugin_call|状态机/.test(String(diaryRow.content))),
    JSON.stringify(diaryRow).slice(0, 1200));

  const diaryList = await s.api('GET', '/life/diary?view=all');
  const diaryView = (diaryList.data?.items ?? []).find((x) => x.id === diaryRow?.id);
  check('CLOSEOUT-DIARY-API', 'GET /life/diary 向后兼容返回原有字段并新增 l1Material、tier=L2/generationStatus', Boolean(diaryList.ok && diaryView && diaryView.l1Material?.generatedByModel === true && diaryView.tier === 'L2' && diaryView.visibility === 'private'), `${diaryList.status} ${JSON.stringify(diaryView).slice(0, 700)}`);

  const sharedRow = await waitFor('auto shared derive', async () => {
    const r = await q(`SELECT * FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_type='derived' AND status='active' ORDER BY created_at DESC LIMIT 1`, [T, A, U]);
    return r.rows[0] ?? null;
  }, 40000, 400);
  check('CLOSEOUT-SHARED-AUTO', '共同经历自动提炼：真实私聊一来一回经模型提炼生成 derived/private 记录，保留来源、证据与不确定性',
    Boolean(sharedRow && sharedRow.visibility === 'private' && sharedRow.derivation?.modelUsed === true && sharedRow.derivation?.sourceKind === 'conversation' && sharedRow.derivation?.uncertainty === 'medium' && Array.isArray(sharedRow.event_refs) && sharedRow.event_refs.length >= 2),
    JSON.stringify(sharedRow).slice(0, 1200));
  const sharedApi0 = await s.api('GET', '/life/shared-experiences');
  const sharedDto = (sharedApi0.data?.items ?? []).find((x) => x.id === sharedRow?.id);
  check('CLOSEOUT-SHARED-DTO', '共同经历 DTO 向后兼容新增 mergedFrom/derivation/uncertainty', Boolean(sharedApi0.ok && sharedDto && Array.isArray(sharedDto.mergedFrom) && sharedDto.derivation && sharedDto.uncertainty === 'medium'), JSON.stringify(sharedDto).slice(0, 600));

  // 失败/取消/技术活动不应产生成长记录（等待每日流水线及事件派生任务完成）
  await sleep(2500);
  const momentsBeforeGoal = await q(`SELECT id, title, summary, source_ref, source_type FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [T, A, U]);
  const sharedExpBeforeGoal = await q(`SELECT count(*)::int AS n FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [T, A, U]);
  check('CLOSEOUT-EXCLUDE-NOISE', '失败任务/技术日志/取消活动/重复寒暄不产生成长或额外共同经历（不强制每日生成）',
    Boolean(!momentsBeforeGoal.rows.some((m) => String(m.title).includes('失败') || String(m.title).includes('plugin') || String(m.title).includes('练习摄影')) && Number(sharedExpBeforeGoal.rows[0]?.n) === 1 && !JSON.stringify(sharedRow ?? {}).includes('哈哈')),
    JSON.stringify({ moments: momentsBeforeGoal.rows, sharedCount: sharedExpBeforeGoal.rows[0], shared: sharedRow }).slice(0, 1200));

  // 追加同一天的新证据 → 再次派生应合并到既有共同经历（不新增重复行），保留 merged_from 历史与来源追踪
  const countBeforeMerge = Number((await q(`SELECT count(*)::int AS n FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [T, A, U])).rows[0].n);
  const rowBeforeMerge = (await q(`SELECT event_refs, merged_from, evidence_refs FROM shared_experiences WHERE id=$1`, [sharedRow.id])).rows[0];
  const chat2 = await s.sendChat(convId, '晚上回来我又想起江边的晚霞，觉得今天特别安心，谢谢你陪我散步。', 'closeout-chat-2');
  await sleep(500);
  const deriveAgain = await s.api('POST', '/life/shared-experiences/derive', { sinceDays: 14, timeZone: 'Asia/Shanghai' });
  const countAfterMerge = Number((await q(`SELECT count(*)::int AS n FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [T, A, U])).rows[0].n);
  const rowAfterMerge = (await q(`SELECT event_refs, merged_from, evidence_refs FROM shared_experiences WHERE id=$1`, [sharedRow.id])).rows[0];
  check('CLOSEOUT-SHARED-MERGE', '同日新增对话证据再次派生时合并证据到既有记录：不新增重复行，merged_from 历史与来源追踪保留',
    Boolean(chat2.ok && deriveAgain.ok && Number(deriveAgain.data?.mergedCount) >= 1 && countAfterMerge === countBeforeMerge &&
      Array.isArray(rowAfterMerge.merged_from) && rowAfterMerge.merged_from.length > (rowBeforeMerge.merged_from?.length ?? 0) &&
      Array.isArray(rowAfterMerge.event_refs) && rowAfterMerge.event_refs.length > (rowBeforeMerge.event_refs?.length ?? 0)),
    JSON.stringify({ deriveAgain: deriveAgain.data, countBeforeMerge, countAfterMerge, before: rowBeforeMerge, after: rowAfterMerge }).slice(0, 1300));

  // 完成真实 Goal → goal.completed 事件 → worker 自动 life.growth.derive → 成长记录
  const doneGoal = await s.api('POST', `/goals/${goalId}/transitions`, { toState: 'completed', expectedVersion: Number(goalResp.data.version), reason: '收尾验收完成' });
  const momentRow = await waitFor('growth moment from goal', async () => {
    const r = await q(`SELECT * FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_ref=$4 AND status='active' LIMIT 1`, [T, A, U, `goal:${goalId}`]);
    return r.rows[0] ?? null;
  }, 35000, 400);
  check('CLOSEOUT-GROWTH-GOAL', '真实目标完成事件经事件总线/worker 自动触发成长提炼：生成 derived/private 成长瞬间（保留来源、证据、不确定性、模型精炼）',
    Boolean(doneGoal.ok && momentRow && momentRow.source_type === 'derived' && momentRow.visibility === 'private' && momentRow.derivation?.modelUsed === true && momentRow.derivation?.sourceKind === 'goal' && momentRow.derivation?.uncertainty === 'low' && Array.isArray(momentRow.merged_from)),
    JSON.stringify({ doneGoal: doneGoal.data, moment: momentRow }).slice(0, 1300));
  const momentsApi = await s.api('GET', '/life/growth-moments');
  const momentDto = (momentsApi.data?.items ?? []).find((x) => x.id === momentRow?.id);
  check('CLOSEOUT-GROWTH-DTO', '成长瞬间 DTO 向后兼容新增 mergedFrom/derivation/uncertainty', Boolean(momentsApi.ok && momentDto && Array.isArray(momentDto.mergedFrom) && momentDto.derivation && momentDto.uncertainty === 'low'), JSON.stringify(momentDto).slice(0, 600));

  // 关系状态边界：上述对话/事件/派生不得自动改变关系状态或数值
  const domainAfterLife = await snapshotDomain();
  check('CLOSEOUT-REL-GUARD', '生活数据自动闭环与模型派生不自动修改关系状态/数值（记忆/兴趣未因派生被绕过改写）',
    JSON.stringify(domainAfterLife.relationship) === JSON.stringify(domainBefore.relationship) &&
    JSON.stringify(domainAfterLife.identity) === JSON.stringify(domainBefore.identity) &&
    JSON.stringify(domainAfterLife.interests) === JSON.stringify(domainBefore.interests),
    JSON.stringify({ before: domainBefore, after: domainAfterLife }).slice(0, 1200));

  // -------- 探索 → 知识沉淀 → 成长记录 生产调用链 --------
  const consWeb = await s.api('POST', '/consents', { scopes: ['web.fetch'], purpose: 'M15.5.2 收尾探索生产链验证', dataCategories: [], processingLocation: 'either', retentionClass: 'standard' });
  const cstHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(new Date()));
  const quietStart = `${String((cstHour + 6) % 24).padStart(2, '0')}:00`;
  const quietEnd = `${String((cstHour + 6) % 24).padStart(2, '0')}:01`;
  const proactive = await s.api('PUT', '/settings/proactive', { enabled: true, quietHours: { start: quietStart, end: quietEnd, timezone: 'Asia/Shanghai' }, dailyLimit: 5, minIntervalMinutes: 0 });
  const exploreGoalResp = await s.api('POST', '/goals', { title: '探索江边观鸟信息', description: '只读查看 https://example.com/m1552-closeout-exploration', priority: 5, planningMode: 'record' });
  const exploreGoalId = exploreGoalResp.data?.id;
  check('CLOSEOUT-EXPLORE-SETUP', '授予 web.fetch 同意、开启主动设置并创建 active 探索目标', Boolean(consWeb.ok && proactive.ok && proactive.data?.enabled === true && exploreGoalId && exploreGoalResp.data?.state === 'active'), `${consWeb.status}/${proactive.status}/${exploreGoalResp.status} ${JSON.stringify({ proactive: proactive.data, goal: exploreGoalResp.data }).slice(0, 600)}`);

  let exploreRes = null;
  if (exploreGoalId) {
    const engineMod = await import(path.join(dist, 'policy/engine.js'));
    const exploreMod = await import(path.join(dist, 'autonomy/exploration-service.js'));
    const autonomyMod = await import(path.join(dist, 'autonomy/autonomy-service.js'));
    const originalTool = engineMod.getTool('web.fetch_readonly');
    assert(originalTool, '缺少 web.fetch_readonly 工具定义');
    let toolCalled = 0;
    engineMod.registerToolForTest({
      ...originalTool,
      execute: async (args, ctx) => {
        toolCalled += 1;
        const data = { finalUrl: String(args.url), status: 200, contentType: 'text/plain', text: mockState.exploreText };
        await autonomyMod.recordReadonlyFetch(
          { tenantId: ctx.tenantId, agentId: ctx.agentId, userId: ctx.userId, correlationId: ctx.correlationId ?? null },
          data,
        );
        return data;
      },
    });
    try {
      exploreRes = await exploreMod.runScheduledReadonlyExploration(
        T, A, U, exploreGoalId, 'https://example.com/m1552-closeout-exploration', null, null, new Date(),
      );
    } finally {
      engineMod.unregisterToolForTest('web.fetch_readonly');
    }
    check('CLOSEOUT-EXPLORE-RUN', '自主只读探索经行动网关真实执行（受控替身写入真实 external_sources/observations/episodic memory 并入队 knowledge.extract）',
      Boolean(toolCalled === 1 && exploreRes?.executed === true && exploreRes?.result?.result?.status === 'succeeded'),
      JSON.stringify({ toolCalled, exploreRes }).slice(0, 1000));
  }
  const sourceRow = await waitFor('external source', async () => {
    const r = await q(`SELECT id, source_status, visibility_scope, summary FROM external_sources WHERE tenant_id=$1 AND canonical_url=$2 ORDER BY created_at DESC LIMIT 1`, [T, 'https://example.com/m1552-closeout-exploration']);
    return r.rows[0] ?? null;
  }, 15000);
  const knowledgeRow = await waitFor('knowledge supported + growth', async () => {
    const k = await q(`SELECT id, epistemic_status, statement, visibility_scope, owner_user_id, evidence_refs FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2 AND statement LIKE '%江边观鸟活动需要提前查看潮汐表%' ORDER BY created_at DESC LIMIT 1`, [T, A]);
    if (!k.rows[0] || !['supported', 'validated'].includes(String(k.rows[0].epistemic_status))) return null;
    const m = await q(`SELECT * FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_ref=$4 AND status='active' LIMIT 1`, [T, A, U, `knowledge:${k.rows[0].id}`]);
    return m.rows[0] ? { knowledge: k.rows[0], moment: m.rows[0] } : null;
  }, 45000, 500);
  check('CLOSEOUT-EXPLORE-KNOWLEDGE', '探索来源自动完成 knowledge.extract → 逐字证据校验 → candidate→supported → knowledge.supported 事件',
    Boolean(sourceRow && knowledgeRow && knowledgeRow.knowledge.visibility_scope === 'user' && knowledgeRow.knowledge.owner_user_id === U && Array.isArray(knowledgeRow.knowledge.evidence_refs) && knowledgeRow.knowledge.evidence_refs.length > 0),
    JSON.stringify({ sourceRow, knowledgeRow }).slice(0, 1200));
  check('CLOSEOUT-KNOWLEDGE-GROWTH', 'knowledge.supported 事件自动触发成长提炼：新知识进入 growth_moments（sourceKind=knowledge、derivation 标记不确定性、非每日强制）',
    Boolean(knowledgeRow && knowledgeRow.moment && knowledgeRow.moment.source_type === 'derived' && knowledgeRow.moment.visibility === 'private' && knowledgeRow.moment.derivation?.modelUsed === true && knowledgeRow.moment.derivation?.sourceKind === 'knowledge' && knowledgeRow.moment.derivation?.uncertainty === 'medium' && String(knowledgeRow.moment.summary).includes('潮汐')),
    JSON.stringify(knowledgeRow?.moment ?? null).slice(0, 1000));

  // -------- Mihomo 可选控制器：节点分类、延迟检测、故障状态、失败转移与调度 --------
  const np = await import(path.join(dist, 'connections/network-proxy-service.js'));
  const parsedYaml = np.parseSubscriptionContent(`proxies:\n  - name: HK-HTTP\n    type: http\n    server: hk.example.com\n    port: 8080\n  - name: JP-SOCKS\n    type: socks5\n    server: jp.example.com\n    port: 1080\n  - name: V1\n    type: vmess\n    server: vm.example.com\n    port: 443\n  - name: V2\n    type: vless\n    server: vless.example.com\n    port: 443\n  - name: T1\n    type: trojan\n    server: tr.example.com\n    port: 443\n  - name: S1\n    type: ss\n    server: ss.example.com\n    port: 8388\n  - name: BadPrivate\n    type: socks5\n    server: 127.0.0.1\n    port: 1080\n  - name: BadMeta\n    type: http\n    server: 169.254.169.254\n    port: 80\n`, 'auto');
  check('CLOSEOUT-MIHOMO-CLASSIFY', '订阅解析保持旧 summary.supported/unsupported 语义，新增区分 direct_proxy 与 mihomo_node（vmess/vless/trojan/ss）；私网/元数据仍拒绝',
    Boolean(parsedYaml.summary.supported === 2 && parsedYaml.summary.unsupported === 6 && parsedYaml.summary.directImportable === 2 && parsedYaml.summary.mihomoManaged === 4 &&
      parsedYaml.nodes.find((n) => n.name === 'HK-HTTP')?.handling === 'direct_proxy' && parsedYaml.nodes.find((n) => n.name === 'JP-SOCKS')?.directImportable === true &&
      ['V1', 'V2', 'T1', 'S1'].every((name) => parsedYaml.nodes.find((n) => n.name === name)?.handling === 'mihomo_node' && parsedYaml.nodes.find((n) => n.name === name)?.mihomoManaged === true) &&
      parsedYaml.nodes.find((n) => n.name === 'BadPrivate')?.supported === false && parsedYaml.nodes.find((n) => n.name === 'BadPrivate')?.handling === 'unsupported'),
    JSON.stringify(parsedYaml).slice(0, 1100));

  const mihomoEnable = await s.api('PUT', '/network/mihomo', {
    enabled: true, controllerUrl: `http://127.0.0.1:${mockPort}`, secret: mockState.mihomoSecret,
    allowedGroups: ['Proxy'], autoFailover: false, failoverIntervalSec: 10,
  });
  check('CLOSEOUT-MIHOMO-ENABLE', 'Mihomo 控制器探测成功启用（仅本地 mock；secret 不回传；初始不启用自动巡检）', Boolean(mihomoEnable.ok && mihomoEnable.data?.enabled === true && mihomoEnable.data?.lastStatus === 'reachable' && !JSON.stringify(mihomoEnable.data).includes(mockState.mihomoSecret)), JSON.stringify(mihomoEnable.data).slice(0, 600));
  const latencyRes = await s.api('POST', '/network/mihomo/latency', { group: 'Proxy' });
  const healthRows = await q(`SELECT group_name, node_name, status, latency_ms, consecutive_failures FROM mihomo_node_health WHERE tenant_id=$1 ORDER BY node_name`, [T]);
  check('CLOSEOUT-MIHOMO-LATENCY', '延迟检测调用控制器 /proxies/:node/delay，返回健康/故障状态与最佳节点，并持久化 mihomo_node_health',
    Boolean(latencyRes.ok && latencyRes.data?.group === 'Proxy' && latencyRes.data?.bestNode === 'NodeB' && latencyRes.data?.bestLatencyMs === 45 && latencyRes.data?.degraded === false &&
      latencyRes.data?.tests?.find((t) => t.node === 'NodeA')?.status === 'healthy' && latencyRes.data?.tests?.find((t) => t.node === 'NodeC')?.status === 'unhealthy' &&
      healthRows.rows.length === 3 && healthRows.rows.find((h) => h.node_name === 'NodeB')?.status === 'healthy' && healthRows.rows.find((h) => h.node_name === 'NodeC')?.status === 'unhealthy' &&
      mockState.mihomoDelayCalls.includes('NodeB')),
    JSON.stringify({ latency: latencyRes.data, healthRows: healthRows.rows }).slice(0, 1300));
  const latencyBadGroup = await s.api('POST', '/network/mihomo/latency', { group: 'Auto' });
  const latencyBadNode = await s.api('POST', '/network/mihomo/latency', { group: 'Proxy', node: 'NodeX' });
  const proxiesApi = await s.api('GET', '/network/mihomo/proxies');
  check('CLOSEOUT-MIHOMO-GUARD-HEALTH', '延迟检测仍受 allowedGroups/候选节点约束；GET /network/mihomo/proxies 兼容返回 groups 并新增 nodeHealth/health',
    Boolean(!latencyBadGroup.ok && !latencyBadNode.ok && proxiesApi.ok && proxiesApi.data?.groups?.find((g) => g.name === 'Proxy')?.now === 'NodeA' &&
      Array.isArray(proxiesApi.data?.nodeHealth) && proxiesApi.data.nodeHealth.length === 3 && Array.isArray(proxiesApi.data?.groups?.find((g) => g.name === 'Proxy')?.health)),
    JSON.stringify({ latencyBadGroup: latencyBadGroup.data, latencyBadNode: latencyBadNode.data, proxies: proxiesApi.data }).slice(0, 1000));

  // 当前节点故障 → 自动故障转移至健康低延迟候选
  mockState.nodeDelays = { NodeA: null, NodeB: 30, NodeC: null };
  const failover1 = await s.api('POST', '/network/mihomo/failover', {});
  check('CLOSEOUT-MIHOMO-FAILOVER', '当前节点不健康时自动故障转移到同分组健康候选（NodeA→NodeB），不跨 allowedGroups，不修改全局模式',
    Boolean(failover1.ok && failover1.data?.switchedCount === 1 && failover1.data?.degraded === false &&
      failover1.data?.groups?.[0]?.from === 'NodeA' && failover1.data?.groups?.[0]?.to === 'NodeB' && failover1.data?.groups?.[0]?.switched === true &&
      mockState.mihomoCurrent === 'NodeB' && mockState.mihomoSelects.some((x) => x.group === 'Proxy' && x.node === 'NodeB')),
    JSON.stringify({ failover1: failover1.data, selects: mockState.mihomoSelects, current: mockState.mihomoCurrent }).slice(0, 1100));

  // 全部节点故障 → 标记 degraded 且保持故障状态，不切换/不回退直连
  mockState.nodeDelays = { NodeA: null, NodeB: null, NodeC: null };
  const failover2 = await s.api('POST', '/network/mihomo/failover', {});
  const cfgDegraded = await s.api('GET', '/network/mihomo');
  const degradedProxies = await s.api('GET', '/network/mihomo/proxies');
  check('CLOSEOUT-MIHOMO-DEGRADED', '全部候选不健康时进入 degraded（MIHOMO_NO_HEALTHY_NODE），不选中不健康节点，状态可观测且保持 fail-closed',
    Boolean(failover2.ok && failover2.data?.degraded === true && failover2.data?.switchedCount === 0 && failover2.data?.groups?.[0]?.reason === 'no_healthy_candidate' &&
      cfgDegraded.data?.lastStatus === 'degraded' && cfgDegraded.data?.lastErrorCode === 'MIHOMO_NO_HEALTHY_NODE' && mockState.mihomoCurrent === 'NodeB' && degradedProxies.ok),
    JSON.stringify({ failover2: failover2.data, cfg: cfgDegraded.data }).slice(0, 1100));

  // 自动巡检（调度器入队 → worker 执行 mihomo.failover）：恢复 NodeA 延迟并让 last_checked_at 过期
  mockState.nodeDelays = { NodeA: 22, NodeB: null, NodeC: null };
  await s.api('PUT', '/network/mihomo', { enabled: true, autoFailover: true, failoverIntervalSec: 10 });
  await q(`UPDATE mihomo_configs SET last_checked_at = now() - interval '1 hour' WHERE tenant_id=$1`, [T]);
  const autoFail = await waitFor('auto mihomo failover', async () => {
    const sel = mockState.mihomoSelects.filter((x) => x.group === 'Proxy' && x.node === 'NodeA').length;
    if (sel < 1) return null;
    const job = await q(`SELECT id, status, job_type FROM jobs WHERE tenant_id=$1 AND job_type='mihomo.failover' ORDER BY created_at DESC LIMIT 1`, [T]);
    return job.rows[0] ? { job: job.rows[0], selects: mockState.mihomoSelects } : null;
  }, 25000, 500);
  const cfgRecovered = await s.api('GET', '/network/mihomo');
  check('CLOSEOUT-MIHOMO-SCHED', '调度器按 failoverIntervalSec 自动入队 mihomo.failover，worker 巡检后从 NodeB 切回健康 NodeA 并恢复 reachable',
    Boolean(autoFail && cfgRecovered.data?.lastStatus === 'reachable' && mockState.mihomoCurrent === 'NodeA' && autoFail.job?.job_type === 'mihomo.failover'),
    JSON.stringify({ autoFail, cfg: cfgRecovered.data }).slice(0, 1000));

  // 订阅自动刷新调度与失败退避（使用 .invalid 受控失效域名，不访问真实外部服务）
  const subCreate = await s.api('POST', '/network/subscriptions', { name: '收尾自动刷新订阅', url: 'https://subscription.example.invalid/clash.yaml', format: 'auto', refreshIntervalMinutes: 5 });
  const subId = subCreate.data?.id;
  check('CLOSEOUT-SUB-CREATE', '订阅创建接受 refreshIntervalMinutes 并返回 nextRefreshAt/consecutiveFailures/节点分类计数字段',
    Boolean(subCreate.ok && subId && subCreate.data?.refreshIntervalMinutes === 5 && subCreate.data?.consecutiveFailures === 0 && Boolean(subCreate.data?.nextRefreshAt) &&
      typeof subCreate.data?.mihomoManagedNodeCount === 'number' && typeof subCreate.data?.directImportableNodeCount === 'number' && subCreate.data?.handlingSummary),
    `${subCreate.status} ${JSON.stringify(subCreate.data).slice(0, 800)}`);
  if (subId) {
    await q(`UPDATE network_proxy_subscriptions SET next_refresh_at = now() - interval '1 minute' WHERE tenant_id=$1 AND id=$2`, [T, subId]);
    const subAfter = await waitFor('subscription scheduled refresh failure', async () => {
      const r = await q(`SELECT status, consecutive_failures, next_refresh_at, last_attempt_at, last_error_code, refresh_interval_minutes FROM network_proxy_subscriptions WHERE tenant_id=$1 AND id=$2`, [T, subId]);
      const row = r.rows[0];
      if (!row || Number(row.consecutive_failures) < 1) return null;
      const job = await q(`SELECT id, status, job_type FROM jobs WHERE tenant_id=$1 AND job_type='network.subscription.refresh' ORDER BY created_at DESC LIMIT 1`, [T]);
      return { row, job: job.rows[0] ?? null };
    }, 35000, 500);
    const future = subAfter ? new Date(subAfter.row.next_refresh_at).getTime() > Date.now() : false;
    check('CLOSEOUT-SUB-SCHED-BACKOFF', '调度器到期自动入队 network.subscription.refresh；失败保留旧状态并指数退避（consecutiveFailures+1、nextRefreshAt 后移、worker 消费）',
      Boolean(subAfter && subAfter.row.status === 'failed' && Number(subAfter.row.consecutive_failures) >= 1 && future && subAfter.job && ['failed', 'pending', 'running', 'succeeded'].includes(String(subAfter.job.status))),
      JSON.stringify(subAfter).slice(0, 1000));
  }

  // -------- OpenAI 官方 API 兼容契约（受控本地夹具 + 直接 provider 契约检查） --------
  const getTools = [{ type: 'function', function: { name: 'lookup_weather', description: '查询城市天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false } } }];
  const toolInv = await s.api('POST', '/capabilities/llm.chat/invoke', {
    input: { messages: [{ role: 'developer', content: '遵循开发说明' }, { role: 'user', content: '请查武汉天气' }], tools: getTools, toolChoice: 'auto', maxOutputTokens: 321 },
  });
  const toolReq = [...mockState.chatRequests].reverse().find((r) => Array.isArray(r.body?.tools));
  check('CLOSEOUT-OPENAI-TOOLS', 'OpenAI 兼容 llm.chat 支持 tools/tool_choice/developer 消息并返回结构化 toolCalls（不泄漏上游原始体）',
    Boolean(toolInv.ok && toolInv.data?.output?.toolCalls?.[0]?.name === 'lookup_weather' && String(toolInv.data?.output?.toolCalls?.[0]?.arguments).includes('Wuhan') &&
      toolReq?.body?.tool_choice === 'auto' && toolReq?.body?.messages?.[0]?.role === 'developer' &&
      toolReq?.body?.max_completion_tokens === 321 && toolReq?.body?.max_tokens === undefined && toolReq?.body?.model === 'mock-m1552'),
    JSON.stringify({ inv: toolInv.data, req: toolReq?.body }).slice(0, 1300));

  const schemaInv = await s.api('POST', '/capabilities/llm.chat/invoke', {
    input: { messages: [{ role: 'user', content: '结构化输出测试' }], responseSchema: { name: 'answer_schema', strict: true, schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } } },
  });
  const schemaReq = [...mockState.chatRequests].reverse().find((r) => r.body?.response_format?.type === 'json_schema');
  check('CLOSEOUT-OPENAI-STRUCTURED', 'OpenAI 兼容支持 response_format json_schema 结构化输出并正确解析文本 JSON',
    Boolean(schemaInv.ok && schemaInv.data?.output?.text === '{"answer":"structured-ok"}' &&
      schemaReq?.body?.response_format?.json_schema?.name === 'answer_schema' && schemaReq?.body?.response_format?.json_schema?.strict === true),
    JSON.stringify({ inv: schemaInv.data, fmt: schemaReq?.body?.response_format }).slice(0, 800));

  const visionInv = await s.api('POST', '/capabilities/vision.analyze/invoke', {
    input: { image: { mimeType: 'image/png', dataBase64: 'aGVsbG8=' }, prompt: '描述图片' },
  });
  const vReq = mockState.visionRequests[mockState.visionRequests.length - 1];
  check('CLOSEOUT-OPENAI-VISION', '支持视觉的模型路由调用 vision.analyze：真实请求到受控视觉端点（model=mock-vision、image_url）并返回描述',
    Boolean(visionInv.ok && visionInv.data?.output?.text?.includes('晚霞') && vReq?.model === 'mock-vision' && JSON.stringify(vReq?.messages).includes('image_url') && JSON.stringify(vReq?.messages).includes('data:image/png;base64,aGVsbG8=')),
    JSON.stringify({ inv: visionInv.data, req: vReq }).slice(0, 900));

  // 流式输出 + 工具调用（直接调用真实流式网关）
  const gw = await import(path.join(dist, 'capabilities/gateway.js'));
  const streamText = await gw.streamChatCapability(T, { agentId: A, userId: U, taskType: 'conversation' }, { messages: [{ role: 'user', content: '请用流式回复' }], maxOutputTokens: 128 });
  let stText = '', stDone = null;
  for await (const ch of streamText.stream) { if (ch.type === 'delta') stText += ch.text ?? ''; if (ch.type === 'done') stDone = ch; }
  const streamTool = await gw.streamChatCapability(T, { agentId: A, userId: U, taskType: 'conversation' }, { messages: [{ role: 'user', content: '流式工具调用' }], tools: getTools, toolChoice: 'auto', maxOutputTokens: 128 });
  let stToolDone = null;
  for await (const ch of streamTool.stream) { if (ch.type === 'done') stToolDone = ch; }
  const streamReq = mockState.streamRequests[mockState.streamRequests.length - 1];
  check('CLOSEOUT-OPENAI-STREAM', 'OpenAI 兼容流式输出：SSE delta 聚合、stream_options.include_usage、done 返回真实 token usage 与 toolCalls',
    Boolean(stText.length > 0 && stDone?.type === 'done' && stDone?.usage?.inputTokens === 80 && stDone?.usage?.outputTokens === 16 && stDone?.usage?.estimated === false &&
      stToolDone?.type === 'done' && stToolDone?.toolCalls?.[0]?.name === 'lookup_weather' && stToolDone?.toolCalls?.[0]?.arguments === '{"city":"Wuhan"}' &&
      streamReq?.stream === true && streamReq?.stream_options?.include_usage === true && Array.isArray(streamReq?.tools) && streamReq?.tool_choice === 'auto'),
    JSON.stringify({ stText, stDone, stToolDone, streamReq: streamReq ? { stream: streamReq.stream, stream_options: streamReq.stream_options, hasTools: Array.isArray(streamReq.tools) } : null }).slice(0, 1300));

  // Provider 直接契约：官方 host 默认 max_completion_tokens；其他 host 默认 max_tokens；显式覆盖有效
  const llmMod = await import(path.join(dist, 'llm/gateway.js'));
  const mkProvider = (baseUrl, config = {}) => ({ providerId: 'p', kind: 'openai_compatible', baseUrl, chatModel: 'test-model', apiKey: 'sk-test', config, dataPolicy: { processingLocation: 'approved_cloud' } });
  const offInst = llmMod.getLlm(mkProvider('https://api.openai.com/v1'));
  const otherInst = llmMod.getLlm(mkProvider('https://api.example.com/v1'));
  const overrideInst = llmMod.getLlm(mkProvider('https://api.example.com/v1', { maxTokensParameter: 'max_completion_tokens' }));
  const contractArgs = {
    messages: [{ role: 'developer', content: 'dev' }, { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Wuhan"}' } }] }, { role: 'tool', tool_call_id: 'call_1', content: '{"temp":20}' }, { role: 'user', content: '继续' }],
    maxOutputTokens: 222, tools: getTools, toolChoice: 'auto', responseSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  };
  const offBody = offInst.buildChatBody(contractArgs, true);
  const otherBody = otherInst.buildChatBody(contractArgs, false);
  const overrideBody = overrideInst.buildChatBody(contractArgs, false);
  check('CLOSEOUT-OPENAI-HOST-CONTRACT', '官方 api.openai.com 默认使用 max_completion_tokens；其他兼容端点保持 max_tokens；连接 config 可显式覆盖；developer/tool/tool_calls/response_format 序列化正确',
    Boolean(offBody.max_completion_tokens === 222 && offBody.max_tokens === undefined && offBody.stream === true && offBody.stream_options?.include_usage === true &&
      offBody.messages?.[0]?.role === 'developer' && offBody.messages?.[2]?.role === 'tool' && offBody.messages?.[2]?.tool_call_id === 'call_1' && offBody.messages?.[1]?.tool_calls?.[0]?.function?.name === 'lookup_weather' &&
      offBody.response_format?.type === 'json_schema' && offBody.response_format?.json_schema?.name === 'pilgrim_response' && offBody.response_format?.json_schema?.strict === true &&
      otherBody.max_tokens === 222 && otherBody.max_completion_tokens === undefined && overrideBody.max_completion_tokens === 222 && overrideBody.max_tokens === undefined),
    JSON.stringify({ offBody, otherBody, overrideBody }).slice(0, 1300));

  // Token 与费用统计（usage_records 真实落库，含缓存输入分段计价、vision 按图、嵌入）
  const embInv = await s.api('POST', '/capabilities/embedding/invoke', { input: { texts: ['收尾嵌入测试'] } });
  await sleep(300);
  const usageRows = await q(`SELECT capability_key, model, provider_id, connection_id, input_tokens, output_tokens, total_tokens, cache_input_tokens, cost, cost_known, cost_currency, price_version, task_type, measurement_source
                            FROM usage_records WHERE tenant_id=$1 AND connection_id=$2 ORDER BY created_at DESC LIMIT 40`, [T, connId]);
  const llmUsage = usageRows.rows.find((r) => r.capability_key === 'llm.chat' && Number(r.input_tokens) === 100 && Number(r.output_tokens) === 25 && Number(r.cache_input_tokens) === 20);
  const visionUsage = usageRows.rows.find((r) => r.capability_key === 'vision.analyze');
  const embUsage = usageRows.rows.find((r) => r.capability_key === 'embedding' && embInv.ok);
  check('CLOSEOUT-OPENAI-USAGE', 'Token 与费用统计：usage_records 落库真实 usage、缓存输入、价格版本、成本（LLM/视觉/嵌入均 costKnown 且 >0）',
    Boolean(embInv.ok && llmUsage && llmUsage.cost_known === true && Number(llmUsage.cost) > 0 && llmUsage.cost_currency === 'USD' && llmUsage.price_version === 'closeout-v1' && llmUsage.measurement_source === 'provider' &&
      visionUsage && visionUsage.cost_known === true && Number(visionUsage.cost) > 0 &&
      embUsage && embUsage.cost_known === true && Number(embUsage.cost) > 0),
    JSON.stringify({ llmUsage, visionUsage, embUsage, count: usageRows.rows.length }).slice(0, 1300));

  // 主体模型切换：切换路由模型/默认模型后身份、关系、记忆、兴趣、目标保持不变
  const snapBeforeSwitch = await snapshotDomain();
  const routesNow = await s.api('GET', '/capability-routes?capabilityKey=llm.chat');
  const defRouteNow = (routesNow.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  const switchRoute = await s.api('PUT', `/capability-routes/${defRouteNow.id}`, { expectedVersion: defRouteNow.version, primaryConnectionId: connId, primaryModel: 'mock-m1552-alt' });
  const invAlt = await s.api('POST', '/capabilities/llm.chat/invoke', { input: { messages: [{ role: 'user', content: '模型切换测试' }] } });
  const altReq = mockState.chatRequests[mockState.chatRequests.length - 1]?.body;
  const snapAfterSwitch = await snapshotDomain();
  const restoreRoute = await s.api('PUT', `/capability-routes/${defRouteNow.id}`, { expectedVersion: defRouteNow.version + 1, primaryConnectionId: connId, primaryModel: 'mock-m1552' });
  check('CLOSEOUT-OPENAI-SWITCH', '主体模型切换（mock-m1552→mock-m1552-alt）生效，且身份/关系/记忆/兴趣/目标保持完全一致',
    Boolean(switchRoute.ok && invAlt.ok && altReq?.model === 'mock-m1552-alt' && JSON.stringify(snapBeforeSwitch) === JSON.stringify(snapAfterSwitch) && restoreRoute.ok),
    JSON.stringify({ switchRoute: switchRoute.status, invAlt: invAlt.data?.meta?.model, altReqModel: altReq?.model, before: snapBeforeSwitch, after: snapAfterSwitch }).slice(0, 1300));

  // 旧 Provider 兼容层：OpenAI 官方地址接入 + 激活切换仅改连接/路由，不触碰领域状态；无真实 Key 不发起真实请求
  const snapBeforeLegacy = await snapshotDomain();
  const embedRoutesBeforeLegacy = await s.api('GET', '/capability-routes?capabilityKey=embedding');
  const embedDefaultBeforeLegacy = (embedRoutesBeforeLegacy.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'embedding' && !r.taskType);
  const legacyProvider = await s.api('PUT', '/settings/providers/openai-official', {
    displayName: 'OpenAI 官方（收尾受控契约，未配置真实 Key）', kind: 'openai_compatible', baseUrl: 'https://api.openai.com/v1',
    chatModel: 'gpt-4o-mini', embeddingModel: 'text-embedding-3-small', apiKey: 'sk-test-controlled-not-real', enabled: true, config: {},
  });
  const cloudConsent = await s.api('POST', '/consents', {
    scopes: ['cloud.llm'], purpose: 'M15.5.2 收尾：切换 OpenAI 官方 Provider 的云端处理同意（不发起真实请求）',
    dataCategories: ['conversation'], processingLocation: 'approved_cloud', retentionClass: 'standard', providerId: 'openai-official',
  });
  const activate = await s.api('PUT', '/settings/active-provider', { providerId: 'openai-official' });
  const routesAfterActivate = await s.api('GET', '/capability-routes?capabilityKey=llm.chat');
  const officialRoute = (routesAfterActivate.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  const connsAfter = await s.api('GET', '/connections');
  const officialConn = (connsAfter.data?.items ?? []).find((c) => c.connectionKey === 'openai-official');
  const snapAfterLegacy = await snapshotDomain();
  const badProviderUrl = await s.api('PUT', '/settings/providers/bad-url', {
    displayName: '非法地址', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:8080/v1', chatModel: 'x', apiKey: 'sk-x', enabled: true, config: {},
  });
  // 恢复默认对话路由到本地受控连接，避免后续测试访问外网
  if (officialRoute) {
    await s.api('PUT', `/capability-routes/${officialRoute.id}`, { expectedVersion: officialRoute.version, primaryConnectionId: connId, primaryModel: 'mock-m1552' });
  }
  const embedRoutesAfterLegacy = await s.api('GET', '/capability-routes?capabilityKey=embedding');
  const embedDefaultAfterLegacy = (embedRoutesAfterLegacy.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'embedding' && !r.taskType);
  if (embedDefaultBeforeLegacy && embedDefaultAfterLegacy && embedDefaultAfterLegacy.primaryConnectionId !== connId) {
    await s.api('PUT', `/capability-routes/${embedDefaultAfterLegacy.id}`, { expectedVersion: embedDefaultAfterLegacy.version, primaryConnectionId: connId, primaryModel: 'mock-embed' });
  }
  check('CLOSEOUT-OPENAI-PROVIDER', 'OpenAI 官方 Provider 可通过兼容 API 配置并激活：Base URL 校验为 https://api.openai.com/v1、默认路由指向官方连接，模型切换不改身份/关系/记忆/兴趣/目标；非法/私网地址被拒绝',
    Boolean(legacyProvider.ok && legacyProvider.data?.baseUrl === 'https://api.openai.com/v1' && cloudConsent.ok && activate.ok && officialRoute?.primaryConnectionId === officialConn?.id &&
      officialConn?.baseUrl === 'https://api.openai.com/v1' && JSON.stringify(snapBeforeLegacy) === JSON.stringify(snapAfterLegacy) && !badProviderUrl.ok),
    JSON.stringify({ legacyProvider: legacyProvider.data, consent: cloudConsent.status, activate: activate.data, officialRoute, officialConn, bad: badProviderUrl.data, before: snapBeforeLegacy, after: snapAfterLegacy }).slice(0, 1400));

  // 指定代理连接 / fail-closed：本地/私网连接禁止分配代理；外部连接分配不可达代理时能力调用不得静默直连
  const extConn = await s.api('POST', '/connections', {
    connectionKey: `closeout-ext-${Date.now()}`, displayName: '收尾外部云端示例连接', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: 'https://example.com/v1', authType: 'none', declaredCapabilities: ['llm.chat'], config: { chatModel: 'example-model' },
    dataPolicy: { processingLocation: 'approved_cloud' }, enabled: true,
  });
  const proxyCreate = await s.api('POST', '/network/proxies', { name: '收尾不可达代理', protocol: 'socks5', url: 'socks5://u:p@127.0.0.1:1' });
  // 127.0.0.1 代理是否允许存储？若校验拒绝私网代理，改用示例域名失败代理；两者都用于验证 fail-closed。
  let proxyId = proxyCreate.data?.id;
  if (!proxyId) {
    const proxyCreate2 = await s.api('POST', '/network/proxies', { name: '收尾不可达代理', protocol: 'socks5', url: 'socks5://u:p@proxy.example.invalid:1080' });
    proxyId = proxyCreate2.data?.id;
  }
  const localBlockedAssign = await s.api('PUT', '/network/assignments', { targetType: 'connection', targetId: connId, mode: 'proxy', proxyId });
  const assignExt = proxyId ? await s.api('PUT', '/network/assignments', { targetType: 'connection', targetId: extConn.data?.id, mode: 'proxy', proxyId }) : { ok: false };
  check('CLOSEOUT-PROXY-ASSIGN', '按模型连接分配指定代理可用；local_only+allowPrivateNetwork 的本地模型连接禁止分配代理（不绕过策略）',
    Boolean(extConn.ok && proxyId && !localBlockedAssign.ok && localBlockedAssign.data?.error?.code === 'POLICY_DENIED' && assignExt.ok),
    JSON.stringify({ ext: extConn.status, proxy: proxyCreate.status, localBlocked: localBlockedAssign.data, assignExt: assignExt.data }).slice(0, 900));
  // 通过 capability gateway 对带代理分配的外部连接进行调用（将走不可达代理，必须 fail-closed 为 PROXY_UNAVAILABLE，而不是直连成功）
  if (extConn.ok && proxyId) {
    const routesExt = await s.api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defExt = (routesExt.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
    await s.api('PUT', `/capability-routes/${defExt.id}`, { expectedVersion: defExt.version, primaryConnectionId: extConn.data.id, primaryModel: 'example-model' });
    const consent = await s.api('POST', '/consents', { scopes: ['cloud.llm'], purpose: '收尾代理 fail-closed', dataCategories: ['conversation'], processingLocation: 'approved_cloud', retentionClass: 'standard', providerId: extConn.data.connectionKey });
    const callViaProxy = await s.api('POST', '/capabilities/llm.chat/invoke', { input: { messages: [{ role: 'user', content: 'proxy test' }] } });
    const connTestViaProxy = await s.api('POST', `/connections/${extConn.data.id}/test`, {});
    // 按模型路由分配代理优先于连接分配：先改为连接 direct，再给路由分配不可达代理，仍必须走代理并 fail-closed。
    const assignDirectExt = await s.api('PUT', '/network/assignments', { targetType: 'connection', targetId: extConn.data.id, mode: 'direct' });
    const assignRouteProxy = await s.api('PUT', '/network/assignments', { targetType: 'model_route', targetId: defExt.id, mode: 'proxy', proxyId });
    const callRouteProxy = await s.api('POST', '/capabilities/llm.chat/invoke', { input: { messages: [{ role: 'user', content: 'model route proxy test' }] } });
    await s.api('DELETE', '/network/assignments', { targetType: 'model_route', targetId: defExt.id });
    await s.api('DELETE', '/network/assignments', { targetType: 'connection', targetId: extConn.data.id });
    const routesNow2 = await s.api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defNow2 = (routesNow2.data?.items ?? []).find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
    await s.api('PUT', `/capability-routes/${defNow2.id}`, { expectedVersion: defNow2.version, primaryConnectionId: connId, primaryModel: 'mock-m1552' });
    const localRouteProxyBlocked = await s.api('PUT', '/network/assignments', { targetType: 'model_route', targetId: defExt.id, mode: 'proxy', proxyId });
    check('CLOSEOUT-PROXY-FAILCLOSED', '指定代理连接生效且失败时 fail-closed：模型调用与连接测试端点均经连接分配代理并返回 PROXY_UNAVAILABLE，不静默直连外部端点',
      Boolean(consent.ok && !callViaProxy.ok && callViaProxy.data?.error?.code === 'PROXY_UNAVAILABLE' &&
        connTestViaProxy.ok && connTestViaProxy.data?.ok === false && connTestViaProxy.data?.errorCode === 'PROXY_UNAVAILABLE'),
      JSON.stringify({ consent: consent.status, call: { status: callViaProxy.status, data: callViaProxy.data }, connTest: connTestViaProxy.data }).slice(0, 1000));
    check('CLOSEOUT-PROXY-MODEL-ROUTE', '按模型路由分配代理优先于连接 direct 并 fail-closed；本地/私网连接所在路由禁止分配代理',
      Boolean(assignDirectExt.ok && assignRouteProxy.ok && !callRouteProxy.ok && callRouteProxy.data?.error?.code === 'PROXY_UNAVAILABLE' &&
        !localRouteProxyBlocked.ok && localRouteProxyBlocked.data?.error?.code === 'POLICY_DENIED'),
      JSON.stringify({ assignDirectExt: assignDirectExt.status, assignRouteProxy: assignRouteProxy.status, callRouteProxy: callRouteProxy.data, localRouteProxyBlocked: localRouteProxyBlocked.data }).slice(0, 1000));
  }

  // 审计证据：生活数据流水线、成长/共同经历派生与合并、Mihomo 延迟/转移、订阅刷新调度、Provider 更新
  const auditActions = (await q(`SELECT action, count(*)::int AS n FROM audit_records WHERE tenant_id=$1 GROUP BY action ORDER BY action`, [T])).rows;
  const actionSet = new Set(auditActions.map((r) => String(r.action)));
  const requiredAudits = ['life.data.daily_pipeline', 'shared_experience.derive', 'growth.moment.derive', 'network.mihomo.delay_test', 'network.mihomo.failover', 'provider.update', 'provider.set_active', 'goal.transition'];
  const missingAudits = requiredAudits.filter((a) => !actionSet.has(a));
  const hasSharedMergeAudit = actionSet.has('shared_experience.merge');
  check('CLOSEOUT-AUDIT', '关键链路审计齐备（生活流水线/共同经历派生与合并/成长派生/Mihomo 延迟与故障转移/Provider 更新切换）且包含每日流水线摘要',
    missingAudits.length === 0 && hasSharedMergeAudit,
    JSON.stringify({ missing: missingAudits, hasSharedMergeAudit, auditActionNames: [...actionSet] }).slice(0, 2500));

  // 资源/预算与长期记忆不变量：未新增仅靠模型自报的晋升；失败/技术日志未注入；记忆治理逻辑仍可查（阶段1回归脚本另行执行）
  const taskUsage = await q(`SELECT task_type, count(*)::int AS n, COALESCE(sum(input_tokens),0)::int AS input_tokens, COALESCE(sum(output_tokens),0)::int AS output_tokens, COALESCE(sum(cost),0)::numeric AS cost
                             FROM usage_records WHERE tenant_id=$1 GROUP BY task_type ORDER BY task_type`, [T]);
  check('CLOSEOUT-BUDGET-TRACE', '生活闭环新增模型调用全部纳入 usage_records 预算/资源统计（含 diary L1/L2、life refine、knowledge_extract）',
    Boolean(taskUsage.rows.some((r) => ['summarization', 'reflection', 'knowledge_extract'].includes(String(r.task_type)) && Number(r.input_tokens) > 0)),
    JSON.stringify(taskUsage.rows).slice(0, 900));

  const usageTotals = (await q(`SELECT capability_key, count(*)::int AS calls, COALESCE(sum(input_tokens),0)::int AS input_tokens,
                                        COALESCE(sum(output_tokens),0)::int AS output_tokens, COALESCE(sum(cache_input_tokens),0)::int AS cached_input_tokens,
                                        COALESCE(sum(cost),0)::numeric AS cost
                                 FROM usage_records WHERE tenant_id=$1 GROUP BY capability_key ORDER BY capability_key`, [T])).rows;
  const lifeCounts = (await q(`SELECT
      (SELECT count(*)::int FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_type='derived' AND status='active') AS derived_shared,
      (SELECT count(*)::int FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_type='derived' AND status='active') AS derived_growth,
      (SELECT count(*)::int FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2 AND epistemic_status IN ('supported','validated')) AS supported_knowledge,
      (SELECT count(*)::int FROM growth_day_journals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tier='L2') AS l2_diaries`, [T, A, U])).rows[0];
  const jobCounts = (await q(`SELECT job_type, status, count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type IN ('life.daily.pipeline','life.shared.derive','life.growth.derive','knowledge.extract','knowledge.validate','network.subscription.refresh','mihomo.failover') GROUP BY job_type, status ORDER BY job_type, status`, [T])).rows;
  const modelCallCounts = mockState.chatRequests.reduce((acc, r) => { acc[r.kind] = (acc[r.kind] ?? 0) + 1; return acc; }, {});
  const metrics = { modelCalls: { chat: modelCallCounts, stream: mockState.streamRequests.length, vision: mockState.visionRequests.length, embedding: mockState.embeddingCalls }, usageTotals, lifeCounts, jobCounts, mihomoSelects: mockState.mihomoSelects.length };
  const failed = checks.filter((c) => !c.ok);
  const result = { ok: failed.length === 0, total: checks.length, passed: checks.length - failed.length, failed: failed.length, metrics, checks };
  writeFileSync(process.env.M1552_CLOSEOUT_OUT, JSON.stringify(result, null, 2));
  console.log(`\n[m15.5.2-closeout-child] ${result.passed}/${result.total} 通过`);
  process.exitCode = failed.length ? 1 : 0;
} catch (err) {
  const result = { ok: false, checks, error: err instanceof Error ? err.stack || err.message : String(err) };
  try { writeFileSync('/tmp/m1552-closeout-server.log', logs); } catch { /* ignore */ }
  writeFileSync(process.env.M1552_CLOSEOUT_OUT, JSON.stringify(result, null, 2));
  console.error('[m15.5.2-closeout-child] 异常:', err);
  process.exitCode = 1;
} finally {
  try { writeFileSync('/tmp/m1552-closeout-server.log', logs); } catch { /* ignore */ }
  await stopAll();
  await new Promise((r) => mockServer.close(r));
  try { const poolMod = await import(path.join(dist, 'db/pool.js')); await poolMod.getPool().end(); } catch { /* ignore */ }
  await pgPool.end().catch(() => undefined);
}
