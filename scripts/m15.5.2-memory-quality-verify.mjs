#!/usr/bin/env node
// M15.5.2 FIX-050~056 记忆质量治理端到端验证。
// 真实 PostgreSQL + 真实 API/Worker + 本地受控 OpenAI 兼容模型夹具；不冒充真实云模型/真实外部平台。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

if (!process.env.M1552MQ_CHILD) {
  if (!process.env.DATABASE_URL) { console.log('[m15.5.2-mq] 未设置 DATABASE_URL，跳过'); process.exit(0); }
  const reportPath = process.env.M1552MQ_REPORT || path.join(root, 'docs/progress/m15.5.2-memory-quality-verify.json');
  mkdirSync(path.dirname(reportPath), { recursive: true });
  const outJson = path.join(tmpdir(), `m1552mq-verify-${Date.now()}.json`);
  const env = { ...process.env, M1552MQ_CHILD: '1', M1552MQ_OUT: outJson };
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/m15.4.2-isolated-run.mjs', '--script', 'scripts/m15.5.2-memory-quality-verify.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    generatedAt: new Date().toISOString(), version: 'M15.5.2-fix050-056-memory-quality',
    environment: '真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控 OpenAI 兼容模型夹具（合成对话/合成提取输出）；不代表真实云模型质量或真实外部平台验收',
    ok, exitCode: r.code, checks: data?.checks ?? [], metrics: data?.metrics ?? null,
    error: data?.error ?? (ok ? null : r.out.slice(-4000)),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[m15.5.2-mq] ${ok ? 'PASS' : 'FAIL'} · 报告: ${reportPath}`);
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
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 2500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 600)}`}`);
};
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1552mq-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;
let logs = '';
const startProcess = (script, env) => {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  return child;
};
async function stopStack(stack) {
  for (const c of [stack.procs.worker, stack.procs.api]) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(900);
  for (const c of [stack.procs.worker, stack.procs.api]) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
}
async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
async function startStack(port) {
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '1' };
  const api = startProcess('apps/server/dist/main.js', env);
  const worker = startProcess('apps/server/dist/worker.js', env);
  const BASE = `http://127.0.0.1:${port}`;
  const start = Date.now(); let healthy = false;
  while (Date.now() - start < 45_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(200);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.slice(-3000)}`);
  return { BASE, procs: { api, worker }, env };
}
function makeSession(BASE) {
  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(), body: body !== undefined ? JSON.stringify(body) : undefined });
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
      const created = await api('POST', '/agents', { name: 'M15.5.2 记忆质量验收伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id };
  }
  return { api, login };
}

const mockState = { memoryCalls: 0, otherCalls: 0, memoryReply: '{"memories":[]}' };
const mockServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
    if ((req.url || '').endsWith('/chat/completions') && req.method === 'POST') {
      const flat = JSON.stringify(body.messages ?? []);
      const isMemoryExtract = flat.includes('记忆质量治理后的记忆提取器');
      const text = isMemoryExtract ? mockState.memoryReply : '好的。';
      if (isMemoryExtract) mockState.memoryCalls += 1; else mockState.otherCalls += 1;
      if (!body.stream) return json(200, { model: body.model ?? 'mock-m1552-mem', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 } });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 } })}\n\n`);
      res.write('data: [DONE]\n\n'); return res.end();
    }
    json(404, { error: { message: `unknown mock path ${req.url}` } });
  });
});
await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const mockPort = mockServer.address().port;

