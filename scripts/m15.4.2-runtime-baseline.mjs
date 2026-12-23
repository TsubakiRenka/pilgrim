#!/usr/bin/env node
// M15.4.2 R4 成本/运行基线测量脚本（同输入、同模型配置、同本地受控 mock provider）：
// 可在当前工作树或修复前 worktree 上运行：PILGRIM_ROOT=/path/to/tree DATABASE_URL=... node scripts/m15.4.2-runtime-baseline.mjs
// 输出请求数、token、平均/P50 延迟、失败率、成本已知/未知、积压、来源头清理结果，供前后对照。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(process.env.PILGRIM_ROOT || defaultRoot);
const dist = path.join(repoRoot, 'apps/server/dist');
if (!existsSync(path.join(dist, 'main.js'))) { console.error(`缺少 ${repoRoot} 的 server dist`); process.exit(2); }
if (!process.env.DATABASE_URL) { console.log('[m15.4.2-runtime-baseline] 未设置 DATABASE_URL，跳过'); process.exit(0); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const children = [];
let logs = '';
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1542-bench-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(DATA_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function startProcess(script, env) {
  const child = spawn(process.execPath, [script], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  children.push(child);
  return child;
}
async function freePort() { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }

async function main() {
  const apiPort = Number(process.env.TEST_PORT || (await freePort()));
  const BASE = `http://127.0.0.1:${apiPort}`;
  const sharedEnv = { ...process.env, NODE_ENV: 'test', PORT: String(apiPort), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: process.env.CONTEXT_ENGINE || 'unified' };
  const RUNS = Number(process.env.BENCH_RUNS || 5);
  const streamQueue = [];
  const llmLog = [];
  const mock = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      const sys = String((body.messages || []).find((m) => m.role === 'system')?.content ?? '');
      const kind = sys.includes('记忆提取器') ? 'memory_extraction' : body.stream ? 'conversation_stream' : 'other';
      llmLog.push({ model: body.model, stream: body.stream === true, kind });
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: sys.includes('记忆提取器') ? '{"memories":[]}' : '{"proposals":[]}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 } }));
        return;
      }
      const item = streamQueue.shift();
      if (!item) { res.writeHead(500); res.end('no queued'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      for (const ch of [...item.text]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 111, completion_tokens: 22, total_tokens: 133 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  startProcess('apps/server/dist/main.js', sharedEnv);
  startProcess('apps/server/dist/worker.js', sharedEnv);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 40_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(250);
  }
  if (!healthy) throw new Error(`health timeout\n${logs.slice(-2000)}`);

  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  try {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) { const c = await api('POST', '/agents', { name: 'M15.4.2 基线测量伙伴' }); assert(c.ok, JSON.stringify(c.data)); me = await api('GET', '/auth/me'); }
    const tenantId = me.data.tenantId;
    const conn = await api('POST', '/connections', {
      connectionKey: `m1542-bench-${Date.now()}`, displayName: '基线 mock', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
      config: { chatModel: 'bench-model' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(conn.ok, `创建连接失败 ${JSON.stringify(conn.data)}`);
    const routeList = await api('GET', '/capability-routes?capabilityKey=llm.chat');
    const defRoute = routeList.data.items.find((r) => r.isDefault && !r.taskType);
    assert(defRoute, '无默认 llm.chat 路由');
    const upd = await api('PUT', `/capability-routes/${defRoute.id}`, { expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: 'bench-model', fallbackChain: [] });
    assert(upd.ok, `更新路由失败 ${JSON.stringify(upd.data)}`);
    const conv = await api('POST', '/conversations', { title: 'M15.4.2 成本基线' });
    assert(conv.ok, JSON.stringify(conv.data));
    const convId = conv.data.id;

    const latencies = [];
    let sseHeaderLeaks = 0;
    let statusFailures = 0;
    for (let i = 0; i < RUNS; i += 1) {
      streamQueue.push({ text: `[来源：AI生成 | 消息:11111111-2222-3333-4444-5555555555${String(i).padStart(2, '0')}]\n基线回复第 ${i + 1} 条：同样输入与同样模型配置。` });
      const t0 = Date.now();
      const res = await fetch(`${BASE}/api/conversations/${convId}/messages`, { method: 'POST', headers: headers(), body: JSON.stringify({ content: `基线固定输入 ${i + 1}`, clientMessageId: `bench-${Date.now()}-${i}` }) });
      const text = await res.text();
      latencies.push(Date.now() - t0);
      if (!res.ok || text.includes('event: error')) statusFailures += 1;
      if (text.includes('[来源：AI生成')) sseHeaderLeaks += 1;
    }
    // 等待消息衍生 Job / outbox 基本排空（最长 10 秒）
    const drainStart = Date.now();
    let pendingJobs = -1;
    while (Date.now() - drainStart < 10_000) {
      const row = (await q(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND status IN ('pending','running')`, [tenantId])).rows[0];
      pendingJobs = row?.n ?? -1;
      if (pendingJobs === 0) break;
      await sleep(400);
    }
    const usage = (await q(
      `SELECT count(*)::int AS total_calls,
              count(*) FILTER (WHERE result_status='succeeded')::int AS succeeded,
              count(*) FILTER (WHERE result_status<>'succeeded')::int AS not_succeeded,
              count(*) FILTER (WHERE cost_known)::int AS cost_known_rows,
              COALESCE(sum(total_tokens),0)::int AS total_tokens,
              COALESCE(sum(cost),0)::float AS total_cost,
              COALESCE(avg(latency_ms),0)::float AS avg_provider_latency_ms
       FROM usage_records WHERE tenant_id=$1`, [tenantId],
    )).rows[0];
    const saved = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [tenantId, convId])).rows[0]?.n ?? 0;
    const headerSaved = (await q(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND content LIKE '%来源：AI生成%'`, [tenantId, convId])).rows[0]?.n ?? 0;
    const sorted = [...latencies].sort((a, b) => a - b);
    const p50 = sorted[Math.floor((sorted.length - 1) * 0.5)] ?? 0;
    const report = {
      generatedAt: new Date().toISOString(),
      repoRoot,
      runs: RUNS,
      modelConfig: 'openai_compatible:bench-model via local_only mock provider (controlled mock usage 111/22)',
      requestCount: llmLog.length,
      conversationRequests: llmLog.filter((x) => x.kind === 'conversation_stream').length,
      memoryExtractionRequests: llmLog.filter((x) => x.kind === 'memory_extraction').length,
      totalTokens: usage.total_tokens,
      usageCalls: usage.total_calls,
      succeededCalls: usage.succeeded,
      notSucceededCalls: usage.not_succeeded,
      failureRate: usage.total_calls ? usage.not_succeeded / usage.total_calls : 0,
      costKnownRows: usage.cost_known_rows,
      costUnknownRows: usage.total_calls - usage.cost_known_rows,
      totalCost: usage.total_cost,
      avgLatencyMs: Math.round(latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)),
      p50LatencyMs: p50,
      pendingJobsAfterDrain: pendingJobs,
      assistantMessagesSaved: saved,
      responsesWithSourceHeader: sseHeaderLeaks,
      persistedMessagesWithSourceHeader: headerSaved,
      note: '受控本地模拟 provider 仅用于工程基线对比；不代表真实云模型计费，成本未知行按平台 pricing 配置标记；不代表 24h/7d/30d 观察。',
    };
    const reportPath = process.env.M1542_BASELINE_REPORT_PATH || path.join(repoRoot, 'docs/progress/m15.4.2-runtime-baseline-after.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
    mock.closeAllConnections?.();
    await Promise.race([new Promise((r) => mock.close(r)), sleep(1200)]);
    await pgPool.end().catch(() => undefined);
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
await main();
process.exit(0);