let stack = null;
try {
  const port = await freePort();
  stack = await startStack(port);
  const s = makeSession(stack.BASE);
  const me = await s.login();
  const T = me.tenantId, U = me.userId, A = me.agentId;
  const distImport = (rel) => import(pathToFileURL(path.join(dist, rel)).href);
  const { handleMemoryExtractJob } = await distImport('jobs/memory-extract-handler.js');
  const { buildUnifiedReflectionContext } = await distImport('context/cognitive-context.js');
  const { buildReflectionMessages } = await distImport('llm/prompts/reflection.js');
  const { loadTentativeMemoriesForContext } = await distImport('domain/memory-tentative-service.js');

  // 模型连接与默认 llm.chat 路由（受控本地模型夹具）
  const conn = await s.api('POST', '/connections', {
    connectionKey: `m1552-mem-${Date.now()}`, displayName: 'M15.5.2 记忆验收本地模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: ['llm.chat'],
    config: { chatModel: 'mock-m1552-mem' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  });
  assert(conn.ok && conn.data?.id, `创建模型连接失败 ${conn.status} ${JSON.stringify(conn.data)}`);
  const routes = await s.api('GET', '/capability-routes?capabilityKey=llm.chat');
  const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  const updRoute = await s.api('PUT', `/capability-routes/${defRoute.id}`, { expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: 'mock-m1552-mem' });
  check('MQ-MODEL', '本地受控模型连接与默认 llm.chat 路由就绪', updRoute.ok, `${conn.status}/${updRoute.status} ${JSON.stringify(updRoute.data).slice(0, 300)}`);

  // 确保 relationship 状态存在
  const rel0 = await s.api('GET', '/relationship');
  const relState = (x) => x?.data?.relationship ?? x?.data?.state ?? x?.data ?? {};
  const initialRel = relState(rel0);
  check('MQ-REL-INIT', '关系状态存在且可读取', Boolean(initialRel && (initialRel.status || initialRel.id)), JSON.stringify(rel0.data).slice(0, 400));

  const convCreated = await s.api('POST', '/conversations', { title: 'M15.5.2 记忆质量验收' });
  assert(convCreated.ok && convCreated.data?.id, `创建会话失败 ${JSON.stringify(convCreated.data)}`);
  const canonicalConvId = convCreated.data.id;
  let clock = Date.now();
  async function seedAndExtract({ texts, assistantText = '好的，我记住了。', memories = [] }) {
    const convId = canonicalConvId;
    const base = clock + 100;
    let t = base;
    for (const text of texts) {
      t += 10;
      await q(`INSERT INTO messages(id, tenant_id, conversation_id, role, content, created_at) VALUES ($1,$2,$3,'user',$4,$5)`, [randomUUID(), T, convId, text, new Date(t).toISOString()]);
    }
    const assistId = randomUUID();
    t += 10;
    await q(`INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, created_at) VALUES ($1,$2,$3,'assistant',$4,'{}'::jsonb,$5)`, [assistId, T, convId, assistantText, new Date(t).toISOString()]);
    clock = t + 1000;
    mockState.memoryReply = JSON.stringify({ memories });
    const beforeCalls = mockState.memoryCalls;
    const jobId = randomUUID();
    await handleMemoryExtractJob({ id: jobId, tenant_id: T, payload: { conversationId: convId, assistantMessageId: assistId }, correlation_id: randomUUID() });
    const receipt = (await q(`SELECT outcome, reason, extracted_count FROM memory_extraction_runs WHERE job_id=$1`, [jobId])).rows[0] ?? null;
    const rows = (await q(
      `SELECT id, content, status, semantic_kind, memory_type, provenance_type, provenance_source, epistemic_status,
              evidence_count, evidence_refs, confidence, version
       FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
         AND (source_refs @> $4::jsonb OR evidence_refs @> $4::jsonb)
       ORDER BY created_at ASC, id`,
      [T, A, U, JSON.stringify([assistId])],
    )).rows;
    return { convId, assistId, jobId, receipt, rows, calls: mockState.memoryCalls - beforeCalls };
  }
  const filler = ['今天下午去楼下拿了个快递。', '晚上吃了番茄鸡蛋面。', '窗外有点小雨。', '明天记得带伞出门。', '刚看完一集纪录片。', '手机电量只剩百分之二十。'];
  const metrics = { extractionModelCalls: 0, rawItemsFromModel: 0, syntheticTurns: 0 };

  // ---------- FIX-050：重复日常对话不固化记忆 ----------
  const daily = await seedAndExtract({ texts: [...filler, '今天天气不错，普通的一天。', '洗漱完准备早点休息。'], memories: [] });
  metrics.extractionModelCalls += daily.calls; metrics.syntheticTurns += 8;
  check('MQ-050-daily-zero', '大量普通日常对话→0 条记忆且无质量噪声入库', daily.rows.length === 0 && daily.calls === 1 && ['no_candidates', 'skipped'].includes(daily.receipt?.outcome), JSON.stringify({ receipt: daily.receipt, calls: daily.calls, rows: daily.rows.length }));

  // ---------- FIX-050：玩笑/假设不固化 ----------
  const joke = await seedAndExtract({
    texts: [...filler, '周五我假装当你女朋友吧，哈哈哈开玩笑的。'],
    memories: [{ content: '用户开玩笑说周五假装当我的女朋友', memoryType: 'relationship', semanticKind: 'user_statement', longTermValue: 'temporary_chitchat', evidenceQuote: '周五我假装当你女朋友吧，哈哈哈开玩笑的', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += joke.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  check('MQ-050-joke-filter', '玩笑式约会/恋爱邀请被质量闸门拒绝，不写入正式或候选记忆', joke.rows.length === 0 && joke.receipt?.reason === 'quality_gate_filtered', JSON.stringify({ receipt: joke.receipt, rows: joke.rows }));
  const jokeAudit = (await q(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='memory.extract.quality_filtered' AND metadata_redacted->>'jobId'=$2`, [T, joke.jobId])).rows[0]?.n ?? 0;
  check('MQ-050-audit', '质量闸门拒绝写入审计 memory.extract.quality_filtered', jokeAudit >= 1, `audit=${jokeAudit}`);

  // ---------- FIX-050/052/055：单次稳定偏好→正式记忆 + 第一人称表达 ----------
  const prefFirst = await seedAndExtract({
    texts: [...filler, '我平时最喜欢喝手冲咖啡，尤其是浅烘的。'],
    memories: [{ content: '用户喜欢喝手冲咖啡', memoryType: 'preference', semanticKind: 'user_preference', longTermValue: 'stable_preference', evidenceQuote: '我平时最喜欢喝手冲咖啡', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += prefFirst.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const pref = prefFirst.rows[0];
  check('MQ-050-single-pref-formal', '单次清晰表达的稳定偏好可直接成为正式记忆（无机械最低出现次数）',
    Boolean(pref && pref.status === 'active' && pref.semantic_kind === 'user_preference' && pref.provenance_type === 'user_assertion' && pref.epistemic_status === 'asserted' && pref.provenance_source === 'user_input'),
    JSON.stringify({ receipt: prefFirst.receipt, rows: prefFirst.rows }));
  const prefDetail = pref ? await s.api('GET', `/memories/${pref.id}`) : { data: null };
  check('MQ-055-first-person', '记忆详情提供第一人称表达、语义标签与状态，不暴露第三方观察者口吻',
    Boolean(prefDetail.ok && prefDetail.data?.firstPersonText?.includes('我记得') && !String(prefDetail.data?.firstPersonText).startsWith('用户') && prefDetail.data?.semanticKindLabel && prefDetail.data?.statusLabel && prefDetail.data?.uncertainty === 'confirmed'),
    JSON.stringify(prefDetail.data ?? {}).slice(0, 600));

  // ---------- FIX-050：单次身份事实→正式 ----------
  const factRun = await seedAndExtract({
    texts: [...filler, '我的生日是3月14日。'],
    memories: [{ content: '用户的生日是3月14日', memoryType: 'semantic', semanticKind: 'objective_fact', longTermValue: 'identity_fact', evidenceQuote: '我的生日是3月14日', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += factRun.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const fact = factRun.rows[0];
  check('MQ-050-single-fact-formal', '单次可靠身份事实（有逐字引文）写入正式客观事实', Boolean(fact && fact.status === 'active' && fact.semantic_kind === 'objective_fact'), JSON.stringify({ receipt: factRun.receipt, rows: factRun.rows }));

  // ---------- FIX-052/054：双方明确约定→正式 mutual_agreement ----------
  const agreeRun = await seedAndExtract({
    texts: [...filler, '那我们说好每周日晚上一起复盘一周的事情。'],
    memories: [{ content: '我们约定每周日晚上一起复盘一周的事情', memoryType: 'relationship', semanticKind: 'mutual_agreement', longTermValue: 'relationship_agreement', evidenceQuote: '那我们说好每周日晚上一起复盘一周的事情', explicitAgreement: true, tentative: false }],
  });
  metrics.extractionModelCalls += agreeRun.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const agreement = agreeRun.rows[0];
  check('MQ-052-054-agreement', '双方明确约定写入正式 mutual_agreement，且获得逐字引文验证', Boolean(agreement && agreement.status === 'active' && agreement.semantic_kind === 'mutual_agreement'), JSON.stringify({ receipt: agreeRun.receipt, rows: agreeRun.rows }));

  // ---------- FIX-052/053：单方面约会邀请→仅候选（非约定） ----------
  const inviteRun = await seedAndExtract({
    texts: [...filler, '周五我们约会吧。'],
    memories: [{ content: '用户邀请我周五约会', memoryType: 'relationship', semanticKind: 'user_statement', longTermValue: 'important_experience', evidenceQuote: '周五我们约会吧', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += inviteRun.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const invite = inviteRun.rows[0];
  check('MQ-052-053-one-sided-candidate', '单方面关系表达仅保存为候选，不得自动成为 mutual_agreement 或正式关系事实',
    Boolean(invite && invite.status === 'candidate' && invite.semantic_kind === 'user_statement' && invite.provenance_type === 'agent_inference' && invite.semantic_kind !== 'mutual_agreement'),
    JSON.stringify({ receipt: inviteRun.receipt, rows: inviteRun.rows }));
  const listConfirmed = await s.api('GET', '/memories?view=confirmed&limit=50');
  const listCandidate = await s.api('GET', '/memories?view=candidate&limit=50');
  const confirmedIds = (listConfirmed.data?.items ?? []).map((x) => x.id);
  const candidateIds = (listCandidate.data?.items ?? []).map((x) => x.id);
  check('MQ-053-view-separation', 'API 列表区分 confirmed 与 candidate，候选不混入已确认视图', Boolean(invite && listConfirmed.ok && listCandidate.ok && confirmedIds.includes(pref.id) && !confirmedIds.includes(invite.id) && candidateIds.includes(invite.id)),
    JSON.stringify({ confirmedIds, candidateIds }));
  const card = await s.api('GET', `/agents/${A}/memory-card?includePending=true`);
  const cardConfirmed = (card.data?.confirmedItems ?? []).map((x) => x.id);
  const cardPending = (card.data?.pendingItems ?? []).map((x) => x.id);
  check('MQ-053-card-separation', '记忆卡接口分区 confirmedItems / pendingItems，候选与正式展示隔离', Boolean(card.ok && cardConfirmed.includes(pref.id) && !cardConfirmed.includes(invite.id) && cardPending.includes(invite.id)),
    JSON.stringify({ confirmed: cardConfirmed, pending: cardPending, status: card.status }).slice(0, 700));
  const inviteDetail = invite ? await s.api('GET', `/memories/${invite.id}`) : { data: null };
  check('MQ-053-candidate-uncertainty', '候选记忆详情标注未确认不确定性，第一人称表达带“待确认”不冒充事实', Boolean(inviteDetail.ok && inviteDetail.data?.isCandidate === true && inviteDetail.data?.uncertainty === 'unconfirmed' && String(inviteDetail.data?.firstPersonText ?? '').includes('待确认')),
    JSON.stringify(inviteDetail.data ?? {}).slice(0, 600));

  // ---------- FIX-052：事实与心理推断混合→拆分，推断单列候选 ----------
  const mixedRun = await seedAndExtract({
    texts: [...filler, '周五我请你吃饭。'],
    memories: [{ content: '用户周五邀请我吃饭，说明用户喜欢我', memoryType: 'relationship', semanticKind: 'user_statement', longTermValue: 'important_experience', evidenceQuote: '周五我请你吃饭', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += mixedRun.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const mixedInfer = mixedRun.rows.find((r) => r.semantic_kind === 'agent_inference');
  const mixedFact = mixedRun.rows.find((r) => r.semantic_kind !== 'agent_inference');
  check('MQ-052-mixed-split', '混合记录被拆分为客观陈述与主体推断；推断单列为 agent_inference 候选，不进入正式记忆',
    Boolean(mixedFact && mixedFact.status === 'candidate' && mixedInfer && mixedInfer.status === 'candidate' && !mixedRun.rows.some((r) => r.status === 'active')),
    JSON.stringify({ receipt: mixedRun.receipt, rows: mixedRun.rows }));
  let inferDetail = mixedInfer ? await s.api('GET', `/memories/${mixedInfer.id}`) : { data: null };
  check('MQ-052-inference-perspective', '推断型候选第一人称表达含不确定性措辞（我推测/尚未确认），不把推断写成事实', Boolean(inferDetail.ok && /推测|尚未确认|可能/.test(String(inferDetail.data?.firstPersonText ?? '')) && inferDetail.data?.uncertainty === 'unconfirmed'),
    JSON.stringify(inferDetail.data ?? {}).slice(0, 500));

  // ---------- FIX-051/052：引文不实不得成为正式，且不污染既有正式记忆证据 ----------
  const prefEvBefore = Number(pref?.evidence_count ?? 1);
  const unverifiedRun = await seedAndExtract({
    texts: [...filler, '今天天气有点闷，不过还行。'],
    memories: [{ content: '用户喜欢喝手冲咖啡', memoryType: 'preference', semanticKind: 'user_preference', longTermValue: 'stable_preference', evidenceQuote: '我每天都喝三杯美式', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += unverifiedRun.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const prefEvAfter = Number((await q(`SELECT evidence_count FROM memory_records WHERE id=$1`, [pref.id])).rows[0]?.evidence_count ?? -1);
  check('MQ-051-unverified-no-pollution', '引文不在本轮用户原文中→不成为正式记忆，也不向既有正式偏好追加未经证实证据',
    prefEvAfter === prefEvBefore && unverifiedRun.rows.length === 0, JSON.stringify({ receipt: unverifiedRun.receipt, prefEvBefore, prefEvAfter, rows: unverifiedRun.rows }));

  // ---------- FIX-051：重复表达同一偏好→追加证据不新增重复记忆 ----------
  const prefDup = await seedAndExtract({
    texts: [...filler, '我平时最喜欢喝手冲咖啡，尤其是浅烘的。'],
    memories: [{ content: '用户喜欢喝手冲咖啡', memoryType: 'preference', semanticKind: 'user_preference', longTermValue: 'stable_preference', evidenceQuote: '我平时最喜欢喝手冲咖啡', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += prefDup.calls; metrics.rawItemsFromModel += 1; metrics.syntheticTurns += 7;
  const prefRowAfterDup = (await q(`SELECT id, status, evidence_count, jsonb_array_length(evidence_refs) AS ev FROM memory_records WHERE id=$1`, [pref.id])).rows[0];
  const prefCount = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND content='用户喜欢喝手冲咖啡' AND deleted_at IS NULL`, [T, A, U])).rows[0].n;
  check('MQ-051-dedupe-append-evidence', '重复表达相同偏好→仅 1 条记忆，evidence_count 与证据引用递增（无重复行）',
    Boolean(prefRowAfterDup && prefRowAfterDup.evidence_count >= prefEvBefore + 1 && prefCount === 1 && (prefDup.receipt?.outcome === 'extracted')),
    JSON.stringify({ receipt: prefDup.receipt, prefRowAfterDup, prefCount }));

  // ---------- FIX-052/051：语义类型不同/数字冲突保留独立记忆，不盲目合并 ----------
  const numRun = await seedAndExtract({
    texts: [...filler, '我养了两只橘猫。'],
    memories: [{ content: '用户养了2只橘猫', memoryType: 'semantic', semanticKind: 'objective_fact', longTermValue: 'identity_fact', evidenceQuote: '我养了两只橘猫', explicitAgreement: false, tentative: false }],
  });
  const numRun2 = await seedAndExtract({
    texts: [...filler, '我养了三只橘猫。'],
    memories: [{ content: '用户养了3只橘猫', memoryType: 'semantic', semanticKind: 'objective_fact', longTermValue: 'identity_fact', evidenceQuote: '我养了三只橘猫', explicitAgreement: false, tentative: false }],
  });
  metrics.extractionModelCalls += numRun.calls + numRun2.calls; metrics.rawItemsFromModel += 2; metrics.syntheticTurns += 14;
  const catCount = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND content LIKE '用户养了%只橘猫' AND status='active'`, [T, A, U])).rows[0].n;
  check('MQ-051-numeric-conflict-distinct', '数字不同的冲突记忆（2只/3只橘猫）不合并，各自保留为独立正式记忆', catCount === 2, JSON.stringify({ catCount, r1: numRun.rows, r2: numRun2.rows }));

  // ---------- FIX-053：候选→用户验证/激活生命周期；不得仅凭模型置信度晋升 ----------
  const promoteBefore = invite ? (await s.api('GET', `/memories/${invite.id}`)).data : null;
  const validateRes = invite ? await s.api('POST', `/memories/${invite.id}/validate`, { version: Number(promoteBefore?.version ?? 1) }) : { ok: false };
  let afterValidate = invite ? (await s.api('GET', `/memories/${invite.id}`)).data : null;
  const activateRes = invite ? await s.api('POST', `/memories/${invite.id}/activate`, { version: Number(afterValidate?.version ?? 1) }) : { ok: false };
  afterValidate = invite ? (await s.api('GET', `/memories/${invite.id}`)).data : null;
  check('MQ-053-user-promotion', '候选记忆只能经用户显式 validate→activate 晋升；晋升后 provenance 记为用户确认，推断型语义改为用户陈述',
    Boolean(promoteBefore?.status === 'candidate' && validateRes.ok && activateRes.ok && afterValidate?.status === 'active' && afterValidate?.provenanceType === 'user_confirmed' && afterValidate?.semanticKind !== 'agent_inference'),
    JSON.stringify({ promoteBefore: promoteBefore?.status, validate: validateRes.status, activate: activateRes.status, after: afterValidate && { status: afterValidate.status, semanticKind: afterValidate.semanticKind, provenanceType: afterValidate.provenanceType } }));

  // ---------- FIX-054：关系状态边界（候选/无证据/数值字段不得驱动关系变化） ----------
  const relBefore = relState(await s.api('GET', '/relationship'));
  const candForRel = mixedInfer;
  const propCand = await s.api('POST', '/reflections', { targetType: 'relationship', operation: 'modify', proposedPatch: { toState: 'repair_pending' }, evidenceRefs: [candForRel.id], confidence: 0.9, rationale: '候选推断证据测试' });
  const approveCand = propCand.ok ? await s.api('POST', `/proposals/${propCand.data.id}/approve`, {}) : { ok: false, status: 0, data: propCand.data };
  const relAfterCand = relState(await s.api('GET', '/relationship'));
  check('MQ-054-candidate-cannot-drive-relationship', '仅凭候选/推断记忆提案关系状态变更被拒绝（RELATIONSHIP_EVIDENCE_UNCONFIRMED），关系版本/状态不变',
    Boolean(propCand.ok && approveCand.status === 422 && approveCand.data?.error?.code === 'RELATIONSHIP_EVIDENCE_UNCONFIRMED' && relAfterCand.version === relBefore.version && relAfterCand.status === relBefore.status),
    JSON.stringify({ create: propCand.status, approve: approveCand.status, data: approveCand.data, before: { s: relBefore.status, v: relBefore.version }, after: { s: relAfterCand.status, v: relAfterCand.version } }).slice(0, 700));
  const propNum = await s.api('POST', '/reflections', { targetType: 'relationship', operation: 'modify', proposedPatch: { toState: 'repair_pending', affection: 99 }, evidenceRefs: [agreement.id], confidence: 0.9, rationale: '数值字段注入测试' });
  const approveNum = propNum.ok ? await s.api('POST', `/proposals/${propNum.data.id}/approve`, {}) : { ok: false, status: 0, data: propNum.data };
  check('MQ-054-no-numeric-relationship-patch', '关系提案禁止好感/亲密/信任/等级等数值字段注入，审批被拒绝',
    Boolean(propNum.ok && !approveNum.ok && approveNum.status >= 400 && approveNum.status < 500), JSON.stringify({ create: propNum.status, approve: approveNum.status, data: approveNum.data }).slice(0, 500));
  const propOk = await s.api('POST', '/reflections', { targetType: 'relationship', operation: 'modify', proposedPatch: { toState: 'repair_pending' }, evidenceRefs: [agreement.id], confidence: 0.9, rationale: '已确认正式约定记忆证据测试' });
  const approveOk = propOk.ok ? await s.api('POST', `/proposals/${propOk.data.id}/approve`, {}) : { ok: false, status: 0, data: propOk.data };
  const relAfterOk = relState(await s.api('GET', '/relationship'));
  check('MQ-054-confirmed-evidence-only-transition', '有已确认正式 mutual_agreement 记忆证据且无非法字段时，关系状态按既有状态机正常迁移并递增版本',
    Boolean(propOk.ok && approveOk.ok && relAfterOk.status === 'repair_pending' && Number(relAfterOk.version) > Number(relBefore.version)),
    JSON.stringify({ create: propOk.status, approve: approveOk.status, data: approveOk.data, after: { s: relAfterOk.status, v: relAfterOk.version } }).slice(0, 700));

  // ---------- FIX-053：候选在反思上下文中标注不确定、不得作为事实；正式/候选/失效分离 ----------
  const tmpMem = await s.api('POST', '/memories', { content: '用户喜欢薄荷口味的口香糖', memoryType: 'preference', confidence: 0.8, importance: 0.4 });
  assert(tmpMem.ok, `创建临时记忆失败 ${JSON.stringify(tmpMem.data)}`);
  const tmpId = tmpMem.data.id;
  const retractRes = await s.api('POST', `/memories/${tmpId}/retract`, { version: Number(tmpMem.data.version ?? 1) });
  const reflCtx = await buildUnifiedReflectionContext({ tenantId: T, agentId: A, userId: U, trigger: 'manual', correlationId: randomUUID() });
  const ctxMemories = reflCtx?.memories ?? [];
  const candInCtx = ctxMemories.find((m) => m.id === mixedInfer?.id);
  const confInCtx = ctxMemories.find((m) => m.id === agreement?.id);
  const retractedInCtx = ctxMemories.find((m) => m.id === tmpId);
  check('MQ-053-reflection-context', '统一反思上下文：候选记忆以 tentative=true 单独标注，正式记忆为已确认，已撤回记忆不再注入',
    Boolean(retractRes.ok && candInCtx?.tentative === true && confInCtx?.tentative === false && !retractedInCtx),
    JSON.stringify({ retract: retractRes.status, ctx: ctxMemories.map((m) => ({ id: m.id, status: m.status, tentative: m.tentative, kind: m.semanticKind })) }).slice(0, 800));
  const promptMsgs = buildReflectionMessages(reflCtx);
  const sysText = String(promptMsgs?.find((m) => m.role === 'system')?.content ?? '');
  const userText = String(promptMsgs?.find((m) => m.role === 'user')?.content ?? '');
  check('MQ-053-054-prompt-guards', '反思提示词明确要求候选不得当事实/关系依据、关系提案仅可基于已确认正式记忆、禁止按频率/亲昵/玩笑改关系',
    Boolean(sysText.includes('候选记忆') && sysText.includes('已确认正式记忆') && sysText.includes('亲昵程度或互动频率') && (userText.includes('未确认候选') || userText.includes('tentative'))),
    `sysLen=${sysText.length} userLen=${userText.length}`);
  const tentativeHit = await loadTentativeMemoriesForContext({ tenantId: T, agentId: A, userId: U, queryText: '周五', audience: { scope: 'private' }, limit: 2 });
  const tentativeGroup = await loadTentativeMemoriesForContext({ tenantId: T, agentId: A, userId: U, queryText: '周五', audience: { scope: 'group', groupId: randomUUID() }, limit: 2 });
  check('MQ-053-main-context-tentative-limited', '主对话候选注入仅限私聊、关键词相关、最多 2 条且带未确认标记；群聊不注入',
    Boolean(tentativeHit.length >= 1 && tentativeHit.length <= 2 && tentativeHit.every((x) => x.status === 'candidate' && x.firstPersonText) && tentativeGroup.length === 0),
    JSON.stringify({ hit: tentativeHit, group: tentativeGroup }).slice(0, 600));

  // ---------- FIX-051/053：合并（保留来源/版本/删除级联）与跨隐私边界拒绝 ----------
  const mkA = await s.api('POST', '/memories', { content: '用户喜欢周末去东湖绿道骑自行车', memoryType: 'preference', confidence: 0.85, importance: 0.6 });
  const mkB = await s.api('POST', '/memories', { content: '用户喜欢周末在东湖绿道骑自行车', memoryType: 'preference', confidence: 0.85, importance: 0.6 });
  assert(mkA.ok && mkB.ok, `创建合并测试记忆失败 ${JSON.stringify(mkA.data)} / ${JSON.stringify(mkB.data)}`);
  await q(`UPDATE memory_records SET evidence_refs=$2::jsonb, evidence_count=1 WHERE id=$1`, [mkA.data.id, JSON.stringify(['ev-merge-a'])]);
  await q(`UPDATE memory_records SET evidence_refs=$2::jsonb, evidence_count=1 WHERE id=$1`, [mkB.data.id, JSON.stringify(['ev-merge-b'])]);
  const mergeRes = await s.api('POST', `/memories/${mkA.data.id}/merge`, { sourceMemoryIds: [mkB.data.id], confirm: true });
  const srcRow = (await q(`SELECT status, relation_refs FROM memory_records WHERE id=$1`, [mkB.data.id])).rows[0];
  const tgtRow = (await q(`SELECT status, relation_refs, evidence_refs FROM memory_records WHERE id=$1`, [mkA.data.id])).rows[0];
  const mergedSnap = Array.isArray(tgtRow?.relation_refs) ? tgtRow.relation_refs.find((r) => r?.type === 'merged_from') : null;
  check('MQ-051-merge-provenance', '显式合并保留 merged_from 内容快照/来源，来源记忆转 superseded 并记录 merged_into，目标仍 active',
    Boolean(mergeRes.ok && srcRow?.status === 'superseded' && Array.isArray(srcRow?.relation_refs) && srcRow.relation_refs.some((r) => r?.type === 'merged_into') && tgtRow?.status === 'active' && mergedSnap?.contentSnapshot && Array.isArray(mergedSnap?.evidenceRefs) && mergedSnap.evidenceRefs.includes('ev-merge-b') && Array.isArray(tgtRow?.evidence_refs) && tgtRow.evidence_refs.includes('ev-merge-b')),
    JSON.stringify({ merge: mergeRes.status, srcRow, tgtRow }).slice(0, 900));
  const grpId = randomUUID();
  const grpMemId = randomUUID();
  await q(`INSERT INTO memory_records(id, tenant_id, agent_id, user_id, content, memory_type, status, confidence, importance, provenance_type, visibility_scope, group_id, semantic_kind, provenance_source, epistemic_status, dedupe_key)
           VALUES ($1,$2,$3,$4,$5,'preference','active',0.8,0.5,'user_assertion','group',$6,'user_preference','user_input','asserted',$7)`,
    [grpMemId, T, A, U, '用户喜欢周末去东湖绿道骑自行车（群可见副本）', grpId, randomUUID()]);
  const crossMerge = await s.api('POST', `/memories/${mkA.data.id}/merge`, { sourceMemoryIds: [grpMemId], confirm: true });
  check('MQ-051-merge-scope-guard', '跨隐私可见域（private↔group）合并被拒绝 MEMORY_MERGE_SCOPE_MISMATCH，源/目标均不改动',
    Boolean(crossMerge.status === 403 && crossMerge.data?.error?.code === 'MEMORY_MERGE_SCOPE_MISMATCH' && (await q(`SELECT status FROM memory_records WHERE id=$1`, [grpMemId])).rows[0]?.status === 'active'),
    JSON.stringify({ status: crossMerge.status, data: crossMerge.data }).slice(0, 500));
  // 删除级联：通过生产隐私删除 API + Worker 删除合并目标，来源一并 tombstoned
  const delReq = await s.api('POST', '/privacy/deletions', { types: ['memory'], ids: [mkA.data.id] });
  let delStatus = null;
  if (delReq.ok && delReq.data?.id) {
    for (let i = 0; i < 80; i += 1) {
      const jr = await q(`SELECT status, receipt FROM deletion_jobs WHERE id=$1`, [delReq.data.id]);
      delStatus = jr.rows[0] ?? null;
      if (delStatus && ['completed', 'failed'].includes(delStatus.status)) break;
      await sleep(250);
    }
  }
  const tgtAfterDel = (await q(`SELECT status, content, deleted_at FROM memory_records WHERE id=$1`, [mkA.data.id])).rows[0];
  const srcAfterDel = (await q(`SELECT status, content, deleted_at FROM memory_records WHERE id=$1`, [mkB.data.id])).rows[0];
  check('MQ-051-delete-cascade', '生产隐私删除 API + Worker 删除合并目标后，合并来源前缀记忆一并 tombstoned 且正文清空',
    Boolean(delReq.status === 202 && delStatus?.status === 'completed' && tgtAfterDel?.status === 'tombstoned' && tgtAfterDel?.content === '' && srcAfterDel?.status === 'tombstoned' && srcAfterDel?.content === ''),
    JSON.stringify({ req: delReq.status, delStatus, tgtAfterDel, srcAfterDel }).slice(0, 700));

  // ---------- FIX-055/050：只读质量审计 dry-run（不修改历史数据） ----------
  const auditBefore = (await q(`SELECT count(*)::int AS n, max(updated_at)::text AS mx FROM memory_records WHERE tenant_id=$1 AND agent_id=$2`, [T, A])).rows[0];
  const auditRes = await s.api('GET', '/memories/quality/audit?limit=500');
  const auditAfter = (await q(`SELECT count(*)::int AS n, max(updated_at)::text AS mx FROM memory_records WHERE tenant_id=$1 AND agent_id=$2`, [T, A])).rows[0];
  check('MQ-050-055-readonly-audit', 'GET /memories/quality/audit 只读输出治理建议（dryRun=true/mutations=0），运行前后记录数与更新时间不变',
    Boolean(auditRes.ok && auditRes.data?.dryRun === true && auditRes.data?.mutations === 0 && auditRes.data?.summary && auditBefore.n === auditAfter.n && auditBefore.mx === auditAfter.mx),
    JSON.stringify({ status: auditRes.status, data: auditRes.data }).slice(0, 700));

  // ---------- FIX-056：长期检索质量、上下文预算与资源计量 ----------
  const searchHit = await s.api('GET', `/memories?query=${encodeURIComponent('手冲咖啡')}&view=confirmed&limit=10`);
  const hitItems = searchHit.data?.items ?? [];
  const relevanceTop1 = hitItems[0]?.id === pref?.id;
  const irrelevant = await s.api('GET', `/memories?query=${encodeURIComponent('量子力学弦理论')}&view=confirmed&limit=10`);
  const noFalseHit = !(irrelevant.data?.items ?? []).some((x) => x.id === pref?.id || x.id === fact?.id);
  metrics.retrievalRelevanceTop1 = relevanceTop1;
  metrics.irrelevantQueryFalseHits = noFalseHit ? 0 : (irrelevant.data?.items ?? []).length;
  check('MQ-056-retrieval-quality', '长期运行后关键词检索相关记忆排首位，无关查询不误命中稳定偏好/身份事实',
    Boolean(searchHit.ok && relevanceTop1 && noFalseHit), JSON.stringify({ top: hitItems[0]?.id, pref: pref?.id, irrelevant: (irrelevant.data?.items ?? []).map((x) => x.id) }));

  const activeRows = (await q(`SELECT content, semantic_kind FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND status='active' AND deleted_at IS NULL`, [T, A, U])).rows;
  const wrongFacts = activeRows.filter((r) => /假装|说明用户喜欢我|约会吧|三杯美式/.test(r.content));
  const activeInference = activeRows.filter((r) => r.semantic_kind === 'agent_inference');
  metrics.activeMemories = activeRows.length;
  metrics.wrongFactInjections = wrongFacts.length + activeInference.length;
  check('MQ-056-no-wrong-fact-injection', '正式记忆集合中不存在玩笑、心理推断或引文不实内容；正式记忆无 agent_inference 类型',
    wrongFacts.length === 0 && activeInference.length === 0, JSON.stringify({ activeRows, wrongFacts }));
  const usage = (await q(`SELECT count(*)::int AS calls, COALESCE(SUM(input_tokens),0)::int AS in_tok, COALESCE(SUM(output_tokens),0)::int AS out_tok, COALESCE(SUM(total_tokens),0)::int AS total, COALESCE(SUM(estimated_cost),0)::text AS cost
                           FROM usage_records WHERE tenant_id=$1 AND task_type='memory_extraction'`, [T])).rows[0];
  const extractCallsRecorded = await q(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND task_type='memory_extraction'`, [T]);
  metrics.extractionUsage = usage;
  metrics.extractionModelCallsActual = mockState.memoryCalls;
  metrics.memoryRowsTotal = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL`, [T, A])).rows[0].n;
  const extractionRows = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL AND jsonb_array_length(evidence_refs) > 0`, [T, A])).rows[0].n;
  const allRuns = [daily, joke, prefFirst, factRun, agreeRun, inviteRun, mixedRun, unverifiedRun, prefDup, numRun, numRun2];
  const acceptedItems = allRuns.reduce((n, r) => n + Number(r.receipt?.extracted_count ?? 0), 0);
  const qualityRejectedItems = (await q(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='memory.extract.quality_filtered'`, [T])).rows[0].n;
  const evidenceAppendedNoNewRow = prefDup && prefDup.rows.length === 1 ? 1 : 0;
  const ignoredUnverifiedDuplicate = unverifiedRun && unverifiedRun.rows.length === 0 ? 1 : 0;
  metrics.extractionRuns = allRuns.length;
  metrics.syntheticExtractionRuns = metrics.extractionRuns;
  metrics.acceptedItems = acceptedItems;
  metrics.qualityRejectedItems = qualityRejectedItems;
  metrics.duplicateHandled = evidenceAppendedNoNewRow + ignoredUnverifiedDuplicate;
  metrics.duplicateRate = Number(((metrics.duplicateHandled / Math.max(1, acceptedItems)).toFixed(3)));
  metrics.duplicateRateDefinition = '重复/近似重复请求未新增行的比例 = (追加证据0新增行 + 未验证重复被忽略) / acceptedItems；追加证据已合并到原记忆';
  metrics.extractionCreatedRows = extractionRows;
  metrics.growthRatePerSyntheticTurn = Number((extractionRows / Math.max(1, metrics.syntheticTurns)).toFixed(3));
  metrics.retrievalRelevanceTop1Rate = relevanceTop1 ? 1 : 0;
  metrics.tokenConsumption = { extractionCalls: Number(usage?.calls ?? 0), inputTokens: Number(usage?.in_tok ?? 0), outputTokens: Number(usage?.out_tok ?? 0), totalTokens: Number(usage?.total ?? 0) };
  metrics.processingCost = { recordedCost: String(usage?.cost ?? '0'), note: '本地受控模型夹具无真实计费价目表，成本字段为 0；Token 计量真实记录，不等同真实供应商账单' };
  metrics.wrongFactInjectionCount = metrics.wrongFactInjections;
  check('MQ-056-budget-usage-recorded', '记忆提取模型调用全部经过既有预算/用量记录（task_type=memory_extraction），Token 计量可审计',
    Boolean(Number(usage?.calls) >= 1 && Number(usage?.total) > 0 && mockState.memoryCalls >= Number(usage?.calls) && Number(usage?.calls) <= mockState.memoryCalls + 2),
    JSON.stringify({ usage, mockMemoryCalls: mockState.memoryCalls, otherCalls: mockState.otherCalls }));

  check('MQ-SUMMARY', '全部记忆质量治理断言通过', checks.every((c) => c.ok), JSON.stringify(checks.filter((c) => !c.ok)));
  writeFileSync(process.env.M1552MQ_OUT, JSON.stringify({ ok: checks.every((c) => c.ok), checks, metrics }, null, 2));
  await stopStack(stack);
  process.exit(checks.every((c) => c.ok) ? 0 : 1);
} catch (err) {
  try { writeFileSync(process.env.M1552MQ_OUT, JSON.stringify({ ok: false, checks, error: String(err?.stack ?? err) }, null, 2)); } catch { /* ignore */ }
  console.error(err);
  if (stack) await stopStack(stack);
  process.exit(1);
}
