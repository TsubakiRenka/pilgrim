#!/usr/bin/env node
// 端到端冒烟测试（FIX-01 / FIX-32）：对真实 PostgreSQL 运行迁移、启动 API 与 Worker，
// 覆盖：setup/login → 会话/SSE/幂等 → fake 模型行动提案 → 同意 → 执行/幂等重放/冲突
//      → Worker 处理 outbox/记忆抽取 Job → 导出下载 → 全量删除传播 → 死信/任务列表结构。
//
// 用法（linux/amd64 + PostgreSQL16/pgvector）：
//   DATABASE_URL=postgres://companion:pass@localhost:5432/companion \
//   APP_MASTER_KEY=$(openssl rand -base64 32) \
//   node scripts/run-integration.mjs
//
// 可选环境变量：
//   INTEGRATION_USERNAME / INTEGRATION_PASSWORD  指定账号（密码需 ≥10 位）
//   INTEGRATION_SKIP_BUILD=1                     跳过前置 `npm run build`
//   TEST_PORT                                     API 监听端口（默认 31099）
//
// 注意：设置 DATABASE_URL 后任何一步失败都会以非 0 退出，绝不静默跳过；
//       未设置 DATABASE_URL 时打印跳过说明并以 0 退出（单元测试请运行 npm test）。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

if (!process.env.DATABASE_URL) {
  console.log('[integration] 未设置 DATABASE_URL，跳过数据库集成测试。');
  console.log('[integration] 单元测试请运行：npm test');
  process.exit(0);
}

// FIX-32：前置构建，确保运行的是最新 dist（可用 INTEGRATION_SKIP_BUILD=1 跳过）。
if (process.env.INTEGRATION_SKIP_BUILD !== '1') {
  console.log('[integration] 执行前置构建 npm run build ...');
  const build = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (build.status !== 0) {
    console.error('[integration] 失败：npm run build 未通过');
    process.exit(1);
  }
} else if (!existsSync(join(root, 'apps/server/dist/main.js'))) {
  console.error('[integration] 失败：apps/server/dist/main.js 不存在，请先执行 npm run build');
  process.exit(1);
}

const PORT = process.env.TEST_PORT || '31099';
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(join(tmpdir(), 'companion-test-'));

const sharedEnv = {
  ...process.env,
  NODE_ENV: 'test',
  PORT,
  DATA_DIR,
  COOKIE_SECURE: 'false',
  APP_MASTER_KEY:
    process.env.APP_MASTER_KEY ||
    'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=', // 32B base64
};
// 本进程后续会动态 import server dist（db/pool、media-service 等）；必须在首次 import 前固定
// 与被测子进程一致的 DATA_DIR / NODE_ENV / APP_MASTER_KEY，否则 config 单例缓存默认目录。
process.env.DATA_DIR = DATA_DIR;
process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY || sharedEnv.APP_MASTER_KEY;
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';

const children = [];
let logs = '';

function startProcess(script) {
  const child = spawn(process.execPath, [script], {
    cwd: root,
    env: sharedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));
  children.push(child);
  return child;
}

function cleanup() {
  for (const c of children) {
    try {
      c.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function fail(message) {
  console.error(`[integration] 失败：${message}`);
  console.error(logs.slice(-6000));
  cleanup();
  process.exit(1);
}

function assert(cond, message) {
  if (!cond) fail(message);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(timeoutMs = 40_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {
      // 尚未监听
    }
    await sleep(500);
  }
  fail('API 健康检查超时');
}

function cookieFrom(res) {
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const first = cookies.find((c) => c.startsWith('companion_session='));
  return first ? first.split(';')[0] : '';
}

async function main() {
  startProcess('apps/server/dist/main.js');
  const workerProcess = startProcess('apps/server/dist/worker.js');
  await waitHealthy();

  let cookie = '';
  let csrf = '';
  const headers = (extra = {}) => ({
    'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}),
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    ...extra,
  });

  async function apiCall(method, path, body, extraHeaders = {}) {
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: headers(extraHeaders),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, ok: res.ok, data, res };
  }

  async function poll(fn, predicate, label, timeoutMs = 30_000) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeoutMs) {
      last = await fn();
      if (predicate(last)) return last;
      await sleep(500);
    }
    fail(`轮询超时：${label}，最后结果=${JSON.stringify(last)?.slice(0, 800)}`);
  }

  // ---------- 1) setup / login（M8：setup 只创建账号，伙伴单独创建） ----------
  const statusRes = await fetch(`${BASE}/api/auth/status`);
  const status = await statusRes.json();
  const username = process.env.INTEGRATION_USERNAME || 'owner';
  const password = process.env.INTEGRATION_PASSWORD || 'IntegrationTest123!';
  const agentName = '集成测试伙伴';

  let auth;
  if (!status.initialized) {
    auth = await apiCall('POST', '/auth/setup', { username, password });
  } else {
    auth = await apiCall('POST', '/auth/login', { username, password });
  }
  assert(auth.ok, `认证失败 status=${auth.status} body=${JSON.stringify(auth.data)}`);
  cookie = cookieFrom(auth.res);
  csrf = auth.data.csrfToken;
  assert(cookie && csrf, '未获得会话 Cookie 或 CSRF Token');

  let me = await apiCall('GET', '/auth/me');
  assert(me.ok && me.data.user?.username === username, '/auth/me 失败');
  if (!me.data.agent) {
    const firstAgent = await apiCall('POST', '/agents', { name: agentName });
    assert(
      firstAgent.ok,
      `首次创建伙伴失败 ${firstAgent.status} ${JSON.stringify(firstAgent.data)}`,
    );
    me = await apiCall('GET', '/auth/me');
  }
  assert(me.data.agent?.name, '/auth/me 未返回当前伙伴 Agent');

  // A5：非法 x-correlation-id 不应导致 500；响应头回传合法 UUID。
  const badCorr = await apiCall('GET', '/auth/me', undefined, { 'x-correlation-id': 'not-a-uuid' });
  const corrOut = badCorr.res.headers.get('x-correlation-id') || '';
  assert(badCorr.ok, `非法 correlation id 导致请求失败：${badCorr.status}`);
  assert(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(corrOut) && corrOut !== 'not-a-uuid',
    `响应头未回传重新生成的 UUID correlation id：${corrOut}`,
  );

  // ---------- 2) 会话 + SSE + 幂等 clientMessageId ----------
  const convRes = await apiCall('POST', '/conversations', { title: '集成测试' });
  assert(convRes.ok && convRes.data.id, `创建会话失败 ${convRes.status} ${JSON.stringify(convRes.data)}`);
  const conv = convRes.data;

  const cmid = `it-${Date.now()}`;
  const msgRes = await fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ content: '你好，请用一句话回复。', clientMessageId: cmid }),
  });
  if (!msgRes.ok || !msgRes.body) {
    fail(`发送消息失败 ${msgRes.status} ${await msgRes.text().catch(() => '')}`);
  }
  const stream = await msgRes.text();
  assert(stream.includes('event: done'), `SSE 未正常结束：${stream.slice(-1000)}`);

  // 同 clientMessageId 重发：返回 duplicate，不产生第二条用户消息。
  const dupRes = await fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ content: '你好，请用一句话回复。', clientMessageId: cmid }),
  });
  const dupStream = await dupRes.text();
  assert(dupRes.ok && dupStream.includes('"duplicate":true'), `幂等重发未返回 duplicate：${dupStream.slice(-500)}`);
  const dupDone = [...dupStream.matchAll(/event: done\ndata: (.+)/g)]
    .map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    })
    .pop();
  assert(
    dupDone && dupDone.assistantMessageId && dupDone.cancelled === false,
    `A2：已有回复的幂等重发应回放 assistantMessageId 且 cancelled=false：${JSON.stringify(dupDone)}`,
  );

  // A2：同一 clientMessageId 但内容不同 → 409 IDEMPOTENCY_CONFLICT。
  const diffContent = await apiCall('POST', `/conversations/${conv.id}/messages`, {
    content: '这条内容与之前不同',
    clientMessageId: cmid,
  });
  assert(
    diffContent.status === 409 && diffContent.data?.error?.code === 'IDEMPOTENCY_CONFLICT',
    `A2：同 cmid 不同内容应返回 409 IDEMPOTENCY_CONFLICT，实际=${diffContent.status} ${JSON.stringify(diffContent.data)}`,
  );

  const msgs = await apiCall('GET', `/conversations/${conv.id}/messages?limit=100`);
  assert(msgs.ok && Array.isArray(msgs.data.items), '消息列表返回结构错误');
  assert('nextCursor' in msgs.data, '消息列表缺少 nextCursor 分页字段');
  const userMsgs = msgs.data.items.filter((m) => m.role === 'user' && m.content.includes('一句话回复'));
  assert(userMsgs.length === 1, `幂等重发产生了重复用户消息（${userMsgs.length} 条）`);

  // ---------- 3) 模型输出 ActionProposal（fake LLM：!fetch <url>） ----------
  const propRes = await fetch(`${BASE}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ content: '!fetch https://example.com', clientMessageId: `it-fetch-${Date.now()}` }),
  });
  assert(propRes.ok, `行动提案消息发送失败 ${propRes.status}`);
  const propStream = await propRes.text();
  assert(propStream.includes('event: action_proposal'), `未收到 action_proposal 事件：${propStream.slice(-800)}`);
  const proposalMatch = [...propStream.matchAll(/event: action_proposal\ndata: (.+)/g)]
    .map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    })
    .find((x) => x && x.actionRequestId);
  assert(proposalMatch, 'action_proposal 事件缺少 actionRequestId');
  const actionId = proposalMatch.actionRequestId;

  // 未授权 web.fetch 前执行应被拒绝（FIX-15）
  const noConsentExec = await apiCall('POST', `/actions/${actionId}/execute`, {}, { 'Idempotency-Key': `it-noconsent-${Date.now()}` });
  assert(!noConsentExec.ok && noConsentExec.data?.error?.code === 'CONSENT_REQUIRED', `未授权执行应返回 CONSENT_REQUIRED，实际=${JSON.stringify(noConsentExec.data)}`);

  // 授予 web.fetch 同意
  const consentRes = await apiCall('POST', '/consents', {
    scopes: ['web.fetch'],
    purpose: '集成测试：验证行动网关执行链路',
    dataCategories: [],
    processingLocation: 'either',
    retentionClass: 'standard',
  });
  assert(consentRes.ok && consentRes.data.id, `授予同意失败 ${JSON.stringify(consentRes.data)}`);

  // ---------- 4) 执行 + 幂等重放 + 幂等冲突（FIX-02） ----------
  const idemKey = `it-exec-${actionId}`;
  const exec1 = await apiCall('POST', `/actions/${actionId}/execute`, {}, { 'Idempotency-Key': idemKey });
  assert(exec1.ok, `执行动作失败 ${exec1.status} ${JSON.stringify(exec1.data)}`);
  const finalState = exec1.data?.request?.state;
  assert(['succeeded', 'failed'].includes(finalState), `动作未进入终态：${JSON.stringify(exec1.data?.request)}`);
  const result1 = exec1.data?.result;
  assert(result1?.id, '执行结果缺少 result.id');

  // 同键重放：返回原结果，不重复执行
  const exec2 = await apiCall('POST', `/actions/${actionId}/execute`, {}, { 'Idempotency-Key': idemKey });
  assert(exec2.ok && exec2.data?.idempotentReplay === true, `幂等重放未返回 idempotentReplay=true：${JSON.stringify(exec2.data)}`);
  assert(exec2.data?.result?.id === result1.id, '幂等重放返回了不同的结果 id');
  {
    const { default: pg } = await import('pg');
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      const resultCount = (await c.query(`SELECT count(*)::int AS n FROM action_results WHERE action_request_id=$1`, [actionId])).rows[0].n;
      const doneCount = (await c.query(`SELECT count(*)::int AS n FROM events WHERE aggregate_id=$1 AND event_type IN ('action.succeeded','action.failed')`, [actionId])).rows[0].n;
      assert(resultCount === 1, `A7：同键重放导致工具重复执行，action_results=${resultCount}`);
      assert(doneCount === 1, `A7：同键重放重复写终态事件，doneEvents=${doneCount}`);
    } finally {
      await c.end();
    }
  }

  // 同键不同动作：409 IDEMPOTENCY_CONFLICT
  const prop2Res = await apiCall('POST', '/actions/proposals', {
    toolName: 'web.fetch_readonly',
    arguments: { url: 'https://example.org' },
    rationale: '幂等冲突测试',
    evidenceRefs: [],
  });
  assert(prop2Res.ok && prop2Res.data?.request?.id, `第二个提案失败 ${JSON.stringify(prop2Res.data)}`);
  const conflictExec = await apiCall('POST', `/actions/${prop2Res.data.request.id}/execute`, {}, { 'Idempotency-Key': idemKey });
  assert(conflictExec.status === 409 && conflictExec.data?.error?.code === 'IDEMPOTENCY_CONFLICT', `同键不同请求应返回 409 IDEMPOTENCY_CONFLICT，实际=${conflictExec.status} ${JSON.stringify(conflictExec.data)}`);

  const actionsList = await apiCall('GET', '/actions');
  assert(actionsList.ok && Array.isArray(actionsList.data.items) && 'decision' in actionsList.data.items[0], '动作列表缺少 decision 字段');

  // ---------- 4.5) A1：策略拒绝必须持久化（denied + 审计 + 事件），不被事务回滚 ----------
  {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const tenantId = me.data.tenantId;
      const userId = me.data.user.id;
      const agentId = me.data.agent.id;
      const decisionId = randomUUID();
      const denyActionId = randomUUID();
      await pool.query(
        `INSERT INTO policy_decisions(id, tenant_id, agent_id, user_id, action_request_id, decision, policy_version,
           reasons, constraints, required_confirmations)
         VALUES ($1,$2,$3,$4,$5,'deny','it-policy','[]','[]','[]')`,
        [decisionId, tenantId, agentId, userId, denyActionId],
      );
      await pool.query(
        `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
           policy_decision_id, idempotency_key, state, version)
         VALUES ($1,$2,$3,$4,'web.fetch_readonly',$5,'it-deny-hash','read_only',$6,$7,'proposed',1)`,
        [denyActionId, tenantId, agentId, userId, JSON.stringify({ url: 'https://example.com' }), decisionId, `it-deny-${decisionId}`],
      );
      const denied = await apiCall('POST', `/actions/${denyActionId}/confirm`, { argsHash: 'it-deny-hash', expectedVersion: 1 });
      assert(
        denied.status === 403 && denied.data?.error?.code === 'POLICY_DENIED',
        `A1：策略拒绝的确认应返回 403 POLICY_DENIED，实际=${denied.status} ${JSON.stringify(denied.data)}`,
      );
      const row = await pool.query(`SELECT state, version FROM action_requests WHERE id=$1`, [denyActionId]);
      assert(
        row.rows[0]?.state === 'denied' && row.rows[0]?.version === 2,
        `A1：拒绝状态被回滚/未落库：${JSON.stringify(row.rows[0])}`,
      );
      const auditRow = await pool.query(
        `SELECT 1 FROM audit_records WHERE target_id=$1 AND outcome='denied' AND reason_code='POLICY_DENIED'`,
        [denyActionId],
      );
      assert((auditRow.rowCount ?? 0) >= 1, 'A1：拒绝未写审计记录');
      const evRow = await pool.query(
        `SELECT 1 FROM events WHERE aggregate_id=$1 AND event_type='action.denied'`,
        [denyActionId],
      );
      assert((evRow.rowCount ?? 0) >= 1, 'A1：拒绝未写 action.denied 事件');
      const deniedAgain = await apiCall('POST', `/actions/${denyActionId}/confirm`, { argsHash: 'it-deny-hash', expectedVersion: 2 });
      assert(
        deniedAgain.status === 403 && deniedAgain.data?.error?.code === 'POLICY_DENIED',
        `A1：已拒绝动作再次 confirm 仍应返回 POLICY_DENIED，实际=${deniedAgain.status} ${JSON.stringify(deniedAgain.data)}`,
      );
    } finally {
      await pool.end();
    }
  }

  // ---------- 5) 运维/分页/死信结构 ----------
  const jobsList = await apiCall('GET', '/ops/jobs?limit=10');
  assert(jobsList.ok && Array.isArray(jobsList.data.items) && 'nextCursor' in jobsList.data, '任务列表返回结构错误');
  const deadList = await apiCall('GET', '/ops/dead-letters?limit=10');
  assert(deadList.ok && Array.isArray(deadList.data.items) && 'nextCursor' in deadList.data, '死信列表返回结构错误');
  // Worker 处理 outbox → inbox → memory.extract Job（无需 embedding Provider 时关键词检索仍可用）
  await poll(
    () => apiCall('GET', '/ops/jobs?limit=100'),
    (r) => r.ok && r.data.items.some((j) => j.jobType === 'memory.extract' && ['succeeded', 'failed', 'dead'].includes(j.status)),
    'Worker 处理 memory.extract 任务',
    40_000,
  );

  // ---------- 5.5) 兴趣迁移（A4：使用 interestTransitionSchema，创建后迁移 exploring 成功） ----------
  const interestRes = await apiCall('POST', '/interests', {
    topicKey: `it-topic-${Date.now()}`,
    displayName: '集成测试兴趣',
    evidenceRefs: [],
  });
  assert(interestRes.ok && interestRes.data?.id, `创建兴趣失败 ${interestRes.status} ${JSON.stringify(interestRes.data)}`);
  const interestV1 = interestRes.data.version ?? 1;
  const interestMove = await apiCall('POST', `/interests/${interestRes.data.id}/transitions`, {
    toState: 'exploring',
    expectedVersion: interestV1,
  });
  assert(
    interestMove.ok && interestMove.data?.state === 'exploring' && interestMove.data?.version === interestV1 + 1,
    `A4：兴趣迁移 exploring 失败 ${interestMove.status} ${JSON.stringify(interestMove.data)}`,
  );
  const interestBad = await apiCall('POST', `/interests/${interestRes.data.id}/transitions`, {
    toState: 'discovered', // 合法枚举但 exploring → discovered 不允许
    expectedVersion: interestV1 + 1,
  });
  assert(!interestBad.ok, `A4：非法兴趣迁移应被拒绝，实际=${interestBad.status} ${JSON.stringify(interestBad.data)}`);
  const interestList = await apiCall('GET', '/interests');
  assert(
    interestList.ok && interestList.data.items.some((x) => x.id === interestRes.data.id && x.userId),
    'B1：兴趣列表应带 user_id 归属',
  );

  // ---------- 5.6) M5.6 反馈闭环（action 终态 → memory candidate + Goal evidence）+ 反思生成 ----------
  {
    const goalRes = await apiCall('POST', '/goals', {
      title: 'M5.6 反馈闭环目标',
      description: '验证 ActionResult 写入 evidence_refs',
      priority: 50,
    });
    assert(goalRes.ok && goalRes.data?.id, `M5.6 创建目标失败 ${goalRes.status} ${JSON.stringify(goalRes.data)}`);
    const goalId = goalRes.data.id;

    const fbProp = await apiCall('POST', '/actions/proposals', {
      toolName: 'web.fetch_readonly',
      arguments: { url: 'https://example.com' },
      rationale: 'M5.6 反馈闭环测试',
      evidenceRefs: [],
      goalId,
    });
    assert(fbProp.ok && fbProp.data?.request?.id, `M5.6 创建带 goalId 动作失败 ${JSON.stringify(fbProp.data)}`);
    const fbActionId = fbProp.data.request.id;
    assert(fbProp.data.request.goalId === goalId, `action_requests.goal_id 未回显：${JSON.stringify(fbProp.data.request)}`);

    const fbCorr = randomUUID();
    const fbExec = await apiCall(
      'POST',
      `/actions/${fbActionId}/execute`,
      {},
      { 'Idempotency-Key': `it-fb-${Date.now()}`, 'x-correlation-id': fbCorr },
    );
    assert(fbExec.ok, `M5.6 执行关联动作失败 ${fbExec.status} ${JSON.stringify(fbExec.data)}`);
    const fbState = fbExec.data?.request?.state;
    assert(['succeeded', 'failed'].includes(fbState), `M5.6 动作未进入终态：${JSON.stringify(fbExec.data?.request)}`);
    const fbResultId = fbExec.data?.result?.id;
    assert(fbResultId, 'M5.6 执行结果缺少 result.id');

    const fbJob = await poll(
      () => apiCall('GET', '/ops/jobs?limit=100'),
      (r) => r.ok && r.data.items.some((j) => j.jobType === 'feedback.apply' && j.status === 'succeeded'),
      'feedback.apply Job 成功',
      40_000,
    );
    const fbJobRow = fbJob.data.items.find((j) => j.jobType === 'feedback.apply' && j.status === 'succeeded');
    const singleJob = await apiCall('GET', `/jobs/${fbJobRow.id}`);
    assert(singleJob.ok && singleJob.data?.id === fbJobRow.id && singleJob.data?.status === 'succeeded', `GET /jobs/:id 返回错误：${JSON.stringify(singleJob.data)}`);

    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const tenantId = me.data.tenantId;
      const userId = me.data.user.id;
      const agentId = me.data.agent.id;

      const fbMem = await poll(
        async () =>
          (
            await pool.query(
              `SELECT id, status, memory_type, provenance_type, confidence, source_refs, evidence_refs
               FROM memory_records WHERE tenant_id=$1 AND source_refs @> $2::jsonb LIMIT 1`,
              [tenantId, JSON.stringify([fbActionId])],
            )
          ).rows[0] ?? null,
        (row) => !!row,
        'feedback.apply 写入记忆候选',
        40_000,
      );
      assert(fbMem.memory_type === 'procedural', `反馈记忆类型应为 procedural，实际=${fbMem.memory_type}`);
      assert(fbMem.provenance_type === 'tool_result', `反馈记忆来源应为 tool_result，实际=${fbMem.provenance_type}`);
      assert(fbMem.status === 'candidate', `反馈记忆应为 candidate，实际=${fbMem.status}`);
      assert(Math.abs(Number(fbMem.confidence) - 0.35) < 0.001, `反馈记忆置信度应为 0.35，实际=${fbMem.confidence}`);
      assert(Array.isArray(fbMem.source_refs) && fbMem.source_refs.includes(fbActionId), '反馈记忆 source_refs 缺少 actionId');
      assert(Array.isArray(fbMem.evidence_refs) && fbMem.evidence_refs.includes(fbResultId), '反馈记忆 evidence_refs 缺少 resultId');

      const goalRow = await poll(
        async () => (await pool.query(`SELECT evidence_refs, version FROM goals WHERE id=$1`, [goalId])).rows[0],
        (row) => row && Array.isArray(row.evidence_refs) && row.evidence_refs.includes(fbResultId),
        'Goal evidence_refs 追加 ActionResult id',
        20_000,
      );
      assert(goalRow.version >= 2, `Goal evidence 追加后版本未递增：${goalRow.version}`);
      const fbEvents = await pool.query(
        `SELECT event_type FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type IN ('feedback.applied','goal.evidence_added')`,
        [tenantId, fbActionId],
      );
      const fbEventTypes = fbEvents.rows.map((r) => r.event_type);
      assert(fbEventTypes.includes('feedback.applied'), '缺少 feedback.applied 事件');
      const goalEv = await pool.query(
        `SELECT 1 FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='goal.evidence_added'`,
        [tenantId, goalId],
      );
      assert((goalEv.rowCount ?? 0) >= 1, '缺少 goal.evidence_added 事件');
      const fbAudit = await pool.query(
        `SELECT correlation_id FROM audit_records WHERE tenant_id=$1 AND action='feedback.apply' AND target_id=$2`,
        [tenantId, fbActionId],
      );
      assert((fbAudit.rowCount ?? 0) >= 1, '缺少 feedback.apply 审计记录');
      assert(fbAudit.rows[0]?.correlation_id === fbCorr, `feedback.apply 审计 correlation_id 丢失：期望 ${fbCorr}，实际 ${fbAudit.rows[0]?.correlation_id}`);
      const fbAppliedEv = await pool.query(
        `SELECT correlation_id FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='feedback.applied'`,
        [tenantId, fbActionId],
      );
      assert(fbAppliedEv.rows[0]?.correlation_id === fbCorr, `feedback.applied 事件 correlation_id 丢失：期望 ${fbCorr}，实际 ${fbAppliedEv.rows[0]?.correlation_id}`);

      // 重复消费同一 action 的 feedback.apply Job（不同幂等键）：不得重复写记忆或重复追加 evidence。
      const dupJobId = randomUUID();
      await pool.query(
        `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, partition_key, idempotency_key, payload, priority, max_attempts, available_at)
         VALUES ($1,$2,'feedback.apply',$3,'test-feedback-dup',$4,$5,100,3,now())`,
        [
          dupJobId,
          tenantId,
          fbActionId,
          `feedback-dup-${dupJobId}`,
          JSON.stringify({ actionId: fbActionId, goalId, agentId, userId }),
        ],
      );
      await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [dupJobId])).rows[0]?.status,
        (s) => s === 'succeeded',
        '重复 feedback.apply Job 成功（幂等跳过）',
        30_000,
      );
      const memCount = await pool.query(
        `SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND source_refs @> $2::jsonb`,
        [tenantId, JSON.stringify([fbActionId])],
      );
      assert(memCount.rows[0].n === 1, `重复 feedback Job 产生了重复记忆：${memCount.rows[0].n}`);
      const goalRow2 = await pool.query(`SELECT evidence_refs FROM goals WHERE id=$1`, [goalId]);
      const occ = goalRow2.rows[0].evidence_refs.filter((x) => x === fbResultId).length;
      assert(occ === 1, `重复 feedback Job 重复追加了 Goal evidence（${occ} 次）`);
    } finally {
      await pool.end();
    }

    // 3) 手动反思生成：返回 jobId → 轮询成功 → 落 proposed 提案（带 evidenceRefs），重复生成不重复落库。
    const gen1 = await apiCall('POST', '/reflections/generate', { trigger: 'manual', conversationId: conv.id });
    assert(gen1.status === 202 && gen1.data?.jobId, `POST /reflections/generate 应返回 202+jobId：${gen1.status} ${JSON.stringify(gen1.data)}`);
    const job1 = await poll(
      () => apiCall('GET', `/jobs/${gen1.data.jobId}`),
      (r) => r.ok && ['succeeded', 'dead', 'failed'].includes(r.data.status),
      '反思生成 Job 完成',
      40_000,
    );
    assert(job1.data.status === 'succeeded', `反思生成 Job 未成功：${JSON.stringify(job1.data)}`);

    const props1 = await apiCall('GET', '/proposals?state=proposed');
    assert(props1.ok && Array.isArray(props1.data.items), '提案列表结构错误');
    const reflProps = props1.data.items.filter((p) => p.targetType === 'memory' && p.operation === 'add' && Array.isArray(p.evidenceRefs) && p.rationale?.includes('Fake Provider'));
    assert(reflProps.length === 1, `应生成 1 条反思提案，实际=${reflProps.length}（${JSON.stringify(props1.data.items.map((p) => p.rationale))}）`);
    const reflProp = reflProps[0];
    assert(reflProp.state === 'proposed', `反思提案状态应为 proposed，实际=${reflProp.state}`);
    assert(reflProp.evidenceRefs.length > 0 && reflProp.evidenceRefs.includes(goalId), `反思提案 evidenceRefs 应包含 goalId：${JSON.stringify(reflProp.evidenceRefs)}`);
    assert(typeof reflProp.proposedPatch?.content === 'string' && reflProp.proposedPatch.content.length > 0, '反思提案缺少 proposedPatch.content');
    // 只比较“反思提案”集合：后台 event.process 可能并发落地其他来源的候选提案，不应误判为重复反思。
    const reflectionIds = (items) => items
      .filter((p) => p.targetType === 'memory' && p.operation === 'add' && Array.isArray(p.evidenceRefs) && p.rationale?.includes('Fake Provider'))
      .map((p) => p.id)
      .sort();
    const idsBefore = reflectionIds(props1.data.items);
    assert(idsBefore.length === 1, `反思提案基线应唯一：${idsBefore.length}`);

    const gen2 = await apiCall('POST', '/reflections/generate', { trigger: 'manual' });
    assert(gen2.status === 202 && gen2.data?.jobId, `第二次反思请求失败：${gen2.status} ${JSON.stringify(gen2.data)}`);
    const job2 = await poll(
      () => apiCall('GET', `/jobs/${gen2.data.jobId}`),
      (r) => r.ok && ['succeeded', 'dead', 'failed'].includes(r.data.status),
      '第二次反思生成 Job 完成',
      40_000,
    );
    assert(job2.data.status === 'succeeded', `第二次反思 Job 未成功：${JSON.stringify(job2.data)}`);
    const props2 = await apiCall('GET', '/proposals?state=proposed');
    const idsAfter = reflectionIds(props2.data.items);
    assert(JSON.stringify(idsAfter) === JSON.stringify(idsBefore), `重复反思生成了重复提案：before=${idsBefore.length} after=${idsAfter.length}`);

    // 4) Fake Provider 返回非法 JSON：不落提案、Job 进死信、审计记录失败。
    const badConvRes = await apiCall('POST', '/conversations', { title: 'M5.6 非法反思输出' });
    assert(badConvRes.ok && badConvRes.data?.id, `创建非法反思测试会话失败：${JSON.stringify(badConvRes.data)}`);
    const badMsgRes = await fetch(`${BASE}/api/conversations/${badConvRes.data.id}/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        content: '[SIMULATE_REFLECTION_INVALID] 触发非法反思输出',
        clientMessageId: `it-bad-refl-${Date.now()}`,
      }),
    });
    await badMsgRes.text();
    assert(badMsgRes.ok, `发送非法反思测试消息失败 ${badMsgRes.status}`);
    const badGen = await apiCall('POST', '/reflections/generate', {
      trigger: 'manual',
      conversationId: badConvRes.data.id,
    });
    assert(badGen.status === 202 && badGen.data?.jobId, `非法反思请求应入队：${badGen.status} ${JSON.stringify(badGen.data)}`);
    const badJob = await poll(
      () => apiCall('GET', `/jobs/${badGen.data.jobId}`),
      (r) => r.ok && ['succeeded', 'dead', 'failed'].includes(r.data.status),
      '非法反思 Job 结束',
      40_000,
    );
    assert(badJob.data.status === 'dead', `非法反思输出应使 Job 进入死信，实际=${JSON.stringify(badJob.data)}`);
    assert(badJob.data.lastErrorCode, '非法反思 Job 缺少 lastErrorCode');
    const propsBad = await apiCall('GET', '/proposals?state=proposed');
    assert(
      JSON.stringify(reflectionIds(propsBad.data.items)) === JSON.stringify(idsBefore),
      '非法反思输出不应落任何反思提案',
    );
    {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const audit = await pool.query(
          `SELECT 1 FROM audit_records
           WHERE tenant_id=$1 AND action='reflection.generate' AND outcome='failure'
             AND reason_code='INVALID_REFLECTION_OUTPUT'`,
          [me.data.tenantId],
        );
        assert((audit.rowCount ?? 0) >= 1, '非法反思输出未写入失败审计（INVALID_REFLECTION_OUTPUT）');
        const dl = await pool.query(
          `SELECT 1 FROM dead_letters WHERE tenant_id=$1 AND job_id=$2 AND consumer_name='reflection.generate'`,
          [me.data.tenantId, badGen.data.jobId],
        );
        assert((dl.rowCount ?? 0) >= 1, '非法反思 Job 未写入死信表');
        const genEv = await pool.query(
          `SELECT aggregate_type, aggregate_id, aggregate_version FROM events
           WHERE tenant_id=$1 AND idempotency_key=$2`,
          [me.data.tenantId, `reflection-generated:${gen1.data.jobId}`],
        );
        assert(
          genEv.rows[0]?.aggregate_type === 'reflection_job' &&
            genEv.rows[0]?.aggregate_id === gen1.data.jobId &&
            genEv.rows[0]?.aggregate_version === 1,
          `reflection.generated 事件聚合/幂等键不符合预期：${JSON.stringify(genEv.rows[0])}`,
        );
      } finally {
        await pool.end();
      }
    }
  }

  // ---------- 5.7) M6：受控自主性（设置/调度/预算/兴趣复审/目标规划/主动消息） ----------
  {
    const { pathToFileURL } = await import('node:url');
    const mod = (p) => import(pathToFileURL(join(root, p)).href);
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const { scanSchedulesForTenant } = await mod('apps/server/dist/domain/scheduler-service.js');
    const { computeProactiveWindow, runProactiveMessage } = await mod('apps/server/dist/domain/proactive-service.js');
    const { closePool } = await mod('apps/server/dist/db/pool.js');
    try {
      const tenantId = me.data.tenantId;
      const userId = me.data.user.id;
      const agentId = me.data.agent.id;

      // 确保存在 active 关系（默认 setup 会创建；不存在则补建）。
      const relRow = await pool.query(
        `SELECT id, status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [tenantId, agentId, userId],
      );
      if (!relRow.rows[0]) {
        await pool.query(
          `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`,
          [randomUUID(), tenantId, agentId, userId],
        );
      } else if (relRow.rows[0].status !== 'active') {
        await pool.query(`UPDATE relationship_states SET status='active', updated_at=now() WHERE id=$1`, [relRow.rows[0].id]);
      }

      // M11：contact 候选决策要求用户具备有效 cloud.llm 同意（主动消息经云模型生成）。
      await pool.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         SELECT $1,$2,$3,$4::text[],'M6 主动消息集成云模型同意','{}'::text[],'approved_cloud','standard'
         WHERE NOT EXISTS (
           SELECT 1 FROM consent_grants WHERE tenant_id=$2 AND user_id=$3 AND revoked_at IS NULL AND 'cloud.llm' = ANY(scopes)
         )`,
        [randomUUID(), tenantId, userId, ['cloud.llm']],
      );

      // 1) 设置默认值：proactive 默认关闭；默认预算 20/20000/1.0/300。
      const proDef = await apiCall('GET', '/settings/proactive');
      assert(proDef.ok && proDef.data?.enabled === false, `proactive 默认应关闭：${JSON.stringify(proDef.data)}`);
      assert(
        proDef.data.dailyLimit === 3 && proDef.data.minIntervalMinutes === 120 &&
          proDef.data.quietHours?.start === '23:00' && proDef.data.quietHours?.end === '08:00' &&
          proDef.data.quietHours?.timezone === 'Asia/Shanghai',
        `proactive 默认字段不符：${JSON.stringify(proDef.data)}`,
      );
      const budDef = await apiCall('GET', '/settings/budget-defaults');
      assert(
        budDef.ok && budDef.data?.maxModelCalls === 20 && budDef.data?.maxTokens === 20000 &&
          Number(budDef.data?.maxCost) === 1 && budDef.data?.maxDurationSeconds === 300,
        `budget-defaults 默认值不符：${JSON.stringify(budDef.data)}`,
      );
      const badTz = await apiCall('PUT', '/settings/proactive', { quietHours: { timezone: 'Mars/Phobos' } });
      assert(badTz.status === 400, `非法时区应返回 400，实际=${badTz.status} ${JSON.stringify(badTz.data)}`);
      const badBudget = await apiCall('PUT', '/settings/budget-defaults', { maxModelCalls: -1 });
      assert(badBudget.status === 400, `负预算应返回 400，实际=${badBudget.status}`);

      // 非静默窗口（当前 UTC 时间 +6 小时的一小时窗口，避免踩中静默时段）。
      const curUtcHour = new Date().getUTCHours();
      const qStart = `${String((curUtcHour + 6) % 24).padStart(2, '0')}:00`;
      const qEnd = `${String((curUtcHour + 7) % 24).padStart(2, '0')}:00`;
      const putPro = await apiCall('PUT', '/settings/proactive', {
        enabled: true,
        quietHours: { start: qStart, end: qEnd, timezone: 'UTC' },
        dailyLimit: 10,
        minIntervalMinutes: 10080,
      });
      assert(putPro.ok && putPro.data?.enabled === true, `保存 proactive 设置失败：${JSON.stringify(putPro.data)}`);
      const putBud = await apiCall('PUT', '/settings/budget-defaults', {
        maxModelCalls: 3,
        maxTokens: 15000,
        maxCost: 0.5,
        maxDurationSeconds: 120,
      });
      assert(
        putBud.ok && putBud.data?.maxModelCalls === 3 && putBud.data?.maxTokens === 15000 &&
          Number(putBud.data?.maxCost) === 0.5 && putBud.data?.maxDurationSeconds === 120,
        `保存 budget-defaults 失败：${JSON.stringify(putBud.data)}`,
      );
      {
        const a1 = await pool.query(`SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='settings.proactive.update'`, [tenantId]);
        const a2 = await pool.query(`SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='settings.budget_defaults.update'`, [tenantId]);
        const e1 = await pool.query(`SELECT 1 FROM events WHERE tenant_id=$1 AND event_type='settings.proactive_updated'`, [tenantId]);
        const e2 = await pool.query(`SELECT 1 FROM events WHERE tenant_id=$1 AND event_type='settings.budget_defaults_updated'`, [tenantId]);
        assert((a1.rowCount ?? 0) >= 1 && (a2.rowCount ?? 0) >= 1, 'M6 设置更新缺少审计');
        assert((e1.rowCount ?? 0) >= 1 && (e2.rowCount ?? 0) >= 1, 'M6 设置更新缺少事件');
      }

      // 2) 调度扫描 + 主动消息：入队 → Worker 执行 → assistant 消息 meta.proactive=true。
      const scanNow = new Date();
      const scanRes = await scanSchedulesForTenant(pool, tenantId, scanNow);
      assert(scanRes && typeof scanRes.enqueued === 'number', `scanSchedulesForTenant 返回异常：${JSON.stringify(scanRes)}`);
      const schedStatus = await apiCall('GET', '/ops/scheduler');
      assert(
        schedStatus.ok && schedStatus.data?.counts && typeof schedStatus.data.counts.proactiveEnabled === 'boolean' &&
          'lastTickAt' in schedStatus.data && 'nextDue' in schedStatus.data && schedStatus.data.lastTickAt,
        `GET /ops/scheduler 返回结构错误：${JSON.stringify(schedStatus.data)}`,
      );
      assert(schedStatus.data.counts.proactiveEnabled === true, '调度状态 proactiveEnabled 应为 true');

      const dateKey = scanNow.toISOString().slice(0, 10);
      const pWindow = computeProactiveWindow(scanNow.getTime(), 10080);
      // M11：调度器只创建 contact 候选并入队 behavior.decide；真实 Worker 依次完成决策与主动消息执行。
      const contactCand = await poll(
        async () =>
          (
            await pool.query(
              `SELECT * FROM behavior_candidates
               WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact'
                 AND dedupe_key=$4 ORDER BY created_at DESC LIMIT 1`,
              [tenantId, agentId, userId, `proactive:${agentId}:${userId}:${dateKey}:${pWindow}`],
            )
          ).rows[0] ?? null,
        (r) => r && r.state === 'closed' && r.reason_code === 'CONTACT_SENT',
        'contact 行为候选完成',
        35_000,
      );
      const contactDecision = (
        await pool.query(
          `SELECT * FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY decided_at DESC LIMIT 1`,
          [tenantId, contactCand.id],
        )
      ).rows[0];
      const contactExec = (
        await pool.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [tenantId, contactDecision.id])
      ).rows[0];
      assert(contactDecision?.outcome === 'contact' && contactDecision?.reason_code === 'CONTACT_SENT', `行为决策 contact 异常：${JSON.stringify(contactDecision)}`);
      const proJob = { id: contactExec.result_ref?.jobId ?? null }; // 兼容下方日志字段（实际 job 由消息 meta 取）
      const proMsgRes = await pool.query(
        `SELECT id, conversation_id, content, meta FROM messages
         WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
        [tenantId, contactExec.message_id],
      );
      const proMsg = proMsgRes.rows[0];
      assert(proMsg && proMsg.content.length > 0, '主动消息未写入 messages 或内容为空');
      const proJobRow = (
        await pool.query(
          `SELECT id, status FROM jobs WHERE tenant_id=$1 AND job_type='proactive.message' AND payload->>'behaviorDecisionId'=$2 LIMIT 1`,
          [tenantId, contactDecision.id],
        )
      ).rows[0];
      assert(proJobRow?.status === 'succeeded', `proactive.message Job 未成功：${JSON.stringify(proJobRow)}`);
      proJob.id = proJobRow.id;
      assert(proMsg.meta?.proactive === true && proMsg.meta?.jobId === proJob.id, `主动消息 meta 不符：${JSON.stringify(proMsg.meta)}`);
      const proEvents = await pool.query(
        `SELECT event_type, aggregate_id, meta FROM (SELECT event_type, aggregate_id, payload AS meta FROM events WHERE tenant_id=$1 AND aggregate_id=$2) x`,
        [tenantId, proMsg.id],
      );
      const proEvTypes = proEvents.rows.map((r) => r.event_type);
      assert(proEvTypes.includes('proactive.message.requested'), '缺少 proactive.message.requested 事件');
      assert(proEvTypes.includes('proactive.message.created'), '缺少 proactive.message.created 事件');
      const proAudit = await pool.query(
        `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='proactive.message.requested' AND target_id=$2`,
        [tenantId, proMsg.conversation_id],
      );
      assert((proAudit.rowCount ?? 0) >= 1, '缺少 proactive.message.requested 审计');
      const latestPro = await apiCall('GET', '/proactive/latest');
      assert(
        latestPro.ok && latestPro.data?.latest?.id === proMsg.id && latestPro.data?.latest?.conversationId === proMsg.conversation_id,
        `/proactive/latest 返回错误：${JSON.stringify(latestPro.data)}`,
      );
      const convMsgs = await apiCall('GET', `/conversations/${proMsg.conversation_id}/messages?limit=100`);
      assert(
        convMsgs.ok && convMsgs.data.items.some((m) => m.id === proMsg.id && m.meta?.proactive === true),
        '消息列表未返回主动消息 meta.proactive=true',
      );

      // 同窗口重复触发：M11 起无 behaviorDecisionId 的 proactive.message Job 必须非重试失败，不得重复写消息/事件。
      const dupProJobId = randomUUID();
      await pool.query(
        `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, partition_key, idempotency_key, payload, priority, max_attempts, available_at)
         VALUES ($1,$2,'proactive.message',$3,'test-proactive-dup',$4,$5,100,3,now())`,
        [dupProJobId, tenantId, userId, `m6-proactive-dup-${dupProJobId}`, JSON.stringify({ agentId, userId })],
      );
      await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [dupProJobId])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        '缺少 behaviorDecisionId 的 proactive.message Job 终态',
        30_000,
      );
      const dupProJob = (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [dupProJobId])).rows[0];
      assert(dupProJob?.status === 'dead', `缺少 behaviorDecisionId 的 proactive.message Job 应为 dead：${JSON.stringify(dupProJob)}`);
      const missingDecisionAudit = await pool.query(
        `SELECT 1 FROM audit_records
         WHERE tenant_id=$1 AND action='proactive.message.skipped' AND reason_code='BEHAVIOR_DECISION_REQUIRED' AND target_id=$2`,
        [tenantId, userId],
      );
      assert((missingDecisionAudit.rowCount ?? 0) >= 1, '缺少 behaviorDecisionId 的主动消息未写 skip 审计');
      const proCount = await pool.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
        [tenantId, agentId, userId],
      );
      assert(proCount.rows[0].n === 1, `同窗口重复触发写了多条主动消息：${proCount.rows[0].n}`);

      // 3) M11 强契约：手动/旧路径无 behaviorDecisionId 一律跳过并写审计，不调用模型。
      const quietNow = new Date('2026-12-20T16:30:00.000Z'); // 上海 00:30
      const quietRun = await runProactiveMessage(tenantId, {
        agentId,
        userId,
        jobId: randomUUID(),
        now: quietNow,
      });
      assert(
        quietRun.status === 'skipped' && quietRun.reasonCode === 'BEHAVIOR_DECISION_REQUIRED',
        `缺少 behaviorDecisionId 应跳过 BEHAVIOR_DECISION_REQUIRED：${JSON.stringify(quietRun)}`,
      );
      const quietAudit = await pool.query(
        `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='proactive.message.skipped' AND reason_code='BEHAVIOR_DECISION_REQUIRED'`,
        [tenantId],
      );
      assert((quietAudit.rowCount ?? 0) >= 1, '缺少 behaviorDecisionId 跳过未写审计');
      const convCountBefore = await pool.query(
        `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND (meta->>'proactive')='true'`,
        [tenantId],
      );
      await pool.query(
        `UPDATE relationship_states SET status='ended_by_user', updated_at=now() WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [tenantId, agentId, userId],
      );
      const dayNow = new Date('2026-12-21T04:00:00.000Z'); // 上海 12:00（非静默）
      const endedRun = await runProactiveMessage(tenantId, {
        agentId,
        userId,
        jobId: randomUUID(),
        now: dayNow,
      });
      assert(
        endedRun.status === 'skipped' && endedRun.reasonCode === 'BEHAVIOR_DECISION_REQUIRED',
        `关系结束且无 behaviorDecisionId 应跳过：${JSON.stringify(endedRun)}`,
      );
      await pool.query(
        `UPDATE relationship_states SET status='active', updated_at=now() WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [tenantId, agentId, userId],
      );
      const convCountAfter = await pool.query(
        `SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND (meta->>'proactive')='true'`,
        [tenantId],
      );
      assert(convCountAfter.rows[0].n === convCountBefore.rows[0].n, '被跳过的主动消息不应写入消息表');

      // 4) goal.plan：第一次调用产生 Action 提案并记预算用量（不自动确认/执行）。
      const planGoalRes = await apiCall('POST', '/goals', {
        title: 'M6 目标规划预算测试',
        description: '验证 goal.plan 与预算阻断',
        priority: 50,
        resourceBudget: { maxModelCalls: 1, maxTokens: 15000, maxCost: 0.5, maxDurationSeconds: 120 },
      });
      assert(planGoalRes.ok && planGoalRes.data?.id, `M6 创建目标失败：${JSON.stringify(planGoalRes.data)}`);
      const planGoalId = planGoalRes.data.id;
      assert(planGoalRes.data.resourceBudget?.maxModelCalls === 1, `goal resourceBudget 未保存：${JSON.stringify(planGoalRes.data.resourceBudget)}`);
      // 用户创建目标按状态机直接进入 active（proposed → evaluating → active）。
      assert(planGoalRes.data.state === 'active', `新建用户目标应直接 active：${JSON.stringify(planGoalRes.data.state)}`);

      const trigger1 = new Date(Date.now() - 60_000);
      await pool.query(`UPDATE goals SET next_plan_at=$2 WHERE id=$1`, [planGoalId, trigger1]);
      await scanSchedulesForTenant(pool, tenantId, new Date());
      const planKey1 = `goal.plan:${planGoalId}:${trigger1.getTime()}`;
      const planJob1 = await poll(
        async () =>
          (await pool.query(`SELECT id, status FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, planKey1])).rows[0] ?? null,
        (r) => !!r,
        '第一次 goal.plan Job 入队',
        15_000,
      );
      const planDone1 = await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [planJob1.id])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        '第一次 goal.plan Job 完成',
        30_000,
      );
      assert(planDone1 === 'succeeded', `第一次 goal.plan 未成功：${planDone1}`);
      {
        const u = await pool.query(`SELECT model_calls, input_tokens, output_tokens, cost, duration_ms FROM goal_usage WHERE tenant_id=$1 AND goal_id=$2`, [tenantId, planGoalId]);
        assert(
          u.rows[0] && Number(u.rows[0].model_calls) === 1 && Number(u.rows[0].input_tokens) > 0 && Number(u.rows[0].output_tokens) > 0,
          `goal_usage 第一次用量不符：${JSON.stringify(u.rows[0])}`,
        );
        const ar = await pool.query(
          `SELECT id, tool_name, state, goal_id FROM action_requests WHERE tenant_id=$1 AND idempotency_key=$2`,
          [tenantId, `action:goal-plan:${planJob1.id}`],
        );
        assert(
          ar.rows[0] && ar.rows[0].tool_name === 'web.fetch_readonly' && ar.rows[0].goal_id === planGoalId &&
            ['authorized', 'proposed'].includes(ar.rows[0].state),
          `goal.plan 未产生预期 Action 提案：${JSON.stringify(ar.rows[0])}`,
        );
        const arResults = await pool.query(`SELECT count(*)::int AS n FROM action_results WHERE action_request_id=$1`, [ar.rows[0].id]);
        assert(arResults.rows[0].n === 0, 'goal.plan 不应自动执行 Action');
        const gAfter = await pool.query(`SELECT state, version, next_plan_at FROM goals WHERE id=$1`, [planGoalId]);
        assert(gAfter.rows[0].state === 'active' && new Date(gAfter.rows[0].next_plan_at).getTime() > Date.now(), `goal.plan 后应设置未来 next_plan_at：${JSON.stringify(gAfter.rows[0])}`);
        const pe = await pool.query(`SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, `goal-plan-created:${planJob1.id}`]);
        assert((pe.rowCount ?? 0) >= 1, '缺少 goal.plan.created 事件');
        const pa = await pool.query(`SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='goal.plan' AND target_id=$2 AND outcome='success'`, [tenantId, planGoalId]);
        assert((pa.rowCount ?? 0) >= 1, '缺少 goal.plan 成功审计');
        const goalList = await apiCall('GET', '/goals');
        const listed = goalList.data.items.find((g) => g.id === planGoalId);
        assert(
          listed && listed.usage?.modelCalls === 1 && listed.budget?.maxModelCalls === 1 &&
            listed.usage?.inputTokens > 0 && Array.isArray(listed.usage?.totalTokens) === false,
          `GET /goals 未附带预算/用量：${JSON.stringify(listed && { budget: listed.budget, usage: listed.usage })}`,
        );
      }

      // 5) 第二次 goal.plan：maxModelCalls=1 已耗尽 → 调用前阻断，目标 blocked，模型调用不增加。
      const trigger2 = new Date(Date.now() - 30_000);
      await pool.query(`UPDATE goals SET next_plan_at=$2 WHERE id=$1`, [planGoalId, trigger2]);
      await scanSchedulesForTenant(pool, tenantId, new Date());
      const planKey2 = `goal.plan:${planGoalId}:${trigger2.getTime()}`;
      const planJob2 = await poll(
        async () =>
          (await pool.query(`SELECT id, status FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, planKey2])).rows[0] ?? null,
        (r) => !!r,
        '第二次 goal.plan Job 入队',
        15_000,
      );
      const planDone2 = await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [planJob2.id])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        '第二次 goal.plan Job 完成',
        30_000,
      );
      assert(planDone2 === 'succeeded', `第二次 goal.plan 未成功：${planDone2}`);
      {
        const u2 = await pool.query(`SELECT model_calls FROM goal_usage WHERE tenant_id=$1 AND goal_id=$2`, [tenantId, planGoalId]);
        assert(Number(u2.rows[0].model_calls) === 1, `预算阻断后仍调用了模型：model_calls=${u2.rows[0].model_calls}`);
        const g2 = await pool.query(`SELECT state, version FROM goals WHERE id=$1`, [planGoalId]);
        assert(g2.rows[0].state === 'blocked', `预算超限后目标应 blocked，实际=${g2.rows[0].state}`);
        const arCount = await pool.query(`SELECT count(*)::int AS n FROM action_requests WHERE goal_id=$1`, [planGoalId]);
        assert(arCount.rows[0].n === 1, `预算阻断后不应新增 Action：${arCount.rows[0].n}`);
        const be = await pool.query(
          `SELECT payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='goal.blocked' ORDER BY occurred_at DESC LIMIT 1`,
          [tenantId, planGoalId],
        );
        assert(be.rows[0]?.payload?.reason === 'budget_exceeded', `goal.blocked 事件缺少 reason=budget_exceeded：${JSON.stringify(be.rows[0])}`);
        const ba = await pool.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='goal.budget_exceeded' AND target_id=$2 AND reason_code='MAX_MODEL_CALLS'`,
          [tenantId, planGoalId],
        );
        assert((ba.rowCount ?? 0) >= 1, '缺少 goal.budget_exceeded 审计');
        const gl = await apiCall('GET', '/goals');
        const bl = gl.data.items.find((g) => g.id === planGoalId);
        assert(bl?.state === 'blocked' && bl?.budgetExceeded === true, `GET /goals 未反映预算阻断：${JSON.stringify(bl && { state: bl.state, budgetExceeded: bl.budgetExceeded })}`);
      }

      // 6) goal.plan 非法输出：不建 Action、写失败审计 INVALID_PLANNING_OUTPUT、设置 next_plan_at 退避。
      const badGoalRes = await apiCall('POST', '/goals', {
        title: '[SIMULATE_PLANNING_INVALID] M6 非法规划目标',
        description: '触发 Fake Provider 非法规划输出',
        priority: 10,
        resourceBudget: { maxModelCalls: 2 },
      });
      assert(badGoalRes.ok && badGoalRes.data?.id, `创建非法规划目标失败：${JSON.stringify(badGoalRes.data)}`);
      const badGoalId = badGoalRes.data.id;
      assert(badGoalRes.data.state === 'active', `新建非法规划目标应直接 active：${JSON.stringify(badGoalRes.data.state)}`);
      const triggerBad = new Date(Date.now() - 45_000);
      await pool.query(`UPDATE goals SET next_plan_at=$2 WHERE id=$1`, [badGoalId, triggerBad]);
      await scanSchedulesForTenant(pool, tenantId, new Date());
      const badPlanKey = `goal.plan:${badGoalId}:${triggerBad.getTime()}`;
      const badPlanJob = await poll(
        async () =>
          (await pool.query(`SELECT id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, badPlanKey])).rows[0] ?? null,
        (r) => !!r,
        '非法规划 goal.plan Job 入队',
        15_000,
      );
      await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [badPlanJob.id])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        '非法规划 goal.plan Job 完成',
        30_000,
      );
      {
        const arCount = await pool.query(`SELECT count(*)::int AS n FROM action_requests WHERE goal_id=$1`, [badGoalId]);
        assert(arCount.rows[0].n === 0, `非法规划输出不应创建 Action：${arCount.rows[0].n}`);
        const a = await pool.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='goal.plan' AND target_id=$2 AND outcome='failure' AND reason_code='INVALID_PLANNING_OUTPUT'`,
          [tenantId, badGoalId],
        );
        assert((a.rowCount ?? 0) >= 1, '非法规划输出缺少 INVALID_PLANNING_OUTPUT 失败审计');
        const g = await pool.query(`SELECT next_plan_at FROM goals WHERE id=$1`, [badGoalId]);
        assert(new Date(g.rows[0].next_plan_at).getTime() > Date.now(), '非法规划后未设置 next_plan_at 退避');
        const u = await pool.query(`SELECT model_calls FROM goal_usage WHERE tenant_id=$1 AND goal_id=$2`, [tenantId, badGoalId]);
        assert(Number(u.rows[0]?.model_calls) === 1, `非法规划后 LLM 用量未记录：${JSON.stringify(u.rows[0])}`);
        // 清理标题中的测试标记，避免后续兴趣复审上下文包含 [SIMULATE_PLANNING_INVALID] 触发 Fake 的非法输出。
        await pool.query(`UPDATE goals SET title='M6 非法规划目标（已完成验证）' WHERE id=$1`, [badGoalId]);
      }

      // 7) interest.review：合法输出 → proposed Goal（origin=curiosity）；无效输出 → 失败审计不落库并退避。
      const irRes = await apiCall('POST', '/interests', {
        topicKey: `m6-review-${Date.now()}`,
        displayName: '胶片摄影',
        evidenceRefs: [],
      });
      assert(irRes.ok && irRes.data?.id, `M6 创建兴趣失败：${JSON.stringify(irRes.data)}`);
      const irId = irRes.data.id;
      assert(irRes.data.nextReviewAt, '新建兴趣应带默认 nextReviewAt');
      const irTrigger = new Date(Date.now() - 20_000);
      await pool.query(`UPDATE interest_profiles SET next_review_at=$2 WHERE id=$1`, [irId, irTrigger]);
      await scanSchedulesForTenant(pool, tenantId, new Date());
      const irKey = `interest.review:${irId}:${irTrigger.getTime()}`;
      const irJob = await poll(
        async () =>
          (await pool.query(`SELECT id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, irKey])).rows[0] ?? null,
        (r) => !!r,
        'interest.review Job 入队',
        15_000,
      );
      const irDone = await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [irJob.id])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        'interest.review Job 完成',
        30_000,
      );
      assert(irDone === 'succeeded', `interest.review 未成功：${irDone}`);
      {
        const gp = await poll(
          async () =>
            (
              await pool.query(
                `SELECT g.id, g.origin, g.state, g.user_id, g.resource_budget, g.evidence_refs, g.title
                 FROM goals g JOIN events e ON e.aggregate_id=g.id AND e.tenant_id=g.tenant_id
                 WHERE e.tenant_id=$1 AND e.event_type='goal.proposed' AND e.idempotency_key=$2 LIMIT 1`,
                [tenantId, `interest-review-goal:${irJob.id}:0`],
              )
            ).rows[0] ?? null,
          (r) => !!r,
          '兴趣复审生成 proposed Goal',
          15_000,
        );
        assert(gp.origin === 'curiosity' && gp.state === 'proposed', `兴趣复审 Goal 应为 proposed/curiosity：${JSON.stringify(gp)}`);
        assert(gp.user_id === userId, '兴趣复审 Goal 应归属当前用户');
        assert(Number(gp.resource_budget?.maxModelCalls) === 2, `兴趣复审 Goal 预算未保存：${JSON.stringify(gp.resource_budget)}`);
        assert(Array.isArray(gp.evidence_refs) && gp.evidence_refs.length >= 1, '兴趣复审 Goal 缺少 evidenceRefs');
        const irRow = await pool.query(`SELECT next_review_at, last_explored_at, exploration_count FROM interest_profiles WHERE id=$1`, [irId]);
        const nextMs = new Date(irRow.rows[0].next_review_at).getTime();
        assert(irRow.rows[0].exploration_count === 1 && irRow.rows[0].last_explored_at, `兴趣复审批次未更新：${JSON.stringify(irRow.rows[0])}`);
        assert(nextMs > Date.now() + 6 * 86400000, `有产出 next_review_at 应约 +7 天：${irRow.rows[0].next_review_at}`);
        const irAudit = await pool.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='interest.review' AND target_id=$2 AND outcome='success'`,
          [tenantId, irId],
        );
        assert((irAudit.rowCount ?? 0) >= 1, 'interest.review 缺少成功审计');
        const irEv = await pool.query(
          `SELECT payload FROM events WHERE tenant_id=$1 AND idempotency_key=$2`,
          [tenantId, `interest-reviewed:${irJob.id}`],
        );
        assert(irEv.rows[0]?.payload?.produced === true, `interest.reviewed 事件应为 produced=true：${JSON.stringify(irEv.rows[0])}`);
        const il = await apiCall('GET', '/interests');
        const it = il.data.items.find((x) => x.id === irId);
        assert(it?.nextReviewAt && it?.lastExploredAt, 'GET /interests 未返回 nextReviewAt/lastExploredAt');
      }

      const badIrRes = await apiCall('POST', '/interests', {
        topicKey: `m6-bad-review-${Date.now()}`,
        displayName: '[SIMULATE_PLANNING_INVALID] 非法复审兴趣',
        evidenceRefs: [],
      });
      assert(badIrRes.ok && badIrRes.data?.id, `创建非法复审兴趣失败：${JSON.stringify(badIrRes.data)}`);
      const badIrId = badIrRes.data.id;
      const badIrTrigger = new Date(Date.now() - 15_000);
      await pool.query(`UPDATE interest_profiles SET next_review_at=$2 WHERE id=$1`, [badIrId, badIrTrigger]);
      await scanSchedulesForTenant(pool, tenantId, new Date());
      const badIrKey = `interest.review:${badIrId}:${badIrTrigger.getTime()}`;
      const badIrJob = await poll(
        async () =>
          (await pool.query(`SELECT id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tenantId, badIrKey])).rows[0] ?? null,
        (r) => !!r,
        '非法复审 interest.review Job 入队',
        15_000,
      );
      await poll(
        async () => (await pool.query(`SELECT status FROM jobs WHERE id=$1`, [badIrJob.id])).rows[0]?.status,
        (s) => ['succeeded', 'dead', 'failed'].includes(s),
        '非法复审 interest.review Job 完成',
        30_000,
      );
      {
        const evCount = await pool.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='goal.proposed' AND payload->>'sourceInterestId'=$2`,
          [tenantId, badIrId],
        );
        assert(evCount.rows[0].n === 0, '非法兴趣复审输出不应落 Goal');
        const a = await pool.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='interest.review' AND target_id=$2 AND outcome='failure' AND reason_code='INVALID_PLANNING_OUTPUT'`,
          [tenantId, badIrId],
        );
        assert((a.rowCount ?? 0) >= 1, '非法兴趣复审缺少 INVALID_PLANNING_OUTPUT 失败审计');
        const r = await pool.query(`SELECT next_review_at, exploration_count FROM interest_profiles WHERE id=$1`, [badIrId]);
        assert(r.rows[0].exploration_count === 1 && new Date(r.rows[0].next_review_at).getTime() > Date.now() + 13 * 86400000, `无产出应 +14 天退避：${JSON.stringify(r.rows[0])}`);
      }
    } finally {
      await pool.end();
      await closePool().catch(() => undefined);
    }
  }

  // ---------- 5.8) M7：输入输出插件标准与能力中心（连接/路由/能力网关） ----------
  {
    const tenantId = me.data.tenantId;
    const caps = await apiCall('GET', '/capabilities');
    assert(caps.ok && caps.data.items?.length === 5, `GET /capabilities 应返回 5 项能力：${caps.status} ${JSON.stringify(caps.data)}`);
    const llmCap = caps.data.items.find((c) => c.capabilityKey === 'llm.chat');
    assert(
      llmCap?.configured && llmCap?.available && llmCap.defaultRoute?.connectionKey === 'fake',
      `setup 后 llm.chat 应有 fake 默认路由：${JSON.stringify(llmCap)}`,
    );

    const conns = await apiCall('GET', '/connections');
    assert(conns.ok, `GET /connections 失败：${conns.status} ${JSON.stringify(conns.data)}`);
    const fakeConn = conns.data.items.find((c) => c.connectionKey === 'fake');
    assert(
      fakeConn && fakeConn.hasSecret === false && fakeConn.declaredCapabilities.includes('llm.chat'),
      `旧 Provider 迁移未生成 fake 连接：${JSON.stringify(fakeConn)}`,
    );

    // 同步能力调用：fake 适配器的 llm.chat / embedding / audio.synthesize。
    const invLlm = await apiCall('POST', '/capabilities/llm.chat/invoke', {
      input: { messages: [{ role: 'user', content: 'ping' }] },
    });
    assert(
      invLlm.ok && typeof invLlm.data.output?.text === 'string' && invLlm.data.meta?.connectionKey === 'fake',
      `llm.chat 能力调用失败：${invLlm.status} ${JSON.stringify(invLlm.data)}`,
    );
    const invEmb = await apiCall('POST', '/capabilities/embedding/invoke', {
      input: { texts: ['能力中心测试', '第二段'] },
    });
    assert(
      invEmb.ok && invEmb.data.output?.vectors?.length === 2 && invEmb.data.output?.dimensions > 0,
      `embedding 能力调用失败：${invEmb.status} ${JSON.stringify(invEmb.data)}`,
    );
    // 连接 CRUD + 测试。
    const cKey = `m7-fake-${Date.now()}`;
    const createConn = await apiCall('POST', '/connections', {
      connectionKey: cKey,
      displayName: 'M7 测试连接',
      kind: 'model_api',
      adapter: 'fake',
      authType: 'none',
      declaredCapabilities: ['llm.chat', 'embedding', 'vision.analyze', 'audio.transcribe', 'audio.synthesize'],
      config: {},
      dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: false },
      enabled: true,
    });
    assert(createConn.ok && createConn.data?.id && createConn.data.version === 1, `创建连接失败：${createConn.status} ${JSON.stringify(createConn.data)}`);
    const m7ConnId = createConn.data.id;
    const testConn = await apiCall('POST', `/connections/${m7ConnId}/test`, {});
    assert(testConn.ok && testConn.data?.ok === true, `测试连接失败：${testConn.status} ${JSON.stringify(testConn.data)}`);
    const updConn = await apiCall('PUT', `/connections/${m7ConnId}`, {
      displayName: 'M7 测试连接（已更新）',
      expectedVersion: 1,
    });
    assert(updConn.ok && updConn.data?.version === 2, `更新连接失败：${updConn.status} ${JSON.stringify(updConn.data)}`);
    const staleConn = await apiCall('PUT', `/connections/${m7ConnId}`, {
      displayName: '过期版本更新',
      expectedVersion: 1,
    });
    assert(staleConn.status === 409, `过期版本更新应返回 409：${staleConn.status} ${JSON.stringify(staleConn.data)}`);

    // 路由 CRUD + 默认切换 + 能力调用走新连接。
    const routeRes = await apiCall('POST', '/capability-routes', {
      routeName: 'M7 图像理解路由',
      capabilityKey: 'vision.analyze',
      primaryConnectionId: m7ConnId,
      primaryModel: 'fake-vision',
      fallbackChain: [],
      constraints: {},
      isDefault: true,
      enabled: true,
    });
    assert(routeRes.ok && routeRes.data?.id, `创建能力路由失败：${routeRes.status} ${JSON.stringify(routeRes.data)}`);
    const m7RouteId = routeRes.data.id;
    const invVision = await apiCall('POST', '/capabilities/vision.analyze/invoke', {
      input: { image: { mimeType: 'image/png', dataBase64: 'aGVsbG8=' }, prompt: '描述图片' },
    });
    assert(
      invVision.ok && typeof invVision.data.output?.text === 'string' && invVision.data.meta?.connectionKey === cKey,
      `vision.analyze 能力调用未命中新路由：${invVision.status} ${JSON.stringify(invVision.data)}`,
    );

    const audioRouteRes = await apiCall('POST', '/capability-routes', {
      routeName: 'M7 语音合成路由',
      capabilityKey: 'audio.synthesize',
      primaryConnectionId: m7ConnId,
      primaryModel: 'fake-tts',
      fallbackChain: [],
      constraints: {},
      isDefault: true,
      enabled: true,
    });
    assert(audioRouteRes.ok && audioRouteRes.data?.id, `创建语音合成路由失败：${audioRouteRes.status} ${JSON.stringify(audioRouteRes.data)}`);
    const m7AudioRouteId = audioRouteRes.data.id;
    const invSynth = await apiCall('POST', '/capabilities/audio.synthesize/invoke', {
      input: { text: '能力中心语音测试' },
    });
    assert(
      invSynth.ok && typeof invSynth.data.output?.audioBase64 === 'string' && invSynth.data.output.audioBase64.length > 0 &&
        invSynth.data.meta?.connectionKey === cKey,
      `audio.synthesize 能力调用失败：${invSynth.status} ${JSON.stringify(invSynth.data)}`,
    );
    const caps2 = await apiCall('GET', '/capabilities');
    const visionCap = caps2.data.items.find((c) => c.capabilityKey === 'vision.analyze');
    assert(
      visionCap?.available && visionCap.defaultRoute?.id === m7RouteId && visionCap.defaultRoute?.connectionKey === cKey,
      `能力状态未反映新默认路由：${JSON.stringify(visionCap)}`,
    );
    const audioCap = caps2.data.items.find((c) => c.capabilityKey === 'audio.synthesize');
    assert(
      audioCap?.available && audioCap.defaultRoute?.id === m7AudioRouteId,
      `能力状态未反映语音合成默认路由：${JSON.stringify(audioCap)}`,
    );

    // 被路由引用的连接不可删除；删除路由后可删除连接。
    const delInUse = await apiCall('DELETE', `/connections/${m7ConnId}`);
    assert(
      delInUse.status === 409 && delInUse.data?.error?.code === 'CONNECTION_IN_USE',
      `引用中的连接应返回 409 CONNECTION_IN_USE：${delInUse.status} ${JSON.stringify(delInUse.data)}`,
    );
    // R-06：不能直接删除最后一个启用的默认路由；先停用再删除。
    const delAudioRouteDefault = await apiCall('DELETE', `/capability-routes/${m7AudioRouteId}`);
    assert(
      delAudioRouteDefault.status === 409 && delAudioRouteDefault.data?.error?.code === 'ROUTE_IS_DEFAULT',
      `删除最后一个启用默认路由应返回 409 ROUTE_IS_DEFAULT：${delAudioRouteDefault.status} ${JSON.stringify(delAudioRouteDefault.data)}`,
    );
    const disableAudioRoute = await apiCall('PUT', `/capability-routes/${m7AudioRouteId}`, { enabled: false, expectedVersion: 1 });
    assert(
      disableAudioRoute.ok && disableAudioRoute.data?.enabled === false,
      `停用语音合成路由失败：${disableAudioRoute.status} ${JSON.stringify(disableAudioRoute.data)}`,
    );
    const delAudioRoute = await apiCall('DELETE', `/capability-routes/${m7AudioRouteId}`);
    assert(delAudioRoute.ok, `删除语音合成路由失败：${delAudioRoute.status} ${JSON.stringify(delAudioRoute.data)}`);
    const disableRoute = await apiCall('PUT', `/capability-routes/${m7RouteId}`, { enabled: false, expectedVersion: 1 });
    assert(
      disableRoute.ok && disableRoute.data?.enabled === false,
      `停用视觉路由失败：${disableRoute.status} ${JSON.stringify(disableRoute.data)}`,
    );
    const delRoute = await apiCall('DELETE', `/capability-routes/${m7RouteId}`);
    assert(delRoute.ok, `删除路由失败：${delRoute.status} ${JSON.stringify(delRoute.data)}`);
    const delConn = await apiCall('DELETE', `/connections/${m7ConnId}`);
    assert(delConn.ok, `删除连接失败：${delConn.status} ${JSON.stringify(delConn.data)}`);

    // 私有网络策略校验：allowPrivateNetwork 必须与 local_only 同时使用。
    const badConn = await apiCall('POST', '/connections', {
      connectionKey: `m7-bad-${Date.now()}`,
      displayName: '非法私有网络连接',
      kind: 'model_api',
      adapter: 'openai_compatible',
      baseUrl: 'http://192.168.1.10/v1',
      authType: 'none',
      declaredCapabilities: ['llm.chat'],
      config: {},
      dataPolicy: { processingLocation: 'approved_cloud', allowPrivateNetwork: true },
      enabled: true,
    });
    assert(badConn.status === 400, `非法私有网络连接应返回 400：${badConn.status} ${JSON.stringify(badConn.data)}`);

    // 会话记账应带 connection_id 与 capability_key。
    const { pathToFileURL } = await import('node:url');
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const usage = await pool.query(
        `SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND capability_key='llm.chat' AND connection_id IS NOT NULL`,
        [tenantId],
      );
      assert(usage.rows[0].n >= 1, '会话 usage_records 未记录 connection_id/capability_key');
    } finally {
      await pool.end();
    }
    void pathToFileURL;
  }

  // ---------- 5.9) M8：伙伴系统（多伙伴/人设卡版本/记忆卡/单对话/删除） ----------
  {
    const originalAgentId = me.data.agent.id;
    const originalAgentName = me.data.agent.name;
    const stamp = Date.now();
    const m8Name = `M8测试伙伴${stamp}`;
    const createM8 = await apiCall('POST', '/agents', {
      name: m8Name,
      avatarUrl: 'https://example.com/m8-a.png',
      tagline: '温柔而可靠',
      background: '来自测试世界的伙伴',
      coreValues: ['真诚', '尊重边界', '真诚'],
      personalityTraits: ['温和', '好奇'],
      selfConcept: ['我是你的长期伙伴'],
      speakingStyle: { tone: '温柔', pace: '舒缓', notes: '少用感叹号' },
      boundaries: ['不替用户做重大决定'],
      sceneTones: { web: '轻松自然' },
      initialMemories: [
        { section: 'about_user', content: '我喜欢在深夜写代码', pinned: true },
        { section: 'commitments', content: '每周日一起复盘', pinned: true },
      ],
    });
    assert(
      createM8.ok && createM8.data?.id,
      `M8：创建伙伴失败 ${createM8.status} ${JSON.stringify(createM8.data)}`,
    );
    const m8 = createM8.data;
    assert(m8.persona?.version === 1, `M8：新伙伴人设卡版本应为 1：${JSON.stringify(m8.persona)}`);
    assert(m8.counts?.memories >= 2, `M8：初始记忆未写入：${JSON.stringify(m8.counts)}`);

    const dupAgent = await apiCall('POST', '/agents', { name: m8Name });
    assert(
      dupAgent.status === 409 && dupAgent.data?.error?.code === 'AGENT_NAME_CONFLICT',
      `M8：重名伙伴应返回 409 AGENT_NAME_CONFLICT：${dupAgent.status} ${JSON.stringify(dupAgent.data)}`,
    );

    const agentList = await apiCall('GET', '/agents?includeArchived=true');
    assert(
      agentList.ok && agentList.data.items.some((a) => a.id === m8.id),
      'M8：伙伴列表未包含新伙伴',
    );

    // 人设卡版本：更新 -> 冲突 -> 回滚
    const newPersonaName = `${m8Name}改`;
    const persona2 = await apiCall('PUT', `/agents/${m8.id}/persona-card`, {
      expectedVersion: 1,
      name: newPersonaName,
      avatarUrl: 'https://example.com/m8-b.png',
      tagline: '新签名',
      background: '更新后的背景',
      coreValues: ['真诚', '成长'],
      personalityTraits: ['温和', '坚定'],
      selfConcept: ['我是你的长期伙伴'],
      speakingStyle: { tone: '温和', pace: '轻快' },
      boundaries: ['不越界'],
      sceneTones: { web: '自然' },
    });
    assert(
      persona2.ok && persona2.data?.version === 2 && persona2.data?.name === newPersonaName && persona2.data?.tagline === '新签名',
      `M8：人设卡更新失败：${persona2.status} ${JSON.stringify(persona2.data)}`,
    );
    assert(
      Array.isArray(persona2.data.invariants) && persona2.data.invariants.length > 0,
      'M8：人设卡缺少不可变量 invariants',
    );

    const stalePersona = await apiCall('PUT', `/agents/${m8.id}/persona-card`, {
      expectedVersion: 1,
      tagline: '过期写入',
    });
    assert(
      stalePersona.status === 409 && stalePersona.data?.error?.code === 'VERSION_CONFLICT',
      `M8：过期 expectedVersion 应返回 409 VERSION_CONFLICT：${stalePersona.status} ${JSON.stringify(stalePersona.data)}`,
    );

    const versionsRes = await apiCall('GET', `/agents/${m8.id}/persona-card/versions`);
    assert(
      versionsRes.ok && versionsRes.data.items.length >= 2 && versionsRes.data.items.some((v) => v.version === 1),
      `M8：人设卡版本历史错误：${versionsRes.status} ${JSON.stringify(versionsRes.data)}`,
    );
    const ver1 = versionsRes.data.items.find((v) => v.version === 1);
    const ver2 = versionsRes.data.items.find((v) => v.version === 2);
    assert(
      ver1?.avatarUrl === 'https://example.com/m8-a.png' &&
        ver1?.tagline === '温柔而可靠' &&
        ver2?.avatarUrl === 'https://example.com/m8-b.png' &&
        ver2?.tagline === '新签名',
      `M8-F05：历史版本应使用各自快照的 tagline/头像：${JSON.stringify({ ver1, ver2 })}`,
    );

    const rollbackRes = await apiCall('POST', `/agents/${m8.id}/persona-card/rollback`, {
      toVersion: 1,
      expectedVersion: 2,
    });
    assert(
      rollbackRes.ok &&
        rollbackRes.data?.version === 3 &&
        rollbackRes.data?.name === m8Name &&
        rollbackRes.data?.tagline === '温柔而可靠' &&
        rollbackRes.data?.avatarUrl === 'https://example.com/m8-a.png',
      `M8-F05：人设卡回滚应生成 v3 且恢复原名/签名/头像：${rollbackRes.status} ${JSON.stringify(rollbackRes.data)}`,
    );
    const m8PersonaVersion = rollbackRes.data.version;

    // 记忆卡：新增/幂等/修订/置顶切换
    const card0 = await apiCall('GET', `/agents/${m8.id}/memory-card?includePending=true&includeForgotten=true`);
    assert(
      card0.ok && card0.data.groups?.about_user?.length >= 1 && card0.data.groups?.commitments?.length >= 1,
      `M8：记忆卡初始分区错误：${card0.status} ${JSON.stringify(card0.data)?.slice(0, 500)}`,
    );
    const initialItem = card0.data.groups.about_user[0];
    assert(
      initialItem.pinned === true && initialItem.source === 'manual' && initialItem.clarity === 'vivid',
      `M8：初始记忆卡条目属性错误：${JSON.stringify(initialItem)}`,
    );

    const idemKey = `m8-card-${stamp}`;
    const cardAdd = await apiCall('POST', `/agents/${m8.id}/memory-card`, {
      section: 'recent',
      content: '昨晚一起整理了书架',
      pinned: true,
      idempotencyKey: idemKey,
    });
    assert(
      cardAdd.ok && cardAdd.data?.id && cardAdd.data?.section === 'recent' && cardAdd.data?.pinned === true,
      `M8：新增记忆卡条目失败：${cardAdd.status} ${JSON.stringify(cardAdd.data)}`,
    );
    const cardReplay = await apiCall('POST', `/agents/${m8.id}/memory-card`, {
      section: 'recent',
      content: '昨晚一起整理了书架',
      pinned: true,
      idempotencyKey: idemKey,
    });
    assert(
      cardReplay.ok && cardReplay.data?.id === cardAdd.data.id,
      `M8：记忆卡 idempotencyKey 重放未返回同一条目：${JSON.stringify(cardReplay.data)}`,
    );

    const cardRevise = await apiCall('PATCH', `/agents/${m8.id}/memory-card/${cardAdd.data.id}`, {
      content: '昨晚一起整理了书架，还找到了旧相册',
      expectedVersion: cardAdd.data.version,
    });
    assert(
      cardRevise.ok &&
        cardRevise.data?.id !== cardAdd.data.id &&
        cardRevise.data?.content.includes('旧相册') &&
        cardRevise.data?.version === 1,
      `M8：记忆卡修订应生成新记录：${cardRevise.status} ${JSON.stringify(cardRevise.data)}`,
    );
    const revisedId = cardRevise.data.id;
    const cardToggle = await apiCall('PATCH', `/agents/${m8.id}/memory-card/${revisedId}`, {
      pinned: false,
      expectedVersion: cardRevise.data.version,
    });
    assert(
      cardToggle.ok && cardToggle.data?.pinned === false && cardToggle.data?.version === 2,
      `M8：取消置顶失败：${cardToggle.status} ${JSON.stringify(cardToggle.data)}`,
    );

    // F-01：被修订为 superseded 的旧内容不再参与查重；新增同内容应创建新 active；活跃重复返回 409 MEMORY_DUPLICATE。
    const cardAddAgain = await apiCall('POST', `/agents/${m8.id}/memory-card`, {
      section: 'recent',
      content: '昨晚一起整理了书架',
      idempotencyKey: `m8-card-again-${stamp}`,
    });
    assert(
      cardAddAgain.ok && cardAddAgain.data?.id && cardAddAgain.data.id !== cardAdd.data.id,
      `M8-F01：superseded 旧记录不应阻止同内容新增：${cardAddAgain.status} ${JSON.stringify(cardAddAgain.data)}`,
    );
    const dupActive = await apiCall('POST', `/agents/${m8.id}/memory-card`, {
      section: 'recent',
      content: '昨晚一起整理了书架，还找到了旧相册',
      idempotencyKey: `m8-card-dup-${stamp}`,
    });
    assert(
      dupActive.status === 409 &&
        dupActive.data?.error?.code === 'MEMORY_DUPLICATE' &&
        (dupActive.data?.error?.details?.existingId === revisedId || dupActive.data?.error?.details?.existingId === undefined),
      `M8-F01：活跃重复应返回 409 MEMORY_DUPLICATE：${dupActive.status} ${JSON.stringify(dupActive.data)}`,
    );

    // F-08/F-04：GET 记忆卡只读不衰减；手动 owner 入口走安全衰减路径，重复运行幂等且不产生新事件。
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      await pool.query(
        `UPDATE memory_records
         SET pinned=false, importance=0.4, clarity='vivid',
             last_seen_at = now() - interval '30 days', clarity_changed_at = now() - interval '30 days'
         WHERE id=$1 AND tenant_id=$2`,
        [revisedId, me.data.tenantId],
      );
      await pool.query(
        `UPDATE user_agent_preferences
         SET settings = settings - $3 - $4
         WHERE tenant_id=$1 AND user_id=$2`,
        [me.data.tenantId, me.data.user.id, `memoryDecayDate:${m8.id}`, `memoryDecayAt:${m8.id}`],
      );
      const readOnlyCard = await apiCall('GET', `/agents/${m8.id}/memory-card?includeForgotten=true`);
      const readOnlyItem = readOnlyCard.data?.groups?.recent?.find((x) => x.id === revisedId);
      assert(
        readOnlyCard.ok && readOnlyItem && readOnlyItem.clarity === 'vivid',
        `M8-F08：GET 记忆卡不应再触发衰减：${JSON.stringify(readOnlyItem)}`,
      );
      const beforeEvents = await pool.query(
        `SELECT count(*)::int AS n FROM events
         WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='memory.clarity_changed'`,
        [me.data.tenantId, revisedId],
      );
      const decay1 = await apiCall('POST', `/agents/${m8.id}/memory-card/decay`, {});
      assert(
        decay1.ok && decay1.data?.ran === true && Number(decay1.data?.changed) >= 1,
        `M8-F08：手动衰减未生效：${decay1.status} ${JSON.stringify(decay1.data)}`,
      );
      const decayedCard = await apiCall('GET', `/agents/${m8.id}/memory-card?includeForgotten=true`);
      const decayedItem = decayedCard.data?.groups?.recent?.find((x) => x.id === revisedId);
      assert(
        decayedCard.ok && decayedItem && decayedItem.clarity === 'clear' && !!decayedCard.data?.lastDecayAt,
        `M8-F08：手动衰减后应为 clear 且返回 lastDecayAt：${JSON.stringify({ decayedItem, last: decayedCard.data?.lastDecayAt })}`,
      );
      const decay2 = await apiCall('POST', `/agents/${m8.id}/memory-card/decay`, {});
      assert(
        decay2.ok && (decay2.data?.ran === false || Number(decay2.data?.changed) === 0),
        `M8-F08：同日重复衰减应幂等无变化：${JSON.stringify(decay2.data)}`,
      );
      const afterEvents = await pool.query(
        `SELECT count(*)::int AS n FROM events
         WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='memory.clarity_changed'`,
        [me.data.tenantId, revisedId],
      );
      assert(
        Number(afterEvents.rows[0].n) === Number(beforeEvents.rows[0].n) + 1,
        `M8-F04/F08：衰减事件应恰好新增 1 条（before=${beforeEvents.rows[0].n} after=${afterEvents.rows[0].n}）`,
      );
    } finally {
      await pool.end();
    }

    // 激活切换 + 单对话 + 上下文注入（应召回记忆卡）
    const actM8 = await apiCall('POST', `/agents/${m8.id}/activate`, {});
    assert(actM8.ok, `M8：激活伙伴失败：${actM8.status} ${JSON.stringify(actM8.data)}`);
    const meM8 = await apiCall('GET', '/auth/me');
    assert(meM8.ok && meM8.data.agent?.id === m8.id, `M8：激活后 /auth/me 未切换伙伴：${JSON.stringify(meM8.data?.agent)}`);

    const convA = await apiCall('GET', '/conversation');
    const convB = await apiCall('GET', '/conversation');
    assert(
      convA.ok && convA.data?.conversation?.id && convA.data.conversation.id === convB.data?.conversation?.id,
      `M8：GET /conversation 应按需创建唯一单对话：${convA.status} ${JSON.stringify(convA.data)?.slice(0, 300)}`,
    );
    const convC = await apiCall('POST', '/conversations', { title: '重复创建' });
    assert(
      convC.ok && (convC.data.id === convA.data.conversation.id || convC.data.conversation?.id === convA.data.conversation.id),
      `M8：POST /conversations 应幂等返回同一单对话：${convC.status} ${JSON.stringify(convC.data)?.slice(0, 300)}`,
    );

    // F-12：嵌套路径优先于 X-Agent-Id 头（路径 m8 与头 originalAgentId 冲突时应走路径）。
    const nestedConv = await apiCall('GET', `/agents/${m8.id}/conversation`, undefined, {
      'X-Agent-Id': originalAgentId,
    });
    assert(
      nestedConv.ok && nestedConv.data?.conversation?.id === convA.data.conversation.id,
      `M8-F12：嵌套会话路径应优先于 X-Agent-Id：${nestedConv.status} ${JSON.stringify(nestedConv.data)?.slice(0, 300)}`,
    );

    // F-02：并发创建/读取单对话只产生 1 个 canonical 会话与 1 条 conversation.created 事件。
    const m8bName = `M8并发伙伴${stamp}`;
    const createM8b = await apiCall('POST', '/agents', { name: m8bName });
    assert(createM8b.ok && createM8b.data?.id, `M8-F02：创建并发测试伙伴失败：${createM8b.status} ${JSON.stringify(createM8b.data)}`);
    const m8b = createM8b.data;
    const [b1, b2, b3] = await Promise.all([
      apiCall('GET', `/agents/${m8b.id}/conversation`),
      apiCall('GET', `/agents/${m8b.id}/conversation`),
      apiCall('GET', `/agents/${m8b.id}/conversation`),
    ]);
    assert(
      b1.ok && b2.ok && b3.ok &&
        b1.data?.conversation?.id &&
        b1.data.conversation.id === b2.data?.conversation?.id &&
        b1.data.conversation.id === b3.data?.conversation?.id,
      `M8-F02：并发 GET 嵌套会话应返回同一 canonical 对话：${JSON.stringify([b1.data, b2.data, b3.data])?.slice(0, 500)}`,
    );
    {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const convCount = await pool.query(
          `SELECT count(*)::int AS n FROM conversations
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL AND merged_into_id IS NULL`,
          [me.data.tenantId, m8b.id, me.data.user.id],
        );
        const createdEvents = await pool.query(
          `SELECT count(*)::int AS n FROM events
           WHERE tenant_id=$1 AND agent_id=$2 AND event_type='conversation.created'`,
          [me.data.tenantId, m8b.id],
        );
        assert(
          Number(convCount.rows[0].n) === 1 && Number(createdEvents.rows[0].n) === 1,
          `M8-F02：并发后应只有 1 个 canonical 对话且 conversation.created 恰好 1 条：${JSON.stringify({ conv: convCount.rows[0], events: createdEvents.rows[0] })}`,
        );
      } finally {
        await pool.end();
      }
    }

    const m8StreamRes = await fetch(`${BASE}/api/conversations/${convA.data.conversation.id}/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ content: '你好，还记得我喜欢做什么吗？', clientMessageId: `m8-msg-${stamp}` }),
    });
    const m8Stream = await m8StreamRes.text();
    assert(
      m8StreamRes.ok && m8Stream.includes('event: done'),
      `M8：新伙伴单对话 SSE 失败：${m8StreamRes.status} ${m8Stream.slice(-800)}`,
    );

    const cardAfterChat = await apiCall('GET', `/agents/${m8.id}/memory-card?includeForgotten=true`);
    const recalled = [
      ...(cardAfterChat.data?.groups?.about_user ?? []),
      ...(cardAfterChat.data?.groups?.recent ?? []),
      ...(cardAfterChat.data?.groups?.commitments ?? []),
    ].some((x) => x.recallCount >= 1);
    assert(recalled, `M8：上下文注入后未记录记忆卡召回统计：${JSON.stringify(cardAfterChat.data?.counts)}`);

    // F-07：ContextPackage meta/顶层记录 identitySnapshotRef 与 identityVersion；人设升级到 v4 后新包引用 v4，旧包仍为 v3。
    const queryPackages = async () => {
      const { default: pg } = await import('pg');
      const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
      try {
        const r = await pool.query(
          `SELECT package FROM context_packages
           WHERE tenant_id=$1 AND session_id=$2 AND agent_id=$3
           ORDER BY created_at ASC`,
          [me.data.tenantId, convA.data.conversation.id, m8.id],
        );
        return r.rows.map((x) => x.package);
      } finally {
        await pool.end();
      }
    };
    const packages1 = await queryPackages();
    const firstPkg = packages1[packages1.length - 1];
    assert(
      firstPkg?.identityVersion === m8PersonaVersion &&
        firstPkg?.meta?.identityVersion === m8PersonaVersion &&
        typeof firstPkg?.identitySnapshotRef === 'string' &&
        firstPkg?.meta?.identitySnapshotRef === firstPkg?.identitySnapshotRef,
      `M8-F07：上下文包应记录人格快照引用与版本 v${m8PersonaVersion}：${JSON.stringify(firstPkg)?.slice(0, 500)}`,
    );
    const persona4 = await apiCall('PUT', `/agents/${m8.id}/persona-card`, {
      expectedVersion: m8PersonaVersion,
      tagline: 'v4 新签名',
    });
    assert(
      persona4.ok && persona4.data?.version === m8PersonaVersion + 1,
      `M8-F07：人设升级到 v4 失败：${persona4.status} ${JSON.stringify(persona4.data)?.slice(0, 300)}`,
    );
    const m8NestedStreamRes = await fetch(`${BASE}/api/agents/${m8.id}/conversation/messages`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ content: '升级后还记得我吗？', clientMessageId: `m8-msg2-${stamp}` }),
    });
    const m8NestedStream = await m8NestedStreamRes.text();
    assert(
      m8NestedStreamRes.ok && m8NestedStream.includes('event: done'),
      `M8-F12：嵌套会话消息 SSE 失败：${m8NestedStreamRes.status} ${m8NestedStream.slice(-500)}`,
    );
    const packages2 = await queryPackages();
    const oldPkg = packages2.find((p) => p?.identityVersion === m8PersonaVersion);
    const newPkg = packages2[packages2.length - 1];
    assert(
      oldPkg && newPkg?.identityVersion === m8PersonaVersion + 1 && newPkg?.meta?.identityVersion === m8PersonaVersion + 1 &&
        newPkg?.identitySnapshotRef !== oldPkg?.identitySnapshotRef,
      `M8-F07：新上下文包应引用 v${m8PersonaVersion + 1} 且旧包保留 v${m8PersonaVersion}：${JSON.stringify(packages2.map((p) => ({ v: p?.identityVersion, r: p?.identitySnapshotRef })))}`,
    );

    // F-06：删除当前活跃伙伴后 active 偏好回退到其他活跃伙伴（此处为原伙伴），并清理关联绑定/设置。
    const actM8b = await apiCall('POST', `/agents/${m8b.id}/activate`, {});
    assert(actM8b.ok, `M8-F06：激活并发测试伙伴失败：${actM8b.status} ${JSON.stringify(actM8b.data)}`);
    const delM8b = await apiCall('DELETE', `/agents/${m8b.id}`, { confirmName: m8bName });
    assert(delM8b.status === 202 && delM8b.data?.id, `M8-F06：删除当前活跃伙伴应返回 202：${delM8b.status} ${JSON.stringify(delM8b.data)}`);
    await poll(
      () => apiCall('GET', '/privacy/deletions'),
      (r) => r.ok && r.data.items.some((d) => d.id === delM8b.data.id && d.status === 'completed'),
      'M8-F06 伙伴删除任务完成',
      60_000,
    );
    const meAfterActiveDel = await apiCall('GET', '/auth/me');
    assert(
      meAfterActiveDel.ok && meAfterActiveDel.data.agent?.id === originalAgentId,
      `M8-F06：删除当前活跃伙伴后应回退到其他活跃伙伴：${JSON.stringify(meAfterActiveDel.data?.agent)}`,
    );

    // 切回原伙伴（避免影响后续用例与最终状态）；当前已由删除回退到原伙伴，重新激活确保状态。
    const actBack = await apiCall('POST', `/agents/${originalAgentId}/activate`, {});
    assert(actBack.ok, `M8：切回原伙伴失败：${actBack.status} ${JSON.stringify(actBack.data)}`);
    const meBack = await apiCall('GET', '/auth/me');
    assert(meBack.ok && meBack.data.agent?.id === originalAgentId, 'M8：切回后 /auth/me 未恢复原伙伴');

    // 归档 / 恢复
    const arch = await apiCall('POST', `/agents/${m8.id}/archive`, {});
    assert(arch.ok, `M8：归档伙伴失败：${arch.status} ${JSON.stringify(arch.data)}`);
    const archivedDetail = await apiCall('GET', `/agents/${m8.id}`);
    assert(archivedDetail.ok && archivedDetail.data?.isArchived === true, 'M8：归档后 isArchived 应为 true');
    const restored = await apiCall('POST', `/agents/${m8.id}/restore`, {});
    assert(restored.ok, `M8：恢复伙伴失败：${restored.status} ${JSON.stringify(restored.data)}`);

    // 永久删除：确认名错误应失败，正确后异步完成
    const wrongDel = await apiCall('DELETE', `/agents/${m8.id}`, { confirmName: '错误名字' });
    assert(
      !wrongDel.ok && wrongDel.status === 400,
      `M8：删除确认名错误应返回 400：${wrongDel.status} ${JSON.stringify(wrongDel.data)}`,
    );
    const delM8 = await apiCall('DELETE', `/agents/${m8.id}`, { confirmName: m8Name });
    assert(delM8.status === 202 && delM8.data?.id, `M8：删除伙伴应返回 202 任务：${delM8.status} ${JSON.stringify(delM8.data)}`);
    await poll(
      () => apiCall('GET', '/privacy/deletions'),
      (r) => r.ok && r.data.items.some((d) => d.id === delM8.data.id && d.status === 'completed'),
      'M8 伙伴删除任务完成',
      60_000,
    );
    const listAfterDel = await apiCall('GET', '/agents?includeArchived=true');
    assert(
      listAfterDel.ok && !listAfterDel.data.items.some((a) => a.id === m8.id),
      'M8：删除后伙伴仍在列表中',
    );
    const getAfterDel = await apiCall('GET', `/agents/${m8.id}`);
    assert(!getAfterDel.ok, `M8：删除后详情仍可读取：${getAfterDel.status}`);

    const meFinal = await apiCall('GET', '/auth/me');
    assert(
      meFinal.ok && meFinal.data.agent?.id === originalAgentId && meFinal.data.agent?.name === originalAgentName,
      'M8：伙伴删除后当前伙伴应保持原伙伴',
    );
  }

  // ---------- 5.9) v0.3 复核修复迁移与 schema 断言（0024–0029） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const migClient = new PgClient({ connectionString: process.env.DATABASE_URL });
    await migClient.connect();
    try {
      const versions = (await migClient.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version);
      for (const f of ['0024_operation_capabilities.sql', '0025_channels.sql', '0026_attention_feedback.sql', '0027_ops_vision.sql', '0029_review_fixes.sql']) {
        assert(versions.includes(f), `迁移台账缺少 ${f}`);
      }
      assert(!versions.some((v) => v.includes('0028')), '草稿迁移 0028 绝不能进入台账');
      const tables = ['operation_capabilities', 'external_conversation_refs', 'channel_identity_bindings', 'channel_delivery_receipts', 'attention_evaluations', 'message_feedback', 'world_entries', 'retention_runs'];
      for (const t of tables) {
        const r = await migClient.query('SELECT to_regclass($1) AS reg', [`public.${t}`]);
        assert(r.rows[0]?.reg, `缺少表 ${t}`);
      }
      for (const [t, c] of [['observations', 'owner_user_id'], ['memory_records', 'owner_user_id'], ['observations', 'visibility_scope'], ['memory_records', 'visibility_scope']]) {
        const r = await migClient.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2`,
          [t, c],
        );
        assert(r.rowCount === 1, `缺少列 ${t}.${c}`);
      }
      const fk = await migClient.query(`SELECT 1 FROM pg_constraint WHERE conname='messages_source_plugin_instance_id_fkey'`);
      assert(fk.rowCount === 1, '缺少 messages.source_plugin_instance_id 外键');
      const uq = await migClient.query(`SELECT 1 FROM pg_indexes WHERE tablename='messages' AND indexname='messages_channel_external_uq'`);
      assert(uq.rowCount === 1, '缺少 messages_channel_external_uq 唯一索引');

      // 多用户知识 ACL / 隐藏来源 / 重新验证入队 agentId 的隔离库集成场景。
      const base = (await migClient.query(
        `SELECT u.tenant_id, u.id AS user_id, a.id AS agent_id
         FROM users u JOIN agents a ON a.tenant_id=u.tenant_id
         WHERE u.role='owner' ORDER BY u.created_at, a.created_at LIMIT 1`,
      )).rows[0];
      assert(base, '知识 ACL 集成：缺少租户 owner 用户与伙伴');
      const memberId = randomUUID();
      const sourceId = randomUUID();
      const itemId = randomUUID();
      const evidenceId = randomUUID();
      await migClient.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!acl-test','member')`,
        [memberId, base.tenant_id, `acl_member_${memberId.slice(0, 8)}`],
      );
      await migClient.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title, visibility_scope, source_status)
         VALUES ($1,$2,$3,$4,'user','web','https://example.invalid/private-acl','私密来源','user','available')`,
        [sourceId, base.tenant_id, base.agent_id, memberId],
      );
      await migClient.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, statement, epistemic_status, visibility_scope, dedupe_key)
         VALUES ($1,$2,$3,$4,$4,'fact','仅成员可见的知识陈述','candidate','user','acl-integration-test')`,
        [itemId, base.tenant_id, base.agent_id, memberId],
      );
      await migClient.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','acl-hash-1','acl-group-1')`,
        [evidenceId, base.tenant_id, itemId, sourceId],
      );
      process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY || sharedEnv.APP_MASTER_KEY;
      process.env.NODE_ENV = process.env.NODE_ENV || 'test';
      const ks = await import(pathToFileURL(join(root, 'apps/server/dist/knowledge/knowledge-service.js')).href);
      const poolMod = await import(pathToFileURL(join(root, 'apps/server/dist/db/pool.js')).href);
      try {
        // 1) 其他用户（即使是租户 owner）不能验证成员私密知识，也不能统计到该隐藏来源证据。
        const hiddenValidate = await ks.validateKnowledgeForJob(base.tenant_id, {
          itemIds: [itemId],
          agentId: base.agent_id,
          actorUserId: base.user_id,
          correlationId: null,
        });
        assert(hiddenValidate.validated === 0, `隐藏私有知识不应被其他用户验证：${JSON.stringify(hiddenValidate)}`);
        // 2) 手动动作明确权限：非 owner 角色/非归属用户均拒绝。
        let denied = false;
        try {
          await ks.performKnowledgeAction(
            base.tenant_id,
            base.agent_id,
            base.user_id,
            itemId,
            { action: 'revalidate', expectedVersion: 1 },
            null,
            'owner',
          );
        } catch (err) {
          denied = err && err.code === 'KNOWLEDGE_NOT_FOUND';
        }
        assert(denied, '其他用户不应能对成员私有知识执行手动动作');
        // 3) 归属成员可验证；单支持证据 => supported。
        const ownValidate = await ks.validateKnowledgeForJob(base.tenant_id, {
          itemIds: [itemId],
          agentId: base.agent_id,
          actorUserId: memberId,
          correlationId: null,
        });
        assert(ownValidate.validated === 1 && ownValidate.changed === 1, `归属成员验证应成功：${JSON.stringify(ownValidate)}`);
        // 4) 成员 revalidate 通过，且 knowledge.embed 任务 payload 必须携带 agentId。
        const acted = await ks.performKnowledgeAction(
          base.tenant_id,
          base.agent_id,
          memberId,
          itemId,
          { action: 'revalidate', expectedVersion: 2 },
          null,
          'member',
        );
        assert(acted.item.version === 3, `revalidate 后版本应为 3，实际 ${acted.item.version}`);
        const jobRow = (await migClient.query(
          `SELECT payload FROM jobs WHERE tenant_id=$1 AND aggregate_id=$2 AND job_type='knowledge.embed' ORDER BY created_at DESC LIMIT 1`,
          [base.tenant_id, itemId],
        )).rows[0];
        assert(jobRow?.payload?.agentId === base.agent_id, `knowledge.embed 入队 payload 缺少/错误 agentId：${JSON.stringify(jobRow?.payload)}`);
      } finally {
        await poolMod.closePool();
        await migClient.query(`DELETE FROM jobs WHERE tenant_id=$1 AND aggregate_id=$2`, [base.tenant_id, itemId]);
        await migClient.query(`DELETE FROM knowledge_embeddings WHERE knowledge_item_id=$1`, [itemId]);
        await migClient.query(`DELETE FROM knowledge_evidence WHERE knowledge_item_id=$1`, [itemId]);
        await migClient.query(`DELETE FROM knowledge_relations WHERE from_knowledge_id=$1 OR to_knowledge_id=$1`, [itemId]);
        await migClient.query(`DELETE FROM knowledge_items WHERE id=$1`, [itemId]);
        await migClient.query(`DELETE FROM external_sources WHERE id=$1`, [sourceId]);
        await migClient.query(`DELETE FROM users WHERE id=$1`, [memberId]);
      }
    } finally {
      await migClient.end();
    }
    // 迁移幂等：再执行两次独立入口，必须 0 个新应用
    for (let i = 0; i < 2; i += 1) {
      const again = spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], {
        cwd: root,
        env: sharedEnv,
        encoding: 'utf8',
      });
      assert(again.status === 0, `迁移幂等重跑失败：${again.stderr || again.stdout}`);
      assert(/新应用 0 个迁移/.test(again.stdout), `迁移幂等重跑不应有新迁移：${again.stdout}`);
    }
  }

  // ---------- 5.10) 保留期对账口径（来源血缘证据 info / 媒体清理标记与文件存在性 / purge 失败可观测） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const migClient = new PgClient({ connectionString: process.env.DATABASE_URL });
    await migClient.connect();
    const mediaMod = await import(pathToFileURL(join(root, 'apps/server/dist/media/media-service.js')).href);
    const retentionMod = await import(pathToFileURL(join(root, 'apps/server/dist/ops/retention-service.js')).href);
    const poolMod = await import(pathToFileURL(join(root, 'apps/server/dist/db/pool.js')).href);
    const countOf = (report, id) => report.findings.find((f) => f.id === id)?.count ?? 0;
    const finding = (report, id) => report.findings.find((f) => f.id === id);
    const fixtureDir = join(DATA_DIR, 'media', 'retention-fixture');
    const srcFixtureId = randomUUID();
    const itemFixtureId = randomUUID();
    const evFixtureId = randomUUID();
    const mediaFixtureId = randomUUID();
    try {
      const base = (await migClient.query(
        `SELECT u.tenant_id, u.id AS user_id, a.id AS agent_id
         FROM users u JOIN agents a ON a.tenant_id=u.tenant_id
         WHERE u.role='owner' ORDER BY u.created_at, a.created_at LIMIT 1`,
      )).rows[0];
      assert(base, '保留期对账集成：缺少租户 owner 用户与伙伴');
      const baseline = await retentionMod.reconcileDeletionResiduals(base.tenant_id);

      // 1) 来源软删清正文后，evidence 仅保留血缘元数据：info 单独计数，不计入 residualCount。
      await migClient.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
          visibility_scope, source_status, deleted_at)
         VALUES ($1,$2,$3,$4,'user','web',NULL,'[已清理]','user','deleted',now())`,
        [srcFixtureId, base.tenant_id, base.agent_id, base.user_id],
      );
      await migClient.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, statement, epistemic_status, visibility_scope, dedupe_key)
         VALUES ($1,$2,$3,$4,$4,'fact','保留期对账夹具','candidate','user','retention-reconcile-fixture')`,
        [itemFixtureId, base.tenant_id, base.agent_id, base.user_id],
      );
      await migClient.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_ref, excerpt_hash, locator, independence_group)
         VALUES ($1,$2,$3,$4,'supports','lineage:meta','retention-hash','fixture-locator','retention-group')`,
        [evFixtureId, base.tenant_id, itemFixtureId, srcFixtureId],
      );
      const afterLineage = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(afterLineage, 'deleted_sources_lineage_evidence') === countOf(baseline, 'deleted_sources_lineage_evidence') + 1,
        `来源血缘证据应单独 +1：${JSON.stringify(afterLineage.findings)}`,
      );
      assert(
        finding(afterLineage, 'deleted_sources_lineage_evidence')?.severity === 'info',
        '来源血缘证据应为 info 严重级',
      );
      assert(
        countOf(afterLineage, 'deleted_source_content_residuals') === countOf(baseline, 'deleted_source_content_residuals'),
        '已清空正文的软删来源不应计入内容残留',
      );
      assert(
        afterLineage.residualCount === baseline.residualCount,
        `仅血缘证据不应改变 residualCount：${baseline.residualCount} -> ${afterLineage.residualCount}`,
      );
      // 正文/URL 未清空时仍必须计为真实残留。
      await migClient.query(`UPDATE external_sources SET canonical_url='https://leak.invalid/residual' WHERE id=$1`, [srcFixtureId]);
      const afterLeak = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(afterLeak, 'deleted_source_content_residuals') === countOf(afterLineage, 'deleted_source_content_residuals') + 1,
        '软删来源仍有 canonical_url 应计入 deleted_source_content_residuals',
      );
      assert(afterLeak.residualCount === afterLineage.residualCount + 1, '内容残留必须计入 residualCount');
      await migClient.query(`UPDATE external_sources SET canonical_url=NULL WHERE id=$1`, [srcFixtureId]);

      // 2) 媒体对账：文件不存在不计数；文件存在且未标记 purged 才计入 pending；purge 成功后回零。
      const storagePath = `retention-fixture/${mediaFixtureId}.bin`;
      const filePath = join(DATA_DIR, 'media', storagePath);
      await migClient.query(
        `INSERT INTO media_objects(id, tenant_id, agent_id, user_id, kind, mime, size_bytes, sha256, storage_path,
          retention_class, metadata, deleted_at)
         VALUES ($1,$2,$3,$4,'file','application/octet-stream',4,'fixture-hash',$5,'session','{}'::jsonb,now())`,
        [mediaFixtureId, base.tenant_id, base.agent_id, base.user_id, storagePath],
      );
      const m0 = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(m0, 'soft_deleted_media_pending_cleanup') === countOf(afterLineage, 'soft_deleted_media_pending_cleanup'),
        '文件不存在的软删媒体墓碑不应计为待清理',
      );
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, 'data');
      const m1 = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(m1, 'soft_deleted_media_pending_cleanup') === countOf(m0, 'soft_deleted_media_pending_cleanup') + 1,
        `存在文件的软删媒体应计为待清理：${JSON.stringify(m1.findings)}`,
      );
      const purged = await mediaMod.purgeMediaObject(base.tenant_id, mediaFixtureId);
      assert(purged.found && purged.purged && purged.fileDeleted, `purgeMediaObject 应删除文件：${JSON.stringify(purged)}`);
      assert(!existsSync(filePath), 'purgeMediaObject 成功后文件仍存在');
      const metaPurged = (await migClient.query(`SELECT metadata FROM media_objects WHERE id=$1`, [mediaFixtureId])).rows[0]?.metadata;
      assert(metaPurged?.purgeStatus === 'purged', `清理成功应写 purgeStatus=purged：${JSON.stringify(metaPurged)}`);
      const m2 = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(m2, 'soft_deleted_media_pending_cleanup') === countOf(m0, 'soft_deleted_media_pending_cleanup'),
        'purge 成功后不应再计入待清理',
      );

      // 3) 失败可观测：以目录占用文件路径制造 unlink 失败，必须写 purgeStatus=failed 且对账可见；重试成功清除。
      await migClient.query(`UPDATE media_objects SET metadata='{}'::jsonb, deleted_at=now() WHERE id=$1`, [mediaFixtureId]);
      const failBaseline = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      mkdirSync(filePath, { recursive: true });
      const failed = await mediaMod.purgeMediaObject(base.tenant_id, mediaFixtureId);
      assert(failed.found && !failed.purged && !!failed.error, `purgeMediaObject 失败应返回错误：${JSON.stringify(failed)}`);
      const metaFailed = (await migClient.query(`SELECT metadata FROM media_objects WHERE id=$1`, [mediaFixtureId])).rows[0]?.metadata;
      assert(metaFailed?.purgeStatus === 'failed' && !!metaFailed?.purgeError, `清理失败应写 purgeStatus=failed：${JSON.stringify(metaFailed)}`);
      const mFail = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(mFail, 'soft_deleted_media_pending_cleanup') === countOf(failBaseline, 'soft_deleted_media_pending_cleanup') + 1,
        '清理失败且文件仍存在应计入待清理',
      );
      assert(
        countOf(mFail, 'media_purge_failures_recorded') === countOf(failBaseline, 'media_purge_failures_recorded') + 1,
        '清理失败应单独计入 media_purge_failures_recorded',
      );
      assert(finding(mFail, 'media_purge_failures_recorded')?.severity === 'info', '清理失败记录应为 info 严重级');
      rmSync(filePath, { recursive: true, force: true });
      const retried = await mediaMod.purgeMediaObject(base.tenant_id, mediaFixtureId);
      assert(retried.found && retried.purged && retried.alreadyGone, `失败后重试应成功：${JSON.stringify(retried)}`);
      const metaRetried = (await migClient.query(`SELECT metadata FROM media_objects WHERE id=$1`, [mediaFixtureId])).rows[0]?.metadata;
      assert(metaRetried?.purgeStatus === 'purged' && metaRetried?.purgeError === undefined, `重试成功应清除失败标记：${JSON.stringify(metaRetried)}`);
      const mRetry = await retentionMod.reconcileDeletionResiduals(base.tenant_id);
      assert(
        countOf(mRetry, 'soft_deleted_media_pending_cleanup') === countOf(failBaseline, 'soft_deleted_media_pending_cleanup'),
        '重试成功后待清理应回零',
      );
      assert(
        countOf(mRetry, 'media_purge_failures_recorded') === countOf(failBaseline, 'media_purge_failures_recorded'),
        '重试成功后失败记录应清除',
      );
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
      await migClient.query(`DELETE FROM knowledge_evidence WHERE id=$1`, [evFixtureId]).catch(() => undefined);
      await migClient.query(`DELETE FROM knowledge_items WHERE id=$1`, [itemFixtureId]).catch(() => undefined);
      await migClient.query(`DELETE FROM external_sources WHERE id=$1`, [srcFixtureId]).catch(() => undefined);
      await migClient.query(`DELETE FROM media_objects WHERE id=$1`, [mediaFixtureId]).catch(() => undefined);
      await poolMod.closePool().catch(() => undefined);
      await migClient.end();
    }
  }

  // ---------- 5.11) A1–A7 定向集成断言（隔离租户，真实 PostgreSQL） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY || sharedEnv.APP_MASTER_KEY;
    process.env.NODE_ENV = process.env.NODE_ENV || 'test';
    const load = (rel) => import(pathToFileURL(join(root, 'apps/server/dist', `${rel}.js`)).href);
    const poolMod = await load('db/pool');
    const propMod = await load('domain/proposal-service');
    const chatMod = await load('domain/chat-service');
    const builderMod = await load('context/builder');
    const fbMod = await load('domain/message-feedback-service');
    const autoMod = await load('autonomy/autonomy-service');
    const retrMod = await load('knowledge/retrieval-service');
    const relMod = await load('domain/goal-relationship-service');
    const memMod = await load('domain/memory-service');
    const t = randomUUID();
    const u = randomUUID();
    const a = randomUUID();
    const g = randomUUID();
    const args = [t, a, u];
    try {
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'A1-A7 定向集成')`, [t]);
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!repair-test','owner')`, [u, t, `repair_${u.slice(0, 8)}`]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'青禾')`, [a, t]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), ...args]);
      await db.query(`INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, title) VALUES ($1,$2,$3,$4,'user_request','A1-A7 目标')`, [g, ...args]);
      await builderMod.ensureIdentity(t, a);
      const conv = await chatMod.ensureCanonicalConversation(...args);
      const ctx = { tenantId: t, agentId: a, userId: u, conversationId: conv.id };

      // A1：批准六类提案之一 identity，验证 target/version/result_ref/事件/审计；重复点击冲突；拒绝/回滚边界。
      const identP = await propMod.createProposal(...args, {
        targetType: 'identity',
        operation: 'modify',
        proposedPatch: { background: 'A1 集成摄影笔记' },
        evidenceRefs: ['integration:a1'],
      });
      const identApplied = await propMod.approveProposal(...args, identP.id);
      assert(identApplied.state === 'applied' && identApplied.resultRef, `A1：identity 提案未生效：${JSON.stringify(identApplied)}`);
      const identRow = (await db.query(`SELECT state, result_ref FROM reflection_proposals WHERE id=$1`, [identP.id])).rows[0];
      assert(identRow?.state === 'applied' && identRow?.result_ref === identApplied.resultRef, `A1：审批结果未在同一事务落库：${JSON.stringify(identRow)}`);
      const identSnap = (await db.query(
        `SELECT version FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND background=$3`,
        [t, a, 'A1 集成摄影笔记'],
      )).rows[0];
      assert(identSnap?.version === 2, `A1：identity 版本未递增：${JSON.stringify(identSnap)}`);
      const identEv = (await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='reflection.approved'`,
        [t, identP.id],
      )).rows[0].n;
      const identAudit = (await db.query(
        `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND target_id=$2 AND action='proposal.approve'`,
        [t, identP.id],
      )).rows[0].n;
      assert(identEv === 1 && identAudit === 1, `A1：审批事件/审计次数异常 events=${identEv} audit=${identAudit}`);
      let dupConflict = false;
      try {
        await propMod.approveProposal(...args, identP.id);
      } catch (err) {
        dupConflict = err?.code === 'VERSION_CONFLICT';
      }
      assert(dupConflict, 'A1：重复点击批准必须返回 VERSION_CONFLICT');

      // A1 拒绝只改提案状态，不写目标；A1 应用失败完整回滚（提案保持 proposed，无部分 world_state）。
      const rejectP = await propMod.createProposal(...args, {
        targetType: 'memory',
        operation: 'add',
        proposedPatch: { content: '不应被拒绝写入的记忆', memoryType: 'preference' },
        evidenceRefs: ['integration:a1-reject'],
      });
      const rejected = await propMod.rejectProposal(...args, rejectP.id, '集成拒绝');
      assert(rejected.state === 'rejected', `A1：拒绝后状态应为 rejected：${JSON.stringify(rejected)}`);
      const rejectedMem = (await db.query(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND content=$2`, [t, '不应被拒绝写入的记忆'])).rows[0].n;
      assert(rejectedMem === 0, 'A1：被拒绝提案不应写入目标记录');
      const staleP = await propMod.createProposal(...args, {
        targetType: 'world_state',
        operation: 'add',
        proposedPatch: { facts: ['版本冲突不应写入'] },
        expectedTargetVersion: 99,
        evidenceRefs: ['integration:a1-stale'],
      });
      let staleConflict = false;
      try {
        await propMod.approveProposal(...args, staleP.id);
      } catch (err) {
        staleConflict = err?.code === 'VERSION_CONFLICT';
      }
      assert(staleConflict, 'A1：适用版本冲突必须失败');
      const staleAfter = (await db.query(`SELECT state FROM reflection_proposals WHERE id=$1`, [staleP.id])).rows[0];
      const badWorld = (await db.query(`SELECT count(*)::int AS n FROM world_states WHERE tenant_id=$1 AND agent_id=$2 AND facts @> '["版本冲突不应写入"]'::jsonb`, [t, a])).rows[0].n;
      assert(staleAfter?.state === 'proposed' && badWorld === 0, `A1：应用失败未完整回滚 proposal=${staleAfter?.state} world=${badWorld}`);

      // A2：直接暂停关系写入 status 列；旧版本冲突；恢复后关系版本递增且非集中补发（基础迁移状态机）。
      const relV1 = (await db.query(`SELECT version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, args)).rows[0].version;
      await relMod.transitionRelationship(...args, 'paused_by_user', relV1);
      const paused = (await db.query(`SELECT status, version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, args)).rows[0];
      assert(paused.status === 'paused_by_user' && paused.version === relV1 + 1, `A2：暂停关系应为 paused_by_user：${JSON.stringify(paused)}`);
      let relStale = false;
      try {
        await relMod.transitionRelationship(...args, 'active', relV1);
      } catch (err) {
        relStale = err?.code === 'VERSION_CONFLICT';
      }
      assert(relStale, 'A2：旧版本关系迁移必须失败');
      await relMod.transitionRelationship(...args, 'active', paused.version);
      assert((await db.query(`SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, args)).rows[0].status === 'active', 'A2：恢复关系失败');

      // A4（M13 更新）：无说明负反馈只落 applied 反馈，不生成候选记忆/偏好/提案；带说明才生成候选且幂等。
      const replyId = randomUUID();
      await db.query(`INSERT INTO messages(id, tenant_id, conversation_id, role, content, reply_to_message_id)
                      VALUES ($1,$2,$3,'assistant','合成回复',$4)`, [replyId, t, conv.id, randomUUID()]).catch(async () => {
        await db.query(`INSERT INTO messages(id, tenant_id, conversation_id, role, content) VALUES ($1,$2,$3,'assistant','合成回复')`, [replyId, t, conv.id]);
      });
      const fbRes = await fbMod.submitMessageFeedback(t, { userId: u, agentId: a }, replyId, { signal: 'negative' });
      const fb = fbRes.feedback;
      assert(fb?.status === 'applied' && Array.isArray(fb?.appliedRefs) && fb.appliedRefs.length === 0, `A4：无说明负反馈应为 applied 且无引用：${JSON.stringify(fbRes)}`);
      const appliedFb = await fbMod.applyMessageFeedback(t, fb.id, a, u);
      assert(appliedFb.duplicate === true && appliedFb.applied !== true, `A4：无说明反馈不应被旧任务推断：${JSON.stringify(appliedFb)}`);
      const noNoteMems = (await db.query(`SELECT id FROM memory_records WHERE tenant_id=$1 AND source_refs @> $2::jsonb`, [t, JSON.stringify([`message_feedback:${fb.id}`])])).rows;
      const noNoteProps = (await db.query(`SELECT id FROM reflection_proposals WHERE tenant_id=$1 AND proposed_patch->>'feedbackId'=$2`, [t, fb.id])).rows;
      assert(noNoteMems.length === 0 && noNoteProps.length === 0, `A4：无说明反馈不得生成候选/提案：mem=${noNoteMems.length} prop=${noNoteProps.length}`);
      const fbNoteRes = await fbMod.submitMessageFeedback(t, { userId: u, agentId: a }, replyId, { signal: 'negative', note: '回复太长了' });
      const fbNote = fbNoteRes.feedback;
      assert(fbNote?.status === 'pending' && fbNote?.jobEnqueued === true, `A4：带说明反馈应入队候选：${JSON.stringify(fbNoteRes)}`);
      const appliedNote = await fbMod.applyMessageFeedback(t, fbNote.id, a, u);
      const dupNote = await fbMod.applyMessageFeedback(t, fbNote.id, a, u);
      assert(appliedNote.applied === true && dupNote.duplicate === true, `A4：带说明反馈重复消费应幂等：${JSON.stringify({ appliedNote, dupNote })}`);
      const fbRows = (await db.query(`SELECT id, content, status FROM memory_records WHERE tenant_id=$1 AND source_refs @> $2::jsonb`, [t, JSON.stringify([`message_feedback:${fbNote.id}`])])).rows;
      assert(fbRows.length === 1 && !fbRows[0].content.includes('表示认可'), `A4：负反馈候选内容/数量异常：${JSON.stringify(fbRows)}`);

      // A5：A 先入库、B 后入库，按 A 的触发 ID 构建时必须回答 A、历史不含 B；附件从触发消息 meta 重建；重投复用回复。
      const msgA = (await chatMod.addUserMessage(...args, conv.id, { content: 'A 先入库：我最近在练习拍夜景' })).message.id;
      const msgB = (await chatMod.addUserMessage(...args, conv.id, { content: 'B 后入库：明天再谈镜头' })).message.id;
      const obsId = randomUUID();
      const mediaId = randomUUID();
      await db.query(`UPDATE messages SET meta = $3::jsonb WHERE id=$1 AND tenant_id=$2`, [msgA, t, JSON.stringify({ mediaIds: [mediaId], observationRefs: [{ id: obsId, mediaId }] })]);
      await db.query(
        `INSERT INTO observations(id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
           provenance_type, observed_at, source_ref, visibility_scope, owner_user_id)
         VALUES ($1,$2,$3,$4,$5,'image','caption',$6::jsonb,'inference',now(),'fixture-obs','private',$4)`,
        [obsId, t, a, u, conv.id, JSON.stringify({ text: '图片里是一台蓝色背带的相机', mediaId })],
      );
      const builtA = await builderMod.buildConversationContext({ ...ctx, triggerMessageId: msgA });
      const lastA = builtA.messages.at(-1)?.content ?? '';
      assert(lastA.includes(msgA) && lastA.includes('A 先入库') && !lastA.includes('B 后入库'), `A5：按触发 ID 构建取错当前输入：${lastA.slice(0, 200)}`);
      assert(!builtA.messages.some((m) => m.content.includes('B 后入库')), 'A5：历史窗口越过触发轮，带入了 B');
      const builtAText = JSON.stringify(builtA.messages);
      assert(builtAText.includes(`observation:${obsId}`) && builtAText.includes(`media:${mediaId}`) && builtAText.includes('蓝色背带的相机'), `A5：触发消息附件未进入模型输入：${builtAText.slice(-300)}`);
      assert((await chatMod.getMessageForContext(t, a, u, conv.id, msgA, { scope: 'group', groupId: 'other' })) === null, 'A5：群聊上下文不应读取私聊触发消息');
      const rec1 = await chatMod.recordAssistantMessage({
        tenantId: t, agentId: a, userId: u, conversationId: conv.id, replyToMessageId: msgA,
        content: '对 A 的回复', contextPackageId: null, provider: 'fake', model: 'fake',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimated: false }, finishReason: 'stop',
      });
      const rec2 = await chatMod.recordAssistantMessage({
        tenantId: t, agentId: a, userId: u, conversationId: conv.id, replyToMessageId: msgA,
        content: '重投不应覆盖', contextPackageId: null, provider: 'fake', model: 'fake',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimated: false }, finishReason: 'stop',
      });
      assert(rec1.duplicate === false && rec2.duplicate === true && rec2.id === rec1.id, `A5：重投应复用同一回复：${JSON.stringify({ rec1, rec2 })}`);
      const replyRow = (await db.query(`SELECT reply_to_message_id, content, visibility_scope FROM messages WHERE id=$1`, [rec1.id])).rows[0];
      assert(replyRow?.reply_to_message_id === msgA && replyRow?.content === '对 A 的回复' && replyRow?.visibility_scope === 'private', `A5：回复对象/可见域错误：${JSON.stringify(replyRow)}`);

      // A3：两条自动世界提案在审批前生成，依次批准后两条事实都在；重复提交不重复生成；拒绝只改候选状态。
      await db.query(`UPDATE messages SET content=$3 WHERE id=$1 AND tenant_id=$2`, [msgA, t, '我喜欢胶片相机']);
      const extract1 = await autoMod.runWorldExtractJob({ ...ctx, messageId: msgA });
      const msgC = (await chatMod.addUserMessage(...args, conv.id, { content: '我最近在练习拍夜景' })).message.id;
      const extract2 = await autoMod.runWorldExtractJob({ ...ctx, messageId: msgC });
      const repeat = await autoMod.runWorldExtractJob({ ...ctx, messageId: msgA });
      assert(extract1.inserted === 1 && extract2.inserted === 1 && repeat.inserted === 0, `A3：抽取/去重结果异常：${JSON.stringify({ extract1, extract2, repeat })}`);
      const autoProps = (await db.query(
        `SELECT id, proposed_patch FROM reflection_proposals
         WHERE tenant_id=$1 AND target_type='world_state' AND state='proposed'
           AND proposed_patch->>'mode'='single_entry'
         ORDER BY created_at`,
        [t],
      )).rows;
      assert(autoProps.length === 2, `A3：应生成两条待审世界提案，实际 ${autoProps.length}`);
      assert(autoProps.every((p) => p.proposed_patch?.entryId && p.proposed_patch?.statement && Array.isArray(p.proposed_patch?.sourceRefs) && 'expectedVersion' in p.proposed_patch), `A3：提案缺少 entryId/statement/sourceRefs/expectedVersion：${JSON.stringify(autoProps.map((p) => Object.keys(p.proposed_patch)))}`);
      for (const prop of autoProps) await propMod.approveProposal(...args, prop.id);
      const wState = (await db.query(`SELECT facts FROM world_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, args)).rows[0];
      assert(Array.isArray(wState?.facts) && wState.facts.includes('我喜欢胶片相机') && wState.facts.includes('我最近在练习拍夜景'), `A3：两条事实未同时保留：${JSON.stringify(wState?.facts)}`);
      const msgD = (await chatMod.addUserMessage(...args, conv.id, { content: '我讨厌下雨天' })).message.id;
      const extract3 = await autoMod.runWorldExtractJob({ ...ctx, messageId: msgD });
      assert(extract3.inserted === 1, `A3：拒绝场景抽取失败：${JSON.stringify(extract3)}`);
      const pD = (await db.query(`SELECT id, proposed_patch FROM reflection_proposals WHERE tenant_id=$1 AND evidence_refs @> $2::jsonb`, [t, JSON.stringify([`message:${msgD}`])])).rows[0];
      await propMod.rejectProposal(...args, pD.id, 'A3 集成拒绝');
      const entryD = (await db.query(`SELECT status FROM world_entries WHERE id=$1`, [pD.proposed_patch.entryId])).rows[0];
      const factsAfterReject = (await db.query(`SELECT facts FROM world_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, args)).rows[0].facts;
      assert(entryD?.status === 'dismissed' && !factsAfterReject.includes('我讨厌下雨天'), `A3：拒绝应只更新候选状态：${JSON.stringify({ entryD, factsAfterReject })}`);

      // A6：低权重同名记忆不被前 16 条高权重挤出；知识检索先过相关性门槛再做可信度重排。
      for (let i = 0; i < 16; i += 1) {
        await memMod.createUserMemory(...args, { content: `色卡样本 ${i}`, memoryType: 'episodic', confidence: 1, importance: 0.9 });
      }
      const targetMem = await memMod.createUserMemory(...args, { content: '蓝色背带的相机', memoryType: 'episodic', confidence: 1, importance: 0.1 });
      const triggerMem = (await chatMod.addUserMessage(...args, conv.id, { content: '蓝色背带的相机' })).message.id;
      const builtMem = await builderMod.buildConversationContext({ ...ctx, triggerMessageId: triggerMem });
      assert(builtMem.selectedMemoryRefs.includes(targetMem.id), 'A6：第 17 条低权重主题记忆未入选');
      const kId = randomUUID();
      const srcId = randomUUID();
      await db.query(`INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title) VALUES ($1,$2,$3,$4,'user','document','示例手册')`, [srcId, ...args]);
      await db.query(`INSERT INTO knowledge_items(id, tenant_id, agent_id, owner_user_id, knowledge_type, statement, epistemic_status) VALUES ($1,$2,$3,$4,'concept','aperture influences exposure','supported')`, [kId, ...args]);
      await db.query(`INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash) VALUES ($1,$2,$3,$4,'supports','integration-aperture')`, [randomUUID(), t, kId, srcId]);
      const hitsAperture = await retrMod.retrieveKnowledge({ ...ctx, taskType: 'conversation', query: 'aperture' });
      const hitsNothing = await retrMod.retrieveKnowledge({ ...ctx, taskType: 'conversation', query: 'volcanology' });
      assert(hitsAperture.items[0]?.id === kId, `A6：aperture 应命中光圈资料：${JSON.stringify(hitsAperture.items)}`);
      assert(hitsNothing.items.length === 0, `A6：volcanology 不应命中光圈资料：${JSON.stringify(hitsNothing.items)}`);

      // A6 回退：记忆卡为空时 builder 使用 searchMemories；遗忘/群聊/非本人归属记录不得泄露，仅本人有效记忆可命中。
      const ft = randomUUID();
      const fu = randomUUID();
      const fu2 = randomUUID();
      const fa = randomUUID();
      const fargs = [ft, fa, fu];
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'A6 回退定向集成')`, [ft]);
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!fallback-a','owner')`, [fu, ft, `fb_a_${fu.slice(0, 8)}`]);
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!fallback-b','member')`, [fu2, ft, `fb_b_${fu2.slice(0, 8)}`]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'青禾')`, [fa, ft]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), ...fargs]);
      await builderMod.ensureIdentity(ft, fa);
      const fconv = await chatMod.ensureCanonicalConversation(...fargs);
      const fmsg = (await chatMod.addUserMessage(...fargs, fconv.id, { content: '蓝色背带相机' })).message.id;
      const insertFallbackMemory = async (tuple) => {
        await db.query(
          `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
             provenance_type, source_refs, evidence_refs, confidence, importance, dedupe_key, visibility_scope, group_id, clarity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,$17)`,
          tuple,
        );
      };
      await insertFallbackMemory([randomUUID(), ft, fa, fu, fu, 'episodic', 'active', '蓝色背带相机 已遗忘', 'user_assertion', '[]', '[]', 1, 0.9, `fb-forgot-${randomUUID()}`, 'private', null, 'forgotten']);
      await insertFallbackMemory([randomUUID(), ft, fa, fu, fu, 'episodic', 'active', '蓝色背带相机 群聊记忆', 'user_assertion', '[]', '[]', 1, 0.9, `fb-group-${randomUUID()}`, 'group', 'fallback-group', 'vivid']);
      await insertFallbackMemory([randomUUID(), ft, fa, fu, fu2, 'episodic', 'active', '蓝色背带相机 非本人归属', 'user_assertion', '[]', '[]', 1, 0.9, `fb-owner-${randomUUID()}`, 'private', null, 'vivid']);
      const fallbackSearch = await memMod.searchMemories({ tenantId: ft, agentId: fa, userId: fu, queryText: '蓝色背带相机' });
      assert(fallbackSearch.length === 0, `A6 回退：searchMemories 泄露了遗忘/群聊/非本人归属记忆：${JSON.stringify(fallbackSearch.map((m) => m.content))}`);
      const fallbackBuilt = await builderMod.buildConversationContext({ tenantId: ft, agentId: fa, userId: fu, conversationId: fconv.id, triggerMessageId: fmsg });
      const fallbackText = JSON.stringify(fallbackBuilt.messages);
      assert(!fallbackText.includes('已遗忘') && !fallbackText.includes('群聊记忆') && !fallbackText.includes('非本人归属'), `A6 回退：模型输入泄露不可见记忆：${fallbackText.slice(-300)}`);
      assert((fallbackBuilt.selectedMemoryRefs ?? []).length === 0, `A6 回退：不应选择任何不可见记忆：${JSON.stringify(fallbackBuilt.selectedMemoryRefs)}`);
      await insertFallbackMemory([randomUUID(), ft, fa, fu, fu, 'episodic', 'active', '蓝色背带相机 本人有效记忆', 'user_assertion', '[]', '[]', 1, 0.5, `fb-own-${randomUUID()}`, 'private', null, 'vivid']);
      const fallbackSearchOk = await memMod.searchMemories({ tenantId: ft, agentId: fa, userId: fu, queryText: '蓝色背带相机' });
      assert(fallbackSearchOk.length === 1 && fallbackSearchOk[0].content === '蓝色背带相机 本人有效记忆', `A6 回退：本人私密有效记忆应命中：${JSON.stringify(fallbackSearchOk)}`);
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end();
    }
  }

  // ---------- 5.12) M8.2 统一认知上下文（隔离租户，真实 PostgreSQL） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const load = (rel) => import(pathToFileURL(join(root, 'apps/server/dist', `${rel}.js`)).href);
    const cfgMod = await load('config');
    cfgMod.resetConfigCacheForTests();
    const liveCfg = cfgMod.getConfig();
    assert(liveCfg.CONTEXT_ENGINE === 'unified', `M8.2：集成测试应默认启用 unified，实际=${liveCfg.CONTEXT_ENGINE}`);
    const poolMod = await load('db/pool');
    const chatMod = await load('domain/chat-service');
    const builderMod = await load('context/builder');
    const cogMod = await load('context/cognitive-context');
    const proactiveMod = await load('domain/proactive-service');

    const t = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const a = randomUUID();
    const args1 = [t, a, u1];
    const groupId = `group-${randomUUID().slice(0, 8)}`;
    try {
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M8.2 统一认知上下文集成')`, [t]);
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role)
         VALUES ($1,$2,$3,'!m82-owner','owner'), ($4,$2,$5,'!m82-other','member')`,
        [u1, t, `m82_u1_${u1.slice(0, 8)}`, u2, `m82_u2_${u2.slice(0, 8)}`],
      );
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'青禾')`, [a, t]);
      const relId = randomUUID();
      const u2RelId = randomUUID();
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [relId, ...args1]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [u2RelId, t, a, u2]);
      await builderMod.ensureIdentity(t, a);
      const conv = await chatMod.ensureCanonicalConversation(...args1);
      const identRow = (await db.query(
        `SELECT id, version FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 ORDER BY version DESC LIMIT 1`,
        [t, a],
      )).rows[0];
      const relRow = (await db.query(
        `SELECT id, version, status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        args1,
      )).rows[0];

      const insertMemory = async ({ id = randomUUID(), userId, ownerUserId, scope, group, content, clarity = 'vivid', status = 'active', pinned = true }) => {
        await db.query(
          `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
             provenance_type, source_refs, evidence_refs, confidence, importance, dedupe_key, visibility_scope, group_id, clarity, pinned)
           VALUES ($1,$2,$3,$4,$5,'episodic',$6,$7,'user_assertion','[]'::jsonb,'[]'::jsonb,1,0.8,$8,$9,$10,$11,$12)`,
          [id, t, a, userId, ownerUserId, status, content, `m82-${id}`, scope, group, clarity, pinned],
        );
        return id;
      };
      const insertKnowledge = async ({ scope, owner, statement }) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO knowledge_items(id, tenant_id, agent_id, owner_user_id, knowledge_type, statement, epistemic_status, visibility_scope)
           VALUES ($1,$2,$3,$4,'concept',$5,'supported',$6)`,
          [id, t, a, owner, statement, scope],
        );
        return id;
      };

      const privMemId = await insertMemory({ userId: u1, ownerUserId: u1, scope: 'private', group: null, content: 'PRIVATE_MEMORY_BODY_MARKER 私密记忆' });
      await insertMemory({ userId: u1, ownerUserId: u1, scope: 'private', group: null, content: 'FORGOTTEN_MEMORY_BODY 已遗忘', clarity: 'forgotten' });
      const otherMemId = await insertMemory({ userId: u2, ownerUserId: u2, scope: 'private', group: null, content: 'OTHER_USER_MEMORY_BODY 他人记忆' });
      const groupMemId = await insertMemory({ userId: u1, ownerUserId: u1, scope: 'group', group: groupId, content: 'GROUP_MEMORY_BODY_MARKER 群聊记忆' });
      const kUserSelf = await insertKnowledge({ scope: 'user', owner: u1, statement: 'contextmarker 用户私有知识 USER_KNOWLEDGE_BODY' });
      const kUserOther = await insertKnowledge({ scope: 'user', owner: u2, statement: 'contextmarker 他人私有知识 OTHER_KNOWLEDGE_BODY' });
      const kAgent = await insertKnowledge({ scope: 'agent', owner: null, statement: 'contextmarker 伙伴知识 AGENT_KNOWLEDGE_BODY' });
      const kTenant = await insertKnowledge({ scope: 'tenant', owner: null, statement: 'contextmarker 租户知识 TENANT_KNOWLEDGE_BODY' });
      const goalId = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority)
         VALUES ($1,$2,$3,$4,'user_request','active','M8.2 主动目标', '目标描述', 80)`,
        [goalId, ...args1],
      );
      // 私聊：仅本人 private 消息/记忆/知识可见。
      const privHistoryId = (await chatMod.addUserMessage(...args1, conv.id, { content: 'PRIVATE_HISTORY_SECRET 私聊历史' })).message.id;
      const privTriggerId = (await chatMod.addUserMessage(...args1, conv.id, { content: 'contextmarker 当前私聊输入 CURRENT_PRIVATE_INPUT_SECRET' })).message.id;
      const builtPrivate = await builderMod.buildConversationContext({ tenantId: t, agentId: a, userId: u1, conversationId: conv.id, triggerMessageId: privTriggerId });
      const privateMsgText = JSON.stringify(builtPrivate.messages);
      assert(privateMsgText.includes('PRIVATE_HISTORY_SECRET') && privateMsgText.includes('CURRENT_PRIVATE_INPUT_SECRET'), 'M8.2：私聊应读取本人私聊消息');
      assert(!privateMsgText.includes('GROUP_MEMORY_BODY_MARKER') && !privateMsgText.includes('FORGOTTEN_MEMORY_BODY') && !privateMsgText.includes('OTHER_USER_MEMORY_BODY'), 'M8.2：私聊上下文泄露群聊/遗忘/他人记忆');
      assert(builtPrivate.selectedMemoryRefs.includes(privMemId) && !builtPrivate.selectedMemoryRefs.includes(groupMemId) && !builtPrivate.selectedMemoryRefs.includes(otherMemId), `M8.2：私聊记忆选择越界：${JSON.stringify(builtPrivate.selectedMemoryRefs)}`);
      const privateSnapshot = builtPrivate.snapshot;
      assert(privateSnapshot.selectedRefs.knowledge.includes(kUserSelf) && privateSnapshot.selectedRefs.knowledge.includes(kAgent) && privateSnapshot.selectedRefs.knowledge.includes(kTenant), `M8.2：私聊应可见本人/伙伴/租户知识：${JSON.stringify(privateSnapshot.selectedRefs.knowledge)}`);
      assert(!privateSnapshot.selectedRefs.knowledge.includes(kUserOther), 'M8.2：私聊上下文泄露他人 user 知识');

      // 群聊：只读 public/同群消息、群/公开记忆与 agent/tenant/public 知识，排除 private 与 user 私有知识。
      const groupHistoryId = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id)
         VALUES ($1,$2,$3,'user','GROUP_HISTORY_SECRET 群聊历史',$4,$5,$6)`,
        [groupHistoryId, t, conv.id, 'group', groupId, u1],
      );
      const groupTriggerId = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id)
         VALUES ($1,$2,$3,'user','contextmarker 当前群聊输入 CURRENT_GROUP_INPUT_SECRET',$4,$5,$6)`,
        [groupTriggerId, t, conv.id, 'group', groupId, u1],
      );
      const builtGroup = await builderMod.buildConversationContext({
        tenantId: t,
        agentId: a,
        userId: u1,
        conversationId: conv.id,
        triggerMessageId: groupTriggerId,
        visibility: { scope: 'group', groupId },
      });
      const groupMsgText = JSON.stringify(builtGroup.messages);
      assert(groupMsgText.includes('GROUP_HISTORY_SECRET') && groupMsgText.includes('CURRENT_GROUP_INPUT_SECRET'), 'M8.2：群聊应读取同群消息');
      assert(!groupMsgText.includes('PRIVATE_HISTORY_SECRET') && !groupMsgText.includes('CURRENT_PRIVATE_INPUT_SECRET'), 'M8.2：群聊上下文越过可见域读入私聊消息');
      assert(!groupMsgText.includes('PRIVATE_MEMORY_BODY_MARKER') && !groupMsgText.includes('OTHER_USER_MEMORY_BODY'), 'M8.2：群聊上下文读入 private/他人记忆');
      assert(groupMsgText.includes('GROUP_MEMORY_BODY_MARKER'), 'M8.2：群聊应可见同群记忆');
      assert(builtGroup.selectedMemoryRefs.includes(groupMemId) && !builtGroup.selectedMemoryRefs.includes(privMemId), `M8.2：群聊记忆选择越界：${JSON.stringify(builtGroup.selectedMemoryRefs)}`);
      const groupSnapshot = builtGroup.snapshot;
      assert(groupSnapshot.selectedRefs.knowledge.includes(kAgent) && groupSnapshot.selectedRefs.knowledge.includes(kTenant), 'M8.2：群聊应可见 agent/tenant 知识');
      assert(!groupSnapshot.selectedRefs.knowledge.includes(kUserSelf) && !groupSnapshot.selectedRefs.knowledge.includes(kUserOther), `M8.2：群聊知识未排除 user 私有域：${JSON.stringify(groupSnapshot.selectedRefs.knowledge)}`);

      // 主动消息：有效触发记录 triggerRefs；无有效触发不调模型并写 skip 审计。
      const builtProactive = await cogMod.buildUnifiedProactiveContext({
        tenantId: t,
        agentId: a,
        userId: u1,
        userName: 'm82_u1',
        conversationId: conv.id,
        trigger: { kind: 'goal', goalId },
      });
      assert(builtProactive.snapshot.audience.scope === 'private', 'M8.2：主动消息必须 private 受众');
      const noTrigger = await cogMod.resolveProactiveTrigger({ tenantId: t, agentId: a, userId: u2 });
      assert(noTrigger.ok === false && noTrigger.reasonCode === 'NO_TRIGGER', `M8.2：无目标/兴趣用户应 NO_TRIGGER：${JSON.stringify(noTrigger)}`);
      const curUtcHour = new Date().getUTCHours();
      const qStart = `${String((curUtcHour + 6) % 24).padStart(2, '0')}:00`;
      const qEnd = `${String((curUtcHour + 7) % 24).padStart(2, '0')}:00`;
      await db.query(
        `INSERT INTO app_settings(tenant_id, key, value, updated_at)
         VALUES ($1,'proactive',$2::jsonb,now())
         ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
        [t, JSON.stringify({ enabled: true, quietHours: { start: qStart, end: qEnd, timezone: 'UTC' }, dailyLimit: 10, minIntervalMinutes: 0 })],
      );
      const skipped = await proactiveMod.runProactiveMessage(t, {
        agentId: a,
        userId: u2,
        jobId: randomUUID(),
        now: new Date(),
      });
      assert(skipped.status === 'skipped' && skipped.reasonCode === 'BEHAVIOR_DECISION_REQUIRED', `M11：无 behaviorDecisionId 的主动消息应 skip BEHAVIOR_DECISION_REQUIRED：${JSON.stringify(skipped)}`);
      const skipAudit = (await db.query(
        `SELECT reason_code FROM audit_records
         WHERE tenant_id=$1 AND action='proactive.message.skipped' AND target_id=$2
         ORDER BY created_at DESC LIMIT 1`,
        [t, u2],
      )).rows[0];
      assert(skipAudit?.reason_code === 'BEHAVIOR_DECISION_REQUIRED', `M11：缺 behaviorDecisionId 主动消息 skip 审计异常：${JSON.stringify(skipAudit)}`);
      const noTriggerCreated = (await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
        [t, a, u2],
      )).rows[0].n;
      assert(noTriggerCreated === 0, 'M8.2：无有效触发的主动消息不应调用模型/写入 proactive 事件');

      // 兴趣数据在无触发断言之后插入，避免 agent 级兴趣让 u2 意外获得触发。
      const interestId = randomUUID();
      await db.query(
        `INSERT INTO interest_profiles(id, tenant_id, agent_id, topic_key, display_name, state, affinity, curiosity)
         VALUES ($1,$2,$3,'contextmarker','摄影','exploring',0.8,0.7)`,
        [interestId, t, a],
      );
      // P2 真库断言：proactive 解析与上下文统一允许 agent 级（user_id IS NULL）goal/interest。
      const agentInterestTrigger = await cogMod.resolveProactiveTrigger({ tenantId: t, agentId: a, userId: u2 });
      assert(
        agentInterestTrigger.ok &&
          agentInterestTrigger.trigger?.kind === 'interest' &&
          agentInterestTrigger.trigger.interestId === interestId,
        `M8.2：确定性主动触发应允许 agent 级兴趣：${JSON.stringify(agentInterestTrigger)}`,
      );
      const explicitAgentInterest = await cogMod.resolveProactiveTrigger({
        tenantId: t,
        agentId: a,
        userId: u2,
        interestId,
      });
      assert(
        explicitAgentInterest.ok &&
          explicitAgentInterest.trigger?.kind === 'interest' &&
          explicitAgentInterest.trigger.interestId === interestId,
        `M8.2：显式 agent 级兴趣触发校验失败：${JSON.stringify(explicitAgentInterest)}`,
      );
      const agentGoalId = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority)
         VALUES ($1,$2,$3,NULL,'identity','active','agent 级共享目标','m82 agent goal',50)`,
        [agentGoalId, t, a],
      );
      const explicitAgentGoal = await cogMod.resolveProactiveTrigger({
        tenantId: t,
        agentId: a,
        userId: u2,
        goalId: agentGoalId,
      });
      assert(
        explicitAgentGoal.ok &&
          explicitAgentGoal.trigger?.kind === 'goal' &&
          explicitAgentGoal.trigger.goalId === agentGoalId,
        `M8.2：显式 agent 级目标触发校验失败：${JSON.stringify(explicitAgentGoal)}`,
      );
      const convU2 = await chatMod.ensureCanonicalConversation(t, a, u2);
      const builtAgentGoal = await cogMod.buildUnifiedProactiveContext({
        tenantId: t,
        agentId: a,
        userId: u2,
        userName: 'm82_u2',
        conversationId: convU2.id,
        trigger: { kind: 'goal', goalId: agentGoalId },
      });
      assert(
        builtAgentGoal.goals.some((g) => g.id === agentGoalId) &&
          builtAgentGoal.snapshot.triggerRefs.includes(`goal:${agentGoalId}`),
        `M8.2：proactive 上下文未包含显式 agent 级目标：${JSON.stringify(builtAgentGoal.goals)}`,
      );
      const builtAgentInterest = await cogMod.buildUnifiedProactiveContext({
        tenantId: t,
        agentId: a,
        userId: u2,
        userName: 'm82_u2',
        conversationId: convU2.id,
        trigger: { kind: 'interest', interestId },
      });
      assert(
        builtAgentInterest.interests.some((i) => i.id === interestId) &&
          builtAgentInterest.snapshot.triggerRefs.includes(`interest:${interestId}`),
        `M8.2：proactive 上下文未包含显式 agent 级兴趣：${JSON.stringify(builtAgentInterest.interests)}`,
      );

      // 规划 / 兴趣复审 / 反思：internal 受众，只读本人 private，不读 group/public 消息或群记忆；证据只来自选中记录。
      const goalRow = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [goalId, t])).rows[0];
      const interestRow = (await db.query(`SELECT * FROM interest_profiles WHERE id=$1 AND tenant_id=$2`, [interestId, t])).rows[0];
      const builtInterest = await cogMod.buildUnifiedInterestReviewContext({ tenantId: t, agentId: a, userId: u1, jobId: randomUUID(), interest: interestRow });
      const builtPlan = await cogMod.buildUnifiedGoalPlanContext({ tenantId: t, agentId: a, userId: u1, jobId: randomUUID(), goal: goalRow });
      const reflectionJobId = randomUUID();
      const builtReflection = await cogMod.buildUnifiedReflectionContext({ tenantId: t, agentId: a, userId: u1, trigger: 'manual', conversationId: conv.id, jobId: reflectionJobId });
      for (const [label, snapshot, evidence] of [
        ['interest_review', builtInterest.snapshot, builtInterest.evidenceIds],
        ['planning', builtPlan.snapshot, builtPlan.evidenceIds],
        ['reflection', builtReflection.snapshot, builtReflection.evidenceIds],
      ]) {
        assert(snapshot && snapshot.audience.scope === 'internal', `M8.2：${label} 受众应为 internal`);
        assert(!snapshot.selectedRefs.messages.includes(groupHistoryId) && !snapshot.selectedRefs.messages.includes(groupTriggerId), `M8.2：${label} internal 上下文读入群聊消息`);
        assert(!snapshot.selectedRefs.memory.includes(groupMemId), `M8.2：${label} internal 上下文读入群记忆`);
        assert(!evidence.includes(groupHistoryId) && !evidence.includes(groupTriggerId) && !evidence.includes(groupMemId), `M8.2：${label} 证据白名单包含不可见记录`);
      }

      // 审计核对：5 类任务 task_type 齐全、同 identityVersion/关系版本、triggerRefs 正确、包内绝不含正文。
      const pkgRows = (await db.query(
        `SELECT user_id, task_type, session_id, package FROM context_packages WHERE tenant_id=$1 ORDER BY created_at`,
        [t],
      )).rows;
      const taskTypes = new Set(pkgRows.map((r) => r.task_type));
      for (const tt of ['conversation', 'proactive', 'planning', 'interest_review', 'reflection']) {
        assert(taskTypes.has(tt), `M8.2：context_packages 缺少 task_type=${tt}，实际=${[...taskTypes].join(',')}`);
      }
      for (const row of pkgRows) {
        const meta = row.package?.meta ?? {};
        const expectedRelId = row.user_id === u2 ? u2RelId : relId;
        assert(meta.identitySnapshotRef === identRow.id && meta.identityVersion === identRow.version, `M8.2：${row.task_type} identity 版本不一致：${JSON.stringify(meta)}`);
        // R01：群聊受众不得携带私聊关系引用/版本；私聊与 internal 保持原关系版本核对。
        const isGroupAudience = meta?.audience?.scope === 'group';
        if (isGroupAudience) {
          assert(meta.relationshipRef === null && meta.relationshipVersion === null, `M8.2/R01：${row.task_type} 群聊上下文不应带关系引用：${JSON.stringify(meta)}`);
        } else {
          assert(meta.relationshipRef === expectedRelId && meta.relationshipVersion === relRow.version && meta.relationshipStatus === relRow.status, `M8.2：${row.task_type} 关系版本不一致：${JSON.stringify(meta)}`);
        }
        assert(meta.engine === 'unified' && Array.isArray(meta.triggerRefs) && meta.triggerRefs.length > 0, `M8.2：${row.task_type} 审计缺失 engine/triggerRefs`);
        for (const section of row.package?.sections ?? []) {
          assert(
            Object.keys(section).every((k) => ['name', 'tokenEstimate', 'budget', 'provenanceRefs', 'trimmed', 'trimReason'].includes(k)),
            `M8.2：sections 含非元数据字段：${JSON.stringify(Object.keys(section))}`,
          );
        }
        const raw = JSON.stringify(row.package);
        for (const forbidden of [
          'PRIVATE_MEMORY_BODY_MARKER',
          'GROUP_MEMORY_BODY_MARKER',
          'USER_KNOWLEDGE_BODY',
          'PRIVATE_HISTORY_SECRET',
          'CURRENT_PRIVATE_INPUT_SECRET',
          'GROUP_HISTORY_SECRET',
          'CURRENT_GROUP_INPUT_SECRET',
          'FORGOTTEN_MEMORY_BODY',
          'OTHER_USER_MEMORY_BODY',
        ]) {
          assert(!raw.includes(forbidden), `M8.2：context_packages 泄露原始正文 ${forbidden} (task=${row.task_type})`);
        }
      }
      const convPkg = pkgRows.find((r) => r.task_type === 'conversation' && r.session_id === conv.id);
      assert(convPkg && convPkg.package.meta.triggerRefs.some((r) => r === `message:${privTriggerId}` || r === `message:${groupTriggerId}`), 'M8.2：conversation 审计 triggerRefs 缺失');
      const proactivePkg = pkgRows.find(
        (r) => r.task_type === 'proactive' && r.package?.meta?.triggerRefs?.includes(`goal:${goalId}`),
      );
      assert(proactivePkg?.package.meta.triggerRefs.includes(`goal:${goalId}`), `M8.2：proactive triggerRefs 缺失：${JSON.stringify(proactivePkg?.package?.meta?.triggerRefs)}`);
      const interestPkg = pkgRows.find((r) => r.task_type === 'interest_review');
      assert(interestPkg?.package.meta.triggerRefs.includes(`interest:${interestId}`), 'M8.2：interest_review triggerRefs 缺失');
      const planningPkg = pkgRows.find((r) => r.task_type === 'planning');
      assert(planningPkg?.package.meta.triggerRefs.includes(`goal:${goalId}`), 'M8.2：planning triggerRefs 缺失');
      const reflectionPkg = pkgRows.find((r) => r.task_type === 'reflection');
      assert(reflectionPkg?.package.meta.triggerRefs.includes(`job:${reflectionJobId}`) && reflectionPkg?.package.meta.triggerRefs.includes('trigger:manual'), 'M8.2：reflection triggerRefs 缺失');

      // legacy 路径真库冒烟：即使默认 CONTEXT_ENGINE=unified，显式调用 legacy builder 仍可读本人私聊历史/当前输入。
      const builtLegacy = await builderMod.buildConversationContextLegacy({
        tenantId: t,
        agentId: a,
        userId: u1,
        conversationId: conv.id,
        triggerMessageId: privTriggerId,
      });
      const legacyMsgText = JSON.stringify(builtLegacy.messages);
      assert(
        legacyMsgText.includes('PRIVATE_HISTORY_SECRET') && legacyMsgText.includes('CURRENT_PRIVATE_INPUT_SECRET'),
        'M8.2：legacy 真库冒烟未读到本人私聊历史/当前输入',
      );
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end();
    }
  }

  // ---------- 5.13) M9 持续内部状态（隔离租户，真实 PostgreSQL） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const load = (rel) => import(pathToFileURL(join(root, 'apps/server/dist', `${rel}.js`)).href);
    const poolMod = await load('db/pool');
    const svc = await load('domain/internal-state-service');
    const schedulerMod = await load('domain/scheduler-service');
    const deletionMod = await load('privacy/deletion-service');
    const exportMod = await load('privacy/export-service');
    const chatMod = await load('domain/chat-service');
    const agentMod = await load('domain/agent-service');
    const { readFile } = await import('node:fs/promises');
    const { withTransaction } = poolMod;

    const t = randomUUID();
    const a = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const group1 = `m9-group-${t.slice(0, 8)}`;
    const conv1 = randomUUID();
    const conv2 = randomUUID();
    const fixedNow = new Date(Math.max(Date.parse('2026-12-20T10:00:00.000Z'), Date.now() + 24 * 3600 * 1000));
    const iso = (offsetMs = 0) => new Date(fixedNow.getTime() + offsetMs).toISOString();

    try {
      // 0030 迁移真实存在：表、范围唯一索引（COALESCE group_id）、due 索引。
      const tableRow = (await db.query(`SELECT to_regclass('internal_states') AS name`)).rows[0];
      assert(tableRow?.name === 'internal_states', `M9：0030 未创建 internal_states 表：${JSON.stringify(tableRow)}`);
      const idxRows = (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='internal_states'`)).rows;
      assert(
        idxRows.some((r) => r.indexname === 'internal_states_scope_uq' && /UNIQUE/i.test(r.indexdef) && /COALESCE\(group_id/i.test(r.indexdef)),
        `M9：缺少范围唯一索引：${JSON.stringify(idxRows)}`,
      );
      assert(
        idxRows.some((r) => r.indexname === 'internal_states_due_idx' && /next_review_at/i.test(r.indexdef)),
        `M9：缺少到期索引：${JSON.stringify(idxRows)}`,
      );

      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M9 持续内部状态定向集成')`, [t]);
      for (const [uid, tag] of [[u1, 'owner'], [u2, 'member']]) {
        await db.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m9_int', $4)`,
          [uid, t, `m9_${tag}_${uid.slice(0, 8)}`, tag],
        );
      }
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M9 伙伴')`, [a, t]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), t, a, u1]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`, [randomUUID(), t, a, u2]);
      await db.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M9 u1'),($5,$2,$3,$6,'M9 u2')`,
        [conv1, t, a, u1, conv2, u2],
      );

      const privateScope = { tenantId: t, agentId: a, userId: u1, visibilityScope: 'private', groupId: null };
      const groupScope = { tenantId: t, agentId: a, userId: u1, visibilityScope: 'group', groupId: group1 };
      const privateU2Scope = { tenantId: t, agentId: a, userId: u2, visibilityScope: 'private', groupId: null };

      const insertEvents = async (eventId, type, aggregateId, payload, opts = {}) => {
        const userId = opts.userId === undefined ? u1 : opts.userId;
        const occurredAt = opts.occurredAt ?? fixedNow;
        await db.query(
          `INSERT INTO events(event_id, schema_version, event_type, tenant_id, agent_id, user_id,
             aggregate_type, aggregate_id, aggregate_version, partition_key, occurred_at, recorded_at, producer, payload)
           VALUES ($1,1,$2,$3,$4,$5,'m9_test',$6,1,$7,$8,$8,'integration-m9',$9::jsonb)`,
          [eventId, type, t, a, userId, aggregateId, `m9:${aggregateId}`, occurredAt, JSON.stringify(payload)],
        );
        return {
          event_id: eventId,
          event_type: type,
          tenant_id: t,
          agent_id: a,
          user_id: userId,
          aggregate_type: 'm9_test',
          aggregate_id: aggregateId,
          aggregate_version: 1,
          partition_key: `m9:${aggregateId}`,
          occurred_at: occurredAt,
          recorded_at: occurredAt,
          producer: 'integration-m9',
          payload,
        };
      };
      const apply = (ev, at = fixedNow) =>
        withTransaction((client) => svc.applyInternalStateEvent(client, ev, { now: at }));
      const getState = (scope, at = fixedNow) => svc.getInternalState(db, scope, at);
      const rawRow = async (scope) =>
        (await db.query(
          `SELECT * FROM internal_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
             AND visibility_scope=$4 AND COALESCE(group_id,'')=$5`,
          [scope.tenantId, scope.agentId, scope.userId, scope.visibilityScope, scope.groupId ?? ''],
        )).rows[0];

      // 权威行：私聊/群聊/共享消息、观察、goal、knowledge、action。
      const msgPriv = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id, created_at)
         VALUES ($1,$2,$3,'user','M9_SECRET_PRIVATE_BODY 蓝色背带',$4,NULL,$5,$6)`,
        [msgPriv, t, conv1, 'private', u1, iso(-2 * 3600 * 1000)],
      );
      const msgGroup = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id, created_at)
         VALUES ($1,$2,$3,'user','M9_SECRET_GROUP_BODY 群聊内容','group',$4,$5,$6)`,
        [msgGroup, t, conv1, group1, u1, iso(-1 * 3600 * 1000)],
      );
      const msgShared = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id, created_at)
         VALUES ($1,$2,$3,'user','M9_SECRET_SHARED_BODY 共享内容','shared',NULL,$4,$5)`,
        [msgShared, t, conv1, u1, iso(-30 * 60 * 1000)],
      );
      const msgU2 = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, group_id, owner_user_id, created_at)
         VALUES ($1,$2,$3,'user','M9_SECRET_U2_BODY 另一用户',$4,NULL,$5,$6)`,
        [msgU2, t, conv2, 'private', u2, iso(-20 * 60 * 1000)],
      );
      const obsPriv = randomUUID();
      await db.query(
        `INSERT INTO observations(id, tenant_id, agent_id, user_id, owner_user_id, modality, observation_type, content,
           provenance_type, observed_at, visibility_scope, group_id)
         VALUES ($1,$2,$3,$4,$4,'text','m9_observation','{"text":"M9_SECRET_OBS_BODY"}'::jsonb,'user_input',$5,'private',NULL)`,
        [obsPriv, t, a, u1, iso(-90 * 60 * 1000)],
      );
      const goalBlocked = randomUUID();
      const goalActive = randomUUID();
      const goalCompleted = randomUUID();
      const goalAgent = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority, due_at, updated_at)
         VALUES
           ($1,$2,$3,$4,'user_request','blocked','M9 被阻塞目标','M9_SECRET_GOAL_BODY',80,$5,$6),
           ($7,$2,$3,$4,'user_request','active','M9 活跃目标','done',30,NULL,$8),
           ($9,$2,$3,$4,'user_request','completed','M9 已完成目标','done',100,NULL,$10),
           ($11,$2,$3,NULL,'identity','active','M9 agent 级目标','agent goal',90,NULL,$8)`,
        [
          goalBlocked, t, a, u1, iso(24 * 3600 * 1000), iso(-3 * 3600 * 1000),
          goalActive, iso(-1 * 3600 * 1000),
          goalCompleted, iso(-4 * 3600 * 1000),
          goalAgent,
        ],
      );
      const kUser = randomUUID();
      const kPublic = randomUUID();
      const kConflicted = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, statement,
           epistemic_status, visibility_scope, valid_until, updated_at)
         VALUES
           ($1,$2,$3,$4,$4,'fact','M9_SECRET_KNOWLEDGE_USER_BODY','candidate','user',NULL,$5),
           ($6,$2,$3,NULL,NULL,'fact','M9_SECRET_KNOWLEDGE_PUBLIC_BODY','candidate','public',NULL,$5),
           ($7,$2,$3,$4,$4,'fact','M9_SECRET_KNOWLEDGE_CONFLICT_BODY','conflicted','user',NULL,$5)`,
        [kUser, t, a, u1, iso(-5 * 3600 * 1000), kPublic, kConflicted],
      );
      const actionId = randomUUID();
      await db.query(
        `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash,
           impact_level, idempotency_key, state, updated_at)
         VALUES ($1,$2,$3,$4,'m9.test','{}'::jsonb,'m9-hash','local_reversible',$5,'failed',$6)`,
        [actionId, t, a, u1, `m9-act-${actionId}`, iso(-10 * 60 * 1000)],
      );

      // 1) 私聊消息事件：权威行推导 scope，重算 focus/openQuestions/recent，持久化且发 internal_state.updated。
      const e1 = await insertEvents(randomUUID(), 'chat.user_message', msgPriv, { messageId: msgPriv, visibilityScope: 'private' }, { occurredAt: iso(-2 * 3600 * 1000) });
      const r1 = await apply(e1);
      assert(r1.handled && r1.changed && r1.state, `M9：私聊消息应创建内部状态：${JSON.stringify(r1)}`);
      const privateView1 = await getState(privateScope);
      assert(privateView1?.currentFocusRef?.ref === `goal:${goalActive}`, `M9：focus 应选最新活跃目标：${JSON.stringify(privateView1?.currentFocusRef)}`);
      const q1 = privateView1.openQuestionRefs.map((q) => q.ref);
      assert(q1.includes(`goal:${goalBlocked}`), `M9：blocked 目标应进入开放问题：${JSON.stringify(q1)}`);
      assert(q1.includes(`knowledge:${kUser}`) && q1.includes(`knowledge:${kConflicted}`) && q1.includes(`knowledge:${kPublic}`), `M9：可见 candidate/conflicted 知识应进入开放问题：${JSON.stringify(q1)}`);
      assert(!q1.includes(`goal:${goalCompleted}`) && !q1.includes(`goal:${goalAgent}`), `M9：completed/agent 级目标不应进入开放问题：${JSON.stringify(q1)}`);
      assert(privateView1.recentExperienceRefs.length === 1 && privateView1.recentExperienceRefs[0].ref === `message:${msgPriv}`, `M9：recent 应包含私聊消息：${JSON.stringify(privateView1.recentExperienceRefs)}`);
      assert(privateView1.activityLevel >= 0.05 && privateView1.activityLevel <= 1 && privateView1.cognitiveLoad >= 0 && privateView1.cognitiveLoad <= 1, 'M9：容量字段越界');
      assert(privateView1.nextReviewAt !== null, 'M9：应计算 nextReviewAt');
      const row1 = await rawRow(privateScope);
      assert(Number(row1.version) === 1 && row1.last_event_id === e1.event_id, `M9：首写版本/事件异常：${JSON.stringify({ version: row1.version, last: row1.last_event_id })}`);
      const emitted = (await db.query(
        `SELECT event_type, payload FROM events WHERE tenant_id=$1 AND aggregate_type='internal_state' AND aggregate_id=$2 ORDER BY aggregate_version`,
        [t, row1.id],
      )).rows;
      assert(emitted.length === 1 && emitted[0].event_type === 'internal_state.updated' && emitted[0].payload.triggerEventId === e1.event_id, `M9：缺少 internal_state.updated 事件：${JSON.stringify(emitted)}`);
      const auditRow = (await db.query(
        `SELECT actor_type, actor_id, action FROM audit_records WHERE tenant_id=$1 AND target_type='internal_state' AND target_id=$2 LIMIT 1`,
        [t, row1.id],
      )).rows[0];
      assert(auditRow?.actor_type === 'system' && auditRow?.actor_id === 'internal-state' && auditRow?.action === 'internal_state.updated', `M9：缺少内部状态审计：${JSON.stringify(auditRow)}`);

      // 2) 同一触发事件重放：不涨版本/不重复 recent（events 中已有 triggerEventId 记录）。
      const dup = await apply(e1);
      assert(dup.handled && !dup.changed, `M9：同一触发事件重放应无变化：${JSON.stringify({ changed: dup.changed, skipped: dup.skipped })}`);
      const rowDup = await rawRow(privateScope);
      assert(Number(rowDup.version) === 1, `M9：重放不应涨版本：${rowDup.version}`);
      // 新事件但同一消息（重复 recent）→ recent 不重复，只更新 last_event_id/version。
      const e1b = await insertEvents(randomUUID(), 'chat.user_message', msgPriv, { messageId: msgPriv }, { occurredAt: iso(-2 * 3600 * 1000) });
      const r1b = await apply(e1b);
      assert(r1b.handled && r1b.changed, 'M9：新事件触发应可记录 lastEventId');
      const view1b = await getState(privateScope);
      assert(view1b.recentExperienceRefs.filter((r) => r.ref === `message:${msgPriv}`).length === 1, `M9：重复 recent 引用被重复写入：${JSON.stringify(view1b.recentExperienceRefs)}`);

      // 3) 观察事件：读取权威 observed_at 追加 recent。
      const e2 = await insertEvents(randomUUID(), 'observation.created', obsPriv, { observationId: obsPriv }, { occurredAt: iso(-90 * 60 * 1000) });
      const r2 = await apply(e2);
      assert(r2.handled && r2.changed, `M9：observation.created 应更新状态：${JSON.stringify(r2)}`);
      const view2 = await getState(privateScope);
      assert(view2.recentExperienceRefs.map((r) => r.ref).includes(`observation:${obsPriv}`) && view2.recentExperienceRefs.length === 2, `M9：observation recent 未追加：${JSON.stringify(view2.recentExperienceRefs)}`);

      // 4) 群聊消息：group scope 隔离；group 状态不读 user 私有知识/不读 goal；private 状态不混入群消息。
      const eGroup = await insertEvents(randomUUID(), 'channel.message_ingested', msgGroup, { messageId: msgGroup, visibilityScope: 'private' }, { occurredAt: iso(-3600 * 1000) });
      const rGroup = await apply(eGroup);
      assert(rGroup.handled && rGroup.changed, `M9：群聊消息应创建 group 状态：${JSON.stringify(rGroup)}`);
      const groupView = await getState(groupScope);
      const privateViewAfterGroup = await getState(privateScope);
      assert(groupView?.visibilityScope === 'group' && groupView.groupId === group1, 'M9：group 状态 scope 异常');
      assert(groupView.recentExperienceRefs.some((r) => r.ref === `message:${msgGroup}`), 'M9：group 状态未包含群消息');
      assert(!groupView.recentExperienceRefs.some((r) => r.ref === `message:${msgPriv}`), 'M9：group 状态混入私聊消息');
      assert(!privateViewAfterGroup.recentExperienceRefs.some((r) => r.ref === `message:${msgGroup}`), 'M9：private 状态混入群聊消息');
      const gq = groupView.openQuestionRefs.map((q) => q.ref);
      assert(gq.includes(`knowledge:${kPublic}`) && !gq.includes(`knowledge:${kUser}`) && !gq.some((r) => r.startsWith('goal:')), `M9：group 开放问题越界：${JSON.stringify(gq)}`);
      assert(groupView.currentFocusRef?.ref === `knowledge:${kPublic}`, `M9：group focus 应回退到公开知识问题：${JSON.stringify(groupView.currentFocusRef)}`);

      // 5) shared 可见域不可映射：跳过且不创建状态（payload 伪造 private 也不可信）。
      const eShared = await insertEvents(randomUUID(), 'chat.user_message', msgShared, { messageId: msgShared, visibilityScope: 'private' }, { occurredAt: iso(-20 * 60 * 1000) });
      const rShared = await apply(eShared);
      assert(rShared.handled && !rShared.changed && rShared.skipped === 'unmapped_visibility', `M9：shared 可见域应跳过：${JSON.stringify(rShared)}`);
      const stateCount = Number((await db.query(`SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`, [t, u1])).rows[0].n);
      assert(stateCount === 2, `M9：shared 不应创建状态，期望 2 行（private+group），实际 ${stateCount}`);

      // 6) goal 事件归属校验：agent 级/他人目标跳过，不创建或改变状态。
      const eAgentGoal = await insertEvents(randomUUID(), 'goal.activated', goalAgent, { goalId: goalAgent }, { occurredAt: iso(-15 * 60 * 1000) });
      const rAgentGoal = await apply(eAgentGoal);
      assert(rAgentGoal.handled && !rAgentGoal.changed && rAgentGoal.skipped === 'goal_without_user_scope', `M9：agent 级 goal 应跳过：${JSON.stringify(rAgentGoal)}`);
      const eMismatch = await insertEvents(randomUUID(), 'goal.completed', goalBlocked, { goalId: goalBlocked }, { userId: u2, occurredAt: iso(-14 * 60 * 1000) });
      const rMismatch = await apply(eMismatch);
      assert(rMismatch.handled && !rMismatch.changed && rMismatch.skipped === 'goal_user_mismatch', `M9：他人/不匹配 goal 应跳过：${JSON.stringify(rMismatch)}`);
      // 真实 goal.blocked 事件：u1 的 blocked 目标触发重算（幂等，版本可增但不产生错归属）。
      const eGoalBlocked = await insertEvents(randomUUID(), 'goal.blocked', goalBlocked, { goalId: goalBlocked }, { occurredAt: iso(-13 * 60 * 1000) });
      const rGoalBlocked = await apply(eGoalBlocked);
      assert(rGoalBlocked.handled && rGoalBlocked.state?.currentFocusRef?.ref === `goal:${goalActive}`, `M9：goal 事件重算异常：${JSON.stringify(rGoalBlocked)}`);

      // 7) action.failed：追加 action recent + concerned 短期 mood（2h 过期），并发事件数量压满容量上限。
      for (let i = 0; i < 105; i += 1) {
        await db.query(
          `INSERT INTO jobs(id, tenant_id, job_type, idempotency_key, payload, status, available_at)
           VALUES ($1,$2,'m9.future.hold',$3,'{}'::jsonb,'pending',$4)`,
          [randomUUID(), t, `m9-future-${t}-${i}`, iso(2 * 24 * 3600 * 1000)],
        );
      }
      const eActionFailed = await insertEvents(randomUUID(), 'action.failed', actionId, { actionId }, { occurredAt: iso(-10 * 60 * 1000) });
      const rAction = await apply(eActionFailed);
      assert(rAction.handled && rAction.changed, `M9：action.failed 应更新状态：${JSON.stringify(rAction)}`);
      const viewAction = await getState(privateScope);
      assert(viewAction.expressiveMood?.label === 'concerned' && viewAction.expressiveMood.intensity === 0.35 && viewAction.expressiveMood.sourceEventId === eActionFailed.event_id, `M9：action.failed mood 异常：${JSON.stringify(viewAction.expressiveMood)}`);
      assert(viewAction.expressiveMood.expiresAt === iso(2 * 3600 * 1000), `M9：mood 过期时间应为 now+2h：${viewAction.expressiveMood.expiresAt}`);
      assert(viewAction.recentExperienceRefs.some((r) => r.ref === `action:${actionId}`), 'M9：action recent 缺失');
      assert(viewAction.activityLevel === 0.05 && viewAction.cognitiveLoad >= 0.5 && viewAction.cognitiveLoad <= 1, `M9：容量上限/公式异常：${JSON.stringify({ activity: viewAction.activityLevel, cognitive: viewAction.cognitiveLoad })}`);
      assert(viewAction.nextReviewAt === viewAction.expressiveMood.expiresAt, `M9：nextReviewAt 应取最近到期项（mood 2h）：${viewAction.nextReviewAt}`);

      // 8) 读取时运行时过滤：篡改持久化数据塞入失效/越界引用与伪造 mood，读取视图必须剔除且不改 DB。
      const stateRow = await rawRow(privateScope);
      const missingId = randomUUID();
      const forgedEvent = randomUUID();
      const tamperedQuestions = [
        { ref: `knowledge:${kUser}`, kind: 'knowledge', questionKey: `knowledge:${kUser}`, priority: 50, dueAt: iso(48 * 3600 * 1000) },
        { ref: `knowledge:${missingId}`, kind: 'knowledge', questionKey: `knowledge:${missingId}`, priority: 99, dueAt: iso(48 * 3600 * 1000) },
        { ref: `goal:${goalActive}`, kind: 'goal', questionKey: `goal:${goalActive}`, priority: 99, dueAt: iso(-3600 * 1000) },
        { ref: `goal:${goalCompleted}`, kind: 'goal', questionKey: `goal:${goalCompleted}`, priority: 99, dueAt: iso(48 * 3600 * 1000) },
      ];
      const tamperedRecent = [
        { ref: `message:${msgPriv}`, kind: 'message', occurredAt: iso(-7200 * 1000) },
        { ref: `message:${missingId}`, kind: 'message', occurredAt: iso() },
      ];
      await db.query(
        `UPDATE internal_states
         SET current_focus_ref=$2::jsonb, open_question_refs=$3::jsonb, recent_experience_refs=$4::jsonb,
             expressive_mood=$5::jsonb, next_review_at=$6
         WHERE id=$1`,
        [
          stateRow.id,
          JSON.stringify({ ref: `knowledge:${missingId}`, kind: 'knowledge' }),
          JSON.stringify(tamperedQuestions),
          JSON.stringify(tamperedRecent),
          JSON.stringify({ label: 'concerned', intensity: 0.5, expiresAt: iso(3600 * 1000), sourceEventId: forgedEvent }),
          iso(7 * 24 * 3600 * 1000),
        ],
      );
      const filtered = await getState(privateScope, fixedNow);
      assert(filtered.openQuestionRefs.length === 1 && filtered.openQuestionRefs[0].ref === `knowledge:${kUser}`, `M9：失效/过期开放问题未过滤：${JSON.stringify(filtered.openQuestionRefs)}`);
      assert(filtered.recentExperienceRefs.length === 1 && filtered.recentExperienceRefs[0].ref === `message:${msgPriv}`, `M9：缺失 recent 引用未过滤：${JSON.stringify(filtered.recentExperienceRefs)}`);
      assert(filtered.currentFocusRef === null, `M9：失效 focus 未清理：${JSON.stringify(filtered.currentFocusRef)}`);
      assert(filtered.expressiveMood === null, `M9：来源事件不存在/伪造 mood 未剔除：${JSON.stringify(filtered.expressiveMood)}`);
      assert(filtered.nextReviewAt === iso(48 * 3600 * 1000), `M9：读取时 nextReviewAt 未按有效项重算：${filtered.nextReviewAt}`);
      const rowAfterRead = await rawRow(privateScope);
      assert(rowAfterRead.next_review_at.toISOString() === iso(7 * 24 * 3600 * 1000), 'M9：getInternalState 不应写数据库');

      // 还原一条合法状态用于调度/复审链路（重新跑 action.failed 事件不会重复发放同一 event id，直接事务重算）。
      const moodEvent = await insertEvents(randomUUID(), 'action.failed', actionId, { actionId }, { occurredAt: iso(-5 * 60 * 1000) });
      const rAction2 = await apply(moodEvent);
      assert(rAction2.changed && rAction2.state?.expressiveMood?.sourceEventId === moodEvent.event_id, `M9：重新应用 action.failed 失败：${JSON.stringify(rAction2)}`);
      const dueState = rAction2.state;
      assert(dueState.nextReviewAt === iso(2 * 3600 * 1000), `M9：重算后 nextReviewAt 应为 mood 到期：${dueState.nextReviewAt}`);

      // 9) 到期扫描/入队/幂等/复审：mood 2h 到期后，review 将过期 mood 清除并顺延到下一个开放问题 dueAt。
      // 先写入“已归档伙伴/已停用用户”的更早到期行，验证 scan/counts/nextDue 使用同一过滤口径。
      const archivedAgent = randomUUID();
      await db.query(
        `INSERT INTO agents(id, tenant_id, name, archived_at) VALUES ($1,$2,'M9 已归档伙伴', now())`,
        [archivedAgent, t],
      );
      const disabledUser = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role, disabled_at)
         VALUES ($1,$2,$3,'!m9_disabled','member', now())`,
        [disabledUser, t, `m9_disabled_${disabledUser.slice(0, 8)}`],
      );
      await db.query(
        `INSERT INTO internal_states(id, tenant_id, agent_id, user_id, visibility_scope, next_review_at)
         VALUES ($1,$2,$3,$4,'private',$5),($6,$2,$7,$8,'private',$5)`,
        [randomUUID(), t, archivedAgent, u1, iso(-10 * 24 * 3600 * 1000), randomUUID(), a, disabledUser],
      );
      const scanNow = new Date(fixedNow.getTime() + 3 * 3600 * 1000);
      const scan1 = await schedulerMod.scanSchedulesForTenant(db, t, scanNow);
      assert(scan1.dueInternalStates === 1, `M9：到期内部状态扫描应过滤停用/归档且仅命中 1 条，实际 ${JSON.stringify(scan1)}`);
      const reviewJobs = (await db.query(
        `SELECT id, job_type, idempotency_key, payload, aggregate_id, partition_key, status FROM jobs
         WHERE tenant_id=$1 AND job_type='internal_state.review' ORDER BY created_at`,
        [t],
      )).rows;
      assert(reviewJobs.length === 1, `M9：到期复审应幂等入队 1 条，实际 ${reviewJobs.length}`);
      assert(
        reviewJobs[0].idempotency_key === `internal_state.review:${dueState.id}:${new Date(iso(2 * 3600 * 1000)).getTime()}` &&
          reviewJobs[0].payload?.stateId === dueState.id &&
          reviewJobs[0].aggregate_id === dueState.id &&
          reviewJobs[0].partition_key === `internal-state:${dueState.id}`,
        `M9：复审 Job 字段异常：${JSON.stringify(reviewJobs[0])}`,
      );
      await schedulerMod.scanSchedulesForTenant(db, t, scanNow);
      const reviewJobsAgain = Number((await db.query(
        `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='internal_state.review'`,
        [t],
      )).rows[0].n);
      assert(reviewJobsAgain === 1, `M9：同到期周期重复扫描不应重复入队，实际 ${reviewJobsAgain}`);
      const status1 = await schedulerMod.getSchedulerStatus(t, scanNow, db);
      assert(status1.counts.dueInternalStates === 1, `M9：调度状态计数应过滤停用/归档且仅 1 条：${JSON.stringify(status1.counts)}`);
      assert(status1.nextDue === iso(2 * 3600 * 1000), `M9：nextDue 不应命中已归档/停用用户的更早到期行：${status1.nextDue}`);
      // 清理隔离验证行，避免影响后续 u1 profile 导出条数断言。
      await db.query(
        `DELETE FROM internal_states WHERE tenant_id=$1 AND (agent_id=$2 OR user_id=$3)`,
        [t, archivedAgent, disabledUser],
      );
      // 直接复审（确定性 now）；若 worker 已抢先消费（真实时钟未到期而跳过）也不影响本调用结果。
      const review1 = await svc.reviewInternalStateById(t, dueState.id, scanNow);
      assert(review1.changed && review1.state, `M9：到期复审应变化（清除过期 mood）：${JSON.stringify({ changed: review1.changed, skipped: review1.skipped })}`);
      assert(review1.state.expressiveMood === null && review1.state.nextReviewAt === iso(24 * 3600 * 1000), `M9：复审后 mood/nextReviewAt 异常：${JSON.stringify({ mood: review1.state.expressiveMood, next: review1.state.nextReviewAt })}`);
      const reviewEvent = (await db.query(
        `SELECT payload FROM events WHERE tenant_id=$1 AND aggregate_type='internal_state' AND aggregate_id=$2
         AND event_type='internal_state.updated' ORDER BY aggregate_version DESC LIMIT 1`,
        [t, dueState.id],
      )).rows[0];
      assert(reviewEvent?.payload?.reason === 'scheduled_review', `M9：复审事件 reason 应为 scheduled_review：${JSON.stringify(reviewEvent?.payload)}`);
      const review2 = await svc.reviewInternalStateById(t, dueState.id, scanNow);
      assert(!review2.changed, `M9：无变化复审不应写/涨版本：${JSON.stringify({ changed: review2.changed, skipped: review2.skipped })}`);
      const versionAfterReview = Number((await rawRow(privateScope)).version);
      const review3 = await svc.reviewInternalStateById(t, dueState.id, scanNow);
      assert(!review3.changed && Number((await rawRow(privateScope)).version) === versionAfterReview, 'M9：无变化复审涨版本');
      const notDue = await svc.reviewInternalStateById(t, dueState.id, fixedNow);
      assert(notDue.skipped === 'not_due', `M9：未到期复审应 not_due：${JSON.stringify(notDue)}`);

      // 10) 清理事件：memory.retracted/knowledge.deletion_completed 仅重算已存在行、不创建新行。
      const u2Before = Number((await db.query(`SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`, [t, u2])).rows[0].n);
      assert(u2Before === 0, 'M9：u2 初始不应有状态');
      const cleanMissing = await insertEvents(randomUUID(), 'memory.retracted', randomUUID(), { memoryId: randomUUID() }, { userId: u2, occurredAt: fixedNow });
      const rCleanMissing = await apply(cleanMissing);
      assert(rCleanMissing.handled && !rCleanMissing.changed, `M9：清理事件不应为无状态用户创建行：${JSON.stringify(rCleanMissing)}`);
      assert(Number((await db.query(`SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`, [t, u2])).rows[0].n) === 0, 'M9：清理事件创建了行');
      await db.query(
        `UPDATE knowledge_items
         SET statement='[已删除]', epistemic_status='retracted', evidence_refs='[]'::jsonb, deleted_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [kUser, t],
      );
      const cleanExisting = await insertEvents(randomUUID(), 'knowledge.deletion_completed', kUser, { knowledgeId: kUser }, { userId: u1, occurredAt: fixedNow });
      const rCleanExisting = await apply(cleanExisting);
      assert(rCleanExisting.handled, 'M9：knowledge.deletion_completed 应被处理');
      const viewAfterClean = await getState(privateScope);
      assert(!viewAfterClean.openQuestionRefs.some((q) => q.ref === `knowledge:${kUser}`), `M9：知识删除后开放问题仍含被删知识：${JSON.stringify(viewAfterClean.openQuestionRefs)}`);

      // 10.1) 知识状态事件消费：candidate_updated 纳入、archived/retracted 即时剔除开放问题并涨版本。
      const kArchive = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, statement,
           epistemic_status, visibility_scope, valid_until, updated_at)
         VALUES ($1,$2,$3,$4,$4,'fact','M9_SECRET_KNOWLEDGE_ARCHIVE_BODY','candidate','user',NULL,$5)`,
        [kArchive, t, a, u1, iso(-4 * 3600 * 1000)],
      );
      const versionBeforeKCandidate = Number((await rawRow(privateScope)).version);
      const eKCandidate = await insertEvents(randomUUID(), 'knowledge.candidate_updated', kArchive, { itemId: kArchive }, { occurredAt: fixedNow });
      const rKCandidate = await apply(eKCandidate);
      assert(rKCandidate.handled && rKCandidate.changed, `M9：knowledge.candidate_updated 应更新状态：${JSON.stringify(rKCandidate)}`);
      const viewKCandidate = await getState(privateScope);
      assert(viewKCandidate.openQuestionRefs.some((q) => q.ref === `knowledge:${kArchive}`), `M9：candidate_updated 后开放问题应含该知识：${JSON.stringify(viewKCandidate.openQuestionRefs)}`);
      assert(Number((await rawRow(privateScope)).version) > versionBeforeKCandidate, 'M9：candidate_updated 消费未涨版本');
      await db.query(`UPDATE knowledge_items SET epistemic_status='archived', updated_at=now() WHERE id=$1 AND tenant_id=$2`, [kArchive, t]);
      const versionBeforeKArchived = Number((await rawRow(privateScope)).version);
      const eKArchived = await insertEvents(randomUUID(), 'knowledge.archived', kArchive, { itemId: kArchive }, { occurredAt: fixedNow });
      const rKArchived = await apply(eKArchived);
      assert(rKArchived.handled && rKArchived.changed, `M9：knowledge.archived 应更新状态：${JSON.stringify(rKArchived)}`);
      const viewKArchived = await getState(privateScope);
      assert(!viewKArchived.openQuestionRefs.some((q) => q.ref === `knowledge:${kArchive}`), `M9：archived 知识未即时从开放问题剔除：${JSON.stringify(viewKArchived.openQuestionRefs)}`);
      assert(Number((await rawRow(privateScope)).version) > versionBeforeKArchived, 'M9：archived 消费未涨版本');
      await db.query(`UPDATE knowledge_items SET epistemic_status='retracted', updated_at=now() WHERE id=$1 AND tenant_id=$2`, [kConflicted, t]);
      const eKRetracted = await insertEvents(randomUUID(), 'knowledge.retracted', kConflicted, { itemId: kConflicted }, { occurredAt: fixedNow });
      const rKRetracted = await apply(eKRetracted);
      assert(rKRetracted.handled && rKRetracted.changed, `M9：knowledge.retracted 应更新状态：${JSON.stringify(rKRetracted)}`);
      const viewKRetracted = await getState(privateScope);
      assert(!viewKRetracted.openQuestionRefs.some((q) => q.ref === `knowledge:${kConflicted}`), `M9：retracted 知识未即时从开放问题剔除：${JSON.stringify(viewKRetracted.openQuestionRefs)}`);
      assert(viewKRetracted.nextReviewAt !== null, 'M9：知识撤回后应重算 nextReviewAt');

      // 10.2) 真实 observation 写入 → outbox → Worker 消费 → internal_state 含 observation:<id>。
      const uObs = randomUUID();
      const aObs = randomUUID();
      const convObs = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m9_obs','member')`,
        [uObs, t, `m9_obs_${uObs.slice(0, 8)}`],
      );
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M9 真实观察伙伴')`, [aObs, t]);
      await db.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M9 真实观察')`,
        [convObs, t, aObs, uObs],
      );
      const sentReal = await chatMod.addUserMessage(t, aObs, uObs, convObs, { content: 'M9_REAL_OBS_PATH 真实观察写入' });
      const realObs = (await db.query(
        `SELECT id FROM observations
         WHERE tenant_id=$1 AND user_id=$2 AND session_id=$3 AND source_ref=$4 AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
        [t, uObs, convObs, sentReal.message.id],
      )).rows[0];
      assert(!!realObs?.id, 'M9：真实 chat addUserMessage 未写入 observation');
      const realObsEvent = (await db.query(
        `SELECT event_id FROM events
         WHERE tenant_id=$1 AND event_type='observation.created' AND aggregate_id=$2
         ORDER BY recorded_at DESC LIMIT 1`,
        [t, realObs.id],
      )).rows[0];
      assert(!!realObsEvent?.event_id, 'M9：真实 observation 写入未发出 observation.created 事件');
      const realObsOutbox = (await db.query(
        `SELECT status FROM outbox WHERE tenant_id=$1 AND event_id=$2 LIMIT 1`,
        [t, realObsEvent.event_id],
      )).rows[0];
      assert(!!realObsOutbox, 'M9：observation.created 事件未进入 outbox');
      let realObsStateRow = null;
      for (let i = 0; i < 160; i += 1) {
        const row = (await db.query(
          `SELECT recent_experience_refs, version FROM internal_states
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope='private' AND group_id IS NULL`,
          [t, aObs, uObs],
        )).rows[0];
        if (
          row &&
          Array.isArray(row.recent_experience_refs) &&
          row.recent_experience_refs.some((r) => r.ref === `observation:${realObs.id}`)
        ) {
          realObsStateRow = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert(
        !!realObsStateRow,
        `M9：Worker 未消费真实 observation.created 并写入 internal_state（obs=${realObs.id}）`,
      );
      const realObsInbox = (await db.query(
        `SELECT 1 FROM inbox WHERE consumer_name=$1 AND event_id=$2 AND tenant_id=$3`,
        ['default:internal-state', realObsEvent.event_id, t],
      )).rows[0];
      assert(!!realObsInbox, 'M9：真实 observation.created 未经 Worker inbox 消费');

      // u2 私聊状态（用于验证删除隔离）。
      const eU2 = await insertEvents(randomUUID(), 'chat.user_message', msgU2, { messageId: msgU2 }, { userId: u2, occurredAt: iso(-20 * 60 * 1000) });
      const rU2 = await apply(eU2);
      assert(rU2.handled && rU2.changed, `M9：u2 状态创建失败：${JSON.stringify(rU2)}`);

      // 11) 导出覆盖：profile 导出包含本人全部 internal_states 行，且不含正文/不含他人状态。
      const expU1 = await exportMod.requestExport(t, u1, ['profile']);
      let expRow = null;
      for (let i = 0; i < 100; i += 1) {
        expRow = (await db.query(`SELECT status FROM privacy_exports WHERE id=$1 AND tenant_id=$2`, [expU1.id, t])).rows[0];
        if (expRow?.status === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert(expRow?.status === 'succeeded', `M9：profile 导出未完成：${JSON.stringify(expRow)}`);
      const expFile = await exportMod.getExportFile(t, u1, expU1.id);
      const expJson = JSON.parse(await readFile(expFile.filePath, 'utf8'));
      assert(Array.isArray(expJson.internalStates) && expJson.internalStates.length === 2, `M9：profile 导出应含本人 2 条状态，实际 ${JSON.stringify(expJson.internalStates?.length)}`);
      assert(
        expJson.internalStates.some((s) => s.visibility_scope === 'group' && s.group_id === group1) &&
          expJson.internalStates.some((s) => s.visibility_scope === 'private'),
        `M9：profile 导出缺少 private/group 行：${JSON.stringify(expJson.internalStates.map((s) => [s.visibility_scope, s.group_id]))}`,
      );
      assert(!expJson.internalStates.some((s) => s.last_event_id === eU2.event_id), 'M9：导出混入他人状态');
      for (const key of ['id', 'tenant_id', 'agent_id', 'user_id', 'created_at', 'updated_at']) {
        assert(
          expJson.internalStates.every((s) => typeof s[key] === 'string' && s[key].length > 0),
          `M9：profile 导出 internalStates 缺少字段 ${key}：${JSON.stringify(Object.keys(expJson.internalStates[0] ?? {}))}`,
        );
      }
      const expU2 = await exportMod.requestExport(t, u2, ['profile']);
      for (let i = 0; i < 100; i += 1) {
        expRow = (await db.query(`SELECT status FROM privacy_exports WHERE id=$1 AND tenant_id=$2`, [expU2.id, t])).rows[0];
        if (expRow?.status === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const expU2File = await exportMod.getExportFile(t, u2, expU2.id);
      const expU2Json = JSON.parse(await readFile(expU2File.filePath, 'utf8'));
      assert(Array.isArray(expU2Json.internalStates) && expU2Json.internalStates.length === 1 && expU2Json.internalStates[0].last_event_id === eU2.event_id, `M9：u2 导出应只含本人 1 条状态：${JSON.stringify(expU2Json.internalStates)}`);
      const exportRaw = JSON.stringify(expJson);
      for (const secret of ['M9_SECRET_PRIVATE_BODY', 'M9_SECRET_GROUP_BODY', 'M9_SECRET_OBS_BODY', 'M9_SECRET_GOAL_BODY', 'M9_SECRET_KNOWLEDGE_USER_BODY']) {
        assert(!exportRaw.includes(secret), `M9：导出泄露正文标记 ${secret}`);
      }

      // 12) 无原文泄露：internal_states/事件 payload/审计 metadata 均不含任何 M9_SECRET_* 正文标记。
      const stateRowsRaw = (await db.query(`SELECT row_to_json(s)::text AS j FROM internal_states s WHERE tenant_id=$1`, [t])).rows.map((r) => r.j).join('\n');
      const eventPayloads = (await db.query(`SELECT payload::text AS p FROM events WHERE tenant_id=$1 AND event_type LIKE 'internal_state.%'`, [t])).rows.map((r) => r.p).join('\n');
      const auditMeta = (await db.query(`SELECT metadata_redacted::text AS m FROM audit_records WHERE tenant_id=$1 AND target_type='internal_state'`, [t])).rows.map((r) => r.m).join('\n');
      for (const text of [stateRowsRaw, eventPayloads, auditMeta]) {
        assert(!text.includes('M9_SECRET_'), 'M9：内部状态/事件/审计泄露了原始正文');
      }
      const eventPayloadObj = (await db.query(`SELECT payload FROM events WHERE tenant_id=$1 AND event_type='internal_state.updated' ORDER BY recorded_at DESC LIMIT 1`, [t])).rows[0]?.payload;
      assert(eventPayloadObj && !('content' in eventPayloadObj) && !('statement' in eventPayloadObj) && !('text' in eventPayloadObj), `M9：事件 payload 含禁止字段：${JSON.stringify(Object.keys(eventPayloadObj ?? {}))}`);

      // 13a) 单伙伴删除范围：两个伙伴中删除一个，仅清理目标 agent_id 的内部状态，另一个伙伴的状态必须保留。
      const a2 = randomUUID();
      const convA2 = randomUUID();
      const msgA2 = randomUUID();
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M9 第二伙伴')`, [a2, t]);
      await db.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M9 第二伙伴会话')`,
        [convA2, t, a2, u1],
      );
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content, visibility_scope, owner_user_id)
         VALUES ($1,$2,$3,'user','M9_SECRET_A2_BODY 第二伙伴消息','private',$4)`,
        [msgA2, t, convA2, u1],
      );
      const eA2 = await insertEvents(randomUUID(), 'chat.user_message', msgA2, { messageId: msgA2 }, { occurredAt: iso(-5 * 60 * 1000) });
      const rA2 = await apply(eA2);
      assert(rA2.handled && rA2.changed, `M9：第二伙伴状态创建失败：${JSON.stringify(rA2)}`);
      const countStates = async (aid, uid) =>
        Number((await db.query(
          `SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
          [t, aid, uid],
        )).rows[0].n);
      const a2Before = await countStates(a2, u1);
      const aBefore = await countStates(a, u1);
      assert(a2Before === 1 && aBefore >= 2, `M9：删除前状态计数异常：a2=${a2Before}, a=${aBefore}`);
      const delAgentReq = await agentMod.deleteAgent(t, u1, a2, { confirmName: 'M9 第二伙伴' });
      let delAgentRow = null;
      for (let i = 0; i < 150; i += 1) {
        delAgentRow = (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delAgentReq.id, t])).rows[0];
        if (delAgentRow && ['completed', 'failed'].includes(delAgentRow.status)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert(delAgentRow?.status === 'completed', `M9：单伙伴删除传播未完成：${JSON.stringify(delAgentRow)}`);
      assert(Number(delAgentRow.receipt?.counts?.internalStates ?? 0) === a2Before, `M9：单伙伴删除内部状态回执应仅计目标伙伴：${JSON.stringify(delAgentRow.receipt?.counts)}`);
      const a2After = await countStates(a2, u1);
      const aAfterAgentDel = await countStates(a, u1);
      const u2AfterAgentDel = await countStates(a, u2);
      assert(a2After === 0, `M9：删除伙伴后目标伙伴内部状态残留 ${a2After} 行`);
      assert(aAfterAgentDel === aBefore, `M9：删除一个伙伴误清同一用户其他伙伴内部状态：删除前 ${aBefore}，删除后 ${aAfterAgentDel}`);
      assert(u2AfterAgentDel === 1, `M9：单伙伴删除影响其他用户状态，剩余 ${u2AfterAgentDel} 行`);

      // 13b) 账户级全量删除：清空 u1 全部可见域（含 group）内部状态并回执计数；u2 不受影响。
      const delReq = await deletionMod.requestDeletion(t, u1, { types: ['all'], all: true });
      let delRow = null;
      for (let i = 0; i < 150; i += 1) {
        delRow = (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delReq.id, t])).rows[0];
        if (delRow && ['completed', 'failed'].includes(delRow.status)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert(delRow?.status === 'completed', `M9：账户级删除传播未完成：${JSON.stringify(delRow)}`);
      assert(Number(delRow.receipt?.counts?.internalStates ?? 0) >= 2, `M9：账户级删除回执 internalStates 计数异常：${JSON.stringify(delRow.receipt?.counts)}`);
      const u1AfterDel = Number((await db.query(`SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`, [t, u1])).rows[0].n);
      const u2AfterDel = Number((await db.query(`SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`, [t, u2])).rows[0].n);
      assert(u1AfterDel === 0, `M9：账户级删除后 u1 内部状态残留 ${u1AfterDel} 行`);
      assert(u2AfterDel === 1, `M9：删除 u1 误删 u2 内部状态，剩余 ${u2AfterDel} 行`);
      // 删除后新到的事件不得为已删除用户重建状态（清理类事件只删已有；普通事件若无新权威行也无法重建）。
      const afterDelGet = await getState(privateScope);
      assert(afterDelGet === null, `M9：删除后仍可读取 u1 状态：${JSON.stringify(afterDelGet)}`);
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end();
    }
  }

  // ---------- 5.14) M10 动机引擎（隔离租户，真实 PostgreSQL） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const load = (rel) => import(pathToFileURL(join(root, 'apps/server/dist', `${rel}.js`)).href);
    const poolMod = await load('db/pool');
    const outboxMod = await load('events/outbox');
    const svc = await load('domain/motivation-service');
    const rules = await load('domain/motivation-rules');
    const schedMod = await load('domain/scheduler-service');
    const delMod = await load('privacy/deletion-service');
    const exportMod = await load('privacy/export-service');
    const planMod = await load('domain/planning-service');
    const knowMod = await load('knowledge/knowledge-service');
    const agentMod = await load('domain/agent-service');
    const goalMod = await load('domain/goal-relationship-service');
    const { readFile } = await import('node:fs/promises');
    const { withTransaction } = poolMod;

    const t = randomUUID();
    const a1 = randomUUID();
    const a2 = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const uDel = randomUUID();
    const rU1 = randomUUID();
    const rU2 = randomUUID();
    const rA2 = randomUUID();
    const obsId = randomUUID();
    const now = new Date();
    const iso = (offsetMs = 0) => new Date(now.getTime() + offsetMs).toISOString();

    const insertEvent = async (eventId, type, aggregateId, payload, opts = {}) => {
      const agentId = opts.agentId === undefined ? a1 : opts.agentId;
      const userId = opts.userId === undefined ? u1 : opts.userId;
      const at = opts.at ?? now;
      await db.query(
        `INSERT INTO events(event_id, schema_version, event_type, tenant_id, agent_id, user_id,
           aggregate_type, aggregate_id, aggregate_version, partition_key, occurred_at, recorded_at, producer, payload)
         VALUES ($1,1,$2,$3,$4,$5,'m10_test',$6,1,$7,$8,$8,'integration-m10',$9::jsonb)`,
        [eventId, type, t, agentId, userId, aggregateId, `m10:${aggregateId}`, at, JSON.stringify(payload)],
      );
      return {
        event_id: eventId,
        event_type: type,
        tenant_id: t,
        agent_id: agentId,
        user_id: userId,
        aggregate_id: aggregateId,
        aggregate_version: 1,
        payload,
      };
    };
    const applyMot = (ev, at = now) =>
      withTransaction((client) => svc.applyMotivationEvent(client, ev, { now: at }));
    const candidatesFor = async (where = '', params = []) =>
      (await db.query(
        `SELECT * FROM motivation_candidates WHERE tenant_id=$1 ${where} ORDER BY created_at, id`,
        [t, ...params],
      )).rows;

    try {
      // 迁移与约束真实存在。
      const reg = (await db.query(`SELECT to_regclass('motivation_candidates') AS name`)).rows[0];
      assert(reg?.name === 'motivation_candidates', `M10：0031 未创建 motivation_candidates：${JSON.stringify(reg)}`);
      const idxRows = (await db.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename='motivation_candidates'`)).rows;
      assert(
        idxRows.some(
          (r) =>
            r.indexname === 'motivation_candidates_active_uidx' &&
            /UNIQUE/i.test(r.indexdef) &&
            /COALESCE\(group_id/i.test(r.indexdef) &&
            /candidate.*linked.*deferred/i.test(r.indexdef),
        ),
        `M10：活跃唯一索引异常：${JSON.stringify(idxRows)}`,
      );
      assert(idxRows.some((r) => r.indexname === 'motivation_candidates_due_idx'), 'M10：缺少到期索引');
      assert(idxRows.some((r) => r.indexname === 'motivation_candidates_goal_idx'), 'M10：缺少 goal 索引');
      const goalCheck = (await db.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE conrelid='goals'::regclass AND conname='goals_motivation_check'`,
      )).rows[0]?.def ?? '';
      for (const m of ['curiosity', 'user_request', 'uncertainty_reduction', 'interest_exploration', 'commitment', 'strategy_improvement']) {
        assert(goalCheck.includes(m), `M10：goals_motivation_check 缺少 ${m}：${goalCheck}`);
      }
      const mig = (await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0031%'`)).rows;
      assert(mig.length === 1, `M10：schema_migrations 未记录 0031：${JSON.stringify(mig)}`);
      const mig32 = (await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0032%'`)).rows;
      assert(mig32.length === 1, `M10：schema_migrations 未记录 0032：${JSON.stringify(mig32)}`);
      const mig33 = (await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0033%'`)).rows;
      assert(mig33.length === 1, `M10：schema_migrations 未记录 0033：${JSON.stringify(mig33)}`);
      const digestCol = (await db.query(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema='public' AND table_name='knowledge_items' AND column_name='evidence_digest'`,
      )).rows;
      assert(digestCol.length === 1 && digestCol[0].data_type === 'text', `M10：0033 未创建 knowledge_items.evidence_digest：${JSON.stringify(digestCol)}`);
      const reviewCols = (await db.query(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_schema='public' AND table_name='motivation_candidates'
           AND column_name IN ('next_review_at','review_deadline') ORDER BY column_name`,
      )).rows;
      assert(
        reviewCols.length === 2 && reviewCols.every((c) => c.is_nullable === 'NO'),
        `M10：0032 后候选时间列必须 NOT NULL：${JSON.stringify(reviewCols)}`,
      );
      const draftApplied = (await db.query(`SELECT 1 FROM schema_migrations WHERE version LIKE '0028%'`)).rows;
      assert(draftApplied.length === 0, 'M10：禁用草稿 0028 不应被应用');

      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M10 动机引擎定向集成')`, [t]);
      for (const [uid, tag, role] of [
        [u1, 'owner', 'owner'],
        [u2, 'member', 'member'],
        [uDel, 'delete', 'member'],
      ]) {
        await db.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m10_int',$4)`,
          [uid, t, `m10_${tag}_${uid.slice(0, 8)}`, role],
        );
      }
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M10 伙伴')`, [a1, t]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M10 第二伙伴')`, [a2, t]);
      await db.query(
        `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES
           ($1,$4,$5,$6),($2,$4,$5,$7),($3,$4,$8,$6)`,
        [rU1, rU2, rA2, t, a1, u1, u2, a2],
      );
      await db.query(
        `INSERT INTO observations(id, tenant_id, agent_id, user_id, owner_user_id, modality,
           observation_type, content, provenance_type, observed_at, visibility_scope)
         VALUES ($1,$2,$3,$4,$4,'text','m10_observation','{"text":"M10_SECRET_OBS_BODY"}'::jsonb,
           'user_input',$5,'private')`,
        [obsId, t, a1, u1, now],
      );
      // 隔离租户的 fake 连接与默认 llm.chat 路由，供真实知识抽取/兴趣复审链路使用。
      const m10ConnId = randomUUID();
      const m10RouteId = randomUUID();
      await db.query(
        `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
         VALUES ($1,$2,'m10-fake','M10 Fake Provider','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
        [m10ConnId, t],
      );
      await db.query(
        `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
         VALUES ($1,$2,'m10-llm-default','llm.chat',$3,'fake-deterministic',true)`,
        [m10RouteId, t, m10ConnId],
      );

      // 1) user_request：真实 createUserGoal 事务显式写三字段 + outbox → Worker motivation-engine → linked 候选；
      // 同 Goal 去重；Goal 关闭 → expired；终态 7 天冷却。
      const createdUserGoal = await goalMod.createUserGoal(t, a1, u1, {
        title: 'M10 用户请求目标',
        description: 'M10_SECRET_GOAL_DESC',
        priority: 70,
      });
      const g1 = createdUserGoal.id;
      assert(
        createdUserGoal.state === 'active' &&
          createdUserGoal.motivation === 'user_request' &&
          createdUserGoal.initiatedBy === 'user' &&
          Array.isArray(createdUserGoal.interestRefs) &&
          createdUserGoal.interestRefs.length === 0,
        `M10：createUserGoal 未显式保留三字段或状态异常：${JSON.stringify(createdUserGoal)}`,
      );
      let cUser = null;
      for (let i = 0; i < 160; i += 1) {
        cUser = (await candidatesFor(`AND goal_id=$2`, [g1]))[0];
        if (cUser?.state === 'linked') break;
        await sleep(200);
      }
      assert(
        cUser &&
          cUser.motivation === 'user_request' &&
          cUser.initiated_by === 'user' &&
          cUser.state === 'linked' &&
          cUser.question === rules.normalizeQuestionText('M10 用户请求目标') &&
          Array.isArray(cUser.evidence_refs) &&
          cUser.evidence_refs.includes(`goal:${g1}`),
        `M10：user_request 候选异常：${JSON.stringify(cUser)}`,
      );
      const eUserDup = await insertEvent(randomUUID(), 'goal.proposed', g1, { origin: 'user_request' });
      await applyMot(eUserDup);
      assert((await candidatesFor(`AND goal_id=$2`, [g1])).length === 1, 'M10：同 Goal 不应产生多个活跃候选');
      await db.query(`UPDATE goals SET state='completed', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [g1, t]);
      const eCompleted = await insertEvent(randomUUID(), 'goal.completed', g1, { toState: 'completed' });
      await applyMot(eCompleted);
      cUser = (await candidatesFor(`AND goal_id=$2`, [g1]))[0];
      assert(cUser.state === 'expired' && cUser.reason_code === 'goal_completed', `M10：goal.completed 关闭异常：${JSON.stringify(cUser)}`);
      const g2 = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 用户请求目标',50)`,
        [g2, t, a1, u1],
      );
      const eSuppressed = await insertEvent(randomUUID(), 'goal.proposed', g2, { origin: 'user_request' });
      const rSuppressed = await applyMot(eSuppressed);
      assert(rSuppressed.action === 'candidate_suppressed_terminal', `M10：终态冷却未抑制重建：${JSON.stringify(rSuppressed)}`);
      assert((await candidatesFor(`AND goal_id=$2`, [g2])).length === 0, 'M10：终态冷却期间仍创建候选');
      const suppressedAudit = (await db.query(
        `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='motivation.suppressed_terminal' AND target_id=$2`,
        [t, cUser.id],
      )).rows;
      assert(suppressedAudit.length >= 1, 'M10：终态抑制缺少审计');

      // 1.1) goal.blocked + budget_exceeded：保持 linked，停止后续新候选/新 Goal 循环。
      const gBlock = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 预算阻断目标',40)`,
        [gBlock, t, a1, u1],
      );
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gBlock, { origin: 'user_request' }));
      await applyMot(await insertEvent(randomUUID(), 'goal.blocked', gBlock, { reason: 'budget_exceeded', toState: 'blocked' }));
      const cBlock = (await candidatesFor(`AND goal_id=$2`, [gBlock]))[0];
      assert(cBlock?.state === 'linked' && cBlock?.reason_code === 'goal_budget_exceeded', `M10：budget_exceeded 应保持 linked 并写原因：${JSON.stringify(cBlock)}`);

      // 1.2) goal.proposed 乱序/重放防护：终态 Goal 的迟到事件不创建候选；同名不同 Goal 各自得到独立候选。
      const gLateTerminal = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','completed','M10 迟到终态目标',50)`,
        [gLateTerminal, t, a1, u1],
      );
      const rLateTerminal = await applyMot(
        await insertEvent(randomUUID(), 'goal.proposed', gLateTerminal, { origin: 'user_request' }),
      );
      assert(
        rLateTerminal.handled && rLateTerminal.action === 'ignored_goal_terminal',
        `M10：终态 Goal 迟到 goal.proposed 未忽略：${JSON.stringify(rLateTerminal)}`,
      );
      assert(
        (await candidatesFor(`AND goal_id=$2`, [gLateTerminal])).length === 0,
        'M10：终态 Goal 迟到 goal.proposed 不应创建候选',
      );

      const gSameA = randomUUID();
      const gSameB = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 同名用户目标',50),
                ($5,$2,$3,$4,'user_request','proposed','M10 同名用户目标',50)`,
        [gSameA, t, a1, u1, gSameB],
      );
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gSameA, { origin: 'user_request' }));
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gSameB, { origin: 'user_request' }));
      const sameCands = await candidatesFor(`AND goal_id = ANY($2::uuid[])`, [[gSameA, gSameB]]);
      const sameA = sameCands.find((c) => c.goal_id === gSameA);
      const sameB = sameCands.find((c) => c.goal_id === gSameB);
      assert(
        sameCands.length === 2 &&
          sameA &&
          sameB &&
          sameA.id !== sameB.id &&
          sameA.question === sameB.question &&
          sameA.question_key !== sameB.question_key &&
          sameA.state === 'linked' &&
          sameB.state === 'linked',
        `M10：同名不同 Goal 应得到独立候选且不改写 goal_id：${JSON.stringify(sameCands.map((c) => [c.id, c.goal_id, c.question_key]))}`,
      );
      // 重复投递各自不增建、不覆盖 goal_id。
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gSameA, { origin: 'user_request' }));
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gSameB, { origin: 'user_request' }));
      const sameAfterReplay = await candidatesFor(`AND goal_id = ANY($2::uuid[])`, [[gSameA, gSameB]]);
      assert(
        sameAfterReplay.length === 2 &&
          sameAfterReplay.some((c) => c.id === sameA.id && c.goal_id === gSameA) &&
          sameAfterReplay.some((c) => c.id === sameB.id && c.goal_id === gSameB),
        `M10：同名 Goal 重复投递不应增建或改写 goal_id：${JSON.stringify(sameAfterReplay.map((c) => [c.id, c.goal_id]))}`,
      );
      // 完成 A、取消 B：两条关联独立关闭。
      await db.query(`UPDATE goals SET state='completed', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [gSameA, t]);
      await applyMot(await insertEvent(randomUUID(), 'goal.completed', gSameA, { toState: 'completed' }));
      await db.query(`UPDATE goals SET state='cancelled', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [gSameB, t]);
      await applyMot(await insertEvent(randomUUID(), 'goal.cancelled', gSameB, { toState: 'cancelled' }));
      const sameAfterClose = await candidatesFor(`AND id = ANY($2::uuid[])`, [[sameA.id, sameB.id]]);
      const closedA = sameAfterClose.find((c) => c.id === sameA.id);
      const closedB = sameAfterClose.find((c) => c.id === sameB.id);
      assert(
        sameAfterClose.length === 2 &&
          closedA?.state === 'expired' &&
          closedA?.reason_code === 'goal_completed' &&
          closedA?.goal_id === gSameA &&
          closedB?.state === 'revoked' &&
          closedB?.reason_code === 'goal_cancelled' &&
          closedB?.goal_id === gSameB,
        `M10：同名 Goal 完成/取消应各自独立关闭候选：${JSON.stringify({ closedA, closedB })}`,
      );

      // 2) uncertainty_reduction：knowledge.conflicted → 候选 → motivation.link Worker → proposed Goal；知识状态关闭。
      const k1 = randomUUID();
      const kOther = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 咖啡','饮用时间','M10_SECRET_KNOWLEDGE_CONFLICT 正文','conflicted',$5::jsonb,'user',1),
                ($6,$2,$3,$4,$4,'fact','M10 咖啡','饮用时间','M10 另一陈述','supported','[]'::jsonb,'user',1)`,
        [k1, t, a1, u1, JSON.stringify([obsId]), kOther],
      );
      await db.query(
        `INSERT INTO knowledge_relations(id, tenant_id, from_knowledge_id, to_knowledge_id, relation_type, reason)
         VALUES ($1,$2,$3,$4,'contradicts','M10 定向冲突')`,
        [randomUUID(), t, k1, kOther],
      );
      const rKC = await applyMot(
        await insertEvent(randomUUID(), 'knowledge.conflicted', k1, { itemId: k1, toStatus: 'conflicted' }),
      );
      assert(rKC.handled && rKC.changed, `M10：knowledge.conflicted 未生成候选：${JSON.stringify(rKC)}`);
      let kCand = null;
      let kGoal = null;
      for (let i = 0; i < 160; i += 1) {
        kCand = (await candidatesFor(`AND motivation='uncertainty_reduction' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`knowledge:${k1}`]),
        ]))[0];
        if (kCand?.goal_id) {
          kGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [kCand.goal_id, t])).rows[0];
          if (kGoal?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(kCand && kGoal, `M10：知识冲突候选未经 Worker 关联 proposed Goal：${JSON.stringify({ kCand, kGoal })}`);
      assert(
        kCand.state === 'linked' &&
          kCand.motivation === 'uncertainty_reduction' &&
          kCand.initiated_by === 'agent' &&
          kGoal.origin === 'curiosity' &&
          kGoal.motivation === 'uncertainty_reduction' &&
          kGoal.initiated_by === 'agent' &&
          kGoal.state === 'proposed',
        `M10：知识冲突 Goal 字段异常：${JSON.stringify({ kCand, kGoal })}`,
      );
      const kGoalEvidence = Array.isArray(kGoal.evidence_refs) ? kGoal.evidence_refs : [];
      assert(
        kGoalEvidence.includes(obsId) && kGoalEvidence.every((x) => /^[0-9a-f-]{36}$/i.test(x)),
        `M10：Goal evidence_refs 必须解析为真实 UUID：${JSON.stringify(kGoalEvidence)}`,
      );
      const links = (await db.query(
        `SELECT payload::text AS payload, aggregate_id FROM events WHERE tenant_id=$1 AND event_type='goal.proposed' AND aggregate_id=$2`,
        [t, kGoal.id],
      )).rows;
      assert(links.length === 1 && links[0].payload.includes('sourceCandidateId'), 'M10：关联 Goal 缺少 sourceCandidateId');
      const rKS = await applyMot(await insertEvent(randomUUID(), 'knowledge.supported', k1, { itemId: k1, toStatus: 'supported' }));
      assert(rKS.handled && rKS.changed, `M10：knowledge.supported 未关闭候选：${JSON.stringify(rKS)}`);
      kCand = (await candidatesFor(`AND id=$2`, [kCand.id]))[0];
      assert(kCand.state === 'expired' && kCand.reason_code === 'resolved', `M10：冲突消解候选状态异常：${JSON.stringify(kCand)}`);

      // 2.1) 生命周期消费者真实 Worker 路径：outbox knowledge.retracted → inbox → 候选 revoked。
      const k2 = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 茶','冲泡温度','M10_SECRET_KNOWLEDGE_RETRACT 正文','conflicted','[]'::jsonb,'user',1)`,
        [k2, t, a1, u1],
      );
      await applyMot(await insertEvent(randomUUID(), 'knowledge.conflicted', k2, { itemId: k2, toStatus: 'conflicted' }));
      const cK2 = (await candidatesFor(`AND evidence_refs @> $2::jsonb`, [JSON.stringify([`knowledge:${k2}`])]))[0];
      assert(!!cK2, 'M10：第二个冲突候选未创建');
      const retractEventId = await withTransaction((client) =>
        outboxMod.appendEvent(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          eventType: 'knowledge.retracted',
          aggregateType: 'knowledge_item',
          aggregateId: k2,
          aggregateVersion: 2,
          idempotencyKey: `m10-it-retracted:${k2}`,
          payload: { itemId: k2, toStatus: 'retracted', reason: 'integration' },
        }),
      );
      let retractedCand = null;
      let retractInbox = null;
      for (let i = 0; i < 160; i += 1) {
        retractedCand = (await candidatesFor(`AND id=$2`, [cK2.id]))[0];
        retractInbox = (await db.query(
          `SELECT 1 FROM inbox WHERE consumer_name='default:motivation-engine' AND event_id=$1 AND tenant_id=$2`,
          [retractEventId, t],
        )).rows[0];
        if (retractedCand?.state === 'revoked' && retractInbox) break;
        await sleep(200);
      }
      assert(retractInbox, 'M10：knowledge.retracted 未经 Worker motivation-engine inbox 消费');
      assert(
        retractedCand?.state === 'revoked' && retractedCand?.reason_code === 'evidence_withdrawn',
        `M10：知识撤回未即时关闭候选：${JSON.stringify(retractedCand)}`,
      );

      // 2.2) P1-01：真实知识抽取 → 冲突判定 → 候选 → proposed Goal；证据可追溯、重复消费不增建、来源撤回拒绝旧证据、缺证据补齐后按版本重试。
      const mkExtractSource = async (suffix, text) => {
        const sourceId = randomUUID();
        const observationId = randomUUID();
        await db.query(
          `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url,
             title, visibility_scope, source_status, content_hash)
           VALUES ($1,$2,$3,$4,'user','web',$5,$6,'user','available',$7)`,
          [
            sourceId,
            t,
            a1,
            u1,
            `https://example.invalid/m10-${t.slice(0, 8)}-${suffix}`,
            `M10 真实抽取来源 ${suffix}`,
            `m10-real-hash-${sourceId}`,
          ],
        );
        await db.query(
          `INSERT INTO observations(id, tenant_id, agent_id, user_id, owner_user_id, modality, observation_type, content,
             provenance_type, observed_at, source_ref, visibility_scope)
           VALUES ($1,$2,$3,$4,$4,'text','m10_real_extract',$5::jsonb,'user_input',$6,$7,'private')`,
          [observationId, t, a1, u1, JSON.stringify({ text }), now, `m10-extract:${suffix}`],
        );
        return { sourceId, observationId };
      };
      const realSrc1 = await mkExtractSource('r1', '咖啡适宜温度是九十度。');
      const realEx1 = await knowMod.extractKnowledgeForJob(t, {
        sourceId: realSrc1.sourceId,
        observationId: realSrc1.observationId,
        actorUserId: u1,
        correlationId: null,
      });
      assert(realEx1.created >= 1, `M10：真实知识抽取未创建条目：${JSON.stringify(realEx1)}`);
      let realItem1 = null;
      let realEv1 = null;
      for (let i = 0; i < 150; i += 1) {
        const rows = (await db.query(
          `SELECT k.id, k.epistemic_status, e.id AS evidence_id
           FROM knowledge_items k
           JOIN knowledge_evidence e ON e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id
           WHERE k.tenant_id=$1 AND e.external_source_id=$2 AND k.deleted_at IS NULL
           ORDER BY k.created_at, e.created_at`,
          [t, realSrc1.sourceId],
        )).rows;
        if (rows[0]?.epistemic_status === 'supported') {
          realItem1 = rows[0];
          realEv1 = rows[0];
          break;
        }
        await sleep(200);
      }
      assert(realItem1 && realEv1, `M10：真实抽取的首条知识未完成验证：${JSON.stringify(realItem1)}`);

      const realSrc2 = await mkExtractSource('r2', '咖啡适宜温度是七十五度。');
      const realEx2 = await knowMod.extractKnowledgeForJob(t, {
        sourceId: realSrc2.sourceId,
        observationId: realSrc2.observationId,
        actorUserId: u1,
        correlationId: null,
      });
      assert(realEx2.created >= 1, `M10：第二条真实知识抽取未创建条目：${JSON.stringify(realEx2)}`);
      let realItem2 = null;
      let realEv2 = null;
      let realCand = null;
      let realGoal = null;
      for (let i = 0; i < 200; i += 1) {
        if (!realItem2 || realItem2.epistemic_status !== 'conflicted') {
          const rows = (await db.query(
            `SELECT k.id, k.epistemic_status, e.id AS evidence_id
             FROM knowledge_items k
             JOIN knowledge_evidence e ON e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id
             WHERE k.tenant_id=$1 AND e.external_source_id=$2 AND k.deleted_at IS NULL
             ORDER BY k.created_at, e.created_at`,
            [t, realSrc2.sourceId],
          )).rows;
          if (rows[0]) {
            realItem2 = rows[0];
            realEv2 = rows[0];
          }
        }
        if (realItem2?.epistemic_status === 'conflicted') {
          realCand = (await candidatesFor(`AND motivation='uncertainty_reduction' AND evidence_refs @> $2::jsonb`, [
            JSON.stringify([`knowledge:${realItem2.id}`]),
          ]))[0];
          if (realCand?.goal_id) {
            realGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [realCand.goal_id, t])).rows[0];
            if (realGoal?.state === 'proposed') break;
          }
        }
        await sleep(200);
      }
      assert(
        realItem2?.epistemic_status === 'conflicted',
        `M10：真实冲突判定未将第二条知识置为 conflicted：${JSON.stringify(realItem2)}`,
      );
      assert(
        realCand && realGoal && realCand.state === 'linked' && realGoal.state === 'proposed' &&
          realGoal.origin === 'curiosity' && realGoal.motivation === 'uncertainty_reduction' && realGoal.initiated_by === 'agent',
        `M10：真实知识冲突未形成 linked 候选与 proposed Goal：${JSON.stringify({ realCand, realGoal })}`,
      );
      const realGoalEvidence = Array.isArray(realGoal.evidence_refs) ? realGoal.evidence_refs : [];
      assert(
        realGoalEvidence.includes(realEv2.evidence_id) && realGoalEvidence.every((x) => /^[0-9a-f-]{36}$/i.test(x)),
        `M10：真实 knowledge_evidence 证据未被动机校验解析进 Goal：${JSON.stringify({ realGoalEvidence, evId: realEv2.evidence_id })}`,
      );
      assert(
        !realGoalEvidence.includes(realSrc2.observationId) ||
          realGoalEvidence.every((id) => id === realEv2.evidence_id || id === realSrc2.observationId),
        `M10：Goal 证据引用异常：${JSON.stringify(realGoalEvidence)}`,
      );
      const realConfEvent = (await db.query(
        `SELECT * FROM events WHERE tenant_id=$1 AND event_type='knowledge.conflicted' AND aggregate_id=$2 ORDER BY recorded_at DESC LIMIT 1`,
        [t, realItem2.id],
      )).rows[0];
      assert(!!realConfEvent, 'M10：真实冲突判定未写入 knowledge.conflicted 事件');
      const realReplay = await applyMot({
        event_id: realConfEvent.event_id,
        event_type: realConfEvent.event_type,
        tenant_id: realConfEvent.tenant_id,
        agent_id: realConfEvent.agent_id,
        user_id: realConfEvent.user_id,
        aggregate_id: realConfEvent.aggregate_id,
        aggregate_version: realConfEvent.aggregate_version,
        payload: realConfEvent.payload,
      });
      assert(realReplay.handled, `M10：重复消费知识冲突事件未处理：${JSON.stringify(realReplay)}`);
      const replayedRealCand = (await candidatesFor(`AND id=$2`, [realCand.id]))[0];
      assert(
        replayedRealCand?.state === 'linked' && replayedRealCand?.goal_id === realGoal.id,
        `M10：重复消费知识冲突事件不应改写已关联 Goal：${JSON.stringify(replayedRealCand)}`,
      );
      assert(
        (await candidatesFor(`AND motivation='uncertainty_reduction' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`knowledge:${realItem2.id}`]),
        ])).length === 1,
        'M10：重复消费真实知识冲突事件不得新增候选',
      );
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
          [t, a1, u1, realCand.question],
        )).rows[0].n) === 1,
        'M10：重复消费真实知识冲突事件不得新增 Goal',
      );

      // 来源撤回后拒绝旧证据（不再只凭 UUID 形态通过）。
      await db.query(
        `UPDATE external_sources SET source_status='deleted', deleted_at=now(), updated_at=now() WHERE id=$1 AND tenant_id=$2`,
        [realSrc2.sourceId, t],
      );
      const withdrawnQuestion = rules.buildUncertaintyQuestion('M10 撤回校验', '温度');
      const withdrawnUp = await withTransaction((client) =>
        svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: withdrawnQuestion,
          stopCondition: rules.defaultStopCondition('uncertainty_reduction', realItem2.id.slice(0, 24)),
          evidenceRefs: [`knowledge:${realItem2.id}`],
          evidenceVersionMeta: [realItem2.id, 'withdrawn-source'],
          priority: 50,
          state: 'candidate',
          nextReviewAt: new Date(now.getTime() + 24 * 3600 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
          now,
          enqueueLink: false,
        }),
      );
      const withdrawnLink = await withTransaction((client) =>
        svc.linkMotivationCandidateInTx(client, t, withdrawnUp.row.id, now),
      );
      const withdrawnCand = (await candidatesFor(`AND id=$2`, [withdrawnUp.row.id]))[0];
      assert(
        withdrawnLink.status === 'unresolved_evidence' &&
          withdrawnCand?.state === 'candidate' &&
          withdrawnCand?.reason_code === 'evidence_unresolved' &&
          !withdrawnCand?.goal_id,
        `M10：来源撤回后旧证据仍被接受：${JSON.stringify({ withdrawnLink, withdrawnCand })}`,
      );
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
          [t, a1, u1, withdrawnQuestion],
        )).rows[0].n) === 0,
        'M10：来源撤回后不应新建 Goal',
      );

      // 先缺证据（unresolved），补齐 knowledge_evidence 后通过 evidence_version 变更重试成功。
      const kMissing = randomUUID();
      const missingEv = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 缺证据主题','条件','M10 缺证据陈述','conflicted',$5::jsonb,'user',1)`,
        [kMissing, t, a1, u1, JSON.stringify([missingEv])],
      );
      const missingQuestion = rules.buildUncertaintyQuestion('M10 缺证据主题', '条件');
      const missingStop = rules.defaultStopCondition('uncertainty_reduction', kMissing.slice(0, 24));
      const missingUp1 = await withTransaction((client) =>
        svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: missingQuestion,
          stopCondition: missingStop,
          evidenceRefs: [`knowledge:${kMissing}`],
          evidenceVersionMeta: [kMissing, 'v1'],
          priority: 50,
          state: 'candidate',
          nextReviewAt: new Date(now.getTime() + 24 * 3600 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
          now,
          enqueueLink: false,
        }),
      );
      const missingLink1 = await withTransaction((client) =>
        svc.linkMotivationCandidateInTx(client, t, missingUp1.row.id, now),
      );
      let missingCand = (await candidatesFor(`AND id=$2`, [missingUp1.row.id]))[0];
      assert(
        missingLink1.status === 'unresolved_evidence' &&
          missingCand?.reason_code === 'evidence_unresolved' &&
          !missingCand?.goal_id,
        `M10：缺证据候选应先保持 unresolved：${JSON.stringify({ missingLink1, missingCand })}`,
      );
      const fixSourceId = randomUUID();
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status, content_hash)
         VALUES ($1,$2,$3,$4,'user','document','M10 补齐证据来源','user','available',$5)`,
        [fixSourceId, t, a1, u1, `m10-fix-hash-${fixSourceId}`],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-fix-excerpt','m10-fix-group')`,
        [missingEv, t, kMissing, fixSourceId],
      );
      const missingUp2 = await withTransaction((client) =>
        svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: missingQuestion,
          stopCondition: missingStop,
          evidenceRefs: [`knowledge:${kMissing}`],
          evidenceVersionMeta: [kMissing, 'v2'],
          priority: 50,
          state: 'candidate',
          nextReviewAt: new Date(now.getTime() + 24 * 3600 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
          reasonCode: 'evidence_unresolved',
          now,
          enqueueLink: true,
        }),
      );
      assert(
        missingUp2.action === 'updated' && missingUp2.row.evidence_version !== missingUp1.row.evidence_version,
        `M10：补齐证据后 upsert 应按 evidence_version 更新并触发重试：${JSON.stringify({ a1: missingUp1.action, a2: missingUp2.action })}`,
      );
      let fixedCand = null;
      let fixedGoal = null;
      for (let i = 0; i < 150; i += 1) {
        fixedCand = (await candidatesFor(`AND id=$2`, [missingUp1.row.id]))[0];
        if (fixedCand?.goal_id) {
          fixedGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [fixedCand.goal_id, t])).rows[0];
          if (fixedGoal?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(
        fixedCand?.state === 'linked' && fixedGoal?.state === 'proposed' &&
          Array.isArray(fixedGoal.evidence_refs) && fixedGoal.evidence_refs.includes(missingEv),
        `M10：补证后按 evidence_version 重试未创建 proposed Goal：${JSON.stringify({ fixedCand, fixedGoal })}`,
      );
      const missingUp3 = await withTransaction((client) =>
        svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: missingQuestion,
          stopCondition: missingStop,
          evidenceRefs: [`knowledge:${kMissing}`],
          evidenceVersionMeta: [kMissing, 'v2'],
          priority: 50,
          state: 'candidate',
          nextReviewAt: new Date(now.getTime() + 24 * 3600 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
          now,
          enqueueLink: true,
        }),
      );
      assert(missingUp3.action === 'unchanged', `M10：同版本证据重试应幂等：${JSON.stringify(missingUp3.action)}`);
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
          [t, a1, u1, missingQuestion],
        )).rows[0].n) === 1,
        'M10：补证重试与重复 upsert 不应增建 Goal',
      );

      // 2.3) K 补充修复：24h 复核/7d 硬截止分离、真实冲突补证后自动重连、并发重放幂等、截止终止与前置生命周期。
      const kBase = new Date(now.getTime() + 40 * 24 * 3600 * 1000);
      const kFixItem = randomUUID();
      const kFixOther = randomUUID();
      const kFixSrc = randomUUID();
      const kFixOtherSrc = randomUUID();
      const kFixEv = randomUUID();
      const kFixOtherEv = randomUUID();
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status, content_hash)
         VALUES ($1,$2,$3,$4,'user','document','M10 K1 补证来源','user','available',$5),
                ($6,$2,$3,$4,'user','document','M10 K1 冲突对照来源','user','available',$7)`,
        [kFixSrc, t, a1, u1, `m10-kfix-src-${kFixSrc}`, kFixOtherSrc, `m10-kfix-other-${kFixOtherSrc}`],
      );
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version, last_validated_at)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K1 主题','结论','M10 K1 陈述 A','conflicted',$5::jsonb,'user',1,$7),
                ($6,$2,$3,$4,$4,'fact','M10 K1 主题','结论','M10 K1 陈述 B','supported',$8::jsonb,'user',1,$7)`,
        [kFixItem, t, a1, u1, JSON.stringify([kFixEv]), kFixOther, kBase, JSON.stringify([kFixOtherEv])],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-kfix-ev','m10-kfix-group-a'),
                ($5,$2,$6,$7,'supports','m10-kfix-other-ev','m10-kfix-group-b')`,
        [kFixEv, t, kFixItem, kFixSrc, kFixOtherEv, kFixOther, kFixOtherSrc],
      );
      await db.query(
        `INSERT INTO knowledge_relations(id, tenant_id, from_knowledge_id, to_knowledge_id, relation_type, reason)
         VALUES ($1,$2,$3,$4,'contradicts','M10 K1 补证定向冲突')`,
        [randomUUID(), t, kFixItem, kFixOther],
      );
      // 先让来源不可用，模拟冲突事件到达时证据暂时缺失。
      await db.query(
        `UPDATE external_sources SET source_status='unavailable', updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [kFixSrc, new Date(kBase.getTime() + 5 * 1000), t],
      );
      const kFixEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kFixItem,
        { itemId: kFixItem, toStatus: 'conflicted', evidenceVersion: 'kfix-v1' },
        { at: kBase },
      );
      const kFixInit = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kFixEvent, { now: kBase });
        const cid = Array.isArray(applied.candidateIds) ? applied.candidateIds[0] : null;
        assert(cid, `M10 K1：冲突事件未创建候选：${JSON.stringify(applied)}`);
        const linked = await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kBase.getTime() + 5000));
        const row = (await client.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [cid, t])).rows[0];
        return { cid, linked, row };
      });
      assert(
        kFixInit.linked.status === 'unresolved_evidence' &&
          kFixInit.row.state === 'candidate' &&
          kFixInit.row.reason_code === 'evidence_unresolved' &&
          !kFixInit.row.goal_id,
        `M10 K1：缺证据冲突候选应保持 candidate/unresolved：${JSON.stringify(kFixInit)}`,
      );
      const kFixNextMs = new Date(kFixInit.row.next_review_at).getTime();
      const kFixDeadlineMs = new Date(kFixInit.row.review_deadline).getTime();
      assert(
        Math.abs(kFixDeadlineMs - (kBase.getTime() + 7 * 24 * 3600 * 1000)) < 1000 &&
          kFixNextMs > kBase.getTime() + 23 * 3600 * 1000 &&
          kFixNextMs < kBase.getTime() + 25 * 3600 * 1000 &&
          kFixNextMs < kFixDeadlineMs,
        `M10 K1：首次冲突候选应 24h 复核、7d 硬截止且两者分离：${JSON.stringify(kFixInit.row)}`,
      );
      // 重复投递同一冲突事件：不续期 deadline/next_review、不增候选。
      const kReplay = await applyMot(kFixEvent, new Date(kBase.getTime() + 30 * 1000));
      const kAfterReplay = (await candidatesFor(`AND id=$2`, [kFixInit.cid]))[0];
      assert(
        kReplay.handled &&
          new Date(kAfterReplay.next_review_at).getTime() === kFixNextMs &&
          new Date(kAfterReplay.review_deadline).getTime() === kFixDeadlineMs &&
          (await candidatesFor(`AND evidence_refs @> $2::jsonb`, [JSON.stringify([`knowledge:${kFixItem}`])])).length === 1,
        `M10 K1/K2：重复冲突事件不应续期或增建候选：${JSON.stringify({ kReplay, kAfterReplay })}`,
      );
      // 正常补证入口：恢复来源后执行真实知识校验，输出 knowledge.evidence_changed，由 Worker 自动重连。
      await db.query(
        `UPDATE external_sources SET source_status='available', updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [kFixSrc, new Date(kBase.getTime() + 3600 * 1000), t],
      );
      const kValidate = await knowMod.validateKnowledgeForJob(t, {
        itemIds: [kFixItem],
        agentId: a1,
        actorUserId: u1,
        correlationId: null,
      });
      assert(kValidate.validated === 1, `M10 K1：补证后知识校验未执行：${JSON.stringify(kValidate)}`);
      const kChangedRow = (await db.query(
        `SELECT event_id, event_type, aggregate_id, aggregate_version, payload FROM events
         WHERE tenant_id=$1 AND event_type='knowledge.evidence_changed' AND aggregate_id=$2
         ORDER BY recorded_at DESC LIMIT 1`,
        [t, kFixItem],
      )).rows[0];
      assert(
        kChangedRow && kChangedRow.payload && typeof kChangedRow.payload.evidenceVersion === 'string',
        `M10 K1：补证后未产生带 evidenceVersion 的 knowledge.evidence_changed：${JSON.stringify(kChangedRow)}`,
      );
      assert(
        !JSON.stringify(kChangedRow.payload).includes('M10_SECRET') && !JSON.stringify(kChangedRow.payload).includes('M10 K1 陈述'),
        `M10 K1：evidence_changed 事件不得携带正文：${JSON.stringify(kChangedRow.payload)}`,
      );
      let kFixedCand = null;
      let kFixedGoal = null;
      for (let i = 0; i < 180; i += 1) {
        kFixedCand = (await candidatesFor(`AND id=$2`, [kFixInit.cid]))[0];
        if (kFixedCand?.goal_id) {
          kFixedGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [kFixedCand.goal_id, t])).rows[0];
          if (kFixedGoal?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(
        kFixedCand?.state === 'linked' &&
          kFixedCand?.id === kFixInit.cid &&
          kFixedGoal?.state === 'proposed' &&
          kFixedGoal?.due_at === null &&
          Array.isArray(kFixedGoal?.evidence_refs) &&
          kFixedGoal.evidence_refs.includes(kFixEv),
        `M10 K1：补证后 Worker 未自动重连原候选并生成带有效证据的 proposed Goal：${JSON.stringify({ kFixedCand, kFixedGoal })}`,
      );
      assert(
        new Date(kFixedCand.review_deadline).getTime() === kFixDeadlineMs,
        `M10 K1/K2：补证重连不得顺延原硬截止：${JSON.stringify({ before: kFixDeadlineMs, after: kFixedCand.review_deadline })}`,
      );
      // 并发重复消费同一 evidence_changed payload：只保留一个候选和一个目标。
      const kChangedPayload = kChangedRow.payload;
      const kConcurrentEv = () => ({
        event_id: randomUUID(),
        event_type: 'knowledge.evidence_changed',
        tenant_id: t,
        agent_id: a1,
        user_id: u1,
        aggregate_id: kFixItem,
        aggregate_version: kChangedRow.aggregate_version,
        payload: kChangedPayload,
      });
      const kConcurrent = await Promise.all([
        applyMot(kConcurrentEv(), new Date(kBase.getTime() + 2 * 3600 * 1000)),
        applyMot(kConcurrentEv(), new Date(kBase.getTime() + 2 * 3600 * 1000)),
      ]);
      assert(
        kConcurrent.every((r) => r.handled),
        `M10 K1：并发重复 evidence_changed 应幂等处理：${JSON.stringify(kConcurrent)}`,
      );
      assert(
        (await candidatesFor(`AND id=$2`, [kFixInit.cid])).length === 1 &&
          Number((await db.query(
            `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
            [t, a1, u1, kFixedCand.question],
          )).rows[0].n) === 1,
        'M10 K1：并发重复消费不得增建候选或 Goal',
      );

      // K1：从正常知识抽取（Fake Provider 真实服务/Worker）触发冲突；首次证据暂不可用，恢复后自动补建 proposed Goal。
      const aK = randomUUID();
      const uK = randomUUID();
      const rK = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m10_int','owner')`,
        [uK, t, `m10_k1_${uK.slice(0, 8)}`],
      );
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M10 K1 真实抽取伙伴')`, [aK, t]);
      await db.query(
        `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id) VALUES ($1,$2,$3,$4)`,
        [rK, t, aK, uK],
      );
      const mkKExtractSource = async (suffix, text) => {
        const sourceId = randomUUID();
        const observationId = randomUUID();
        await db.query(
          `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url,
             title, visibility_scope, source_status, content_hash)
           VALUES ($1,$2,$3,$4,'user','web',$5,$6,'user','available',$7)`,
          [
            sourceId,
            t,
            aK,
            uK,
            `https://example.invalid/m10-k1-${t.slice(0, 8)}-${suffix}`,
            `M10 K1 真实抽取来源 ${suffix}`,
            `m10-k1-hash-${sourceId}`,
          ],
        );
        await db.query(
          `INSERT INTO observations(id, tenant_id, agent_id, user_id, owner_user_id, modality, observation_type, content,
             provenance_type, observed_at, source_ref, visibility_scope)
           VALUES ($1,$2,$3,$4,$4,'text','m10_k1_extract',$5::jsonb,'user_input',$6,$7,'private')`,
          [observationId, t, aK, uK, JSON.stringify({ text }), new Date(), `m10-k1-extract:${suffix}`],
        );
        return { sourceId, observationId };
      };
      const kRealSrc1 = await mkKExtractSource('r1', '摄影补证主题首次结论甲。');
      const kRealEx1 = await knowMod.extractKnowledgeForJob(t, {
        sourceId: kRealSrc1.sourceId,
        observationId: kRealSrc1.observationId,
        actorUserId: uK,
        correlationId: null,
      });
      assert(kRealEx1.created >= 1, `M10 K1：真实抽取首条知识失败：${JSON.stringify(kRealEx1)}`);
      let kRealItem1 = null;
      for (let i = 0; i < 150; i += 1) {
        kRealItem1 = (await db.query(
          `SELECT k.id, k.epistemic_status, k.subject, k.predicate, e.id AS evidence_id
           FROM knowledge_items k JOIN knowledge_evidence e ON e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id
           WHERE k.tenant_id=$1 AND e.external_source_id=$2 AND k.deleted_at IS NULL ORDER BY k.created_at LIMIT 1`,
          [t, kRealSrc1.sourceId],
        )).rows[0];
        if (kRealItem1?.epistemic_status === 'supported') break;
        await sleep(200);
      }
      assert(kRealItem1?.epistemic_status === 'supported', `M10 K1：真实抽取首条知识未完成验证：${JSON.stringify(kRealItem1)}`);
      const kRealSrc2 = await mkKExtractSource('r2', '摄影补证主题首次结论乙。');
      // 暂时占住动机候选 upsert 的同一把 advisory lock，确保冲突事件消费前来源已切为 unavailable。
      const kQuestion = rules.buildUncertaintyQuestion(kRealItem1.subject, kRealItem1.predicate);
      const kLockKey = `motivation:${t}:${aK}:${uK}:private::uncertainty_reduction:${rules.buildQuestionKey(kQuestion)}`;
      const kHold = new PgClient({ connectionString: process.env.DATABASE_URL });
      await kHold.connect();
      let kRealItem2 = null;
      try {
        await kHold.query('BEGIN');
        await kHold.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [kLockKey]);
        const kRealEx2 = await knowMod.extractKnowledgeForJob(t, {
          sourceId: kRealSrc2.sourceId,
          observationId: kRealSrc2.observationId,
          actorUserId: uK,
          correlationId: null,
        });
        assert(kRealEx2.created >= 1, `M10 K1：真实抽取第二条知识失败：${JSON.stringify(kRealEx2)}`);
        // 等真实 knowledge.validate Job 完成冲突判定，同时保持动机候选锁，避免候选先建出来。
        for (let i = 0; i < 150; i += 1) {
          kRealItem2 = (await db.query(
            `SELECT k.id, k.epistemic_status, e.id AS evidence_id
             FROM knowledge_items k JOIN knowledge_evidence e ON e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id
             WHERE k.tenant_id=$1 AND e.external_source_id=$2 AND k.deleted_at IS NULL ORDER BY k.created_at LIMIT 1`,
            [t, kRealSrc2.sourceId],
          )).rows[0];
          if (kRealItem2?.epistemic_status === 'conflicted') break;
          await sleep(200);
        }
        assert(kRealItem2?.epistemic_status === 'conflicted', `M10 K1：真实冲突判定未置为 conflicted：${JSON.stringify(kRealItem2)}`);
        await db.query(
          `UPDATE external_sources SET source_status='unavailable', updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
          [kRealSrc2.sourceId, new Date(Date.now() + 1000), t],
        );
        await kHold.query('COMMIT');
      } catch (err) {
        await kHold.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await kHold.end().catch(() => undefined);
      }
      let kRealCand = null;
      for (let i = 0; i < 180; i += 1) {
        kRealCand = (await candidatesFor(`AND motivation='uncertainty_reduction' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`knowledge:${kRealItem2.id}`]),
        ]))[0];
        if (kRealCand?.state === 'candidate' && kRealCand?.reason_code === 'evidence_unresolved') break;
        await sleep(200);
      }
      assert(
        kRealCand?.state === 'candidate' &&
          kRealCand?.reason_code === 'evidence_unresolved' &&
          !kRealCand?.goal_id &&
          new Date(kRealCand.next_review_at).getTime() < new Date(kRealCand.review_deadline).getTime() &&
          Math.abs(new Date(kRealCand.review_deadline).getTime() - (Date.now() + 7 * 24 * 3600 * 1000)) < 30_000,
        `M10 K1：真实抽取冲突首次证据不可用时应保持 unresolved 且 24h/7d 分离：${JSON.stringify(kRealCand)}`,
      );
      const kRealCandId = kRealCand.id;
      const kRealDeadlineMs = new Date(kRealCand.review_deadline).getTime();
      await db.query(
        `UPDATE external_sources SET source_status='available', updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [kRealSrc2.sourceId, new Date(Date.now() + 3600 * 1000), t],
      );
      const kRealValidate = await knowMod.validateKnowledgeForJob(t, {
        itemIds: [kRealItem2.id],
        agentId: aK,
        actorUserId: uK,
        correlationId: null,
      });
      assert(kRealValidate.validated === 1, `M10 K1：真实补证后知识校验失败：${JSON.stringify(kRealValidate)}`);
      let kRealLinked = null;
      let kRealGoal = null;
      for (let i = 0; i < 180; i += 1) {
        kRealLinked = (await candidatesFor(`AND id=$2`, [kRealCandId]))[0];
        if (kRealLinked?.goal_id) {
          kRealGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [kRealLinked.goal_id, t])).rows[0];
          if (kRealGoal?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(
        kRealLinked?.state === 'linked' &&
          kRealLinked?.goal_id &&
          kRealGoal?.state === 'proposed' &&
          kRealGoal?.due_at === null &&
          Array.isArray(kRealGoal?.evidence_refs) &&
          kRealGoal.evidence_refs.includes(kRealItem2.evidence_id),
        `M10 K1：真实补证后自动重连未生成唯一带有效证据的 proposed Goal：${JSON.stringify({ kRealLinked, kRealGoal })}`,
      );
      assert(
        (await candidatesFor(`AND motivation='uncertainty_reduction' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`knowledge:${kRealItem2.id}`]),
        ])).length === 1 &&
          Number((await db.query(
            `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
            [t, aK, uK, kRealLinked.question],
          )).rows[0].n) === 1 &&
          Math.abs(new Date(kRealLinked.review_deadline).getTime() - kRealDeadlineMs) < 1000,
        'M10 K1：真实补证重连不得增建候选/Goal 或顺延硬截止',
      );

      // 乱序投递旧版本 evidence_changed：候选已关联时不得新建/改写目标，也不得顺延截止。
      const kStaleEv = {
        event_id: randomUUID(),
        event_type: 'knowledge.evidence_changed',
        tenant_id: t,
        agent_id: a1,
        user_id: u1,
        aggregate_id: kFixItem,
        aggregate_version: 1,
        payload: { itemId: kFixItem, version: 1, evidenceVersion: 'stale-kfix-v0' },
      };
      await applyMot(kStaleEv, new Date(kBase.getTime() + 3 * 3600 * 1000));
      const kAfterStale = (await candidatesFor(`AND id=$2`, [kFixInit.cid]))[0];
      assert(
        kAfterStale?.state === 'linked' &&
          kAfterStale?.goal_id === kFixedGoal.id &&
          new Date(kAfterStale.review_deadline).getTime() === kFixDeadlineMs &&
          (await candidatesFor(`AND id=$2`, [kFixInit.cid])).length === 1 &&
          Number((await db.query(
            `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
            [t, a1, u1, kFixedCand.question],
          )).rows[0].n) === 1,
        `M10 K3：乱序旧 evidence_changed 不得增建/改写目标或顺延截止：${JSON.stringify(kAfterStale)}`,
      );

      // K2/K3：硬截止先终止；link/review 对知识撤回/删除/解消及关联缺失做前置校验，不重建目标。
      const kHardItem = randomUUID();
      const kHardSrc = randomUUID();
      const kHardEv = randomUUID();
      const kHardStart = new Date(kBase.getTime() + 8 * 24 * 3600 * 1000);
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status, content_hash)
         VALUES ($1,$2,$3,$4,'user','document','M10 K2 硬截止来源','user','unavailable',$5)`,
        [kHardSrc, t, a1, u1, `m10-khard-src-${kHardSrc}`],
      );
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K2 主题','结论','M10 K2 陈述','conflicted',$5::jsonb,'user',1)`,
        [kHardItem, t, a1, u1, JSON.stringify([kHardEv])],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-khard-ev','m10-khard-group')`,
        [kHardEv, t, kHardItem, kHardSrc],
      );
      const kHardEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kHardItem,
        { itemId: kHardItem, toStatus: 'conflicted' },
        { at: kHardStart },
      );
      const kHardCid = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kHardEvent, { now: kHardStart });
        const cid = applied.candidateIds[0];
        await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kHardStart.getTime() + 5000));
        return cid;
      });
      const kFixedLinkNow = new Date(kHardStart.getTime() + 2 * 3600 * 1000);
      const kFixedLink = await svc.runMotivationLinkJob(t, kHardCid, kFixedLinkNow);
      const kHardAfterFixed = (await candidatesFor(`AND id=$2`, [kHardCid]))[0];
      assert(
        kFixedLink.status === 'unresolved_evidence' &&
          Math.abs(new Date(kHardAfterFixed.next_review_at).getTime() - (kFixedLinkNow.getTime() + 24 * 3600 * 1000)) < 1000,
        `M10 G/K：runMotivationLinkJob 必须使用传入的确定性 now 计算复核时间：${JSON.stringify({ kFixedLink, kHardAfterFixed })}`,
      );
      const kHardReviewAt = new Date(kFixedLinkNow.getTime() + 24 * 3600 * 1000 + 1000);
      const kHardReview = await svc.reviewMotivationCandidateById(t, kHardCid, kHardReviewAt);
      assert(
        kHardReview.status === 'reviewed' &&
          kHardReview.candidate?.state === 'candidate' &&
          new Date(kHardReview.candidate.next_review_at).getTime() <= new Date(kHardReview.candidate.review_deadline).getTime(),
        `M10 K：到期复审重试 unresolved 时 next_review 不得超过硬截止：${JSON.stringify(kHardReview)}`,
      );
      const kHardExpire = await svc.reviewMotivationCandidateById(
        t,
        kHardCid,
        new Date(kHardStart.getTime() + 7 * 24 * 3600 * 1000 + 1000),
      );
      assert(
        kHardExpire.status === 'reviewed' &&
          kHardExpire.reason === 'review_deadline' &&
          kHardExpire.candidate?.state === 'expired' &&
          (await candidatesFor(`AND id=$2`, [kHardCid]))[0].goal_id === null,
        `M10 K2：到达 7 天硬截止必须先终止候选且不得建 Goal：${JSON.stringify(kHardExpire)}`,
      );

      // K2 兜底：补证通知漏投（不调用 validate 产生 evidence_changed），首次到期复审仍能补建一次。
      const kFallbackItem = randomUUID();
      const kFallbackSrc = randomUUID();
      const kFallbackEv = randomUUID();
      const kFallbackT0 = new Date(kBase.getTime() + 16 * 24 * 3600 * 1000);
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status, content_hash)
         VALUES ($1,$2,$3,$4,'user','document','M10 K2 漏投补证来源','user','unavailable',$5)`,
        [kFallbackSrc, t, a1, u1, `m10-kfallback-src-${kFallbackSrc}`],
      );
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K2 兜底主题','结论','M10 K2 兜底陈述','conflicted',$5::jsonb,'user',1)`,
        [kFallbackItem, t, a1, u1, JSON.stringify([kFallbackEv])],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-kfallback-ev','m10-kfallback-group')`,
        [kFallbackEv, t, kFallbackItem, kFallbackSrc],
      );
      const kFallbackEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kFallbackItem,
        { itemId: kFallbackItem, toStatus: 'conflicted' },
        { at: kFallbackT0 },
      );
      const kFallbackInit = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kFallbackEvent, { now: kFallbackT0 });
        const cid = applied.candidateIds[0];
        await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kFallbackT0.getTime() + 5000));
        const row = (await client.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [cid, t])).rows[0];
        return { cid, row };
      });
      await db.query(
        `UPDATE external_sources SET source_status='available', updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [kFallbackSrc, new Date(kFallbackT0.getTime() + 3600 * 1000), t],
      );
      const kFallbackChangedBefore = Number((await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='knowledge.evidence_changed' AND aggregate_id=$2`,
        [t, kFallbackItem],
      )).rows[0].n);
      assert(kFallbackChangedBefore === 0, 'M10 K2：漏投通知场景不应存在 evidence_changed 事件');
      const kFallbackFirstReviewAt = new Date(kFallbackT0.getTime() + 24 * 3600 * 1000 + 10 * 1000);
      const kFallbackReview = await svc.reviewMotivationCandidateById(t, kFallbackInit.cid, kFallbackFirstReviewAt);
      const kFallbackAfter = (await candidatesFor(`AND id=$2`, [kFallbackInit.cid]))[0];
      const kFallbackGoals = (await db.query(
        `SELECT * FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
        [t, a1, u1, kFallbackAfter?.question],
      )).rows;
      assert(
        kFallbackReview.status === 'reviewed' &&
          kFallbackAfter?.state === 'linked' &&
          kFallbackAfter?.goal_id === kFallbackGoals[0]?.id &&
          kFallbackGoals.length === 1 &&
          kFallbackGoals[0]?.state === 'proposed' &&
          Array.isArray(kFallbackGoals[0]?.evidence_refs) &&
          kFallbackGoals[0].evidence_refs.includes(kFallbackEv) &&
          Math.abs(new Date(kFallbackAfter.review_deadline).getTime() - new Date(kFallbackInit.row.review_deadline).getTime()) < 1000,
        `M10 K2：首次到期复审应兜底补建一次 Goal 且不顺延截止：${JSON.stringify({ kFallbackReview, kFallbackAfter, kFallbackGoals })}`,
      );
      const kFallbackReview2 = await svc.reviewMotivationCandidateById(t, kFallbackInit.cid, kFallbackFirstReviewAt);
      assert(
        kFallbackReview2.status === 'reviewed' &&
          Number((await db.query(
            `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
            [t, a1, u1, kFallbackAfter.question],
          )).rows[0].n) === 1,
        `M10 K2：兜底复审重放不得增建 Goal：${JSON.stringify(kFallbackReview2)}`,
      );

      const kWithdrawItem = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K3 撤回','结论','M10 K3 撤回陈述','conflicted','[]'::jsonb,'user',1)`,
        [kWithdrawItem, t, a1, u1],
      );
      const kWithdrawEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kWithdrawItem,
        { itemId: kWithdrawItem, toStatus: 'conflicted' },
        { at: kHardStart },
      );
      const kWithdrawRes = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kWithdrawEvent, { now: kHardStart });
        const cid = applied.candidateIds[0];
        await client.query(
          `UPDATE knowledge_items SET epistemic_status='retracted', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
          [kWithdrawItem, t],
        );
        const linked = await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kHardStart.getTime() + 5000));
        const row = (await client.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [cid, t])).rows[0];
        return { cid, linked, row };
      });
      assert(
        kWithdrawRes.linked.status === 'skipped' &&
          kWithdrawRes.row.state === 'revoked' &&
          kWithdrawRes.row.reason_code === 'evidence_withdrawn' &&
          kWithdrawRes.row.goal_id === null,
        `M10 K3：知识项撤回后 link 必须先撤销候选且不建 Goal：${JSON.stringify(kWithdrawRes)}`,
      );

      const kDeletedItem = randomUUID();
      const kResolvedItem = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K3 删除','结论','M10 K3 删除陈述','conflicted','[]'::jsonb,'user',1),
                ($5,$2,$3,$4,$4,'fact','M10 K3 解消','结论','M10 K3 解消陈述','conflicted','[]'::jsonb,'user',1)`,
        [kDeletedItem, t, a1, u1, kResolvedItem],
      );
      const kDeletedEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kDeletedItem,
        { itemId: kDeletedItem, toStatus: 'conflicted' },
        { at: kHardStart },
      );
      const kDeletedRes = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kDeletedEvent, { now: kHardStart });
        const cid = applied.candidateIds[0];
        await client.query(
          `UPDATE knowledge_items SET deleted_at=now(), version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
          [kDeletedItem, t],
        );
        const linked = await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kHardStart.getTime() + 5000));
        const row = (await client.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [cid, t])).rows[0];
        return { cid, linked, row };
      });
      assert(
        kDeletedRes.linked.status === 'skipped' &&
          kDeletedRes.row.state === 'revoked' &&
          kDeletedRes.row.reason_code === 'evidence_withdrawn' &&
          kDeletedRes.row.goal_id === null,
        `M10 K3：知识项删除后 link 必须先撤销候选且不建 Goal：${JSON.stringify(kDeletedRes)}`,
      );
      const kResolvedEvent = await insertEvent(
        randomUUID(),
        'knowledge.conflicted',
        kResolvedItem,
        { itemId: kResolvedItem, toStatus: 'conflicted' },
        { at: kHardStart },
      );
      const kResolvedRes = await withTransaction(async (client) => {
        const applied = await svc.applyMotivationEvent(client, kResolvedEvent, { now: kHardStart });
        const cid = applied.candidateIds[0];
        await client.query(
          `UPDATE knowledge_items SET epistemic_status='supported', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
          [kResolvedItem, t],
        );
        const linked = await svc.linkMotivationCandidateInTx(client, t, cid, new Date(kHardStart.getTime() + 5000));
        const row = (await client.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [cid, t])).rows[0];
        return { cid, linked, row };
      });
      assert(
        kResolvedRes.linked.status === 'skipped' &&
          kResolvedRes.row.state === 'expired' &&
          kResolvedRes.row.reason_code === 'resolved' &&
          kResolvedRes.row.goal_id === null,
        `M10 K3：冲突已解后 link 必须终止候选且不建 Goal：${JSON.stringify(kResolvedRes)}`,
      );

      // K 追加：有效证据摘要比较——来源元数据变化不误发，证据行删除但状态仍 conflicted 必须补发；幂等键只由知识项+摘要组成。
      const kDigestItem = randomUUID();
      const kDigestSrcS = randomUUID();
      const kDigestSrcR1 = randomUUID();
      const kDigestSrcR2 = randomUUID();
      const kDigestEvS = randomUUID();
      const kDigestEvR1 = randomUUID();
      const kDigestEvR2 = randomUUID();
      const kDigestBase = new Date(kBase.getTime() - 2 * 24 * 3600 * 1000);
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status, content_hash, updated_at)
         VALUES ($1,$2,$3,$4,'user','document','M10 K 摘要支持源','user','available',$5,$8),
                ($6,$2,$3,$4,'user','document','M10 K 摘要反驳源1','user','available',$7,$8),
                ($9,$2,$3,$4,'user','document','M10 K 摘要反驳源2','user','available',$10,$8)`,
        [kDigestSrcS, t, a1, u1, `m10-kdigest-s-${kDigestSrcS}`, kDigestSrcR1, `m10-kdigest-r1-${kDigestSrcR1}`, kDigestBase, kDigestSrcR2, `m10-kdigest-r2-${kDigestSrcR2}`],
      );
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 K 摘要主题','结论','M10 K 摘要陈述','candidate',$5::jsonb,'user',1)`,
        [kDigestItem, t, a1, u1, JSON.stringify([kDigestEvS, kDigestEvR1, kDigestEvR2])],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-kdigest-s','m10-kdigest-gs'),
                ($5,$2,$3,$6,'refutes','m10-kdigest-r1','m10-kdigest-gr1'),
                ($7,$2,$3,$8,'refutes','m10-kdigest-r2','m10-kdigest-gr2')`,
        [kDigestEvS, t, kDigestItem, kDigestSrcS, kDigestEvR1, kDigestSrcR1, kDigestEvR2, kDigestSrcR2],
      );
      const kDigestCount = async () => Number((await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='knowledge.evidence_changed' AND aggregate_id=$2`,
        [t, kDigestItem],
      )).rows[0].n);
      const kDigestValidate = () => knowMod.validateKnowledgeForJob(t, {
        itemIds: [kDigestItem],
        agentId: a1,
        actorUserId: u1,
        correlationId: null,
      });
      assert((await kDigestValidate()).validated === 1, 'M10 K 摘要：首次验证未执行');
      const kDigestRow0 = (await db.query(`SELECT epistemic_status, evidence_digest FROM knowledge_items WHERE id=$1 AND tenant_id=$2`, [kDigestItem, t])).rows[0];
      assert(
        kDigestRow0?.epistemic_status === 'conflicted' && typeof kDigestRow0?.evidence_digest === 'string' && kDigestRow0.evidence_digest.length > 0,
        `M10 K 摘要：首次冲突验证应保存有效证据摘要：${JSON.stringify(kDigestRow0)}`,
      );
      assert((await kDigestCount()) === 0, 'M10 K 摘要：首次状态变更不应额外发 evidence_changed');
      // 来源元数据更新但有效证据集合未变：不得误发。
      await db.query(`UPDATE external_sources SET updated_at=$2 WHERE id=$1 AND tenant_id=$3`, [kDigestSrcS, new Date(kDigestBase.getTime() + 3600 * 1000), t]);
      assert((await kDigestValidate()).validated === 1, 'M10 K 摘要：元数据更新后验证未执行');
      const kDigestRow1 = (await db.query(`SELECT epistemic_status, evidence_digest FROM knowledge_items WHERE id=$1 AND tenant_id=$2`, [kDigestItem, t])).rows[0];
      assert(
        kDigestRow1?.epistemic_status === 'conflicted' &&
          kDigestRow1?.evidence_digest === kDigestRow0.evidence_digest &&
          (await kDigestCount()) === 0,
        `M10 K 摘要：来源元数据更新不得误发 evidence_changed：${JSON.stringify({ kDigestRow1, events: await kDigestCount() })}`,
      );
      // 证据行被删除（剩余来源没有更新）但状态仍 conflicted：必须发一次且幂等键只含知识项+新摘要。
      await db.query(`DELETE FROM knowledge_evidence WHERE id=$1 AND tenant_id=$2`, [kDigestEvR2, t]);
      assert((await kDigestValidate()).validated === 1, 'M10 K 摘要：证据删除后验证未执行');
      const kDigestRow2 = (await db.query(`SELECT epistemic_status, evidence_digest FROM knowledge_items WHERE id=$1 AND tenant_id=$2`, [kDigestItem, t])).rows[0];
      const kDigestEvents = (await db.query(
        `SELECT idempotency_key, payload FROM events
         WHERE tenant_id=$1 AND event_type='knowledge.evidence_changed' AND aggregate_id=$2 ORDER BY recorded_at DESC`,
        [t, kDigestItem],
      )).rows;
      assert(
        kDigestRow2?.epistemic_status === 'conflicted' &&
          kDigestRow2?.evidence_digest !== kDigestRow0.evidence_digest &&
          kDigestEvents.length === 1 &&
          kDigestEvents[0].payload?.evidenceVersion === kDigestRow2.evidence_digest &&
          kDigestEvents[0].idempotency_key === `knowledge-evidence:${kDigestItem}:${kDigestRow2.evidence_digest}`,
        `M10 K 摘要：删除证据行但状态仍 conflicted 必须按新摘要发一次稳定幂等事件：${JSON.stringify({ kDigestRow2, kDigestEvents })}`,
      );
      // 再改来源元数据并重复验证：摘要不变，仍只有一条事件。
      await db.query(`UPDATE external_sources SET updated_at=$2 WHERE id=$1 AND tenant_id=$3`, [kDigestSrcR1, new Date(kDigestBase.getTime() + 7200 * 1000), t]);
      assert((await kDigestValidate()).validated === 1, 'M10 K 摘要：重复验证未执行');
      assert((await kDigestCount()) === 1, `M10 K 摘要：重复验证/元数据更新不得重复发事件：${await kDigestCount()}`);

      // 2.4) G 补充修复：长时目标持续关联、无期限滚动复核、Goal 生命周期/删除一致与确定性时钟。
      const waitLinkedForGoal = async (goalId) => {
        for (let i = 0; i < 160; i += 1) {
          const c = (await candidatesFor(`AND goal_id=$2`, [goalId]))[0];
          if (c?.state === 'linked') return c;
          await sleep(200);
        }
        return (await candidatesFor(`AND goal_id=$2`, [goalId]))[0];
      };
      const gLong = await goalMod.createUserGoal(t, a1, u1, {
        title: 'M10 G1 无期限活跃目标',
        description: 'M10 G1 长时目标',
        priority: 60,
      });
      let cLong = await waitLinkedForGoal(gLong.id);
      const gLongRow0 = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [gLong.id, t])).rows[0];
      assert(
        cLong?.state === 'linked' && gLongRow0?.state === 'active' && gLongRow0?.due_at === null,
        `M10 G1：无期限活跃 Goal 初始关联异常：${JSON.stringify({ cLong, gLongRow0 })}`,
      );
      const longReviewAt = new Date(Math.max(new Date(cLong.next_review_at).getTime(), now.getTime()) + 3600 * 1000);
      const longReview = await svc.reviewMotivationCandidateById(t, cLong.id, longReviewAt);
      const cLongAfter = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      const gLongAfter = (await db.query(`SELECT due_at FROM goals WHERE id=$1 AND tenant_id=$2`, [gLong.id, t])).rows[0];
      assert(
        longReview.status === 'reviewed' &&
          cLongAfter?.state === 'linked' &&
          cLongAfter?.goal_id === gLong.id &&
          cLongAfter?.reason_code === 'goal_linked' &&
          new Date(cLongAfter.next_review_at).getTime() > longReviewAt.getTime() &&
          new Date(cLongAfter.review_deadline).getTime() > longReviewAt.getTime() &&
          Math.abs(new Date(cLongAfter.next_review_at).getTime() - new Date(cLongAfter.review_deadline).getTime()) < 1000 &&
          gLongAfter?.due_at === null,
        `M10 G1：无期限活跃目标 25h 复审不得过期，应保持 linked 并滚动推进：${JSON.stringify({ longReview, cLongAfter, gLongAfter })}`,
      );
      const longReview2 = await svc.reviewMotivationCandidateById(t, cLong.id, longReviewAt);
      assert(
        longReview2.status === 'reviewed' && longReview2.changed === false,
        `M10 G1：同一时刻重复复审不得重复推进或改期：${JSON.stringify(longReview2)}`,
      );
      // 跨天、跨周推进到第 7、8 天，再完成目标；原候选/Goal ID 不变，完成后仅关闭一次。
      const gLong8 = await goalMod.createUserGoal(t, a1, u1, {
        title: 'M10 G1 跨周无期限目标',
        description: 'M10 G1 第 8 天仍关联',
        priority: 58,
      });
      let cLong8 = await waitLinkedForGoal(gLong8.id);
      assert(cLong8?.state === 'linked', `M10 G1：跨周目标初始未关联：${JSON.stringify(cLong8)}`);
      const long8CandId = cLong8.id;
      const long8Times = [
        new Date(now.getTime() + 25 * 3600 * 1000),
        new Date(now.getTime() + 7 * 24 * 3600 * 1000 + 3600 * 1000),
        new Date(now.getTime() + 8 * 24 * 3600 * 1000 + 3600 * 1000),
      ];
      let prevNextMs = new Date(cLong8.next_review_at).getTime();
      for (const at of long8Times) {
        const r8 = await svc.reviewMotivationCandidateById(t, long8CandId, at);
        const row8 = (await candidatesFor(`AND id=$2`, [long8CandId]))[0];
        assert(
          r8.status === 'reviewed' &&
            row8?.state === 'linked' &&
            row8?.id === long8CandId &&
            row8?.goal_id === gLong8.id &&
            row8?.reason_code === 'goal_linked' &&
            new Date(row8.next_review_at).getTime() > at.getTime() &&
            new Date(row8.next_review_at).getTime() > prevNextMs,
          `M10 G1：无期限目标跨天/跨周复审应保持 linked 且推进 next_review：${JSON.stringify({ at, r8, row8 })}`,
        );
        prevNextMs = new Date(row8.next_review_at).getTime();
      }
      const gLong8CompletedAt = new Date(long8Times[2].getTime() + 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='completed', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong8.id, gLong8CompletedAt, t],
      );
      const long8CompleteEv = await insertEvent(
        randomUUID(),
        'goal.completed',
        gLong8.id,
        { toState: 'completed' },
        { at: gLong8CompletedAt },
      );
      const long8Complete1 = await applyMot(long8CompleteEv, gLong8CompletedAt);
      const long8Closed = (await candidatesFor(`AND id=$2`, [long8CandId]))[0];
      const long8Complete2 = await applyMot(long8CompleteEv, gLong8CompletedAt);
      const long8AfterDup = (await candidatesFor(`AND id=$2`, [long8CandId]))[0];
      assert(
        long8Complete1.handled &&
          long8Complete1.changed &&
          long8Closed?.state === 'expired' &&
          long8Closed?.reason_code === 'goal_completed' &&
          long8Closed?.goal_id === gLong8.id &&
          long8Complete2.action === 'closed_expired' &&
          long8AfterDup?.version === long8Closed?.version,
        `M10 G1：无期限目标完成后仅关闭一次并保留原因：${JSON.stringify({ long8Complete1, long8Closed, long8Complete2, long8AfterDup })}`,
      );
      // G 追加：兴趣探索的 proposed/evaluating 目标待批超过 7 天时，候选保持 linked 并滚动复审；获批后不出现 active+expired。
      const gPendingInterestId = randomUUID();
      const gPendingBase = new Date(now.getTime() + 60 * 24 * 3600 * 1000);
      await db.query(
        `INSERT INTO interest_profiles(id, tenant_id, agent_id, user_id, topic_key, display_name, state, affinity, curiosity)
         VALUES ($1,$2,$3,$4,$5,'M10 G 待批长时兴趣','discovered',0.5,0.6)`,
        [gPendingInterestId, t, a1, u1, `m10-g-pending-${t.slice(0, 8)}`],
      );
      const gPendingCreated = await withTransaction((client) =>
        planMod.createInterestExplorationGoalInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          interestId: gPendingInterestId,
          jobId: randomUUID(),
          goalKey: `m10-g-pending-goal:${gPendingInterestId}`,
          proposed: {
            title: 'M10 G 待批超过七天的兴趣目标',
            description: 'M10 G proposed/evaluating 策略验证',
            successCriteria: ['保持待批关联'],
            constraints: ['不自动执行外部动作'],
            priority: 30,
            resourceBudget: {},
            evidenceRefs: [],
            rationale: 'M10 G proposed/evaluating 滚动复核',
          },
          now: gPendingBase,
          correlationId: null,
        }),
      );
      assert(
        !gPendingCreated.skipped && gPendingCreated.goalId && gPendingCreated.candidateId,
        `M10 G proposed：待批目标/候选创建失败：${JSON.stringify(gPendingCreated)}`,
      );
      const gPendingGoalId = gPendingCreated.goalId;
      const gPendingCandId = gPendingCreated.candidateId;
      const gPendingRow0 = (await candidatesFor(`AND id=$2`, [gPendingCandId]))[0];
      assert(
        gPendingRow0?.state === 'linked' &&
          gPendingRow0?.goal_id === gPendingGoalId &&
          new Date(gPendingRow0.review_deadline).getTime() > gPendingBase.getTime() + 6 * 24 * 3600 * 1000,
        `M10 G proposed：待批目标初始关联/7d 截止异常：${JSON.stringify(gPendingRow0)}`,
      );
      const gPendingAfter7dAt = new Date(gPendingBase.getTime() + 8 * 24 * 3600 * 1000);
      const gPendingReview1 = await svc.reviewMotivationCandidateById(t, gPendingCandId, gPendingAfter7dAt);
      const gPendingRow1 = (await candidatesFor(`AND id=$2`, [gPendingCandId]))[0];
      assert(
        gPendingReview1.status === 'reviewed' &&
          gPendingReview1.reason === 'goal_pending' &&
          gPendingRow1?.state === 'linked' &&
          gPendingRow1?.goal_id === gPendingGoalId &&
          gPendingRow1?.reason_code === 'goal_pending' &&
          new Date(gPendingRow1.next_review_at).getTime() > gPendingAfter7dAt.getTime() &&
          new Date(gPendingRow1.review_deadline).getTime() > gPendingAfter7dAt.getTime(),
        `M10 G proposed：超过 7 天的 proposed 目标候选必须保持 linked 并滚动复审：${JSON.stringify({ gPendingReview1, gPendingRow1 })}`,
      );
      const gEvalAt = new Date(gPendingBase.getTime() + 9 * 24 * 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='evaluating', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gPendingGoalId, gEvalAt, t],
      );
      const gEvalReview = await svc.reviewMotivationCandidateById(t, gPendingCandId, new Date(gEvalAt.getTime() + 3600 * 1000));
      const gPendingRow2 = (await candidatesFor(`AND id=$2`, [gPendingCandId]))[0];
      assert(
        gEvalReview.status === 'reviewed' &&
          gEvalReview.reason === 'goal_pending' &&
          gPendingRow2?.state === 'linked' &&
          gPendingRow2?.goal_id === gPendingGoalId &&
          new Date(gPendingRow2.next_review_at).getTime() > gEvalAt.getTime() &&
          new Date(gPendingRow2.review_deadline).getTime() > gEvalAt.getTime(),
        `M10 G evaluating：evaluating 目标候选必须保持 linked 并滚动复审：${JSON.stringify({ gEvalReview, gPendingRow2 })}`,
      );
      const gPendingActivatedAt = new Date(gPendingBase.getTime() + 10 * 24 * 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='active', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gPendingGoalId, gPendingActivatedAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.activated', gPendingGoalId, { toState: 'active' }, { at: gPendingActivatedAt }),
        gPendingActivatedAt,
      );
      const gPendingRow3 = (await candidatesFor(`AND id=$2`, [gPendingCandId]))[0];
      const gPendingGoal3 = (await db.query(`SELECT state FROM goals WHERE id=$1 AND tenant_id=$2`, [gPendingGoalId, t])).rows[0];
      assert(
        gPendingGoal3?.state === 'active' &&
          gPendingRow3?.state === 'linked' &&
          gPendingRow3?.goal_id === gPendingGoalId &&
          gPendingRow3?.reason_code === 'goal_linked',
        `M10 G proposed：待批超过 7 天后获批进入 active，不得出现 active Goal + expired 候选：${JSON.stringify({ gPendingGoal3, gPendingRow3 })}`,
      );

      // Goal 暂停 → 激活、预算阻塞 → 激活：保留具体原因并推进复核，不建新 Goal。
      const pauseAt = new Date(longReviewAt.getTime() + 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='paused', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong.id, pauseAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.paused', gLong.id, { toState: 'paused' }, { at: pauseAt }),
        pauseAt,
      );
      const cLongPaused = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      assert(
        cLongPaused?.state === 'linked' &&
          cLongPaused?.goal_id === gLong.id &&
          cLongPaused?.reason_code === 'goal_paused' &&
          new Date(cLongPaused.next_review_at).getTime() > pauseAt.getTime() &&
          new Date(cLongPaused.review_deadline).getTime() > pauseAt.getTime(),
        `M10 G2：Goal 暂停后候选应保持关联、保留 goal_paused 并推进复核：${JSON.stringify(cLongPaused)}`,
      );
      const pauseReviewAt = new Date(pauseAt.getTime() + 3600 * 1000);
      const pauseReviewRes = await svc.reviewMotivationCandidateById(t, cLong.id, pauseReviewAt);
      const cLongPausedReviewed = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      const pauseActions = Number((await db.query(
        `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND goal_id=$2`,
        [t, gLong.id],
      )).rows[0].n);
      assert(
        pauseReviewRes.status === 'reviewed' &&
          cLongPausedReviewed?.state === 'linked' &&
          cLongPausedReviewed?.reason_code === 'goal_paused' &&
          new Date(cLongPausedReviewed.next_review_at).getTime() > pauseReviewAt.getTime() &&
          pauseActions === 0 &&
          Number((await db.query(
            `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
            [t, a1, u1, 'M10 G1 无期限活跃目标'],
          )).rows[0].n) === 1,
        `M10 G2：暂停期复审不得恢复执行或新建 Goal，应保留 goal_paused：${JSON.stringify({ pauseReviewRes, cLongPausedReviewed, pauseActions })}`,
      );
      const resumeAt = new Date(pauseAt.getTime() + 2 * 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='active', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong.id, resumeAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.activated', gLong.id, { toState: 'active' }, { at: resumeAt }),
        resumeAt,
      );
      const cLongResumed = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      assert(
        cLongResumed?.state === 'linked' &&
          cLongResumed?.reason_code === 'goal_linked' &&
          new Date(cLongResumed.next_review_at).getTime() > resumeAt.getTime(),
        `M10 G2：Goal 恢复激活后候选应回到 goal_linked：${JSON.stringify(cLongResumed)}`,
      );
      const budgetAt = new Date(resumeAt.getTime() + 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='blocked', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong.id, budgetAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.budget_exceeded', gLong.id, { reason: 'budget_exceeded' }, { at: budgetAt }),
        budgetAt,
      );
      const cLongBudget = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      assert(
        cLongBudget?.state === 'linked' &&
          cLongBudget?.reason_code === 'goal_budget_exceeded' &&
          new Date(cLongBudget.next_review_at).getTime() > budgetAt.getTime() &&
          new Date(cLongBudget.review_deadline).getTime() > budgetAt.getTime(),
        `M10 G2：预算阻塞候选应保持 linked、保留具体原因并推进复核：${JSON.stringify(cLongBudget)}`,
      );
      const reactivatedAt = new Date(budgetAt.getTime() + 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='active', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong.id, reactivatedAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.activated', gLong.id, { toState: 'active' }, { at: reactivatedAt }),
        reactivatedAt,
      );
      const cLongReactivated = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      assert(
        cLongReactivated?.state === 'linked' &&
          cLongReactivated?.reason_code === 'goal_linked' &&
          new Date(cLongReactivated.next_review_at).getTime() > reactivatedAt.getTime(),
        `M10 G2：预算阻塞恢复激活后候选应回到 goal_linked：${JSON.stringify(cLongReactivated)}`,
      );
      const cancelAt = new Date(reactivatedAt.getTime() + 3600 * 1000);
      await db.query(
        `UPDATE goals SET state='cancelled', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gLong.id, cancelAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.cancelled', gLong.id, { toState: 'cancelled' }, { at: cancelAt }),
        cancelAt,
      );
      const cLongCancelled = (await candidatesFor(`AND id=$2`, [cLong.id]))[0];
      assert(
        cLongCancelled?.state === 'revoked' &&
          cLongCancelled?.reason_code === 'goal_cancelled' &&
          cLongCancelled?.goal_id === gLong.id,
        `M10 G2：Goal 取消应关闭候选且不新建目标：${JSON.stringify(cLongCancelled)}`,
      );

      // Goal 删除 / 关联缺失：review 与 link 均记 goal_missing 且不重建。
      const gDelReview = await goalMod.createUserGoal(t, a1, u1, { title: 'M10 G2 删除后复审目标', priority: 55 });
      const cDelReview = await waitLinkedForGoal(gDelReview.id);
      await db.query(`UPDATE goals SET deleted_at=$2, updated_at=$2 WHERE id=$1 AND tenant_id=$3`, [gDelReview.id, cancelAt, t]);
      const delReviewRes = await svc.reviewMotivationCandidateById(
        t,
        cDelReview.id,
        new Date(cancelAt.getTime() + 3600 * 1000),
      );
      assert(
        delReviewRes.status === 'reviewed' &&
          delReviewRes.reason === 'goal_missing' &&
          delReviewRes.candidate?.state === 'revoked' &&
          delReviewRes.candidate?.reason_code === 'goal_missing',
        `M10 G2：目标删除后 review 应撤销候选并记 goal_missing：${JSON.stringify(delReviewRes)}`,
      );
      const gDelLink = await goalMod.createUserGoal(t, a1, u1, { title: 'M10 G2 删除后链接目标', priority: 55 });
      const cDelLink = await waitLinkedForGoal(gDelLink.id);
      await db.query(`UPDATE goals SET deleted_at=$2, updated_at=$2 WHERE id=$1 AND tenant_id=$3`, [gDelLink.id, cancelAt, t]);
      const delLinkRes = await svc.runMotivationLinkJob(t, cDelLink.id, new Date(cancelAt.getTime() + 3600 * 1000));
      const cDelLinkAfter = (await candidatesFor(`AND id=$2`, [cDelLink.id]))[0];
      const delGoalCount = Number((await db.query(
        `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
        [t, a1, u1, 'M10 G2 删除后链接目标'],
      )).rows[0].n);
      assert(
        delLinkRes.status === 'skipped' &&
          delLinkRes.reason === 'goal_missing' &&
          cDelLinkAfter?.state === 'revoked' &&
          cDelLinkAfter?.reason_code === 'goal_missing' &&
          delGoalCount === 1,
        `M10 G2：目标删除后 link 应记 goal_missing 且不重建 Goal：${JSON.stringify({ delLinkRes, cDelLinkAfter, delGoalCount })}`,
      );
      const gNoLink = await goalMod.createUserGoal(t, a1, u1, { title: 'M10 G2 关联缺失目标', priority: 55 });
      const cNoLink = await waitLinkedForGoal(gNoLink.id);
      await db.query(`UPDATE motivation_candidates SET goal_id=NULL, updated_at=$2 WHERE id=$1 AND tenant_id=$3`, [
        cNoLink.id,
        cancelAt,
        t,
      ]);
      const noLinkReview = await svc.reviewMotivationCandidateById(
        t,
        cNoLink.id,
        new Date(cancelAt.getTime() + 3600 * 1000),
      );
      assert(
        noLinkReview.status === 'reviewed' &&
          noLinkReview.reason === 'goal_missing' &&
          noLinkReview.candidate?.state === 'revoked',
        `M10 G2：linked 候选缺失 goal_id 时 review 应撤销候选：${JSON.stringify(noLinkReview)}`,
      );

      // 有明确 due_at 的活跃 Goal：按要求滚动复核，但不得伪造/顺延业务截止，也不得因候选截止判死。
      const gDueAt = new Date(now.getTime() + 48 * 3600 * 1000);
      const gDue = await goalMod.createUserGoal(t, a1, u1, {
        title: 'M10 G2 有期限活跃目标',
        dueAt: gDueAt.toISOString(),
        priority: 55,
      });
      const cDue = await waitLinkedForGoal(gDue.id);
      assert(
        cDue?.state === 'linked' &&
          cDue?.goal_id === gDue.id &&
          Math.abs(new Date(cDue.review_deadline).getTime() - gDueAt.getTime()) < 1000 &&
          new Date(cDue.next_review_at).getTime() < new Date(cDue.review_deadline).getTime(),
        `M10 G2：有期限活跃 Goal 应使用 due_at 作为候选硬上限：${JSON.stringify({ cDue, gDueAt })}`,
      );
      const duePast = new Date(now.getTime() - 3600 * 1000);
      await db.query(`UPDATE goals SET due_at=$2, version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$3`, [
        gDue.id,
        duePast,
        t,
      ]);
      const dueReviewAt = new Date(now.getTime() + 25 * 3600 * 1000);
      const dueReviewRes = await svc.reviewMotivationCandidateById(t, cDue.id, dueReviewAt);
      const gDueAfter = (await db.query(`SELECT due_at FROM goals WHERE id=$1 AND tenant_id=$2`, [gDue.id, t])).rows[0];
      assert(
        dueReviewRes.status === 'reviewed' &&
          dueReviewRes.reason === 'goal_due_pending' &&
          dueReviewRes.candidate?.state === 'linked' &&
          dueReviewRes.candidate?.reason_code === 'goal_due_pending' &&
          new Date(dueReviewRes.candidate.next_review_at).getTime() > dueReviewAt.getTime() &&
          new Date(dueReviewRes.candidate.review_deadline).getTime() > dueReviewAt.getTime() &&
          new Date(gDueAfter.due_at).getTime() === duePast.getTime(),
        `M10 G2：业务到期但 Goal 仍 active 时不得判死或改写业务 due_at：${JSON.stringify({ dueReviewRes, gDueAfter })}`,
      );
      await db.query(
        `UPDATE goals SET state='expired', version=version+1, updated_at=$2 WHERE id=$1 AND tenant_id=$3`,
        [gDue.id, dueReviewAt, t],
      );
      await applyMot(
        await insertEvent(randomUUID(), 'goal.expired', gDue.id, { toState: 'expired' }, { at: dueReviewAt }),
        dueReviewAt,
      );
      const cDueExpired = (await candidatesFor(`AND id=$2`, [cDue.id]))[0];
      assert(
        cDueExpired?.state === 'expired' && cDueExpired?.reason_code === 'goal_expired',
        `M10 G2：明确到期 Goal 应关闭候选：${JSON.stringify(cDueExpired)}`,
      );

      // 3) interest_exploration：复用 planning 事务 helper，显式三字段 + linked 候选；重复跳过并审计；不写 interest_profiles。
      const interestId = randomUUID();
      await db.query(
        `INSERT INTO interest_profiles(id, tenant_id, agent_id, user_id, topic_key, display_name, state, affinity, curiosity)
         VALUES ($1,$2,$3,$4,$5,'M10 手冲咖啡','discovered',0.5,0.6)`,
        [interestId, t, a1, u1, `m10-it-${t.slice(0, 8)}`],
      );
      const interestBefore = (await db.query(`SELECT * FROM interest_profiles WHERE id=$1`, [interestId])).rows[0];
      const createdInterest = await withTransaction((client) =>
        planMod.createInterestExplorationGoalInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          interestId,
          jobId: randomUUID(),
          goalKey: `m10-it-interest-goal:${interestId}:0`,
          proposed: {
            title: 'M10 用户请求目标',
            description: 'M10_SECRET_INTEREST_DESC',
            successCriteria: ['形成可验证的探索记录'],
            constraints: ['不自动执行外部动作'],
            priority: 35,
            resourceBudget: {},
            evidenceRefs: [obsId],
            rationale: 'M10 定向集成',
          },
          now,
          correlationId: null,
        }),
      );
      assert(!createdInterest.skipped && createdInterest.goalId && createdInterest.candidateId, `M10：兴趣探索目标/候选创建失败：${JSON.stringify(createdInterest)}`);
      const iGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [createdInterest.goalId, t])).rows[0];
      const iCand = (await db.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [createdInterest.candidateId, t])).rows[0];
      assert(
        iGoal?.state === 'proposed' &&
          iGoal?.origin === 'curiosity' &&
          iGoal?.motivation === 'interest_exploration' &&
          iGoal?.initiated_by === 'agent' &&
          Array.isArray(iGoal?.interest_refs) &&
          iGoal.interest_refs.includes(interestId),
        `M10：兴趣探索 Goal 三字段异常：${JSON.stringify(iGoal)}`,
      );
      assert(
        iCand?.state === 'linked' &&
          iCand?.goal_id === createdInterest.goalId &&
          iCand?.motivation === 'interest_exploration' &&
          iCand?.initiated_by === 'agent' &&
          iCand?.evidence_refs.some((x) => x === `interest:${interestId}`),
        `M10：兴趣探索候选异常：${JSON.stringify(iCand)}`,
      );
      assert(
        iCand.question === cUser.question &&
          iCand.motivation !== cUser.motivation &&
          iCand.initiated_by === 'agent' &&
          cUser.initiated_by === 'user' &&
          iCand.goal_id !== cUser.goal_id &&
          iGoal.id !== g1 &&
          JSON.stringify(iCand.evidence_refs) !== JSON.stringify(cUser.evidence_refs),
        `M10：同题材料经用户委托与兴趣复审应产生可区分候选：${JSON.stringify({ cUser, iCand })}`,
      );
      const createdDup = await withTransaction((client) =>
        planMod.createInterestExplorationGoalInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          interestId,
          jobId: randomUUID(),
          goalKey: `m10-it-interest-goal:${interestId}:1`,
          proposed: { title: '  m10 用户请求目标！ ', evidenceRefs: [obsId], priority: 35 },
          now: now,
          correlationId: null,
        }),
      );
      assert(createdDup.skipped && createdDup.reason === 'interest_duplicate', `M10：重复兴趣目标未跳过：${JSON.stringify(createdDup)}`);
      const dupAudit = (await db.query(
        `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='motivation.interest_duplicate_skipped' AND target_id=$2 AND reason_code='interest_duplicate'`,
        [t, interestId],
      )).rows;
      assert(dupAudit.length >= 1, 'M10：重复兴趣目标跳过缺少审计');
      const iGoals = (await db.query(
        `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND interest_refs @> $4::jsonb`,
        [t, a1, u1, JSON.stringify([interestId])],
      )).rows[0].n;
      assert(iGoals === 1, `M10：同兴趣/问题不应产生多个 Goal：${iGoals}`);
      const interestAfter = (await db.query(`SELECT * FROM interest_profiles WHERE id=$1`, [interestId])).rows[0];
      assert(
        Number(interestAfter.exploration_count) === Number(interestBefore.exploration_count) &&
          Number(interestAfter.version) === Number(interestBefore.version) &&
          String(interestAfter.next_review_at) === String(interestBefore.next_review_at) &&
          String(interestAfter.affinity) === String(interestBefore.affinity) &&
          String(interestAfter.curiosity) === String(interestBefore.curiosity) &&
          JSON.stringify(interestAfter.evidence_refs) === JSON.stringify(interestBefore.evidence_refs),
        `M10：M10 规则不得改写 interest_profiles：${JSON.stringify({ interestBefore, interestAfter })}`,
      );

      // 3.1) 兴趣复审终态冷却前置：候选进入终态后 7 天内再次复审不得先插 Goal 再被抑制。
      await db.query(`UPDATE goals SET state='abandoned', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [iGoal.id, t]);
      await applyMot(await insertEvent(randomUUID(), 'goal.abandoned', iGoal.id, { toState: 'abandoned' }));
      const iCandTerminal = (await db.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [iCand.id, t])).rows[0];
      assert(
        iCandTerminal?.state === 'revoked' && iCandTerminal?.reason_code === 'goal_abandoned',
        `M10：兴趣候选未随 Goal 放弃进入终态：${JSON.stringify(iCandTerminal)}`,
      );
      const cooldownJobId = randomUUID();
      const createdCooldown = await withTransaction((client) =>
        planMod.createInterestExplorationGoalInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          interestId,
          jobId: cooldownJobId,
          goalKey: `m10-it-interest-goal:${interestId}:cooldown`,
          proposed: { title: 'M10 用户请求目标', evidenceRefs: [obsId], priority: 35 },
          now,
          correlationId: null,
        }),
      );
      assert(
        createdCooldown.skipped && createdCooldown.reason === 'terminal_cooldown' && !createdCooldown.goalId,
        `M10：终态冷却期内兴趣复审不应创建 Goal：${JSON.stringify(createdCooldown)}`,
      );
      const iGoalsAfterCooldown = Number((await db.query(
        `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND interest_refs @> $4::jsonb`,
        [t, a1, u1, JSON.stringify([interestId])],
      )).rows[0].n);
      assert(iGoalsAfterCooldown === 1, `M10：终态冷却期内兴趣复审产生了额外 Goal：${iGoalsAfterCooldown}`);
      assert(
        (await db.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='motivation.suppressed_terminal' AND target_id=$2`,
          [t, iCand.id],
        )).rows.length >= 1,
        'M10：兴趣终态冷却抑制缺少审计',
      );

      // 3.1.1) P1-02：整批兴趣复审均被跳过时 interest.reviewed 标记 produced=false；冷却结束后并发重放最多一对目标/候选。
      const iRun = randomUUID();
      await db.query(
        `INSERT INTO interest_profiles(id, tenant_id, agent_id, user_id, topic_key, display_name, state, affinity, curiosity, evidence_refs)
         VALUES ($1,$2,$3,$4,$5,'M10 真实兴趣复审','discovered',0.5,0.6,$6::jsonb)`,
        [iRun, t, a1, u1, `m10-it-run-${t.slice(0, 8)}`, JSON.stringify([obsId])],
      );
      const runJob1 = randomUUID();
      const runJob2 = randomUUID();
      const run1 = await planMod.runInterestReview(t, iRun, {
        jobId: runJob1,
        correlationId: null,
        now,
      });
      assert(
        run1.status === 'created' && !!run1.goalId && Array.isArray(run1.goalIds) && run1.goalIds.length === 1,
        `M10：真实兴趣复审首次应创建一对目标/候选：${JSON.stringify(run1)}`,
      );
      const run2 = await planMod.runInterestReview(t, iRun, {
        jobId: runJob2,
        correlationId: null,
        now: new Date(now.getTime() + 60_000),
      });
      assert(
        run2.status === 'skipped' && run2.reasonCode === 'INTEREST_GOAL_SKIPPED' && (run2.goalIds?.length ?? 0) === 0,
        `M10：整批跳过时兴趣复审应返回 skipped/INTEREST_GOAL_SKIPPED：${JSON.stringify(run2)}`,
      );
      const run2Event = (await db.query(
        `SELECT payload FROM events WHERE tenant_id=$1 AND event_type='interest.reviewed' AND aggregate_id=$2
           AND idempotency_key=$3 LIMIT 1`,
        [t, iRun, `interest-reviewed:${runJob2}`],
      )).rows[0];
      assert(
        run2Event && run2Event.payload?.produced === false && run2Event.payload?.reasonCode === 'INTEREST_GOAL_SKIPPED',
        `M10：整批跳过 interest.reviewed 未标记 produced=false：${JSON.stringify(run2Event?.payload)}`,
      );
      const run2Audit = (await db.query(
        `SELECT metadata_redacted, reason_code FROM audit_records
         WHERE tenant_id=$1 AND action='interest.review' AND target_id=$2 AND correlation_id IS NULL
           AND metadata_redacted->>'jobId'=$3 LIMIT 1`,
        [t, iRun, runJob2],
      )).rows[0];
      assert(
        run2Audit?.reason_code === 'INTEREST_GOAL_SKIPPED' && run2Audit?.metadata_redacted?.produced === false,
        `M10：整批跳过审计未记录 produced=false：${JSON.stringify(run2Audit)}`,
      );
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND interest_refs @> $2::jsonb`,
          [t, JSON.stringify([iRun])],
        )).rows[0].n) === 1,
        'M10：整批跳过不应新建 Goal',
      );
      // 将该兴趣候选置为 8 天前终态（已过 7 天冷却），并发重放两次。
      await db.query(
        `UPDATE goals SET state='cancelled', version=version+1, updated_at=$3 WHERE id=$1 AND tenant_id=$2`,
        [run1.goalId, t, new Date(now.getTime() - 8 * 86400_000)],
      );
      await db.query(
        `UPDATE motivation_candidates
         SET state='revoked', reason_code='goal_cancelled', version=version+1, updated_at=$5
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND evidence_refs @> $4::jsonb`,
        [t, a1, u1, JSON.stringify([`interest:${iRun}`]), new Date(now.getTime() - 8 * 86400_000)],
      );
      const replayAt = new Date(now.getTime() + 8 * 86400_000);
      const replayTitle = 'M10 冷却后并发重放探索';
      const replayGoalKey = `m10-it-replay-goal-${iRun}`;
      const replayOnce = (jobId) =>
        withTransaction((client) =>
          planMod.createInterestExplorationGoalInTx(client, {
            tenantId: t,
            agentId: a1,
            userId: u1,
            interestId: iRun,
            jobId,
            goalKey: replayGoalKey,
            proposed: { title: replayTitle, evidenceRefs: [obsId], priority: 35 },
            now: replayAt,
            correlationId: null,
          }),
        );
      const [replayA, replayB] = await Promise.all([replayOnce(randomUUID()), replayOnce(randomUUID())]);
      const replayCreated = [replayA, replayB].filter((r) => !r.skipped);
      const replaySkipped = [replayA, replayB].filter((r) => r.skipped);
      assert(
        replayCreated.length === 1 && replaySkipped.length === 1 && replaySkipped[0].reason === 'interest_duplicate',
        `M10：冷却结束后并发重放应最多形成一对目标/候选：${JSON.stringify({ replayA, replayB })}`,
      );
      const replayQuestionKey = rules.buildQuestionKey(rules.normalizeQuestionText(replayTitle));
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND title=$4`,
          [t, a1, u1, replayTitle],
        )).rows[0].n) === 1,
        'M10：冷却后并发重放产生了多个 Goal',
      );
      assert(
        Number((await db.query(
          `SELECT count(*)::int AS n FROM motivation_candidates
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND motivation='interest_exploration' AND question_key=$4`,
          [t, a1, u1, replayQuestionKey],
        )).rows[0].n) === 1,
        'M10：冷却后并发重放产生了多个候选',
      );

      // 3.2) motivation.link 复用已有非终态 Goal（含 deferred 候选重试），不重复建 Goal。
      const kReuse = randomUUID();
      const reuseQuestion = rules.buildUncertaintyQuestion('M10 复用主题', '复用条件');
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 复用主题','复用条件','M10 复用知识','conflicted',$5::jsonb,'user',1)`,
        [kReuse, t, a1, u1, JSON.stringify([obsId])],
      );
      const gReuse = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority, motivation, initiated_by, evidence_refs)
         VALUES ($1,$2,$3,$4,'curiosity','proposed',$5,50,'uncertainty_reduction','agent',$6::jsonb)`,
        [gReuse, t, a1, u1, reuseQuestion, JSON.stringify([obsId])],
      );
      const reuseOutcome = await withTransaction(async (client) => {
        const up = await svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: reuseQuestion,
          stopCondition: rules.defaultStopCondition('uncertainty_reduction', kReuse.slice(0, 24)),
          evidenceRefs: [`knowledge:${kReuse}`],
          evidenceVersionMeta: [kReuse],
          priority: 70,
          state: 'deferred',
          nextReviewAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
          reasonCode: 'deferred_for_reuse_test',
          now,
          enqueueLink: false,
        });
        const linked = await svc.linkMotivationCandidateInTx(client, t, up.row.id, now);
        return { up, linked };
      });
      assert(
        reuseOutcome.up.action === 'inserted' &&
          reuseOutcome.up.row?.state === 'deferred' &&
          reuseOutcome.linked.status === 'linked' &&
          reuseOutcome.linked.goalId === gReuse,
        `M10：motivation.link 未复用已有非终态 Goal / deferred 重试失败：${JSON.stringify(reuseOutcome.linked)}`,
      );
      const reuseCand = (await db.query(`SELECT * FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`, [reuseOutcome.up.row.id, t])).rows[0];
      assert(
        reuseCand?.state === 'linked' && reuseCand?.goal_id === gReuse && reuseCand?.reason_code === 'goal_reused',
        `M10：复用 Goal 后候选关联异常：${JSON.stringify(reuseCand)}`,
      );
      const reuseGoals = Number((await db.query(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND motivation='uncertainty_reduction' AND title=$4`,
        [t, a1, u1, reuseQuestion],
      )).rows[0].n);
      assert(reuseGoals === 1, `M10：复用已有 Goal 时不应再插入新 Goal：${reuseGoals}`);
      assert(
        (await db.query(
          `SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='motivation.goal_reused' AND target_id=$2`,
          [t, gReuse],
        )).rows.length >= 1,
        'M10：复用已有 Goal 缺少审计',
      );

      // 4) commitment：24h 内 active 对象约定 → 调度器入队 evaluate（幂等）→ 候选；取消/关系变化撤销。
      const dueMs = now.getTime() + 2 * 3600 * 1000;
      const commitments = [
        '旧字符串约定应忽略',
        { id: 'c-1', text: 'M10 每周复盘', dueAt: new Date(dueMs).toISOString(), status: 'active' },
        { id: 'c-done', text: '已完成约定', dueAt: new Date(dueMs).toISOString(), status: 'completed' },
      ];
      await db.query(`UPDATE relationship_states SET commitments=$2::jsonb, version=version+1 WHERE id=$1`, [rU1, JSON.stringify(commitments)]);
      const scan1 = await schedMod.scanSchedulesForTenant(db, t, now);
      assert(scan1.dueCommitments >= 1, `M10：调度器未扫描到 24h 约定：${JSON.stringify(scan1)}`);
      await schedMod.scanSchedulesForTenant(db, t, now);
      const evalKey = `motivation.evaluate:${rU1}:c-1:${dueMs}`;
      const evalJobs = (await db.query(
        `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='motivation.evaluate' AND idempotency_key=$2`,
        [t, evalKey],
      )).rows[0].n;
      assert(evalJobs === 1, `M10：重复扫描不应重复入队 evaluate：${evalJobs}`);
      let cCommit = null;
      for (let i = 0; i < 160; i += 1) {
        cCommit = (await candidatesFor(`AND motivation='commitment' AND stop_condition LIKE '%c-1%'`))[0];
        if (cCommit) break;
        await sleep(200);
      }
      assert(
        cCommit && cCommit.initiated_by === 'system' && cCommit.stop_condition.includes('c-1') && cCommit.review_deadline,
        `M10：commitment 候选未创建或字段异常：${JSON.stringify(cCommit)}`,
      );
      assert(
        !(await candidatesFor(`AND motivation='commitment' AND stop_condition LIKE '%c-done%'`)).length,
        'M10：非 active/字符串约定不应生成候选',
      );
      assert(
        !(await db.query(`SELECT 1 FROM goals WHERE tenant_id=$1 AND motivation='commitment' AND user_id=$2`, [t, u1])).rows.length,
        'M10：commitment 缺少可验证证据时不得新建 Goal',
      );
      await db.query(`UPDATE relationship_states SET commitments='[]'::jsonb, version=version+1 WHERE id=$1`, [rU1]);
      const rRel = await applyMot(await insertEvent(randomUUID(), 'relationship.updated', rU1, { fromStatus: 'active', toStatus: 'active' }));
      assert(rRel.handled, `M10：relationship.updated 未处理：${JSON.stringify(rRel)}`);
      cCommit = (await candidatesFor(`AND id=$2`, [cCommit.id]))[0];
      assert(cCommit.state === 'revoked' && cCommit.reason_code === 'commitment_cancelled', `M10：约定取消未撤销候选：${JSON.stringify(cCommit)}`);

      // 5) strategy_improvement：24h 同工具失败 ≥2 → 候选 + proposed Goal（不自动重试）；3 次更新同候选；>3 停止新建。
      const actionIds = [];
      for (let i = 0; i < 2; i += 1) {
        const aid = randomUUID();
        actionIds.push(aid);
        await db.query(
          `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
             rationale, idempotency_key, authorized_scope, state, version, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'m10.demo_tool','{}'::jsonb,'hash_m10','read_only','M10_SECRET_ACTION',
             $5,'[]'::jsonb,'failed',2,$6,$6)`,
          [aid, t, a1, u1, `m10-action:${aid}`, new Date(now.getTime() - 60_000)],
        );
      }
      const rAct2 = await applyMot(
        await insertEvent(randomUUID(), 'action.failed', actionIds[1], { status: 'failed', errorCode: 'E_M10' }),
      );
      assert(rAct2.handled && rAct2.changed, `M10：第二次失败未生成候选：${JSON.stringify(rAct2)}`);
      let sCand = null;
      let sGoal = null;
      for (let i = 0; i < 160; i += 1) {
        sCand = (await candidatesFor(`AND motivation='strategy_improvement'`))[0];
        if (sCand?.goal_id) {
          sGoal = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [sCand.goal_id, t])).rows[0];
          if (sGoal) break;
        }
        await sleep(200);
      }
      assert(sCand && sGoal, `M10：策略改进候选未关联 proposed Goal：${JSON.stringify({ sCand, sGoal })}`);
      assert(
        sGoal.state === 'proposed' &&
          sGoal.origin === 'maintenance' &&
          sGoal.motivation === 'strategy_improvement' &&
          sGoal.initiated_by === 'agent' &&
          Array.isArray(sGoal.success_criteria) &&
          sGoal.success_criteria.length > 0 &&
          Array.isArray(sGoal.constraints) &&
          sGoal.constraints.length > 0,
        `M10：策略改进 Goal 字段异常：${JSON.stringify(sGoal)}`,
      );
      assert(
        sCand.state === 'linked' &&
          sCand.question.includes('失败 2 次') &&
          Array.isArray(sGoal.evidence_refs) &&
          sGoal.evidence_refs.every((x) => /^[0-9a-f-]{36}$/i.test(x)) &&
          sGoal.evidence_refs.includes(actionIds[1]),
        `M10：策略候选问题/证据异常：${JSON.stringify({ sCand, evidence: sGoal.evidence_refs })}`,
      );
      const action3 = randomUUID();
      actionIds.push(action3);
      await db.query(
        `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
           rationale, idempotency_key, authorized_scope, state, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'m10.demo_tool','{}'::jsonb,'hash_m10','read_only','M10_SECRET_ACTION',
           $5,'[]'::jsonb,'failed',2,$6,$6)`,
        [action3, t, a1, u1, `m10-action:${action3}`, now],
      );
      await applyMot(await insertEvent(randomUUID(), 'action.failed', action3, { status: 'failed', errorCode: 'E_M10' }));
      const stratAfter3 = await candidatesFor(`AND motivation='strategy_improvement'`);
      assert(
        stratAfter3.length === 1 && stratAfter3[0].id === sCand.id && stratAfter3[0].question.includes('失败 3 次'),
        `M10：第三次失败应更新同一候选而非新建：${JSON.stringify(stratAfter3.map((c) => [c.id, c.question, c.state]))}`,
      );
      const action4 = randomUUID();
      actionIds.push(action4);
      await db.query(
        `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
           rationale, idempotency_key, authorized_scope, state, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'m10.demo_tool','{}'::jsonb,'hash_m10','read_only','M10_SECRET_ACTION',
           $5,'[]'::jsonb,'failed',2,$6,$6)`,
        [action4, t, a1, u1, `m10-action:${action4}`, now],
      );
      const rAct4 = await applyMot(await insertEvent(randomUUID(), 'action.failed', action4, { status: 'failed', errorCode: 'E_M10' }));
      assert(rAct4.action === 'suppressed_attempt_limit', `M10：超过尝试上限应抑制新建：${JSON.stringify(rAct4)}`);
      assert((await candidatesFor(`AND motivation='strategy_improvement'`)).length === 1, 'M10：超过上限后不应新建第二个候选');
      assert(
        (await db.query(`SELECT 1 FROM audit_records WHERE tenant_id=$1 AND action='motivation.suppressed_attempt_limit'`, [t])).rows.length >= 1,
        'M10：尝试上限缺少审计',
      );

      // 5.1) strategy_improvement 按 goal_id 分组：两个不同 Goal 使用同一工具失败互不污染。
      const gStrat1 = randomUUID();
      const gStrat2 = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority, motivation, initiated_by)
         VALUES ($1,$2,$3,$4,'maintenance','active','M10 策略原目标一',50,'strategy_improvement','agent'),
                ($5,$2,$3,$4,'maintenance','active','M10 策略原目标二',50,'strategy_improvement','agent')`,
        [gStrat1, t, a1, u1, gStrat2],
      );
      const insertIsoFailedAction = async (goalId, atMs) => {
        const aid = randomUUID();
        await db.query(
          `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, goal_id, arguments, args_hash, impact_level,
             rationale, idempotency_key, authorized_scope, state, version, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'m10.iso_tool',$5,'{}'::jsonb,'hash_m10_iso','read_only','M10_SECRET_ACTION_ISO',
             $6,'[]'::jsonb,'failed',2,$7,$7)`,
          [aid, t, a1, u1, goalId, `m10-iso-action:${aid}`, new Date(atMs)],
        );
        return aid;
      };
      const isoF1G1 = await insertIsoFailedAction(gStrat1, now.getTime() - 120_000);
      const isoF1G2 = await insertIsoFailedAction(gStrat2, now.getTime() - 110_000);
      const rIsoF1G1 = await applyMot(await insertEvent(randomUUID(), 'action.failed', isoF1G1, { status: 'failed', errorCode: 'E_M10_ISO' }));
      const rIsoF1G2 = await applyMot(await insertEvent(randomUUID(), 'action.failed', isoF1G2, { status: 'failed', errorCode: 'E_M10_ISO' }));
      assert(
        rIsoF1G1.action === 'below_threshold' && rIsoF1G2.action === 'below_threshold',
        `M10：不同 Goal 的同工具单次失败不应合并计数：${JSON.stringify([rIsoF1G1, rIsoF1G2])}`,
      );
      const isoCandBefore = await candidatesFor(`AND motivation='strategy_improvement' AND question LIKE '%m10.iso_tool%'`);
      assert(isoCandBefore.length === 0, `M10：两个不同 Goal 各失败一次却生成了候选：${JSON.stringify(isoCandBefore)}`);

      const isoF2G1 = await insertIsoFailedAction(gStrat1, now.getTime() - 60_000);
      const rIsoF2G1 = await applyMot(await insertEvent(randomUUID(), 'action.failed', isoF2G1, { status: 'failed', errorCode: 'E_M10_ISO' }));
      assert(rIsoF2G1.changed, `M10：Goal1 第二次失败未生成候选：${JSON.stringify(rIsoF2G1)}`);
      let isoC1 = null;
      let isoGoal1 = null;
      for (let i = 0; i < 160; i += 1) {
        isoC1 = (await candidatesFor(`AND motivation='strategy_improvement' AND question LIKE '%m10.iso_tool%' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`action:${isoF2G1}`]),
        ]))[0];
        if (isoC1?.goal_id) {
          isoGoal1 = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [isoC1.goal_id, t])).rows[0];
          if (isoGoal1?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(
        isoC1 && isoGoal1 && isoC1.state === 'linked' && isoC1.question.includes(gStrat1) && !isoC1.question.includes(gStrat2),
        `M10：Goal1 策略候选未按目标隔离或未关联 Goal：${JSON.stringify({ isoC1, isoGoal1 })}`,
      );
      const isoC1Refs = Array.isArray(isoC1.evidence_refs) ? isoC1.evidence_refs : [];
      assert(
        isoC1Refs.includes(`action:${isoF1G1}`) &&
          isoC1Refs.includes(`action:${isoF2G1}`) &&
          !isoC1Refs.includes(`action:${isoF1G2}`),
        `M10：Goal1 策略候选证据混入其他目标失败：${JSON.stringify(isoC1Refs)}`,
      );

      const isoF2G2 = await insertIsoFailedAction(gStrat2, now.getTime() - 30_000);
      const rIsoF2G2 = await applyMot(await insertEvent(randomUUID(), 'action.failed', isoF2G2, { status: 'failed', errorCode: 'E_M10_ISO' }));
      assert(rIsoF2G2.changed, `M10：Goal2 第二次失败未生成候选：${JSON.stringify(rIsoF2G2)}`);
      let isoC2 = null;
      let isoGoal2 = null;
      for (let i = 0; i < 160; i += 1) {
        isoC2 = (await candidatesFor(`AND motivation='strategy_improvement' AND question LIKE '%m10.iso_tool%' AND evidence_refs @> $2::jsonb`, [
          JSON.stringify([`action:${isoF2G2}`]),
        ]))[0];
        if (isoC2?.goal_id) {
          isoGoal2 = (await db.query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2`, [isoC2.goal_id, t])).rows[0];
          if (isoGoal2?.state === 'proposed') break;
        }
        await sleep(200);
      }
      assert(
        isoC2 &&
          isoGoal2 &&
          isoC2.id !== isoC1.id &&
          isoC2.goal_id !== isoC1.goal_id &&
          isoC2.question.includes(gStrat2) &&
          isoC2.question !== isoC1.question &&
          isoC2.state === 'linked',
        `M10：Goal2 策略候选未独立于 Goal1：${JSON.stringify({ isoC1: isoC1?.id, isoC2: isoC2?.id, isoGoal2 })}`,
      );
      const isoC2Refs = Array.isArray(isoC2.evidence_refs) ? isoC2.evidence_refs : [];
      assert(
        isoC2Refs.includes(`action:${isoF1G2}`) &&
          isoC2Refs.includes(`action:${isoF2G2}`) &&
          !isoC2Refs.includes(`action:${isoF1G1}`) &&
          !isoC2Refs.includes(`action:${isoF2G1}`),
        `M10：Goal2 策略候选证据混入其他目标失败：${JSON.stringify(isoC2Refs)}`,
      );
      const isoCandsAfter = await candidatesFor(`AND motivation='strategy_improvement' AND question LIKE '%m10.iso_tool%'`);
      assert(isoCandsAfter.length === 2, `M10：同一工具两个目标应各有一个候选，实际 ${isoCandsAfter.length}`);

      // 5.2) P2-02：三条及四条失败先全部入库，再按正序/逆序/重放消费，只产生一个候选且不自动重试原动作。
      const uBulk = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m10_int','member')`,
        [uBulk, t, `m10_bulk_${uBulk.slice(0, 8)}`],
      );
      const runBulkFailures = async (toolName, order, failureCount = 3) => {
        const ids = [];
        for (let i = 0; i < failureCount; i += 1) {
          const aid = randomUUID();
          ids.push(aid);
          await db.query(
            `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
               rationale, idempotency_key, authorized_scope, state, version, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,$6,'read_only','M10_SECRET_ACTION_BULK',
               $7,'[]'::jsonb,'failed',2,$8,$8)`,
            [aid, t, a1, uBulk, toolName, `hash-${toolName}`, `m10-bulk:${aid}`, new Date(now.getTime() - 120_000 + i * 1000)],
          );
        }
        const results = [];
        for (const idx of order) {
          const ev = await insertEvent(randomUUID(), 'action.failed', ids[idx], { status: 'failed', errorCode: 'E_M10_BULK' }, { userId: uBulk });
          results.push(await applyMot(ev));
        }
        const cands = await candidatesFor(`AND motivation='strategy_improvement' AND question LIKE $2`, [
          `%${toolName}%`,
        ]);
        assert(
          cands.length === 1 &&
            results[0].changed === true &&
            Array.isArray(cands[0].evidence_refs) &&
            ids.every((id) => cands[0].evidence_refs.includes(`action:${id}`)),
          `M10：批量失败 ${toolName} 应只形成一个候选并合并三条证据：${JSON.stringify({ results, cands })}`,
        );
        const actionRows = (await db.query(
          `SELECT id, state FROM action_requests WHERE tenant_id=$1 AND user_id=$2 AND tool_name=$3 ORDER BY id`,
          [t, uBulk, toolName],
        )).rows;
        assert(
          actionRows.length === failureCount && actionRows.every((r) => r.state === 'failed'),
          `M10：策略候选不得自动重试或新增原动作：${JSON.stringify(actionRows)}`,
        );
      };
      await runBulkFailures('m10.bulkfwd', [0, 1, 2]);
      await runBulkFailures('m10.bulkrev', [2, 1, 0]);
      await runBulkFailures('m10.bulkreplay', [0, 0, 1, 2]);
      await runBulkFailures('m10.bulk4fwd', [0, 1, 2, 3], 4);
      await runBulkFailures('m10.bulk4rev', [3, 2, 1, 0], 4);

      // 5.3) P2-01：100 条阻塞 Goal 候选 + 1 条正常到期候选；复审阻塞项推进 next_review_at 且保留原因，不饿死后继。
      const tStarve = randomUUID();
      const aStarve = randomUUID();
      const uStarve = randomUUID();
      const starveNow = new Date(now.getTime() + 365 * 24 * 3600 * 1000);
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M10 阻塞复审隔离租户')`, [tStarve]);
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m10_int','owner')`,
        [uStarve, tStarve, `m10_starve_${uStarve.slice(0, 8)}`],
      );
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M10 阻塞伙伴')`, [aStarve, tStarve]);
      const blockedCandIds = [];
      for (let i = 0; i < 100; i += 1) {
        const gid = randomUUID();
        const cid = randomUUID();
        blockedCandIds.push(cid);
        await db.query(
          `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
           VALUES ($1,$2,$3,$4,'user_request','blocked',$5,50)`,
          [gid, tStarve, aStarve, uStarve, `M10 阻塞目标 ${i + 1}`],
        );
        await db.query(
          `INSERT INTO motivation_candidates(id, tenant_id, agent_id, user_id, visibility_scope, motivation, initiated_by,
             question, question_key, evidence_refs, evidence_version, stop_condition, state, priority, goal_id,
             next_review_at, review_deadline, reason_code)
           VALUES ($1,$2,$3,$4,'private','user_request','agent',$5,$6,'[]'::jsonb,'v1',$7,'linked',50,$8,$9,$10,$11)`,
          [
            cid,
            tStarve,
            aStarve,
            uStarve,
            `M10 阻塞候选 ${i + 1}`,
            `m10-starve-${i + 1}`,
            `M10 阻塞停止条件 ${i + 1}`,
            gid,
            new Date(starveNow.getTime() - 10 * 3600 * 1000 + i * 1000),
            new Date(starveNow.getTime() + 30 * 24 * 3600 * 1000),
            'goal_budget_exceeded',
          ],
        );
      }
      const normalCandId = randomUUID();
      await db.query(
        `INSERT INTO motivation_candidates(id, tenant_id, agent_id, user_id, visibility_scope, motivation, initiated_by,
           question, question_key, evidence_refs, evidence_version, stop_condition, state, priority,
           next_review_at, review_deadline, reason_code)
         VALUES ($1,$2,$3,$4,'private','user_request','agent','M10 第 101 条正常候选','m10-starve-normal',
           '[]'::jsonb,'v1','M10 正常停止条件','candidate',50,$5,$6,'normal_review')`,
        [
          normalCandId,
          tStarve,
          aStarve,
          uStarve,
          new Date(starveNow.getTime() - 3600 * 1000),
          new Date(starveNow.getTime() + 7 * 24 * 3600 * 1000),
        ],
      );
      const starveScan1 = await schedMod.scanSchedulesForTenant(db, tStarve, starveNow);
      assert(
        starveScan1.dueMotivationCandidates === 100,
        `M10：首轮扫描应恰好取到 100 条阻塞候选：${JSON.stringify(starveScan1)}`,
      );
      for (const cid of blockedCandIds) {
        const r = await svc.reviewMotivationCandidateById(tStarve, cid, starveNow);
        assert(
          r.status === 'reviewed' && r.reason === 'goal_budget_exceeded' && r.candidate?.reason_code === 'goal_budget_exceeded',
          `M10：阻塞候选复审应保留具体原因：${JSON.stringify(r)}`,
        );
        assert(
          r.candidate?.next_review_at && new Date(r.candidate.next_review_at).getTime() > starveNow.getTime(),
          `M10：阻塞候选复审应推进 next_review_at：${JSON.stringify(r.candidate?.next_review_at)}`,
        );
      }
      const starveScan2 = await schedMod.scanSchedulesForTenant(db, tStarve, starveNow);
      assert(
        starveScan2.dueMotivationCandidates === 1,
        `M10：推进阻塞候选后第二轮扫描应只处理第 101 条正常候选：${JSON.stringify(starveScan2)}`,
      );
      const normalJob = (await db.query(
        `SELECT 1 FROM jobs WHERE tenant_id=$1 AND job_type='motivation.review' AND aggregate_id=$2`,
        [tStarve, normalCandId],
      )).rows.length;
      assert(normalJob === 1, `M10：第 101 条正常候选未被入队：${normalJob}`);
      const normalReview = await svc.reviewMotivationCandidateById(tStarve, normalCandId, starveNow);
      assert(
        normalReview.status === 'reviewed' && normalReview.changed,
        `M10：第 101 条正常候选未被复审处理：${JSON.stringify(normalReview)}`,
      );
      const starveScan3 = await schedMod.scanSchedulesForTenant(db, tStarve, starveNow);
      assert(
        starveScan3.dueMotivationCandidates === 0,
        `M10：阻塞候选与正常候选复审后不应继续占满到期扫描：${JSON.stringify(starveScan3)}`,
      );

      // 6) 调度器到期复审 / 状态口径 / 幂等；direct review 到期过期。
      const reviewNow = new Date(now.getTime() + 25 * 3600 * 1000);
      const dueBlock = (await candidatesFor(`AND id=$2`, [cBlock.id]))[0];
      const dueMs2 = new Date(dueBlock.next_review_at).getTime();
      const scan2 = await schedMod.scanSchedulesForTenant(db, t, reviewNow);
      assert(scan2.dueMotivationCandidates >= 1, `M10：调度器未扫描到到期候选：${JSON.stringify(scan2)}`);
      await schedMod.scanSchedulesForTenant(db, t, reviewNow);
      const reviewJobCount = (await db.query(
        `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='motivation.review' AND idempotency_key=$2`,
        [t, `motivation.review:${cBlock.id}:${dueMs2}`],
      )).rows[0].n;
      assert(reviewJobCount === 1, `M10：到期复审 Job 应幂等 1 条，实际 ${reviewJobCount}`);
      const schedStatus = await schedMod.getSchedulerStatus(t, reviewNow, db);
      assert(schedStatus.counts.dueMotivationCandidates >= 1, `M10：状态计数缺少到期候选：${JSON.stringify(schedStatus.counts)}`);
      assert(!!schedStatus.nextDue, `M10：nextDue 应含动机候选到期时间：${JSON.stringify(schedStatus)}`);
      const reviewed = await svc.reviewMotivationCandidateById(t, cBlock.id, reviewNow);
      assert(
        reviewed.status === 'reviewed' &&
          reviewed.changed &&
          reviewed.candidate?.state === 'linked' &&
          reviewed.candidate?.goal_id === cBlock.goal_id &&
          reviewed.candidate?.reason_code === 'goal_pending' &&
          new Date(reviewed.candidate.next_review_at).getTime() > reviewNow.getTime() &&
          new Date(reviewed.candidate.review_deadline).getTime() > reviewNow.getTime(),
        `M10：proposed 目标到期复审应保持 linked 并滚动推进，不再过期候选：${JSON.stringify(reviewed)}`,
      );

      // 7) 单伙伴删除保留其他伙伴候选；导出包含本人候选且不泄露正文。
      const gA2 = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 第二伙伴目标',50)`,
        [gA2, t, a2, u1],
      );
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gA2, { origin: 'user_request' }, { agentId: a2 }));
      const gU2 = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 其他用户目标',50)`,
        [gU2, t, a1, u2],
      );
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gU2, { origin: 'user_request' }, { userId: u2 }));
      const a2Before = Number((await db.query(
        `SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2`,
        [t, a2],
      )).rows[0].n);
      const a1U1Before = Number((await db.query(
        `SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [t, a1, u1],
      )).rows[0].n);
      const a1U2Before = Number((await db.query(
        `SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [t, a1, u2],
      )).rows[0].n);
      assert(a2Before >= 1 && a1U1Before >= 1 && a1U2Before >= 1, `M10：删除前候选计数异常：${a2Before}/${a1U1Before}/${a1U2Before}`);
      const delAgentReq = await agentMod.deleteAgent(t, u1, a2, { confirmName: 'M10 第二伙伴' });
      let delAgentRow = null;
      for (let i = 0; i < 150; i += 1) {
        delAgentRow = (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delAgentReq.id, t])).rows[0];
        if (delAgentRow && ['completed', 'failed'].includes(delAgentRow.status)) break;
        await sleep(200);
      }
      assert(delAgentRow?.status === 'completed', `M10：单伙伴删除未完成：${JSON.stringify(delAgentRow)}`);
      assert(
        Number(delAgentRow.receipt?.counts?.motivationCandidates ?? 0) === a2Before,
        `M10：单伙伴删除候选回执应仅计目标伙伴：${JSON.stringify(delAgentRow.receipt?.counts)}`,
      );
      const a2After = Number((await db.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2`, [t, a2])).rows[0].n);
      const a1U1After = Number((await db.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, a1, u1])).rows[0].n);
      const a1U2After = Number((await db.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, a1, u2])).rows[0].n);
      assert(a2After === 0, `M10：删除伙伴后目标伙伴候选残留 ${a2After}`);
      assert(a1U1After === a1U1Before, `M10：删除伙伴误删同一用户其他伙伴候选：${a1U1Before} -> ${a1U1After}`);
      assert(a1U2After === a1U2Before, `M10：单伙伴删除影响其他用户候选：${a1U2Before} -> ${a1U2After}`);

      const expReq = await exportMod.requestExport(t, u1, ['profile']);
      let expRow = null;
      for (let i = 0; i < 120; i += 1) {
        expRow = (await db.query(`SELECT status FROM privacy_exports WHERE id=$1 AND tenant_id=$2`, [expReq.id, t])).rows[0];
        if (expRow?.status === 'succeeded') break;
        await sleep(200);
      }
      assert(expRow?.status === 'succeeded', `M10：profile 导出未完成：${JSON.stringify(expRow)}`);
      const expFile = await exportMod.getExportFile(t, u1, expReq.id);
      const expJson = JSON.parse(await readFile(expFile.filePath, 'utf8'));
      assert(Array.isArray(expJson.motivationCandidates) && expJson.motivationCandidates.length >= 1, `M10：导出缺少 motivationCandidates：${JSON.stringify(expJson.motivationCandidates?.length)}`);
      for (const key of ['id', 'state', 'motivation', 'initiated_by', 'question', 'goal_id', 'evidence_refs', 'version', 'created_at', 'updated_at']) {
        assert(
          expJson.motivationCandidates.every((c) => key in c),
          `M10：导出 motivationCandidates 缺少字段 ${key}：${JSON.stringify(Object.keys(expJson.motivationCandidates[0] ?? {}))}`,
        );
      }
      assert(!expJson.motivationCandidates.some((c) => c.user_id !== u1), 'M10：导出混入其他用户候选');
      const expRaw = JSON.stringify(expJson);
      for (const secret of ['M10_SECRET_GOAL_DESC', 'M10_SECRET_OBS_BODY', 'M10_SECRET_KNOWLEDGE_CONFLICT', 'M10_SECRET_INTEREST_DESC', 'M10_SECRET_ACTION']) {
        assert(!expRaw.includes(secret), `M10：导出泄露正文/标记 ${secret}`);
      }
      const candRaw = (await db.query(`SELECT row_to_json(c)::text AS j FROM motivation_candidates c WHERE tenant_id=$1`, [t])).rows.map((r) => r.j).join('\n');
      const evRaw = (await db.query(`SELECT payload::text AS p FROM events WHERE tenant_id=$1 AND event_type LIKE 'motivation.%'`, [t])).rows.map((r) => r.p).join('\n');
      const auditRaw = (await db.query(`SELECT metadata_redacted::text AS m FROM audit_records WHERE tenant_id=$1 AND target_type='motivation_candidate'`, [t])).rows.map((r) => r.m).join('\n');
      for (const text of [candRaw, evRaw, auditRaw]) {
        assert(!text.includes('M10_SECRET_'), 'M10：候选表/事件/审计泄露了正文标记');
      }

      // 7.1) external_source 定向删除：删除受影响知识引用的候选，并由 verifyNoRemaining 校验无残留。
      const srcId = randomUUID();
      const kSrc = randomUUID();
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title, visibility_scope, source_status)
         VALUES ($1,$2,$3,$4,'user','document','M10 待删来源','user','available')`,
        [srcId, t, a1, u1],
      );
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, knowledge_type, subject, predicate,
           statement, epistemic_status, evidence_refs, visibility_scope, version)
         VALUES ($1,$2,$3,$4,$4,'fact','M10 待删来源','引用关系','M10 外部来源正文','supported','[]'::jsonb,'user',1)`,
        [kSrc, t, a1, u1],
      );
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_hash, independence_group)
         VALUES ($1,$2,$3,$4,'supports','m10-src-hash','m10-src-group')`,
        [randomUUID(), t, kSrc, srcId],
      );
      const srcCand = await withTransaction((client) =>
        svc.upsertMotivationCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          motivation: 'uncertainty_reduction',
          initiatedBy: 'agent',
          question: 'M10 外部来源候选',
          stopCondition: rules.defaultStopCondition('uncertainty_reduction', kSrc.slice(0, 24)),
          evidenceRefs: [`knowledge:${kSrc}`],
          evidenceVersionMeta: [kSrc],
          priority: 50,
          state: 'candidate',
          nextReviewAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
          reviewDeadline: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
          reasonCode: 'source_delete_test',
          now,
          enqueueLink: false,
        }),
      );
      assert(!!srcCand.row, `M10：external_source 测试候选未创建：${JSON.stringify(srcCand.action)}`);
      const srcDelReq = await delMod.requestDeletion(t, u1, { types: ['external_source'], ids: [srcId] });
      let srcDelRow = null;
      for (let i = 0; i < 150; i += 1) {
        srcDelRow = (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [srcDelReq.id, t])).rows[0];
        if (srcDelRow && ['completed', 'failed'].includes(srcDelRow.status)) break;
        await sleep(200);
      }
      assert(
        srcDelRow?.status === 'completed',
        `M10：external_source 删除未完成或残留校验误报：${JSON.stringify(srcDelRow)}`,
      );
      assert(
        Number(srcDelRow.receipt?.counts?.motivationCandidates ?? 0) >= 1,
        `M10：external_source 删除回执缺少 motivationCandidates：${JSON.stringify(srcDelRow.receipt?.counts)}`,
      );
      assert(
        (await candidatesFor(`AND id=$2`, [srcCand.row.id])).length === 0,
        'M10：external_source 删除后候选仍残留',
      );
      const srcAfterDel = (await db.query(`SELECT source_status, deleted_at FROM external_sources WHERE id=$1 AND tenant_id=$2`, [srcId, t])).rows[0];
      assert(srcAfterDel?.source_status === 'deleted' && !!srcAfterDel?.deleted_at, `M10：external_source 未软删：${JSON.stringify(srcAfterDel)}`);

      // 8) 账户级全量删除清空本人候选，不影响其他用户。
      const gDel = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
         VALUES ($1,$2,$3,$4,'user_request','proposed','M10 待删除用户目标',50)`,
        [gDel, t, a1, uDel],
      );
      await applyMot(await insertEvent(randomUUID(), 'goal.proposed', gDel, { origin: 'user_request' }, { userId: uDel }));
      const delReq = await delMod.requestDeletion(t, uDel, { types: ['all'], all: true });
      let delRow = null;
      for (let i = 0; i < 150; i += 1) {
        delRow = (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delReq.id, t])).rows[0];
        if (delRow && ['completed', 'failed'].includes(delRow.status)) break;
        await sleep(200);
      }
      assert(delRow?.status === 'completed', `M10：账户级删除未完成：${JSON.stringify(delRow)}`);
      assert(Number(delRow.receipt?.counts?.motivationCandidates ?? 0) >= 1, `M10：账户级删除回执缺少 motivationCandidates：${JSON.stringify(delRow.receipt?.counts)}`);
      assert(
        Number((await db.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND user_id=$2`, [t, uDel])).rows[0].n) === 0,
        'M10：账户级删除后候选残留',
      );
      assert(
        Number((await db.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND user_id=$2`, [t, u1])).rows[0].n) >= 1,
        'M10：删除其他用户误删 u1 候选',
      );
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end();
    }
  }

  // ---------- 5.14.1) D 补充修复：0032 全新空库、旧 0031 空值库清晰失败/回滚/补值重跑、无空值旧 0031 升级与幂等（兼 0034 升级/回退演练） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const baseUrl = process.env.DATABASE_URL;
    let adminUrl = process.env.ADMIN_DATABASE_URL;
    if (!adminUrl) {
      const u = new URL(baseUrl);
      u.pathname = '/postgres';
      adminUrl = u.toString();
    }
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    const tmpDb = `m10_mig_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const tmpUrlObj = new URL(baseUrl);
    tmpUrlObj.pathname = `/${tmpDb}`;
    const tmpUrl = tmpUrlObj.toString();
    const runMig = () =>
      spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], {
        cwd: root,
        env: { ...sharedEnv, DATABASE_URL: tmpUrl },
        encoding: 'utf8',
      });
    const withTmp = async (fn) => {
      const c = new PgClient({ connectionString: tmpUrl });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    };
    const readState = () =>
      withTmp(async (c) => ({
        ledger: (await c.query(`SELECT version FROM schema_migrations WHERE version LIKE '0032%'`)).rows,
        cols: (
          await c.query(
            `SELECT column_name, is_nullable FROM information_schema.columns
             WHERE table_schema='public' AND table_name='motivation_candidates'
               AND column_name IN ('next_review_at','review_deadline') ORDER BY column_name`,
          )
        ).rows,
        nullRows: Number(
          (await c.query(`SELECT count(*)::int AS n FROM motivation_candidates WHERE next_review_at IS NULL OR review_deadline IS NULL`)).rows[0].n,
        ),
      }));
    try {
      await admin.query(`CREATE DATABASE ${tmpDb}`);
      const freshMig = runMig();
      assert(freshMig.status === 0, `D：全新空库 0001–0032 迁移失败：${freshMig.stderr || freshMig.stdout}`);
      const freshState = await readState();
      assert(
        freshState.ledger.length === 1 &&
          freshState.cols.length === 2 &&
          freshState.cols.every((c) => c.is_nullable === 'NO'),
        `D：全新空库迁移后应记录 0032 且时间列 NOT NULL：${JSON.stringify(freshState)}`,
      );
      const fresh34 = await withTmp(async (c) => ({
        ledger: (await c.query(`SELECT version FROM schema_migrations WHERE version LIKE '0034%'`)).rows,
        draft: (await c.query(`SELECT version FROM schema_migrations WHERE version LIKE '0028%'`)).rows,
        tables: (
          await c.query(
            `SELECT tablename FROM pg_tables WHERE schemaname='public'
               AND tablename IN ('behavior_candidates','behavior_decisions','behavior_reservations','behavior_executions')
             ORDER BY tablename`,
          )
        ).rows.map((r) => r.tablename),
        indexes: (await c.query(
          `SELECT indexname FROM pg_indexes WHERE schemaname='public'
             AND indexname IN ('behavior_candidates_active_uidx','behavior_candidates_due_idx','behavior_candidates_goal_idx',
               'behavior_decisions_candidate_idx','behavior_decisions_outcome_idx','behavior_reservations_bucket_idx',
               'behavior_executions_state_idx','behavior_executions_action_idx')`,
        )).rows.map((r) => r.indexname),
      }));
      assert(fresh34.ledger.length === 1, `M11：全新空库未应用 0034：${JSON.stringify(fresh34.ledger)}`);
      assert(fresh34.draft.length === 0, `M11：0028 草稿不应被应用：${JSON.stringify(fresh34.draft)}`);
      assert(
        fresh34.tables.join(',') ===
          'behavior_candidates,behavior_decisions,behavior_executions,behavior_reservations',
        `M11：0034 四表缺失：${JSON.stringify(fresh34.tables)}`,
      );
      assert(fresh34.indexes.length === 8, `M11：0034 索引数量异常：${JSON.stringify(fresh34.indexes)}`);
      const nullCandId = randomUUID();
      const nullTenantId = randomUUID();
      const nullUserId = randomUUID();
      const nullAgentId = randomUUID();
      await withTmp(async (c) => {
        // 模拟已应用旧版 0031（含可空列与一条空值候选），并移除 0032 台账以验证再次升级。
        await c.query(`DELETE FROM schema_migrations WHERE version LIKE '0032%'`);
        await c.query(
          `ALTER TABLE motivation_candidates
             ALTER COLUMN next_review_at DROP NOT NULL,
             ALTER COLUMN review_deadline DROP NOT NULL`,
        );
        await c.query(`INSERT INTO tenants(id, name) VALUES ($1, 'D 旧 0031 空值库')`, [nullTenantId]);
        await c.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m10_int','owner')`,
          [nullUserId, nullTenantId, `m10_mig_${nullUserId.slice(0, 8)}`],
        );
        await c.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'D 旧伙伴')`, [nullAgentId, nullTenantId]);
        await c.query(
          `INSERT INTO motivation_candidates(id, tenant_id, agent_id, user_id, visibility_scope, motivation, initiated_by,
             question, question_key, evidence_refs, evidence_version, stop_condition, state, priority,
             next_review_at, review_deadline, reason_code)
           VALUES ($1,$2,$3,$4,'private','user_request','user','D 旧空值候选','d-legacy-null',
             '[]'::jsonb,'v1','D 停止条件','candidate',50,NULL,NULL,'legacy')`,
          [nullCandId, nullTenantId, nullAgentId, nullUserId],
        );
      });
      const failMig = runMig();
      const failText = `${failMig.stdout || ''}\n${failMig.stderr || ''}`;
      assert(
        failMig.status !== 0 &&
          failText.includes('0032') &&
          failText.includes('空值') &&
          failText.includes('未写入迁移台账'),
        `D：旧 0031 空值库执行 0032 必须清晰失败并说明处理方法：${failText}`,
      );
      const afterFail = await readState();
      assert(
        afterFail.ledger.length === 0 &&
          afterFail.cols.length === 2 &&
          afterFail.cols.every((c) => c.is_nullable === 'YES') &&
          afterFail.nullRows === 1,
        `D：0032 失败后必须回滚、不写台账、不修改空值行：${JSON.stringify(afterFail)}`,
      );
      await withTmp(async (c) => {
        await c.query(
          `UPDATE motivation_candidates
           SET next_review_at=now(), review_deadline=now() + interval '7 days'
           WHERE id=$1 AND next_review_at IS NULL AND review_deadline IS NULL`,
          [nullCandId],
        );
      });
      const fixedMig = runMig();
      assert(fixedMig.status === 0, `D：补值后重跑 0032 应成功：${fixedMig.stderr || fixedMig.stdout}`);
      const afterFix = await readState();
      assert(
        afterFix.ledger.length === 1 &&
          afterFix.cols.length === 2 &&
          afterFix.cols.every((c) => c.is_nullable === 'NO') &&
          afterFix.nullRows === 0,
        `D：补值后重跑应成功收紧约束并记录 0032：${JSON.stringify(afterFix)}`,
      );
      const rerunMig = runMig();
      assert(
        rerunMig.status === 0 && /新应用 0 个迁移/.test(rerunMig.stdout),
        `D：0032 重跑迁移应幂等为 0：${rerunMig.stdout || rerunMig.stderr}`,
      );
      // 旧 0031 无空值库升级：移除 0032 台账并恢复可空，已有行都有非空值，迁移应直接成功。
      await withTmp(async (c) => {
        await c.query(`DELETE FROM schema_migrations WHERE version LIKE '0032%'`);
        await c.query(
          `ALTER TABLE motivation_candidates
             ALTER COLUMN next_review_at DROP NOT NULL,
             ALTER COLUMN review_deadline DROP NOT NULL`,
        );
      });
      const upgradeMig = runMig();
      const afterUpgrade = await readState();
      assert(
        upgradeMig.status === 0 &&
          afterUpgrade.ledger.length === 1 &&
          afterUpgrade.cols.length === 2 &&
          afterUpgrade.cols.every((c) => c.is_nullable === 'NO'),
        `D：旧 0031 无空值库应可直接升级 0032：${upgradeMig.stdout || upgradeMig.stderr} ${JSON.stringify(afterUpgrade)}`,
      );
      // M11 0034 升级/回退演练：回退只删除四张新增表与台账（不动旧表/旧数据），再应用 0034 应保留 M10 数据。
      const copyTenant = randomUUID();
      const copyUser = randomUUID();
      const copyAgent = randomUUID();
      const copyGoal = randomUUID();
      await withTmp(async (c) => {
        await c.query(
          `INSERT INTO tenants(id, name) VALUES ($1, 'M10 数据副本（0034 升级演练）')`,
          [copyTenant],
        );
        await c.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m11_copy','owner')`,
          [copyUser, copyTenant, `m11_copy_${copyUser.slice(0, 8)}`],
        );
        await c.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M10 副本伙伴')`, [copyAgent, copyTenant]);
        await c.query(
          `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, priority)
           VALUES ($1,$2,$3,$4,'user_request','active','M10 副本旧目标',50)`,
          [copyGoal, copyTenant, copyAgent, copyUser],
        );
        await c.query(`DELETE FROM schema_migrations WHERE version LIKE '0034%'`);
        await c.query(
          `DROP TABLE IF EXISTS behavior_executions, behavior_reservations, behavior_decisions, behavior_candidates CASCADE`,
        );
      });
      const downgraded = await withTmp(async (c) => ({
        tables: Number(
          (await c.query(
            `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'
               AND tablename IN ('behavior_candidates','behavior_decisions','behavior_reservations','behavior_executions')`,
          )).rows[0].n,
        ),
        goal: (await c.query(`SELECT title, state FROM goals WHERE id=$1`, [copyGoal])).rows[0],
      }));
      assert(downgraded.tables === 0 && downgraded.goal?.state === 'active', `M11：0034 回退应仅移除四表并保留旧数据：${JSON.stringify(downgraded)}`);
      const upgrade34 = runMig();
      const afterUpgrade34 = await withTmp(async (c) => ({
        ledger: (await c.query(`SELECT version FROM schema_migrations WHERE version LIKE '0034%'`)).rows,
        draft: (await c.query(`SELECT version FROM schema_migrations WHERE version LIKE '0028%'`)).rows,
        goal: (await c.query(`SELECT title, state FROM goals WHERE id=$1`, [copyGoal])).rows[0],
        tables: Number(
          (await c.query(
            `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'
               AND tablename IN ('behavior_candidates','behavior_decisions','behavior_reservations','behavior_executions')`,
          )).rows[0].n,
        ),
      }));
      assert(
        upgrade34.status === 0 &&
          afterUpgrade34.ledger.length === 1 &&
          afterUpgrade34.draft.length === 0 &&
          afterUpgrade34.tables === 4 &&
          afterUpgrade34.goal?.title === 'M10 副本旧目标' &&
          afterUpgrade34.goal?.state === 'active',
        `M11：M10 数据副本升级 0034 失败或破坏旧数据：${upgrade34.stdout || upgrade34.stderr} ${JSON.stringify(afterUpgrade34)}`,
      );
      const rerun34 = runMig();
      assert(
        rerun34.status === 0 && /新应用 0 个迁移/.test(rerun34.stdout),
        `M11：0034 重跑迁移应幂等为 0：${rerun34.stdout || rerun34.stderr}`,
      );
    } finally {
      await admin
        .query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [tmpDb])
        .catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${tmpDb}`).catch(() => undefined);
      await admin.end();
    }
  }

  // ---------- 5.15) M11 行为选择与结果验证（隔离租户，真实 PostgreSQL） ----------
  {
    const pgMod = await import('pg');
    const PgClient = pgMod.Client ?? pgMod.default?.Client;
    const db = new PgClient({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    // P2-08：5.15 使用固定未来时钟并手工驱动扫描/对账，独占 scheduler advisory lock 隔离 Worker 每 30s tick。
    const schedulerGuard = new PgClient({ connectionString: process.env.DATABASE_URL });
    await schedulerGuard.connect();
    await schedulerGuard.query(`SELECT pg_advisory_lock(hashtext('companion-scheduler'))`);
    const load = (rel) => import(pathToFileURL(join(root, 'apps/server/dist', `${rel}.js`)).href);
    const poolMod = await load('db/pool');
    const behaviorMod = await load('domain/behavior-service');
    const rules = await load('domain/behavior-rules');
    const schedMod = await load('domain/scheduler-service');
    const attentionMod = await load('perception/attention-service');
    const exploreMod = await load('autonomy/exploration-service');
    const proactiveMod = await load('domain/proactive-service');
    const actionMod = await load('actions/gateway');
    const engineMod = await load('policy/engine');
    const errorsMod = await load('lib/errors');
    const agentMod = await load('domain/agent-service');
    const delMod = await load('privacy/deletion-service');
    const exportMod = await load('privacy/export-service');
    const settingsMod = await load('settings/proactive-service');
    const { withTransaction } = poolMod;
    const { readFile } = await import('node:fs/promises');
    const { AppError } = errorsMod;

    const t = randomUUID();
    const a1 = randomUUID();
    const a2 = randomUUID();
    const u1 = randomUUID();
    const u2 = randomUUID();
    const r1 = randomUUID();
    const r2 = randomUUID();
    const connectionId = randomUUID();
    const routeId = randomUUID();
    const consentCloudId = randomUUID();
    const consentWebId = randomUUID();
    const nowReal = new Date();

    const setProactive = async (patch) => {
      const base = {
        enabled: true,
        quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
        dailyLimit: 5,
        minIntervalMinutes: 0,
        ...patch,
      };
      await db.query(
        `INSERT INTO app_settings(tenant_id, key, value, updated_at)
         VALUES ($1,'proactive',$2::jsonb,now())
         ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
        [t, JSON.stringify(base)],
      );
      return base;
    };
    const insertEvent = async (type, aggregateId, occurredAt, payload = {}, agentId = a1, userId = u1) => {
      const eventId = randomUUID();
      await db.query(
        `INSERT INTO events(event_id, schema_version, event_type, tenant_id, agent_id, user_id,
           aggregate_type, aggregate_id, aggregate_version, partition_key, occurred_at, recorded_at, producer, payload)
         VALUES ($1,1,$2,$3,$4,$5,'m11_test',$6,1,$7,$8,$8,'integration-m11',$9::jsonb)`,
        [eventId, type, t, agentId, userId, aggregateId, `m11:${aggregateId}`, occurredAt, JSON.stringify(payload)],
      );
      return eventId;
    };
    const insertObservation = async (id, text, createdAt, userId = u1) => {
      await db.query(
        `INSERT INTO observations(id, tenant_id, agent_id, user_id, modality,
           observation_type, content, provenance_type, observed_at, created_at, privacy_scope)
         VALUES ($1,$2,$3,$4,'text','m11_observation',$5::jsonb,'user_input',$6,$6,'local_only')`,
        [id, t, a1, userId, JSON.stringify({ text }), createdAt],
      );
    };
    const newGateUser = async () => {
      const uid = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m11_gate','member')`,
        [uid, t, `m11_gate_${uid.slice(0, 8)}`],
      );
      await db.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         VALUES ($1,$2,$3,$4::text[],'M11 门禁用户云模型同意','{}'::text[],'approved_cloud','standard')`,
        [randomUUID(), t, uid, ['cloud.llm', 'web.fetch']],
      );
      await db.query(
        `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`,
        [randomUUID(), t, a1, uid],
      );
      return uid;
    };
    const makeCandidate = async (input) => {
      const { tenantId: _ignoreTenant, ...rest } = input;
      const out = await withTransaction(async (client) => {
        const res = await behaviorMod.intakeBehaviorCandidateInTx(client, {
          tenantId: t,
          agentId: a1,
          userId: u1,
          visibilityScope: 'private',
          triggerKind: 'manual',
          triggerType: 'm11_integration',
          ...rest,
        });
        if (res.jobEnqueued) {
          await client.query(
            `DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`,
            [t, rules.behaviorDecideJobKey(res.candidate.id, res.candidate.version)],
          );
        }
        return res;
      });
      return out.candidate;
    };
    const dropDecisionJobs = async (decisionId) => {
      await db.query(`DELETE FROM jobs WHERE tenant_id=$1 AND payload->>'behaviorDecisionId'=$2`, [t, decisionId]);
    };
    const candidatesFor = async (where = '', params = []) =>
      (await db.query(
        `SELECT * FROM behavior_candidates WHERE tenant_id=$1 ${where} ORDER BY created_at, id`,
        [t, ...params],
      )).rows;
    const waitDeletion = (jobId, label, timeout = 35_000) =>
      poll(
        async () =>
          (await db.query(`SELECT status, receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [jobId, t])).rows[0] ?? null,
        (r) => r && ['completed', 'failed'].includes(r.status),
        label,
        timeout,
      );

    try {
      // 迁移与 schema 断言。
      for (const tbl of ['behavior_candidates', 'behavior_decisions', 'behavior_reservations', 'behavior_executions']) {
        const reg = (await db.query(`SELECT to_regclass($1) AS name`, [tbl])).rows[0];
        assert(reg?.name === tbl, `M11：0034 缺表 ${tbl}：${JSON.stringify(reg)}`);
      }
      assert(
        (await db.query(`SELECT 1 FROM schema_migrations WHERE version LIKE '0034%'`)).rows.length === 1,
        'M11：schema_migrations 未记录 0034',
      );
      assert(
        (await db.query(`SELECT 1 FROM schema_migrations WHERE version LIKE '0028%'`)).rows.length === 0,
        'M11：0028 草稿不应被应用',
      );
      const idxNames = (await db.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename IN
           ('behavior_candidates','behavior_decisions','behavior_reservations','behavior_executions')`,
      )).rows.map((r) => r.indexname);
      for (const idx of [
        'behavior_candidates_active_uidx',
        'behavior_candidates_due_idx',
        'behavior_candidates_lookup_idx',
        'behavior_candidates_goal_idx',
        'behavior_decisions_candidate_idx',
        'behavior_decisions_outcome_idx',
        'behavior_reservations_bucket_idx',
        'behavior_executions_state_idx',
        'behavior_executions_action_idx',
      ]) {
        assert(idxNames.includes(idx), `M11：0034 缺少索引 ${idx}：${JSON.stringify(idxNames)}`);
      }

      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M11 行为选择定向集成')`, [t]);
      for (const [uid, role] of [[u1, 'owner'], [u2, 'member']]) {
        await db.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m11_int',$4)`,
          [uid, t, `m11_${role}_${uid.slice(0, 8)}`, role],
        );
      }
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M11 伙伴一')`, [a1, t]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M11 伙伴二')`, [a2, t]);
      await db.query(
        `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status)
         VALUES ($1,$3,$4,$5,'active'),($2,$3,$4,$6,'active')`,
        [r1, r2, t, a1, u1, u2],
      );
      await db.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         VALUES ($1,$2,$3,$4::text[],'M11 集成云模型同意','{}'::text[],'approved_cloud','standard'),
                ($5,$2,$3,$6::text[],'M11 集成只读同意','{}'::text[],'either','standard')`,
        [consentCloudId, t, u1, ['cloud.llm'], consentWebId, ['web.fetch']],
      );
      // fake 连接与默认 llm.chat 路由，供真实 Worker 执行主动消息闭环（不访问外网）。
      await db.query(
        `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
         VALUES ($1,$2,'m11-fake','M11 Fake Provider','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
        [connectionId, t],
      );
      await db.query(
        `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
         VALUES ($1,$2,'m11-llm-default','llm.chat',$3,'fake-deterministic',true)`,
        [routeId, t, connectionId],
      );

      const curUtcHour = nowReal.getUTCHours();
      const realQuiet = {
        start: `${String((curUtcHour + 6) % 24).padStart(2, '0')}:00`,
        end: `${String((curUtcHour + 7) % 24).padStart(2, '0')}:00`,
        timezone: 'UTC',
      };
      await setProactive({ enabled: true, quietHours: realQuiet, dailyLimit: 10, minIntervalMinutes: 0 });

      // 0) 调度扫描结构断言：未来时间扫描只创建候选并原子入队 behavior.decide，不直接入队 proactive.message。
      {
        const tInspect = randomUUID();
        const aInspect = randomUUID();
        const uInspect = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M11 调度结构检查')`, [tInspect]);
        await db.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m11_ins','owner')`,
          [uInspect, tInspect, `m11_ins_${uInspect.slice(0, 8)}`],
        );
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M11 检查伙伴')`, [aInspect, tInspect]);
        await db.query(
          `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`,
          [randomUUID(), tInspect, aInspect, uInspect],
        );
        await db.query(
          `INSERT INTO app_settings(tenant_id, key, value, updated_at)
           VALUES ($1,'proactive',$2::jsonb,now())`,
          [tInspect, JSON.stringify({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 5, minIntervalMinutes: 0 })],
        );
        const tScanFuture = new Date('2027-09-15T04:00:00.000Z');
        const scanFuture = await schedMod.scanSchedulesForTenant(db, tInspect, tScanFuture);
        assert(scanFuture.enqueued >= 1, `M11：调度扫描未创建候选/入队决策：${JSON.stringify(scanFuture)}`);
        const inspectCand = (await db.query(
          `SELECT * FROM behavior_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact'`,
          [tInspect, aInspect, uInspect],
        )).rows[0];
        assert(inspectCand && inspectCand.trigger_type === 'proactive_schedule', `M11：调度器未创建 contact 候选：${JSON.stringify(inspectCand)}`);
        const directPro = (await db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='proactive.message'`,
          [tInspect],
        )).rows[0].n;
        assert(directPro === 0, `M11：调度器直接入队 proactive.message：${directPro}`);
        const decideJobs = (await db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND aggregate_id=$2`,
          [tInspect, inspectCand.id],
        )).rows[0].n;
        assert(decideJobs === 1, `M11：调度候选未原子入队 behavior.decide：${decideJobs}`);
      }

      // 1) 定时联系真实闭环：真实入口 scheduler → behavior.decide → proactive.message → 行为结果/消息/事件。
      {
        const contactGoal = randomUUID();
        await db.query(
          `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority)
           VALUES ($1,$2,$3,$4,'user_request','active','M11 定时联系触发目标','用于验证定时主动联系的统一触发器',60)`,
          [contactGoal, t, a1, u1],
        );
        const realScanNow = new Date();
        const scanReal = await schedMod.scanSchedulesForTenant(db, t, realScanNow);
        assert(scanReal.enqueued >= 1, `M11：实时调度扫描未入队：${JSON.stringify(scanReal)}`);
        const contactCand = await poll(
          async () =>
            (await candidatesFor(`AND agent_id=$2 AND user_id=$3 AND purpose='contact' AND trigger_type='proactive_schedule'`, [a1, u1])).find(
              (c) => c.state === 'closed' && c.reason_code === 'CONTACT_SENT',
            ) ?? null,
          (r) => !!r,
          'M11 定时联系候选完成',
          35_000,
        );
        const contactDec = (await db.query(
          `SELECT * FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY decided_at DESC LIMIT 1`,
          [t, contactCand.id],
        )).rows[0];
        assert(contactDec?.outcome === 'contact' && contactDec?.reason_code === 'CONTACT_SENT', `M11：contact 决策异常：${JSON.stringify(contactDec)}`);
        const contactExec = (await db.query(
          `SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`,
          [t, contactDec.id],
        )).rows[0];
        assert(
          contactExec?.executor === 'proactive_message' && contactExec?.state === 'succeeded' && contactExec?.reason_code === 'CONTACT_SENT' && !!contactExec?.message_id,
          `M11：contact 执行结果异常：${JSON.stringify(contactExec)}`,
        );
        const contactRes = (await db.query(
          `SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`,
          [t, contactDec.id],
        )).rows[0];
        assert(contactRes?.state === 'consumed', `M11：contact 预留未核销：${JSON.stringify(contactRes)}`);
        const proMsg = (await db.query(`SELECT * FROM messages WHERE tenant_id=$1 AND id=$2`, [t, contactExec.message_id])).rows[0];
        assert(proMsg && proMsg.meta?.proactive === true, `M11：contact 未写主动消息：${JSON.stringify(proMsg?.meta)}`);
        const evTypes = (await db.query(
          `SELECT event_type FROM events WHERE tenant_id=$1 AND (aggregate_id=$2 OR aggregate_id=$3 OR payload->>'decisionId'=$3::text)`,
          [t, contactCand.id, contactDec.id],
        )).rows.map((r) => r.event_type);
        for (const ev of ['behavior.candidate_created', 'behavior.decided', 'behavior.execution_finished']) {
          assert(evTypes.includes(ev), `M11：contact 闭环缺少事件 ${ev}：${JSON.stringify(evTypes)}`);
        }
        const proCount1 = (await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
          [t, a1, u1],
        )).rows[0].n;
        assert(proCount1 === 1, `M11：首次定时联系 proactive.message.created 应为 1，实际 ${proCount1}`);
        // 同窗口重复扫描：终态同 dedupe 复用，不新增候选/消息。
        await schedMod.scanSchedulesForTenant(db, t, realScanNow);
        const candCountAfterRescan = (await candidatesFor(
          `AND agent_id=$2 AND user_id=$3 AND purpose='contact' AND trigger_type='proactive_schedule'`,
          [a1, u1],
        )).length;
        const proCount2 = (await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
          [t, a1, u1],
        )).rows[0].n;
        assert(candCountAfterRescan === 1 && proCount2 === 1, `M11：重复扫描新增候选/消息：${candCountAfterRescan}/${proCount2}`);
      }

      // 2) 观察注意力真实入口：高分→候选→决策→消息；撤回同意后执行前拒绝；event_depth=5 拒绝。
      {
        const uAtt = await newGateUser();
        const obsPos = randomUUID();
        await insertObservation(obsPos, '@请记住 M11_ATTENTION_SECRET 正向注意力观察', new Date(), uAtt);
        const attPos = await attentionMod.evaluateObservationAttention(t, a1, obsPos, null, new Date());
        assert(attPos.evaluated && (attPos.score ?? 0) >= 0.75, `M11：高分观察未触发候选：${JSON.stringify(attPos)}`);
        const attCand = await poll(
          async () => (await candidatesFor(`AND dedupe_key=$2`, [`attention:${obsPos}`]))[0] ?? null,
          (r) => r && r.state === 'closed' && r.reason_code === 'CONTACT_SENT',
          'M11 观察注意力候选完成',
          35_000,
        );
        assert(attCand.trigger_kind === 'attention' && attCand.subject_type === 'observation' && attCand.subject_id === obsPos, `M11：注意力候选字段异常：${JSON.stringify(attCand)}`);
        const attDec = (await db.query(
          `SELECT * FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY decided_at DESC LIMIT 1`,
          [t, attCand.id],
        )).rows[0];
        assert(attDec?.outcome === 'contact', `M11：注意力 contact 决策异常：${JSON.stringify(attDec)}`);
        const attExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, attDec.id])).rows[0];
        assert(attExec?.state === 'succeeded' && !!attExec?.message_id, `M11：注意力执行未成功：${JSON.stringify(attExec)}`);
        const attRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, attDec.id])).rows[0];
        assert(attRes?.state === 'consumed', `M11：注意力 contact 预留未核销：${JSON.stringify(attRes)}`);

        // 同意撤回：撤销 cloud.llm 同意后新观察候选在决策时被拒绝，不产生消息。
        await db.query(
          `UPDATE consent_grants SET revoked_at=now() WHERE tenant_id=$1 AND user_id=$2 AND 'cloud.llm'=ANY(scopes)`,
          [t, uAtt],
        );
        const obsRev = randomUUID();
        await insertObservation(obsRev, '@请记住 M11 同意撤回后的观察', new Date(), uAtt);
        const msgBeforeRev = Number((await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
          [t, a1, uAtt],
        )).rows[0].n);
        await attentionMod.evaluateObservationAttention(t, a1, obsRev, null, new Date());
        const revCand = await poll(
          async () => (await candidatesFor(`AND dedupe_key=$2`, [`attention:${obsRev}`]))[0] ?? null,
          (r) => r && r.state === 'closed' && r.reason_code === 'CONSENT_REQUIRED',
          'M11 同意撤回注意力候选拒绝',
          30_000,
        );
        const revDec = (await db.query(
          `SELECT * FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY decided_at DESC LIMIT 1`,
          [t, revCand.id],
        )).rows[0];
        assert(revDec?.outcome === 'idle' && revDec?.reason_code === 'CONSENT_REQUIRED', `M11：同意撤回未拒绝：${JSON.stringify(revDec)}`);
        const msgAfterRev = Number((await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='proactive.message.created'`,
          [t, a1, uAtt],
        )).rows[0].n);
        assert(msgAfterRev === msgBeforeRev, `M11：同意撤回后仍产生消息：${msgBeforeRev} -> ${msgAfterRev}`);
        const revProJobs = Number((await db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='proactive.message' AND payload->>'observationId'=$2`,
          [t, obsRev],
        )).rows[0].n);
        assert(revProJobs === 0, `M11：同意撤回候选仍入队 proactive.message：${revProJobs}`);
        await db.query(
          `UPDATE consent_grants SET revoked_at=NULL WHERE tenant_id=$1 AND user_id=$2 AND 'cloud.llm'=ANY(scopes)`,
          [t, uAtt],
        );

        // event_depth=5：直接构造事件深度边界候选（来自事件触发入口的深度限制），必须 idle/EVENT_DEPTH_EXCEEDED。
        const depthCand = await makeCandidate({
          purpose: 'contact',
          triggerKind: 'event',
          triggerType: 'event_chain',
          dedupeKey: 'depth-5-test',
          eventDepth: 5,
          expiresAt: new Date(nowReal.getTime() + 3600_000),
          now: nowReal,
        });
        const depthDec = await behaviorMod.decideBehaviorCandidate(t, depthCand.id, { now: nowReal });
        assert(
          depthDec.status === 'decided' &&
            depthDec.decision?.outcome === 'idle' &&
            depthDec.decision?.reason_code === 'EVENT_DEPTH_EXCEEDED' &&
            depthDec.candidate?.state === 'closed',
          `M11：event_depth=5 未拒绝：${JSON.stringify(depthDec.decision)}`,
        );
      }

      // 3) 确定性门禁（固定未来时钟，原子删除 decide 作业避免 Worker 抢跑）：静默/每日上限/最小间隔/关系/开关。
      const T_GATE = new Date('2027-01-15T04:00:00.000Z'); // 上海 12:00 非静默
      const T_QUIET = new Date('2027-01-15T16:30:00.000Z'); // 上海 00:30 静默
      const quietHoursSh = { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };
      {
        await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 0 });
        // 观察到静默时段：evaluateObservationAttention 只建候选，不直接入队 proactive。
        const obsQuiet = randomUUID();
        await insertObservation(obsQuiet, '@请记住 M11 静默观察', T_QUIET);
        await attentionMod.evaluateObservationAttention(t, a1, obsQuiet, null, T_QUIET);
        const quietCand = (await candidatesFor(`AND dedupe_key=$2`, [`attention:${obsQuiet}`]))[0];
        assert(quietCand, 'M11：静默观察未创建候选');
        const proJobsAtAttention = Number((await db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='proactive.message' AND payload->>'observationId'=$2`,
          [t, obsQuiet],
        )).rows[0].n);
        assert(proJobsAtAttention === 0, `M11：注意力入口直接入队 proactive.message：${proJobsAtAttention}`);
        await db.query(`DELETE FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND aggregate_id=$2`, [t, quietCand.id]);
        const quietDec = await behaviorMod.decideBehaviorCandidate(t, quietCand.id, { now: T_QUIET });
        assert(
          quietDec.decision?.outcome === 'defer' &&
            quietDec.decision?.reason_code === 'QUIET_HOURS' &&
            quietDec.candidate?.state === 'deferred' &&
            quietDec.decision?.next_review_at &&
            new Date(quietDec.decision.next_review_at).getTime() > T_QUIET.getTime() &&
            new Date(quietDec.decision.next_review_at).getTime() <= new Date(quietCand.expires_at).getTime(),
          `M11：静默门禁未 defer 或时间错误：${JSON.stringify(quietDec.decision)}`,
        );

        // dailyLimit=1：插入 1 条当日 proactive.message.created → defer DAILY_LIMIT。
        await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 1, minIntervalMinutes: 0 });
        const guDaily = await newGateUser();
        await insertEvent('proactive.message.created', randomUUID(), T_GATE, { range: 'daily_limit' }, a1, guDaily);
        const dailyCand = await makeCandidate({
          userId: guDaily,
          purpose: 'contact',
          triggerKind: 'schedule',
          triggerType: 'daily_limit_test',
          dedupeKey: 'daily-limit-test',
          expiresAt: new Date(T_GATE.getTime() + 2 * 3600_000),
          now: T_GATE,
        });
        const dailyDec = await behaviorMod.decideBehaviorCandidate(t, dailyCand.id, { now: T_GATE });
        assert(
          dailyDec.decision?.outcome === 'defer' &&
            dailyDec.decision?.reason_code === 'DAILY_LIMIT' &&
            dailyDec.candidate?.state === 'deferred' &&
            new Date(dailyDec.decision.next_review_at).getTime() > T_GATE.getTime(),
          `M11：dailyLimit 门禁异常：${JSON.stringify(dailyDec.decision)}`,
        );

        // minInterval=120：最近联系 10 分钟前 → defer MIN_INTERVAL，next_review 指向间隔结束。
        await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 120 });
        const guInterval = await newGateUser();
        await insertEvent('proactive.message.created', randomUUID(), T_GATE, { range: 'min_interval' }, a1, guInterval);
        const intervalCand = await makeCandidate({
          userId: guInterval,
          purpose: 'contact',
          triggerKind: 'schedule',
          triggerType: 'min_interval_test',
          dedupeKey: 'min-interval-test',
          expiresAt: new Date(T_GATE.getTime() + 4 * 3600_000),
          now: new Date(T_GATE.getTime() + 600_000),
        });
        const intervalDec = await behaviorMod.decideBehaviorCandidate(t, intervalCand.id, { now: new Date(T_GATE.getTime() + 600_000) });
        assert(
          intervalDec.decision?.outcome === 'defer' &&
            intervalDec.decision?.reason_code === 'MIN_INTERVAL' &&
            intervalDec.candidate?.state === 'deferred' &&
            new Date(intervalDec.decision.next_review_at).getTime() >= T_GATE.getTime() + 120 * 60_000,
          `M11：minInterval 门禁异常：${JSON.stringify(intervalDec.decision)}`,
        );

        // 关系结束：硬门禁 idle RELATIONSHIP_ENDED。
        await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 0 });
        const guRel = await newGateUser();
        await db.query(`UPDATE relationship_states SET status='ended_by_user', updated_at=now() WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, a1, guRel]);
        const relCand = await makeCandidate({
          userId: guRel,
          purpose: 'contact',
          triggerKind: 'manual',
          triggerType: 'relation_gate_test',
          dedupeKey: 'relation-ended-test',
          expiresAt: new Date(T_GATE.getTime() + 3600_000),
          now: T_GATE,
        });
        const relDec = await behaviorMod.decideBehaviorCandidate(t, relCand.id, { now: T_GATE });
        assert(relDec.decision?.outcome === 'idle' && relDec.decision?.reason_code === 'RELATIONSHIP_ENDED', `M11：关系结束门禁异常：${JSON.stringify(relDec.decision)}`);

        // autonomy disabled：硬门禁 idle AUTONOMY_DISABLED。
        await setProactive({ enabled: false, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 0 });
        const guOff = await newGateUser();
        const offCand = await makeCandidate({
          userId: guOff,
          purpose: 'contact',
          triggerKind: 'manual',
          triggerType: 'autonomy_gate_test',
          dedupeKey: 'autonomy-off-test',
          expiresAt: new Date(T_GATE.getTime() + 3600_000),
          now: T_GATE,
        });
        const offDec = await behaviorMod.decideBehaviorCandidate(t, offCand.id, { now: T_GATE });
        assert(offDec.decision?.outcome === 'idle' && offDec.decision?.reason_code === 'AUTONOMY_DISABLED', `M11：autonomy 关闭门禁异常：${JSON.stringify(offDec.decision)}`);
        await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 0 });

        // 到期扫描/时间推进：not_due → 到期扫到并幂等入队 → 时间推进后只决策一次。
        const T_DUE = new Date('2027-01-20T04:00:00.000Z');
        const guDue = await newGateUser();
        const dueCand = await behaviorMod.intakeBehaviorCandidate({
          tenantId: t,
          agentId: a1,
          userId: guDue,
          visibilityScope: 'private',
          purpose: 'contact',
          triggerKind: 'schedule',
          triggerType: 'due_test',
          dedupeKey: 'due-time-advance-test',
          expiresAt: new Date(T_DUE.getTime() + 8 * 3600_000),
          nextReviewAt: new Date(T_DUE.getTime() + 2 * 3600_000),
          now: T_DUE,
        });
        await db.query(`DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, rules.behaviorDecideJobKey(dueCand.candidate.id, dueCand.candidate.version)]);
        const notDue = await behaviorMod.decideBehaviorCandidate(t, dueCand.candidate.id, { now: T_DUE });
        assert(notDue.status === 'not_due', `M11：未到 next_review_at 应短路：${JSON.stringify(notDue.status)}`);
        const scanBefore = await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_DUE.getTime() + 3600_000));
        const dueJobBefore = Number((await db.query(
          `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND aggregate_id=$2`,
          [t, dueCand.candidate.id],
        )).rows[0].n);
        assert(dueJobBefore === 0, `M11：未到 next_review_at 不应入队复审：${scanBefore.due}/${dueJobBefore}`);
        const scanDue = await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_DUE.getTime() + 3 * 3600_000));
        assert(scanDue.due >= 1 && scanDue.enqueued >= 1, `M11：到期候选未扫描入队：${JSON.stringify(scanDue)}`);
        const dueJobKey = rules.behaviorDecideJobKey(dueCand.candidate.id, dueCand.candidate.version);
        const dueJob = (await db.query(`SELECT id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, dueJobKey])).rows[0];
        assert(!!dueJob, 'M11：到期复审 Job 缺少预期幂等键');
        await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_DUE.getTime() + 3 * 3600_000));
        const dueJobCount = Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, dueJobKey])).rows[0].n);
        assert(dueJobCount === 1, `M11：到期复审 Job 重复入队：${dueJobCount}`);
        await db.query(`DELETE FROM jobs WHERE id=$1`, [dueJob.id]);
        const dueDec = await behaviorMod.decideBehaviorCandidate(t, dueCand.candidate.id, { now: new Date(T_DUE.getTime() + 3 * 3600_000) });
        assert(dueDec.status === 'decided' && dueDec.decision?.outcome === 'contact', `M11：到期后时间推进决策未通过：${JSON.stringify(dueDec.decision)}`);
        await dropDecisionJobs(dueDec.decision.id);
        const dueReplay = await behaviorMod.decideBehaviorCandidate(t, dueCand.candidate.id, { now: new Date(T_DUE.getTime() + 3 * 3600_000) });
        assert(dueReplay.status === 'replayed' && dueReplay.decision?.id === dueDec.decision.id, `M11：重复决策应重放同一条：${JSON.stringify(dueReplay.status)}`);
        const dueDecisionCount = Number((await db.query(
          `SELECT count(*)::int AS n FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id=$2`,
          [t, dueCand.candidate.id],
        )).rows[0].n);
        assert(dueDecisionCount === 1, `M11：时间推进后重复决策写入了多条：${dueDecisionCount}`);

        // 调度状态 due 计数与 nextDue 口径与扫描过滤器一致（含归档伙伴排除）。
        const tStatus = randomUUID();
        const aStatus = randomUUID();
        const uStatus = randomUUID();
        const aArch = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M11 调度状态口径')`, [tStatus]);
        await db.query(
          `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m11_st','owner')`,
          [uStatus, tStatus, `m11_st_${uStatus.slice(0, 8)}`],
        );
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M11 状态伙伴')`, [aStatus, tStatus]);
        await db.query(
          `INSERT INTO agents(id, tenant_id, name, archived_at) VALUES ($1,$2,'M11 已归档伙伴', now())`,
          [aArch, tStatus],
        );
        const T_STATUS = new Date('2027-07-15T04:00:00.000Z');
        const activeStatusCand = await withTransaction(async (client) => {
          const res = await behaviorMod.intakeBehaviorCandidateInTx(client, {
            tenantId: tStatus, agentId: aStatus, userId: uStatus, visibilityScope: 'private',
            purpose: 'contact', triggerKind: 'manual', triggerType: 'status_test', dedupeKey: 'status-active',
            expiresAt: new Date(T_STATUS.getTime() + 24 * 3600_000),
            nextReviewAt: new Date(T_STATUS.getTime() + 3600_000),
            now: T_STATUS,
          });
          await client.query(`DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tStatus, rules.behaviorDecideJobKey(res.candidate.id, res.candidate.version)]);
          return res.candidate;
        });
        await withTransaction(async (client) => {
          const res = await behaviorMod.intakeBehaviorCandidateInTx(client, {
            tenantId: tStatus, agentId: aArch, userId: uStatus, visibilityScope: 'private',
            purpose: 'contact', triggerKind: 'manual', triggerType: 'status_test', dedupeKey: 'status-archived',
            expiresAt: new Date(T_STATUS.getTime() + 24 * 3600_000),
            nextReviewAt: new Date(T_STATUS.getTime() + 30 * 60_000),
            now: T_STATUS,
          });
          await client.query(`DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [tStatus, rules.behaviorDecideJobKey(res.candidate.id, res.candidate.version)]);
        });
        const statusCheckNow = new Date(T_STATUS.getTime() + 2 * 3600_000);
        const statusScan = await behaviorMod.scanBehaviorCandidatesForTenant(db, tStatus, statusCheckNow);
        const status = await schedMod.getSchedulerStatus(tStatus, statusCheckNow, db);
        assert(
          statusScan.due === 1 &&
            status.counts.dueBehaviorCandidates === 1 &&
            status.nextDue &&
            new Date(status.nextDue).getTime() === new Date(activeStatusCand.next_review_at).getTime(),
          `M11：调度状态 due/nextDue 与扫描口径不一致：${JSON.stringify({ statusScan, counts: status.counts, nextDue: status.nextDue, expected: activeStatusCand.next_review_at })}`,
        );
      }

      // 4) 只读探索：可控替身、成功回执、重复触发幂等、并发额度 1、执行前撤回/暂停/取消、过期释放。
      const readGoal = randomUUID();
      const readUrlA = 'https://example.com/m11-read-a';
      const readUrlB = 'https://example.com/m11-read-b';
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority)
         VALUES ($1,$2,$3,$4,'user_request','active','M11 只读探索目标',$5,50)`,
        [readGoal, t, a1, u1, `请只读研究 ${readUrlA}`],
      );
      const originalFetchTool = engineMod.getTool('web.fetch_readonly');
      let fetchStubCalls = 0;
      const fetchStub = {
        ...originalFetchTool,
        execute: async (args) => {
          fetchStubCalls += 1;
          return { status: 200, url: String(args.url), text: 'M11_STUB_FETCH_BODY' };
        },
      };
      engineMod.registerToolForTest(fetchStub);
      try {
        const T_READ = new Date('2027-02-15T04:00:00.000Z');
        const hashA = rules.urlRefHash(readUrlA);
        const readCandA = await makeCandidate({
          purpose: 'read',
          triggerKind: 'schedule',
          triggerType: 'exploration_schedule',
          subjectType: 'goal',
          subjectId: readGoal,
          goalId: readGoal,
          triggerRef: { url_hash: hashA, url_path: '/m11-read-a', goal_id: readGoal },
          dedupeKey: rules.readBehaviorDedupeKey(readGoal, hashA, '2027-02-15'),
          expiresAt: new Date(T_READ.getTime() + 2 * 3600_000),
          now: T_READ,
        });
        const readDecA = await behaviorMod.decideBehaviorCandidate(t, readCandA.id, { now: T_READ, triggerInput: { url: readUrlA } });
        assert(
          readDecA.status === 'decided' &&
            readDecA.decision?.outcome === 'read' &&
            readDecA.decision?.reason_code === 'READ_EXECUTED' &&
            readDecA.candidate?.state === 'dispatched' &&
            readDecA.execution?.state === 'queued',
          `M11：read 决策异常：${JSON.stringify(readDecA.decision)}`,
        );
        await dropDecisionJobs(readDecA.decision.id);
        const readReserved = (await db.query(
          `SELECT state, units FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`,
          [t, readDecA.decision.id],
        )).rows[0];
        assert(readReserved?.state === 'reserved' && Number(readReserved?.units) === 1, `M11：read 预留异常：${JSON.stringify(readReserved)}`);
        const readRun = await exploreMod.runScheduledReadonlyExploration(
          t, a1, u1, readGoal, readUrlA, null, readDecA.decision.id, T_READ,
        );
        assert(readRun.execute !== false && readRun.executed === true, `M11：只读探索未执行替身：${JSON.stringify(readRun)}`);
        assert(fetchStubCalls === 1, `M11：只读替身应只调用 1 次，实际 ${fetchStubCalls}`);
        const readExecAfter = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, readDecA.decision.id])).rows[0];
        const readCandAfter = (await candidatesFor(`AND id=$2`, [readCandA.id]))[0];
        const readResAfter = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, readDecA.decision.id])).rows[0];
        assert(
          readExecAfter?.state === 'succeeded' &&
            readExecAfter?.reason_code === 'READ_EXECUTED' &&
            readCandAfter?.state === 'closed' &&
            readCandAfter?.reason_code === 'READ_EXECUTED' &&
            readResAfter?.state === 'consumed',
          `M11：read 成功回写异常：${JSON.stringify({ exec: readExecAfter?.state, cand: readCandAfter?.state, reason: readCandAfter?.reason_code, res: readResAfter?.state })}`,
        );
        const readActionCount = Number((await db.query(
          `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND goal_id=$2 AND tool_name='web.fetch_readonly'`,
          [t, readGoal],
        )).rows[0].n);
        assert(readActionCount === 1, `M11：成功只读探索应仅 1 条 action_request，实际 ${readActionCount}`);
        const readFinishedEvents = Number((await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='behavior.execution_finished' AND aggregate_id=$2`,
          [t, readExecAfter.id],
        )).rows[0].n);
        assert(readFinishedEvents === 1, `M11：read 完成事件数量异常：${readFinishedEvents}`);

        // 重复触发同日同 URL：同幂等键返回既有 action_request，不执行第二次。
        const readCandDup = await makeCandidate({
          purpose: 'read',
          triggerKind: 'schedule',
          triggerType: 'exploration_schedule',
          subjectType: 'goal',
          subjectId: readGoal,
          goalId: readGoal,
          triggerRef: { url_hash: hashA, url_path: '/m11-read-a', goal_id: readGoal },
          dedupeKey: 'read-repeat-same-url-test',
          expiresAt: new Date(T_READ.getTime() + 2 * 3600_000),
          now: T_READ,
        });
        const readDecDup = await behaviorMod.decideBehaviorCandidate(t, readCandDup.id, { now: T_READ, triggerInput: { url: readUrlA } });
        assert(readDecDup.decision?.outcome === 'read', `M11：重复读决策应通过门禁：${JSON.stringify(readDecDup.decision)}`);
        await dropDecisionJobs(readDecDup.decision.id);
        const readRunDup = await exploreMod.runScheduledReadonlyExploration(
          t, a1, u1, readGoal, readUrlA, null, readDecDup.decision.id, T_READ,
        );
        assert(fetchStubCalls === 1, `M11：同日同 URL 重复触发重复执行了工具：${fetchStubCalls}`);
        const dupExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, readDecDup.decision.id])).rows[0];
        const dupCand = (await candidatesFor(`AND id=$2`, [readCandDup.id]))[0];
        const dupRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, readDecDup.decision.id])).rows[0];
        assert(
          readRunDup.executed !== true &&
            dupExec?.state === 'succeeded' &&
            dupExec?.reason_code === 'READ_EXECUTED' &&
            dupCand?.state === 'closed' &&
            dupRes?.state === 'consumed',
          `M11：重复读应复用已成功 action_request 并按成功收敛：${JSON.stringify({ run: readRunDup, exec: dupExec?.state, reason: dupExec?.reason_code, cand: dupCand?.state, res: dupRes?.state })}`,
        );
        const readActionCount2 = Number((await db.query(
          `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND goal_id=$2 AND tool_name='web.fetch_readonly'`,
          [t, readGoal],
        )).rows[0].n);
        assert(readActionCount2 === 1, `M11：重复触发新增 action_request：${readActionCount2}`);

        // 并发额度 1：两个连接/事务竞争同一 read 桶，只有一个预留/执行，另一个 BUDGET_EXHAUSTED defer。
        const T_CONC = new Date('2027-03-15T04:00:00.000Z');
        const prevLimit = process.env.EXPLORATION_DAILY_LIMIT;
        process.env.EXPLORATION_DAILY_LIMIT = '1';
        try {
          const concUrlA = 'https://example.com/m11-conc-a';
          const concUrlB = 'https://example.com/m11-conc-b';
          const cA = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
            triggerRef: { url_hash: rules.urlRefHash(concUrlA), goal_id: readGoal },
            dedupeKey: 'conc-read-a', expiresAt: new Date(T_CONC.getTime() + 2 * 3600_000), now: T_CONC,
          });
          const cB = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
            triggerRef: { url_hash: rules.urlRefHash(concUrlB), goal_id: readGoal },
            dedupeKey: 'conc-read-b', expiresAt: new Date(T_CONC.getTime() + 2 * 3600_000), now: T_CONC,
          });
          const [dA, dB] = await Promise.all([
            behaviorMod.decideBehaviorCandidate(t, cA.id, { now: T_CONC, triggerInput: { url: concUrlA } }),
            behaviorMod.decideBehaviorCandidate(t, cB.id, { now: T_CONC, triggerInput: { url: concUrlB } }),
          ]);
          const outcomes = [dA, dB].map((d) => d.decision?.outcome).sort();
          assert(
            outcomes[0] === 'defer' && outcomes[1] === 'read',
            `M11：并发额度 1 应恰好一 read 一 defer：${JSON.stringify([dA.decision, dB.decision])}`,
          );
          const winner = dA.decision?.outcome === 'read' ? dA : dB;
          const loser = dA.decision?.outcome === 'read' ? dB : dA;
          assert(loser.decision?.reason_code === 'BUDGET_EXHAUSTED', `M11：并发失败理由应为 BUDGET_EXHAUSTED：${JSON.stringify(loser.decision)}`);
          const reservedRows = (await db.query(
            `SELECT count(*)::int AS n FROM behavior_reservations WHERE tenant_id=$1 AND decision_id IN ($2,$3) AND state='reserved'`,
            [t, dA.decision.id, dB.decision.id],
          )).rows[0].n;
          assert(reservedRows === 1, `M11：并发额度竞争未保持单一预留：${reservedRows}`);
          await dropDecisionJobs(winner.decision.id);
          // 过期释放：时间推进到 expires_at 之后，预留变 released，候选到期清理。
          const released = await behaviorMod.releaseExpiredBehaviorReservationsForTenant(db, t, new Date(T_CONC.getTime() + 24 * 3600_000));
          assert(released >= 1, `M11：过期预留未释放：${released}`);
          const winnerRes = (await db.query(
            `SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`,
            [t, winner.decision.id],
          )).rows[0];
          assert(winnerRes?.state === 'released', `M11：并发胜者预留未过期释放：${JSON.stringify(winnerRes)}`);
          const expireScan = await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_CONC.getTime() + 24 * 3600_000));
          const winnerCand = (await candidatesFor(`AND id=$2`, [winner.candidate.id]))[0];
          assert(expireScan.expired >= 1 && winnerCand?.state === 'expired', `M11：过期候选未清理：${JSON.stringify({ expireScan, state: winnerCand?.state })}`);
        } finally {
          if (prevLimit === undefined) delete process.env.EXPLORATION_DAILY_LIMIT;
          else process.env.EXPLORATION_DAILY_LIMIT = prevLimit;
        }

        const T_REV = new Date('2027-04-15T04:00:00.000Z');
        const revUrl = 'https://example.com/m11-revoked';
        const revCand = await makeCandidate({
          purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
          subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
          triggerRef: { url_hash: rules.urlRefHash(revUrl), goal_id: readGoal },
          dedupeKey: 'read-consent-revoked-test', expiresAt: new Date(T_REV.getTime() + 2 * 3600_000), now: T_REV,
        });
        const revDec = await behaviorMod.decideBehaviorCandidate(t, revCand.id, { now: T_REV, triggerInput: { url: revUrl } });
        assert(revDec.decision?.outcome === 'read', `M11：撤回前 read 决策应通过：${JSON.stringify(revDec.decision)}`);
        await dropDecisionJobs(revDec.decision.id);
        await db.query(`UPDATE consent_grants SET revoked_at=now() WHERE id=$1 AND tenant_id=$2`, [consentWebId, t]);
        const callsBeforeGate = fetchStubCalls;
        const revRun = await exploreMod.runScheduledReadonlyExploration(t, a1, u1, readGoal, revUrl, null, revDec.decision.id, T_REV);
        assert(revRun.skipped === true && revRun.reason === 'CONSENT_REQUIRED', `M11：执行前同意撤回应跳过：${JSON.stringify(revRun)}`);
        assert(fetchStubCalls === callsBeforeGate, 'M11：同意撤回后仍执行了工具');
        const revExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, revDec.decision.id])).rows[0];
        const revCandState = (await candidatesFor(`AND id=$2`, [revCand.id]))[0];
        const revRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, revDec.decision.id])).rows[0];
        assert(
          revExec?.state === 'skipped' && revExec?.reason_code === 'CONSENT_REQUIRED' &&
            revCandState?.state === 'closed' && revRes?.state === 'released',
          `M11：同意撤回回写异常：${JSON.stringify({ exec: revExec?.state, reason: revExec?.reason_code, cand: revCandState?.state, res: revRes?.state })}`,
        );
        await db.query(`UPDATE consent_grants SET revoked_at=NULL WHERE id=$1 AND tenant_id=$2`, [consentWebId, t]);

        // 关系暂停：执行前复检跳过并释放预留。
        const T_PAUSE = new Date('2027-04-16T04:00:00.000Z');
        const pauseUrl = 'https://example.com/m11-paused';
        const pauseCand = await makeCandidate({
          purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
          subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
          triggerRef: { url_hash: rules.urlRefHash(pauseUrl), goal_id: readGoal },
          dedupeKey: 'read-relation-paused-test', expiresAt: new Date(T_PAUSE.getTime() + 2 * 3600_000), now: T_PAUSE,
        });
        const pauseDec = await behaviorMod.decideBehaviorCandidate(t, pauseCand.id, { now: T_PAUSE, triggerInput: { url: pauseUrl } });
        assert(pauseDec.decision?.outcome === 'read', `M11：暂停前 read 决策应通过：${JSON.stringify(pauseDec.decision)}`);
        await dropDecisionJobs(pauseDec.decision.id);
        await db.query(`UPDATE relationship_states SET status='paused_by_user', updated_at=now() WHERE id=$1`, [r1]);
        const callsBeforePause = fetchStubCalls;
        const pauseRun = await exploreMod.runScheduledReadonlyExploration(t, a1, u1, readGoal, pauseUrl, null, pauseDec.decision.id, T_PAUSE);
        assert(pauseRun.skipped === true && pauseRun.reason === 'RELATIONSHIP_PAUSED', `M11：关系暂停执行前应跳过：${JSON.stringify(pauseRun)}`);
        assert(fetchStubCalls === callsBeforePause, 'M11：关系暂停后仍执行工具');
        const pauseRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, pauseDec.decision.id])).rows[0];
        assert(pauseRes?.state === 'released', `M11：关系暂停未释放预留：${JSON.stringify(pauseRes)}`);
        await db.query(`UPDATE relationship_states SET status='active', updated_at=now() WHERE id=$1`, [r1]);

        // 目标取消：执行前复检跳过、0 次工具调用、释放预留；随后恢复 active 供后续删除测试。
        const T_CANCEL = new Date('2027-04-17T04:00:00.000Z');
        const cancelUrl = 'https://example.com/m11-cancelled';
        const cancelCand = await makeCandidate({
          purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
          subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
          triggerRef: { url_hash: rules.urlRefHash(cancelUrl), goal_id: readGoal },
          dedupeKey: 'read-goal-cancelled-test', expiresAt: new Date(T_CANCEL.getTime() + 2 * 3600_000), now: T_CANCEL,
        });
        const cancelDec = await behaviorMod.decideBehaviorCandidate(t, cancelCand.id, { now: T_CANCEL, triggerInput: { url: cancelUrl } });
        assert(cancelDec.decision?.outcome === 'read', `M11：取消前 read 决策应通过：${JSON.stringify(cancelDec.decision)}`);
        await dropDecisionJobs(cancelDec.decision.id);
        await db.query(`UPDATE goals SET state='cancelled', version=version+1, updated_at=now() WHERE id=$1`, [readGoal]);
        const callsBeforeCancel = fetchStubCalls;
        const cancelRun = await exploreMod.runScheduledReadonlyExploration(t, a1, u1, readGoal, cancelUrl, null, cancelDec.decision.id, T_CANCEL);
        assert(cancelRun.skipped === true && cancelRun.reason === 'TARGET_TERMINAL', `M11：目标取消后执行前应跳过：${JSON.stringify(cancelRun)}`);
        assert(fetchStubCalls === callsBeforeCancel, 'M11：目标取消后仍执行工具');
        const cancelRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, cancelDec.decision.id])).rows[0];
        const cancelCandRow = (await candidatesFor(`AND id=$2`, [cancelCand.id]))[0];
        assert(cancelRes?.state === 'released' && cancelCandRow?.state === 'closed', `M11：目标取消回写异常：${JSON.stringify({ res: cancelRes, cand: cancelCandRow?.state })}`);
        await db.query(`UPDATE goals SET state='active', version=version+1, updated_at=now() WHERE id=$1`, [readGoal]);

        // 每日只读额度满（真实当前日 UTC 范围）→ defer DAILY_LIMIT。
        const readLimitNow = new Date();
        await setProactive({
          enabled: true,
          quietHours: { start: `${String((readLimitNow.getUTCHours() + 6) % 24).padStart(2, '0')}:00`, end: `${String((readLimitNow.getUTCHours() + 7) % 24).padStart(2, '0')}:00`, timezone: 'UTC' },
          dailyLimit: 5,
          minIntervalMinutes: 0,
        });
        const oldLimit = process.env.EXPLORATION_DAILY_LIMIT;
        process.env.EXPLORATION_DAILY_LIMIT = '1';
        try {
          for (let i = 0; i < 1; i++) {
            await db.query(
              `INSERT INTO action_requests(id, tenant_id, agent_id, user_id, tool_name, arguments, args_hash, impact_level,
                 policy_decision_id, idempotency_key, state, version, created_at)
               SELECT $1,$2,$3,$4,'web.fetch_readonly','{"url":"https://example.com/limit"}'::jsonb,$5,'read_only',
                 id,'m11-read-limit-dummy-1','succeeded',1,$6
               FROM policy_decisions WHERE tenant_id=$2 LIMIT 1`,
              [randomUUID(), t, a1, u1, `m11-limit-${randomUUID()}`, readLimitNow],
            );
          }
          const limitCand = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: readGoal, goalId: readGoal,
            triggerRef: { url_hash: rules.urlRefHash(readUrlB), goal_id: readGoal },
            dedupeKey: 'read-daily-limit-test', expiresAt: new Date(readLimitNow.getTime() + 2 * 3600_000), now: readLimitNow,
          });
          const limitDec = await behaviorMod.decideBehaviorCandidate(t, limitCand.id, { now: readLimitNow, triggerInput: { url: readUrlB } });
          assert(
            limitDec.decision?.outcome === 'defer' && limitDec.decision?.reason_code === 'DAILY_LIMIT' &&
              limitDec.candidate?.state === 'deferred',
            `M11：只读每日额度满未 defer DAILY_LIMIT：${JSON.stringify(limitDec.decision)}`,
          );
        } finally {
          if (oldLimit === undefined) delete process.env.EXPLORATION_DAILY_LIMIT;
          else process.env.EXPLORATION_DAILY_LIMIT = oldLimit;
        }
      } finally {
        if (originalFetchTool) engineMod.registerToolForTest(originalFetchTool);
      }

      // 5) propose 契约：测试工具（确认/取消/决策后策略变化/确认执行/未知外部结果对账）。
      const T_PROP = new Date('2027-05-15T04:00:00.000Z');
      await setProactive({ enabled: true, quietHours: quietHoursSh, dailyLimit: 5, minIntervalMinutes: 0 });
      const simpleArgs = { safeParse: () => ({ success: true, data: {} }) };
      const makeExternalTool = (name, execute, impact = 'external_reversible') => ({
        name, impactLevel: impact, description: 'M11 测试外部动作', parameters: simpleArgs, execute,
      });
      const toolDeny = 'm11.test.external_deny';
      const toolCancel = 'm11.test.external_cancel';
      const toolOk = 'm11.test.external_ok';
      const toolUnknown = 'm11.test.external_unknown';
      try {
        engineMod.registerToolForTest(makeExternalTool(toolDeny, async () => ({ ok: true })));
        engineMod.registerToolForTest(makeExternalTool(toolCancel, async () => ({ ok: true })));
        engineMod.registerToolForTest(makeExternalTool(toolOk, async () => ({ ok: true })));
        engineMod.registerToolForTest(makeExternalTool(toolUnknown, async () => {
          throw new AppError('PROVIDER_TIMEOUT', 'M11 未知外部结果替身超时');
        }));

        // 5.1 决策后策略变化（变为 physical/deny）：确认时被拒绝，不执行。
        const denyCand = await makeCandidate({
          purpose: 'external_action', triggerKind: 'event', triggerType: 'proposal_contract',
          dedupeKey: 'propose-policy-change-test', expiresAt: new Date(T_PROP.getTime() + 3600_000), now: T_PROP,
          triggerInput: { toolName: toolDeny, arguments: { note: 'M11_SECRET_PROPOSAL_ARG' } },
        });
        const denyDec = await behaviorMod.decideBehaviorCandidate(t, denyCand.id, {
          now: T_PROP, triggerInput: { toolName: toolDeny, arguments: { note: 'M11_SECRET_PROPOSAL_ARG' } },
        });
        assert(
          denyDec.decision?.outcome === 'propose' && denyDec.candidate?.state === 'awaiting_user' &&
            denyDec.execution?.state === 'awaiting_user' && !!denyDec.execution?.action_request_id,
          `M11：propose 决策未建 awaiting_user 执行器：${JSON.stringify(denyDec.decision)}`,
        );
        const denyReq1 = (await db.query(`SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2`, [denyDec.execution.action_request_id, t])).rows[0];
        assert(denyReq1?.state === 'proposed' && denyReq1?.confirmed_by_user_id === null, `M11：propose 未创建 proposed action_request：${JSON.stringify(denyReq1?.state)}`);
        const denyReplay = await behaviorMod.decideBehaviorCandidate(t, denyCand.id, {
          now: T_PROP, triggerInput: { toolName: toolDeny, arguments: { note: 'M11_SECRET_PROPOSAL_ARG' } },
        });
        assert(denyReplay.status === 'replayed' && denyReplay.decision?.id === denyDec.decision.id, `M11：propose 重复决策应重放：${JSON.stringify(denyReplay.status)}`);
        const denyReqCount = Number((await db.query(`SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND user_id=$2 AND tool_name=$3`, [t, u1, toolDeny])).rows[0].n);
        assert(denyReqCount === 1, `M11：重复决策创建了多条 action_request：${denyReqCount}`);
        // 决策后工具策略变化为 physical（deny），确认时策略复核拒绝。
        engineMod.registerToolForTest(makeExternalTool(toolDeny, async () => ({ ok: true }), 'physical'));
        let denyConfirmErr = null;
        try {
          await actionMod.confirmAction(t, u1, denyReq1.id, denyReq1.args_hash, 1);
        } catch (err) {
          denyConfirmErr = err;
        }
        assert(denyConfirmErr?.code === 'POLICY_DENIED', `M11：决策后策略变化确认应 POLICY_DENIED：${JSON.stringify(denyConfirmErr?.code)}`);
        const denyReqAfter = (await db.query(`SELECT state FROM action_requests WHERE id=$1`, [denyReq1.id])).rows[0];
        assert(denyReqAfter?.state === 'denied', `M11：确认被拒后 action_request 应 denied：${JSON.stringify(denyReqAfter)}`);
        const denyExec = await poll(
          async () => (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, denyDec.decision.id])).rows[0] ?? null,
          (r) => r && r.state === 'failed' && r.reason_code === 'POLICY_DENIED',
          'M11 propose 策略变化事件对账',
          20_000,
        );
        const denyResults = Number((await db.query(`SELECT count(*)::int AS n FROM action_results WHERE action_request_id=$1`, [denyReq1.id])).rows[0].n);
        assert(denyResults === 0 && denyExec.state === 'failed', `M11：策略变化后仍执行了动作：${denyResults}/${JSON.stringify(denyExec)}`);

        // 5.2 取消：action.cancelled → execution skipped/候选 closed，无执行结果。
        const cancelPCand = await makeCandidate({
          purpose: 'external_action', triggerKind: 'event', triggerType: 'proposal_contract',
          dedupeKey: 'propose-cancel-test', expiresAt: new Date(T_PROP.getTime() + 3600_000), now: T_PROP,
          triggerInput: { toolName: toolCancel, arguments: { note: 'cancel' } },
        });
        const cancelPDec = await behaviorMod.decideBehaviorCandidate(t, cancelPCand.id, {
          now: T_PROP, triggerInput: { toolName: toolCancel, arguments: { note: 'cancel' } },
        });
        const cancelPReq = cancelPDec.execution?.action_request_id;
        assert(cancelPDec.decision?.outcome === 'propose' && !!cancelPReq, `M11：取消用例提案失败：${JSON.stringify(cancelPDec.decision)}`);
        await actionMod.cancelAction(t, u1, cancelPReq);
        const cancelPExec = await poll(
          async () => (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, cancelPDec.decision.id])).rows[0] ?? null,
          (r) => r && r.state === 'skipped' && r.reason_code === 'EXECUTION_SKIPPED',
          'M11 propose 取消事件对账',
          20_000,
        );
        const cancelPCandRow = (await candidatesFor(`AND id=$2`, [cancelPCand.id]))[0];
        assert(cancelPCandRow?.state === 'closed' && cancelPExec.state === 'skipped', `M11：取消后候选/执行未关闭：${JSON.stringify({ cand: cancelPCandRow?.state, exec: cancelPExec })}`);

        // 5.3 确认并执行成功：execution succeeded / PROPOSAL_EXECUTED，候选 closed，事件/审计落库。
        const okCand = await makeCandidate({
          purpose: 'external_action', triggerKind: 'event', triggerType: 'proposal_contract',
          dedupeKey: 'propose-confirm-success-test', expiresAt: new Date(T_PROP.getTime() + 3600_000), now: T_PROP,
          triggerInput: { toolName: toolOk, arguments: { note: 'M11_SECRET_PROPOSAL_ARG', value: 'ok' } },
        });
        const okDec = await behaviorMod.decideBehaviorCandidate(t, okCand.id, {
          now: T_PROP, triggerInput: { toolName: toolOk, arguments: { note: 'M11_SECRET_PROPOSAL_ARG', value: 'ok' } },
        });
        const okReq = (await db.query(`SELECT * FROM action_requests WHERE id=$1`, [okDec.execution.action_request_id])).rows[0];
        assert(okReq?.state === 'proposed', `M11：成功用例应 proposed：${JSON.stringify(okReq?.state)}`);
        await actionMod.confirmAction(t, u1, okReq.id, okReq.args_hash, 1);
        const okExecRun = await actionMod.executeAction(t, a1, { userId: u1, correlationId: randomUUID() }, okReq.id);
        assert(okExecRun?.result?.status === 'succeeded', `M11：确认后执行未成功：${JSON.stringify(okExecRun?.result?.status)}`);
        const okExecState = await poll(
          async () => (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, okDec.decision.id])).rows[0] ?? null,
          (r) => r && r.state === 'succeeded' && r.reason_code === 'PROPOSAL_EXECUTED',
          'M11 propose 成功事件对账',
          20_000,
        );
        const okCandRow = (await candidatesFor(`AND id=$2`, [okCand.id]))[0];
        const okResults = Number((await db.query(`SELECT count(*)::int AS n FROM action_results WHERE action_request_id=$1`, [okReq.id])).rows[0].n);
        assert(okCandRow?.state === 'closed' && okExecState.state === 'succeeded' && okResults === 1, `M11：propose 成功回写异常：${JSON.stringify({ cand: okCandRow?.state, exec: okExecState, results: okResults })}`);

        // 5.4 未知外部结果：执行器超时→unknown_external_outcome + action.reconcile_required → 候选 closed，绝不重试。
        const unkCand = await makeCandidate({
          purpose: 'external_action', triggerKind: 'event', triggerType: 'proposal_contract',
          dedupeKey: 'propose-unknown-test', expiresAt: new Date(T_PROP.getTime() + 3600_000), now: T_PROP,
          triggerInput: { toolName: toolUnknown, arguments: { note: 'M11_SECRET_PROPOSAL_ARG', action: 'send' } },
        });
        const unkDec = await behaviorMod.decideBehaviorCandidate(t, unkCand.id, {
          now: T_PROP, triggerInput: { toolName: toolUnknown, arguments: { note: 'M11_SECRET_PROPOSAL_ARG', action: 'send' } },
        });
        const unkReq = (await db.query(`SELECT * FROM action_requests WHERE id=$1`, [unkDec.execution.action_request_id])).rows[0];
        await actionMod.confirmAction(t, u1, unkReq.id, unkReq.args_hash, 1);
        const unkExecRun = await actionMod.executeAction(t, a1, { userId: u1, correlationId: randomUUID() }, unkReq.id);
        assert(unkExecRun?.result?.status === 'unknown_external_outcome', `M11：未知结果替身应 unknown_external_outcome：${JSON.stringify(unkExecRun?.result?.status)}`);
        const unkExecState = await poll(
          async () => (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, unkDec.decision.id])).rows[0] ?? null,
          (r) => r && r.state === 'unknown_external_outcome',
          'M11 propose 未知结果事对账',
          20_000,
        );
        const unkCandRow = (await candidatesFor(`AND id=$2`, [unkCand.id]))[0];
        const unkReqAfter = (await db.query(`SELECT state FROM action_requests WHERE id=$1`, [unkReq.id])).rows[0];
        const unkResults = Number((await db.query(`SELECT count(*)::int AS n FROM action_results WHERE action_request_id=$1`, [unkReq.id])).rows[0].n);
        const unkEvents = (await db.query(
          `SELECT event_type FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type IN ('action.failed','action.reconcile_required')`,
          [t, unkReq.id],
        )).rows.map((r) => r.event_type);
        const unkFinished = Number((await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='behavior.execution_finished' AND aggregate_id=$2`,
          [t, unkDec.execution.id],
        )).rows[0].n);
        assert(
          unkCandRow?.state === 'closed' && unkExecState.reason_code === 'UNKNOWN_EXTERNAL_OUTCOME' &&
            unkReqAfter?.state === 'unknown_external_outcome' && unkResults === 1 &&
            unkEvents.includes('action.reconcile_required') && unkEvents.includes('action.failed') && unkFinished === 1,
          `M11：未知结果对账异常：${JSON.stringify({ cand: unkCandRow?.state, exec: unkExecState, req: unkReqAfter?.state, results: unkResults, events: unkEvents, finished: unkFinished })}`,
        );
      } finally {
        for (const n of [toolDeny, toolCancel, toolOk, toolUnknown]) engineMod.unregisterToolForTest(n);
      }

      // 6) 隐私与导出：profile 四表覆盖不含正文/参数/他人数据；单伙伴/goal/账户删除范围与四表零残留。
      {
        // P2-04：构造 group/internal 子表记录（同用户）与他人 private 记录，验证导出子查询与候选可见域一致。
        const expGroupCand = randomUUID();
        const expGroupDec = randomUUID();
        const expGroupRes = randomUUID();
        const expGroupExec = randomUUID();
        const expOtherCand = randomUUID();
        const expOtherDec = randomUUID();
        const expOtherRes = randomUUID();
        const expOtherExec = randomUUID();
        const expExpireAt = new Date(nowReal.getTime() + 24 * 3600_000);
        await db.query(
          `INSERT INTO behavior_candidates(id,tenant_id,agent_id,user_id,visibility_scope,group_id,purpose,
             trigger_kind,trigger_type,dedupe_key,state,expires_at,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'group','m11-group-export','internal_change','manual','m11_export_scope',$5,'pending',$6,$7,$7)`,
          [expGroupCand, t, a1, u1, 'group-export-candidate', expExpireAt, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_decisions(id,tenant_id,candidate_id,decision_key,candidate_version,outcome,
             reason_code,policy_version,decided_at)
           VALUES ($1,$2,$3,'group-export-v1',1,'idle','UNSUPPORTED_PURPOSE','m11-test',$4)`,
          [expGroupDec, t, expGroupCand, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_reservations(id,tenant_id,candidate_id,decision_id,bucket,units,state,
             expires_at,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'group-export-bucket',1,'reserved',$5,$6,$6)`,
          [expGroupRes, t, expGroupCand, expGroupDec, expExpireAt, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_executions(id,tenant_id,candidate_id,decision_id,executor,state,
             created_at,updated_at)
           VALUES ($1,$2,$3,$4,'readonly_exploration','queued',$5,$5)`,
          [expGroupExec, t, expGroupCand, expGroupDec, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_candidates(id,tenant_id,agent_id,user_id,visibility_scope,purpose,
             trigger_kind,trigger_type,dedupe_key,state,expires_at,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'private','internal_change','manual','m11_export_scope',$5,'pending',$6,$7,$7)`,
          [expOtherCand, t, a1, u2, 'other-user-export-candidate', expExpireAt, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_decisions(id,tenant_id,candidate_id,decision_key,candidate_version,outcome,
             reason_code,policy_version,decided_at)
           VALUES ($1,$2,$3,'other-user-export-v1',1,'idle','UNSUPPORTED_PURPOSE','m11-test',$4)`,
          [expOtherDec, t, expOtherCand, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_reservations(id,tenant_id,candidate_id,decision_id,bucket,units,state,
             expires_at,created_at,updated_at)
           VALUES ($1,$2,$3,$4,'other-user-export-bucket',1,'reserved',$5,$6,$6)`,
          [expOtherRes, t, expOtherCand, expOtherDec, expExpireAt, nowReal],
        );
        await db.query(
          `INSERT INTO behavior_executions(id,tenant_id,candidate_id,decision_id,executor,state,
             created_at,updated_at)
           VALUES ($1,$2,$3,$4,'readonly_exploration','queued',$5,$5)`,
          [expOtherExec, t, expOtherCand, expOtherDec, nowReal],
        );
        const expKnownPrivateIds = new Set(
          (await db.query(
            `SELECT id FROM behavior_candidates WHERE tenant_id=$1 AND user_id=$2 AND visibility_scope='private'`,
            [t, u1],
          )).rows.map((r) => r.id),
        );
        const expForbiddenCandIds = new Set([expGroupCand, expOtherCand]);
        const expForbiddenChildIds = new Set([expGroupDec, expGroupRes, expGroupExec, expOtherDec, expOtherRes, expOtherExec]);

        const expReq = await exportMod.requestExport(t, u1, ['profile']);
        const expDone = await poll(
          async () => (await db.query(`SELECT status FROM privacy_exports WHERE id=$1 AND tenant_id=$2`, [expReq.id, t])).rows[0] ?? null,
          (r) => r?.status === 'succeeded',
          'M11 profile 导出完成',
          30_000,
        );
        assert(expDone?.status === 'succeeded', `M11：profile 导出失败：${JSON.stringify(expDone)}`);
        const expFile = await exportMod.getExportFile(t, u1, expReq.id);
        const expJson = JSON.parse(await readFile(expFile.filePath, 'utf8'));
        assert(Array.isArray(expJson.behavior) && expJson.behavior.length >= 1, `M11：profile 导出缺少 behavior：${JSON.stringify(expJson.behavior?.length)}`);
        const recordTypes = new Set(expJson.behavior.map((r) => r.recordType));
        for (const rt of ['candidate', 'decision', 'reservation', 'execution']) {
          assert(recordTypes.has(rt), `M11：profile behavior 缺少记录类型 ${rt}：${JSON.stringify([...recordTypes])}`);
        }
        assert(
          expJson.behavior.every((r) => !('user_id' in r)),
          'M11：profile 行为导出不应携带 user_id 字段或他人 ID',
        );
        const expCandRows = expJson.behavior.filter((r) => r.recordType === 'candidate');
        const expChildRows = expJson.behavior.filter((r) => r.recordType !== 'candidate');
        assert(
          expCandRows.length >= 1 && expCandRows.every((r) => expKnownPrivateIds.has(r.id)),
          `M11：profile 候选导出未限定当前用户 private 可见域：${JSON.stringify(expCandRows.map((r) => r.id))}`,
        );
        assert(
          expChildRows.every((r) => expKnownPrivateIds.has(r.candidate_id) && !expForbiddenChildIds.has(r.id)),
          `M11：profile 行为子表导出混入非 private/他人记录：${JSON.stringify(expChildRows.filter((r) => !expKnownPrivateIds.has(r.candidate_id) || expForbiddenChildIds.has(r.id)))}`,
        );
        const expBehaviorRawBeforeSecrets = JSON.stringify(expJson.behavior);
        for (const forbiddenId of [...expForbiddenCandIds, ...expForbiddenChildIds]) {
          assert(!expBehaviorRawBeforeSecrets.includes(forbiddenId), `M11：profile 行为导出泄露禁止范围记录 ${forbiddenId}`);
        }
        const expBehaviorRaw = JSON.stringify(expJson.behavior);
        const expRaw = JSON.stringify(expJson);
        for (const secret of ['M11_SECRET_PROPOSAL_ARG', 'M11_ATTENTION_SECRET', 'M11_STUB_FETCH_BODY']) {
          assert(!expBehaviorRaw.includes(secret) && !expRaw.includes(secret), `M11：profile 导出泄露正文/工具参数 ${secret}`);
        }
        for (const forbidden of ['arguments', 'content', 'excerpt_ref']) {
          assert(!expBehaviorRaw.includes(`"${forbidden}"`), `M11：behavior 导出包含正文字段 ${forbidden}`);
        }
        const behaviorEventsRaw = (await db.query(
          `SELECT payload::text AS p FROM events WHERE tenant_id=$1 AND event_type LIKE 'behavior.%'`,
          [t],
        )).rows.map((r) => r.p).join('\n');
        for (const secret of ['M11_SECRET_PROPOSAL_ARG', 'M11_ATTENTION_SECRET']) {
          assert(!behaviorEventsRaw.includes(secret), `M11：行为事件 payload 泄露正文标记 ${secret}`);
        }

        // 单伙伴删除：a2/u1 构造 read 候选+决策+执行+预留；删除 a2 只清目标伙伴。
        const a2Goal = randomUUID();
        const a2Url = 'https://example.com/m11-agent2';
        await db.query(
          `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, state, title, description, priority)
           VALUES ($1,$2,$3,$4,'user_request','active','M11 第二伙伴目标',$5,50)`,
          [a2Goal, t, a2, u1, `请只读研究 ${a2Url}`],
        );
        const a2Rel = (await db.query(
          `SELECT id FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
          [t, a2, u1],
        )).rows[0];
        if (!a2Rel) {
          await db.query(
            `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`,
            [randomUUID(), t, a2, u1],
          );
        } else {
          await db.query(`UPDATE relationship_states SET status='active', updated_at=now() WHERE id=$1`, [a2Rel.id]);
        }
        const T_AGENT = new Date('2027-08-15T04:00:00.000Z');
        const a2Cand = await withTransaction(async (client) => {
          const res = await behaviorMod.intakeBehaviorCandidateInTx(client, {
            tenantId: t, agentId: a2, userId: u1, visibilityScope: 'private',
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: a2Goal, goalId: a2Goal,
            triggerRef: { url_hash: rules.urlRefHash(a2Url), goal_id: a2Goal },
            dedupeKey: 'agent-delete-a2-read', expiresAt: new Date(T_AGENT.getTime() + 2 * 3600_000), now: T_AGENT,
          }).catch(async (err) => {
            if (String(err?.message ?? '').includes('foreign key')) return null;
            throw err;
          });
          if (!res) return null;
          await client.query(`DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, rules.behaviorDecideJobKey(res.candidate.id, res.candidate.version)]);
          return res.candidate;
        });
        assert(!!a2Cand, 'M11：第二伙伴候选未创建');
        const a2Dec = await behaviorMod.decideBehaviorCandidate(t, a2Cand.id, { now: T_AGENT, triggerInput: { url: a2Url } });
        assert(a2Dec.decision?.outcome === 'read', `M11：第二伙伴 read 决策异常：${JSON.stringify(a2Dec.decision)}`);
        await db.query(`DELETE FROM jobs WHERE tenant_id=$1 AND payload->>'behaviorDecisionId'=$2`, [t, a2Dec.decision.id]);
        const a1BeforeDel = Number((await candidatesFor(`AND agent_id=$2`, [a1])).length);
        const a2BeforeDel = Number((await candidatesFor(`AND agent_id=$2`, [a2])).length);
        assert(a1BeforeDel >= 1 && a2BeforeDel === 1, `M11：单伙伴删除前计数异常：${a1BeforeDel}/${a2BeforeDel}`);
        const delAgentReq = await agentMod.deleteAgent(t, u1, a2, { confirmName: 'M11 伙伴二' });
        const delAgentRow = await waitDeletion(delAgentReq.id, 'M11 单伙伴删除完成');
        assert(delAgentRow?.status === 'completed', `M11：单伙伴删除未完成：${JSON.stringify(delAgentRow)}`);
        assert(
          Number(delAgentRow.receipt?.counts?.behaviorCandidates ?? 0) >= 1 &&
            Number(delAgentRow.receipt?.counts?.behaviorDecisions ?? 0) >= 1 &&
            Number(delAgentRow.receipt?.counts?.behaviorReservations ?? 0) >= 1 &&
            Number(delAgentRow.receipt?.counts?.behaviorExecutions ?? 0) >= 1,
          `M11：单伙伴删除回执四表计数缺失：${JSON.stringify(delAgentRow.receipt?.counts)}`,
        );
        const a2AfterDel = Number((await candidatesFor(`AND agent_id=$2`, [a2])).length);
        const a1AfterDel = Number((await candidatesFor(`AND agent_id=$2`, [a1])).length);
        assert(a2AfterDel === 0 && a1AfterDel === a1BeforeDel, `M11：单伙伴删除范围错误：a2=${a2AfterDel},a1=${a1AfterDel}/${a1BeforeDel}`);
        // 删除后遗留 queued 执行的 Worker 入口：直接调用时安全跳过且不执行工具。
        const callsBeforeDeletedRun = fetchStubCalls;
        const deletedRun = await exploreMod.runScheduledReadonlyExploration(
          t, a2, u1, a2Goal, a2Url, null, a2Dec.decision.id, T_AGENT,
        );
        assert(deletedRun.skipped === true && deletedRun.reason === 'BEHAVIOR_EXECUTION_INVALID', `M11：删除后遗留执行未安全跳过：${JSON.stringify(deletedRun)}`);
        assert(fetchStubCalls === callsBeforeDeletedRun, 'M11：删除后遗留执行仍调用工具');

        // goal 定向删除：清 readGoal 及其子表，保留其他候选。
        const totalBeforeGoalDel = Number((await candidatesFor()).length);
        const goalCands = (await candidatesFor(
          `AND (goal_id=$2 OR trigger_ref->>'goal_id'=$2::text OR subject_id=$2)`,
          [readGoal],
        )).length;
        assert(goalCands >= 1, `M11：goal 定向删除前无目标候选：${goalCands}`);
        const delGoalReq = await delMod.requestDeletion(t, u1, { types: ['goal'], ids: [readGoal] });
        const delGoalRow = await waitDeletion(delGoalReq.id, 'M11 goal 定向删除完成');
        assert(delGoalRow?.status === 'completed', `M11：goal 定向删除未完成：${JSON.stringify(delGoalRow)}`);
        assert(
          Number(delGoalRow.receipt?.counts?.behaviorCandidates ?? 0) >= 1 &&
            Number(delGoalRow.receipt?.counts?.behaviorDecisions ?? 0) >= 1 &&
            Number(delGoalRow.receipt?.counts?.behaviorExecutions ?? 0) >= 1,
          `M11：goal 定向删除回执缺四表计数：${JSON.stringify(delGoalRow.receipt?.counts)}`,
        );
        const goalCandsAfter = Number((await candidatesFor(
          `AND (goal_id=$2 OR trigger_ref->>'goal_id'=$2::text OR subject_id=$2)`,
          [readGoal],
        )).length);
        const totalAfterGoalDel = Number((await candidatesFor()).length);
        assert(goalCandsAfter === 0 && totalAfterGoalDel === totalBeforeGoalDel - goalCands, `M11：goal 定向删除范围错误：${goalCandsAfter},${totalBeforeGoalDel}->${totalAfterGoalDel}`);

        // P2-05：bulk external_source / goal / knowledge 行为候选清理与 verifyNoRemaining 裸 UUID 校验。
        {
          const bulkExpire = new Date(nowReal.getTime() + 24 * 3600_000);
          const insertBulkCand = async (id, userId, dedupeKey, goalId, triggerRef) => {
            await db.query(
              `INSERT INTO behavior_candidates(id,tenant_id,agent_id,user_id,visibility_scope,purpose,
                 trigger_kind,trigger_type,trigger_ref,goal_id,dedupe_key,state,expires_at,created_at,updated_at)
               VALUES ($1,$2,$3,$4,'private','internal_change','manual','m11_bulk_cleanup',$5::jsonb,$6,$7,'pending',$8,$9,$9)`,
              [id, t, a1, userId, JSON.stringify(triggerRef), goalId ?? null, dedupeKey, bulkExpire, nowReal],
            );
          };
          const insSource = async (id, ownerUser, notice) => {
            await db.query(
              `INSERT INTO external_sources(id,tenant_id,agent_id,owner_user_id,initiated_by,source_type,title)
               VALUES ($1,$2,$3,$4,'user','document',$5)`,
              [id, t, a1, ownerUser, notice],
            );
          };
          const insKnowledge = async (id, ownerUser, statement) => {
            await db.query(
              `INSERT INTO knowledge_items(id,tenant_id,agent_id,owner_user_id,knowledge_type,statement,epistemic_status)
               VALUES ($1,$2,$3,$4,'concept',$5,'supported')`,
              [id, t, a1, ownerUser, statement],
            );
          };

          const sBulk = randomUUID();
          const kBulk = randomUUID();
          const kKeep = randomUUID();
          await insSource(sBulk, u1, 'M11 bulk source');
          await insKnowledge(kBulk, u1, `M11 bulk knowledge ${kBulk}`);
          await insKnowledge(kKeep, u1, `M11 keep knowledge ${kKeep}`);
          await db.query(
            `INSERT INTO knowledge_evidence(id,tenant_id,knowledge_item_id,external_source_id,evidence_role,excerpt_hash)
             VALUES ($1,$2,$3,$4,'supports',$5)`,
            [randomUUID(), t, kBulk, sBulk, `m11-bulk-${sBulk}`],
          );
          const cSrcBulk = randomUUID();
          const cSrcKeep = randomUUID();
          const cSrcOther = randomUUID();
          await insertBulkCand(cSrcBulk, u1, 'm11-bulk-src-target', null, { knowledge_id: kBulk });
          await insertBulkCand(cSrcKeep, u1, 'm11-bulk-src-keep', null, { knowledge_id: kKeep });
          await insertBulkCand(cSrcOther, u2, 'm11-bulk-src-other-user', null, { knowledge_id: kBulk });
          // 人为跳过实际删除，直接验证残留检查能识别裸 UUID knowledge_id 引用。
          const preVerify = await delMod.verifyNoRemaining(
            db, t, u1, ['external_source'], [], true, new Set([kBulk]),
          );
          assert(preVerify >= 1, `M11：bulk external_source verifyNoRemaining 未检出裸 UUID knowledge_id 候选：${preVerify}`);
          const bulkSrcReq = await delMod.requestDeletion(t, u1, { types: ['external_source'], all: true });
          const bulkSrcRow = await waitDeletion(bulkSrcReq.id, 'M11 bulk external_source 删除完成');
          assert(bulkSrcRow?.status === 'completed', `M11：bulk external_source 删除未完成：${JSON.stringify(bulkSrcRow)}`);
          const srcLeft = async (id) => Number((await db.query(`SELECT count(*)::int AS n FROM behavior_candidates WHERE tenant_id=$1 AND id=$2`, [t, id])).rows[0].n);
          assert((await srcLeft(cSrcBulk)) === 0, 'M11：bulk external_source 未清理来源所辖知识候选');
          assert((await srcLeft(cSrcKeep)) === 1, 'M11：bulk external_source 误删无关知识候选');
          assert((await srcLeft(cSrcOther)) === 1, 'M11：bulk external_source 误删其他用户候选');
          const postVerify = await delMod.verifyNoRemaining(
            db, t, u1, ['external_source'], [], true, new Set([kBulk]),
          );
          assert(postVerify === 0, `M11：bulk external_source 实际删除后仍有残留：${postVerify}`);

          const gBulk = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 bulk goal',$5)`,
            [gBulk, t, a1, u1, 50],
          );
          const cGoalBulk = randomUUID();
          const cGoalOther = randomUUID();
          await insertBulkCand(cGoalBulk, u1, 'm11-bulk-goal-target', gBulk, { goal_id: gBulk });
          await insertBulkCand(cGoalOther, u2, 'm11-bulk-goal-other-user', null, { goal_id: gBulk });
          const bulkGoalReq = await delMod.requestDeletion(t, u1, { types: ['goal'], all: true });
          const bulkGoalRow = await waitDeletion(bulkGoalReq.id, 'M11 bulk goal 删除完成');
          assert(bulkGoalRow?.status === 'completed', `M11：bulk goal 删除未完成：${JSON.stringify(bulkGoalRow)}`);
          assert((await srcLeft(cGoalBulk)) === 0, 'M11：bulk goal 未清理目标候选');
          assert((await srcLeft(cGoalOther)) === 1, 'M11：bulk goal 误删其他用户候选');

          const kKnowBulk = randomUUID();
          await insKnowledge(kKnowBulk, u1, `M11 bulk delete knowledge ${kKnowBulk}`);
          const cKnowBulk = randomUUID();
          const cKnowOther = randomUUID();
          await insertBulkCand(cKnowBulk, u1, 'm11-bulk-knowledge-target', null, { knowledge_id: kKnowBulk });
          await insertBulkCand(cKnowOther, u2, 'm11-bulk-knowledge-other-user', null, { knowledge_id: kKnowBulk });
          const bulkKnowReq = await delMod.requestDeletion(t, u1, { types: ['knowledge'], all: true });
          const bulkKnowRow = await waitDeletion(bulkKnowReq.id, 'M11 bulk knowledge 删除完成');
          assert(bulkKnowRow?.status === 'completed', `M11：bulk knowledge 删除未完成：${JSON.stringify(bulkKnowRow)}`);
          assert((await srcLeft(cKnowBulk)) === 0, 'M11：bulk knowledge 未清理知识候选');
          assert((await srcLeft(cKnowOther)) === 1, 'M11：bulk knowledge 误删其他用户候选');
        }

        // 账户级删除：u2 候选/决策全部清除，不影响 u1。
        const u2Cand = await withTransaction(async (client) => {
          const res = await behaviorMod.intakeBehaviorCandidateInTx(client, {
            tenantId: t, agentId: a1, userId: u2, visibilityScope: 'private',
            purpose: 'contact', triggerKind: 'manual', triggerType: 'account_deletion_test', dedupeKey: 'u2-account-delete',
            expiresAt: new Date(nowReal.getTime() + 3600_000), now: nowReal,
          });
          await client.query(`DELETE FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, rules.behaviorDecideJobKey(res.candidate.id, res.candidate.version)]);
          return res.candidate;
        });
        await behaviorMod.decideBehaviorCandidate(t, u2Cand.id, { now: nowReal });
        const u1BeforeAccDel = Number((await candidatesFor(`AND user_id=$2`, [u1])).length);
        const u2BeforeAccDel = Number((await candidatesFor(`AND user_id=$2`, [u2])).length);
        assert(u2BeforeAccDel >= 1 && u1BeforeAccDel >= 1, `M11：账户删除前计数异常：${u1BeforeAccDel}/${u2BeforeAccDel}`);
        const delAccReq = await delMod.requestDeletion(t, u2, { types: ['all'], all: true });
        const delAccRow = await waitDeletion(delAccReq.id, 'M11 账户级删除完成');
        assert(delAccRow?.status === 'completed', `M11：账户级删除未完成：${JSON.stringify(delAccRow)}`);
        assert(Number(delAccRow.receipt?.counts?.behaviorCandidates ?? 0) >= 1, `M11：账户级删除回执缺 behaviorCandidates：${JSON.stringify(delAccRow.receipt?.counts)}`);
        const u2After = Number((await candidatesFor(`AND user_id=$2`, [u2])).length);
        const u1After = Number((await candidatesFor(`AND user_id=$2`, [u1])).length);
        assert(u2After === 0 && u1After === u1BeforeAccDel, `M11：账户级删除范围错误：u2=${u2After},u1=${u1After}/${u1BeforeAccDel}`);
        const u2RemainChildren = Number((await db.query(
          `SELECT count(*)::int AS n FROM behavior_decisions d
           WHERE d.tenant_id=$1 AND NOT EXISTS (SELECT 1 FROM behavior_candidates c WHERE c.id=d.candidate_id)`,
          [t],
        )).rows[0].n);
        assert(u2RemainChildren === 0, `M11：删除后残留孤立行为决策：${u2RemainChildren}`);
      }
    // 7) M11 复审修复回归：P1-01/P1-02 与 P2-01～P2-08 直接真实 PG 断言。
      // 7A) P1-01 终态候选与执行记录收敛；P1-02 proactive 最终事务使用执行时时间。
      {
        const T_REV = new Date('2027-10-15T04:00:00.000Z');
        await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 50, minIntervalMinutes: 0 });
        const finishCount = async (execId) => Number((await db.query(
          `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='behavior.execution_finished' AND aggregate_id=$2`,
          [t, execId],
        )).rows[0].n);

        // P1-01A：contact 到期扫描在同一事务收敛 queued execution，重复扫描不增事件/版本。
        {
          const uScan = await newGateUser();
          const cand = await makeCandidate({
            userId: uScan, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_expire_contact',
            dedupeKey: 'review-expire-contact', expiresAt: new Date(T_REV.getTime() + 5 * 60_000), now: T_REV,
          });
          const dec = await behaviorMod.decideBehaviorCandidate(t, cand.id, { now: T_REV });
          assert(dec.decision?.outcome === 'contact' && dec.execution?.state === 'queued', `M11 P1-01A：contact 决策未 dispatch：${JSON.stringify(dec.decision)}`);
          await dropDecisionJobs(dec.decision.id);
          await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_REV.getTime() + 10 * 60_000));
          const c1 = (await candidatesFor(`AND id=$2`, [cand.id]))[0];
          const e1 = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
          const r1 = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
          assert(c1?.state === 'expired' && c1?.reason_code === 'CANDIDATE_EXPIRED', `M11 P1-01A：contact 到期扫描候选异常：${JSON.stringify(c1)}`);
          assert(e1?.state === 'skipped' && e1?.reason_code === 'CANDIDATE_EXPIRED', `M11 P1-01A：contact 到期扫描未收敛 execution：${JSON.stringify(e1)}`);
          assert(r1?.state === 'released', `M11 P1-01A：contact 到期未释放预留：${JSON.stringify(r1)}`);
          assert((await finishCount(e1.id)) === 1, 'M11 P1-01A：contact 到期未产生唯一 execution_finished 事件');
          const versionAfter = Number(c1.version);
          await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_REV.getTime() + 20 * 60_000));
          const c2 = (await candidatesFor(`AND id=$2`, [cand.id]))[0];
          assert(Number(c2.version) === versionAfter && (await finishCount(e1.id)) === 1, 'M11 P1-01A：重复扫描改变了终态候选或重复发事件');
          const afterExec = await proactiveMod.runProactiveMessage(t, {
            agentId: a1, userId: uScan, jobId: randomUUID(), behaviorDecisionId: dec.decision.id,
            now: new Date(T_REV.getTime() + 30 * 60_000),
          });
          assert(afterExec.status === 'skipped' && (await finishCount(e1.id)) === 1, `M11 P1-01A：终态后执行器重复收尾：${JSON.stringify(afterExec)}`);
        }

        // P1-01A：read 执行器发现 expired 非 dispatched 时也必须收敛 execution，不能只 auditSkip。
        {
          const uRe = await newGateUser();
          const gRe = randomUUID();
          const urlRe = 'https://example.com/m11-review-read-expire';
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11复审只读过期',$5,50)`,
            [gRe, t, a1, uRe, `请只读研究 ${urlRe}`],
          );
          const hashRe = rules.urlRefHash(urlRe);
          const cand = await makeCandidate({
            userId: uRe, purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: gRe, goalId: gRe,
            triggerRef: { url_hash: hashRe, goal_id: gRe }, dedupeKey: 'review-expire-read',
            expiresAt: new Date(T_REV.getTime() + 2 * 3600_000), now: T_REV,
          });
          const dec = await behaviorMod.decideBehaviorCandidate(t, cand.id, { now: T_REV, triggerInput: { url: urlRe } });
          assert(dec.decision?.outcome === 'read', `M11 P1-01A：read 决策未 dispatch：${JSON.stringify(dec.decision)}`);
          await dropDecisionJobs(dec.decision.id);
          const snapped = (await db.query(
            `UPDATE behavior_candidates SET state='expired', reason_code='CANDIDATE_EXPIRED', version=version+1,
               next_review_at=NULL, updated_at=$2 WHERE id=$1 AND tenant_id=$3 RETURNING *`,
            [cand.id, new Date(T_REV.getTime() + 10 * 60_000), t],
          )).rows[0];
          const run = await exploreMod.runScheduledReadonlyExploration(
            t, a1, uRe, gRe, urlRe, null, dec.decision.id, new Date(T_REV.getTime() + 11 * 60_000),
          );
          const exec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
          const cRow = (await candidatesFor(`AND id=$2`, [cand.id]))[0];
          const resRow = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
          assert(run.skipped === true && run.reason === 'CANDIDATE_EXPIRED', `M11 P1-01A：read 执行器非 dispatched 未跳过：${JSON.stringify(run)}`);
          assert(exec?.state === 'skipped' && exec?.reason_code === 'CANDIDATE_EXPIRED', `M11 P1-01A：read 执行器未收敛 execution：${JSON.stringify(exec)}`);
          assert(resRow?.state === 'released', `M11 P1-01A：read 执行器未释放预留：${JSON.stringify(resRow)}`);
          assert(
            cRow.state === 'expired' && cRow.reason_code === 'CANDIDATE_EXPIRED' &&
              Number(cRow.version) === Number(snapped.version) && cRow.next_review_at === null,
            `M11 P1-01A/B：终态候选被执行器改写：${JSON.stringify({ before: snapped, after: cRow })}`,
          );
          assert((await finishCount(exec.id)) === 1, 'M11 P1-01A：read 执行器未幂等产生 execution_finished');
        }

        // P1-01A：propose awaiting_user 执行在候选过期后也收敛。
        const simpleArgs7 = { safeParse: () => ({ success: true, data: {} }) };
        const toolAwaitExpire = 'm11.test.review_awaiting_expire';
        const toolLate = 'm11.test.review_late_event';
        const toolPaused7 = 'm11.test.review_paused_ext';
        try {
          engineMod.registerToolForTest({
            name: toolAwaitExpire, impactLevel: 'external_reversible', description: 'M11 awaiting 过期测试',
            parameters: simpleArgs7, execute: async () => ({ ok: true }),
          });
          engineMod.registerToolForTest({
            name: toolLate, impactLevel: 'external_reversible', description: 'M11 迟到事件测试',
            parameters: simpleArgs7, execute: async () => ({ ok: true }),
          });
          engineMod.registerToolForTest({
            name: toolPaused7, impactLevel: 'external_reversible', description: 'M11 paused external 测试',
            parameters: simpleArgs7, execute: async () => ({ ok: true }),
          });
          const cAwait = await makeCandidate({
            purpose: 'external_action', triggerKind: 'event', triggerType: 'm11_review_awaiting',
            dedupeKey: 'review-awaiting-expire', expiresAt: new Date(T_REV.getTime() + 5 * 60_000), now: T_REV,
          });
          const dAwait = await behaviorMod.decideBehaviorCandidate(t, cAwait.id, {
            now: T_REV, triggerInput: { toolName: toolAwaitExpire, arguments: {} },
          });
          assert(dAwait.decision?.outcome === 'propose' && dAwait.execution?.state === 'awaiting_user', `M11 P1-01A：awaiting_user 提案失败：${JSON.stringify(dAwait.decision)}`);
          await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_REV.getTime() + 10 * 60_000));
          const awakeCand = (await candidatesFor(`AND id=$2`, [cAwait.id]))[0];
          const awakeExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dAwait.decision.id])).rows[0];
          assert(
            awakeCand?.state === 'expired' && awakeExec?.state === 'skipped' && awakeExec?.reason_code === 'CANDIDATE_EXPIRED' &&
              (await finishCount(awakeExec.id)) === 1,
            `M11 P1-01A：awaiting_user 过期未收敛：${JSON.stringify({ cand: awakeCand?.state, exec: awakeExec?.state, reason: awakeExec?.reason_code })}`,
          );

          // P1-01B：终态候选收到迟到 action.cancelled/failed 时不 UPDATE 候选，execution 幂等收敛。
          const cLate = await makeCandidate({
            purpose: 'external_action', triggerKind: 'event', triggerType: 'm11_review_late',
            dedupeKey: 'review-late-event', expiresAt: new Date(T_REV.getTime() + 3600_000), now: T_REV,
          });
          const dLate = await behaviorMod.decideBehaviorCandidate(t, cLate.id, {
            now: T_REV, triggerInput: { toolName: toolLate, arguments: {} },
          });
          const reqLate = dLate.execution?.action_request_id;
          assert(dLate.decision?.outcome === 'propose' && !!reqLate, `M11 P1-01B：迟到事件提案未创建：${JSON.stringify(dLate.decision)}`);
          const lateSnap = (await db.query(
            `UPDATE behavior_candidates SET state='expired', reason_code='CANDIDATE_EXPIRED', version=version+1,
               next_review_at=NULL, updated_at=$2 WHERE id=$1 AND tenant_id=$3 RETURNING *`,
            [cLate.id, new Date(T_REV.getTime() + 5 * 60_000), t],
          )).rows[0];
          await actionMod.cancelAction(t, u1, reqLate);
          const lateExec = await poll(
            async () => (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dLate.decision.id])).rows[0] ?? null,
            (r) => r && r.state === 'skipped' && r.reason_code === 'EXECUTION_SKIPPED',
            'M11 P1-01B 迟到取消事件收敛',
            20_000,
          );
          const lateCandAfter = (await candidatesFor(`AND id=$2`, [cLate.id]))[0];
          const assertLateUnchanged = (row, label) => {
            assert(
              row.state === 'expired' && row.reason_code === 'CANDIDATE_EXPIRED' &&
                Number(row.version) === Number(lateSnap.version) && row.next_review_at === null,
              `M11 P1-01B：${label} 改写了终态候选：${JSON.stringify({ before: lateSnap, after: row })}`,
            );
          };
          assertLateUnchanged(lateCandAfter, 'action.cancelled');
          await withTransaction((client) => behaviorMod.applyBehaviorActionEvent(client, {
            tenant_id: t, event_type: 'action.cancelled', aggregate_id: reqLate, agent_id: a1, payload: {},
          }, { now: new Date(T_REV.getTime() + 6 * 60_000) }));
          await withTransaction((client) => behaviorMod.applyBehaviorActionEvent(client, {
            tenant_id: t, event_type: 'action.failed', aggregate_id: reqLate, agent_id: a1, payload: { status: 'failed' },
          }, { now: new Date(T_REV.getTime() + 7 * 60_000) }));
          const lateCandRepeat = (await candidatesFor(`AND id=$2`, [cLate.id]))[0];
          const lateExecRepeat = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dLate.decision.id])).rows[0];
          assertLateUnchanged(lateCandRepeat, '重复 action 事件');
          assert(lateExecRepeat.state === 'skipped' && lateExecRepeat.reason_code === 'EXECUTION_SKIPPED' && (await finishCount(lateExec.id)) === 1, 'M11 P1-01B：迟到/重复 action 事件改变了已终态 execution 或重复发事件');

          // P1-02：proactive 最终事务使用执行时时间（clock 第二次取值为模型调用后时间）。
          // 1) 模型调用期间跨过 expires_at -> skipped/CANDIDATE_EXPIRED，无消息，预留释放。
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 50, minIntervalMinutes: 0 });
          const uClkExp = await newGateUser();
          const gClkExp = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 时钟过期目标','推进 M11 复审时钟验证',50)`,
            [gClkExp, t, a1, uClkExp],
          );
          const tStartExp = new Date('2027-11-15T04:00:00.000Z');
          const tAdvExp = new Date('2027-11-15T04:06:00.000Z');
          const cClkExp = await makeCandidate({
            userId: uClkExp, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_clock_expire',
            dedupeKey: 'review-clock-expire', expiresAt: new Date(tStartExp.getTime() + 5 * 60_000), now: tStartExp,
          });
          const dClkExp = await behaviorMod.decideBehaviorCandidate(t, cClkExp.id, { now: tStartExp });
          assert(dClkExp.decision?.outcome === 'contact', `M11 P1-02：过期时钟用例决策失败：${JSON.stringify(dClkExp.decision)}`);
          await dropDecisionJobs(dClkExp.decision.id);
          const outExp = await proactiveMod.runProactiveMessage(t, {
            agentId: a1, userId: uClkExp, jobId: randomUUID(), behaviorDecisionId: dClkExp.decision.id, goalId: gClkExp,
            now: tStartExp, clock: () => tAdvExp,
          });
          const clkExpCand = (await candidatesFor(`AND id=$2`, [cClkExp.id]))[0];
          const clkExpExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkExp.decision.id])).rows[0];
          const clkExpRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkExp.decision.id])).rows[0];
          assert(outExp.status === 'skipped' && outExp.reasonCode === 'CANDIDATE_EXPIRED', `M11 P1-02：跨过期最终复检未拒绝：${JSON.stringify(outExp)}`);
          assert(clkExpExec?.state === 'skipped' && clkExpCand?.state === 'expired' && clkExpRes?.state === 'released', `M11 P1-02：跨过期终态/预留异常：${JSON.stringify({ exec: clkExpExec?.state, cand: clkExpCand?.state, res: clkExpRes?.state })}`);
          assert(Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND user_id=$2 AND event_type='proactive.message.created'`, [t, uClkExp])).rows[0].n) === 0, 'M11 P1-02：跨过期仍写入消息事件');

          // 2) 模型调用期间跨入静默时段 -> QUIET_HOURS，无消息。
          await setProactive({ enabled: true, quietHours: { start: '04:30', end: '05:30', timezone: 'UTC' }, dailyLimit: 50, minIntervalMinutes: 0 });
          const uClkQuiet = await newGateUser();
          const gClkQuiet = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 时钟静默目标','推进 M11 复审时钟验证',50)`,
            [gClkQuiet, t, a1, uClkQuiet],
          );
          const tStartQ = new Date('2027-11-15T04:00:00.000Z');
          const tAdvQ = new Date('2027-11-15T04:31:00.000Z');
          const cClkQ = await makeCandidate({
            userId: uClkQuiet, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_clock_quiet',
            dedupeKey: 'review-clock-quiet', expiresAt: new Date(tStartQ.getTime() + 2 * 3600_000), now: tStartQ,
          });
          const dClkQ = await behaviorMod.decideBehaviorCandidate(t, cClkQ.id, { now: tStartQ });
          assert(dClkQ.decision?.outcome === 'contact', `M11 P1-02：静默时钟用例决策失败：${JSON.stringify(dClkQ.decision)}`);
          await dropDecisionJobs(dClkQ.decision.id);
          const outQ = await proactiveMod.runProactiveMessage(t, {
            agentId: a1, userId: uClkQuiet, jobId: randomUUID(), behaviorDecisionId: dClkQ.decision.id, goalId: gClkQuiet,
            now: tStartQ, clock: () => tAdvQ,
          });
          const qExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkQ.decision.id])).rows[0];
          const qCand = (await candidatesFor(`AND id=$2`, [cClkQ.id]))[0];
          assert(outQ.status === 'skipped' && outQ.reasonCode === 'QUIET_HOURS', `M11 P1-02：跨入静默未跳过：${JSON.stringify(outQ)}`);
          assert(qExec?.state === 'skipped' && qExec?.reason_code === 'QUIET_HOURS' && qCand?.state === 'deferred', `M11 P1-02：跨静默终态异常：${JSON.stringify({ exec: qExec?.state, reason: qExec?.reason_code, cand: qCand?.state })}`);
          assert(Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND user_id=$2 AND event_type='proactive.message.created'`, [t, uClkQuiet])).rows[0].n) === 0, 'M11 P1-02：跨静默仍写入消息事件');

          // 3) 跨本地午夜：finalNow 新一天额度已满 -> DAILY_LIMIT；旧 now 会误用前一天额度写入消息。
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 1, minIntervalMinutes: 0 });
          const uClkMid = await newGateUser();
          const gClkMid = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 午夜额度目标','推进 M11 复审时钟验证',50)`,
            [gClkMid, t, a1, uClkMid],
          );
          const tStartM = new Date('2027-12-15T23:50:00.000Z');
          const tAdvM = new Date('2027-12-16T00:01:00.000Z');
          await insertEvent('proactive.message.created', randomUUID(), new Date('2027-12-16T00:05:00.000Z'), {}, a1, uClkMid);
          const cClkM = await makeCandidate({
            userId: uClkMid, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_clock_midnight',
            dedupeKey: 'review-clock-midnight-limit', expiresAt: new Date(tStartM.getTime() + 2 * 3600_000), now: tStartM,
          });
          const dClkM = await behaviorMod.decideBehaviorCandidate(t, cClkM.id, { now: tStartM });
          assert(dClkM.decision?.outcome === 'contact', `M11 P1-02：跨午夜决策失败：${JSON.stringify(dClkM.decision)}`);
          await dropDecisionJobs(dClkM.decision.id);
          const outM = await proactiveMod.runProactiveMessage(t, {
            agentId: a1, userId: uClkMid, jobId: randomUUID(), behaviorDecisionId: dClkM.decision.id, goalId: gClkMid,
            now: tStartM, clock: () => tAdvM,
          });
          const mExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkM.decision.id])).rows[0];
          const mRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkM.decision.id])).rows[0];
          assert(outM.status === 'skipped' && outM.reasonCode === 'DAILY_LIMIT', `M11 P1-02：跨午夜新一天额度未生效：${JSON.stringify(outM)}`);
          assert(mExec?.state === 'skipped' && mExec?.reason_code === 'DAILY_LIMIT' && mRes?.state === 'released', `M11 P1-02：跨午夜跳过回写异常：${JSON.stringify({ exec: mExec?.state, reason: mExec?.reason_code, res: mRes?.state })}`);
          assert(Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND user_id=$2 AND event_type='proactive.message.created'`, [t, uClkMid])).rows[0].n) === 1, 'M11 P1-02：跨午夜额度满后仍写入新消息');

          // 4) 跨午夜成功：消息 created_at 与幂等键使用 finalNow 的新一天。
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 5, minIntervalMinutes: 0 });
          const uClkMidOk = await newGateUser();
          const gClkMidOk = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 午夜成功目标','推进 M11 复审时钟验证',50)`,
            [gClkMidOk, t, a1, uClkMidOk],
          );
          const cClkMOk = await makeCandidate({
            userId: uClkMidOk, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_clock_midnight_ok',
            dedupeKey: 'review-clock-midnight-ok', expiresAt: new Date(tStartM.getTime() + 2 * 3600_000), now: tStartM,
          });
          const dClkMOk = await behaviorMod.decideBehaviorCandidate(t, cClkMOk.id, { now: tStartM });
          assert(dClkMOk.decision?.outcome === 'contact', `M11 P1-02：跨午夜成功用例决策失败：${JSON.stringify(dClkMOk.decision)}`);
          await dropDecisionJobs(dClkMOk.decision.id);
          const outMOk = await proactiveMod.runProactiveMessage(t, {
            agentId: a1, userId: uClkMidOk, jobId: randomUUID(), behaviorDecisionId: dClkMOk.decision.id, goalId: gClkMidOk,
            now: tStartM, clock: () => tAdvM,
          });
          assert(outMOk.status === 'created' && !!outMOk.messageId, `M11 P1-02：跨午夜成功路径异常：${JSON.stringify(outMOk)}`);
          const msgRow = (await db.query(`SELECT created_at FROM messages WHERE id=$1 AND tenant_id=$2`, [outMOk.messageId, t])).rows[0];
          const createdEvt = (await db.query(
            `SELECT idempotency_key FROM events WHERE tenant_id=$1 AND event_type='proactive.message.created' AND aggregate_id=$2`,
            [t, outMOk.messageId],
          )).rows[0];
          assert(new Date(msgRow.created_at).getTime() === tAdvM.getTime(), `M11 P1-02：跨午夜消息 created_at 非 finalNow：${JSON.stringify(msgRow)}`);
          assert(String(createdEvt?.idempotency_key ?? '').includes('2027-12-16'), `M11 P1-02：跨午夜幂等键未用 finalNow 日期：${JSON.stringify(createdEvt)}`);

          // 5) P1-02 补充：等待 advisory lock 期间跨窗口/午夜，拿锁后必须重新取时、重算幂等键并覆盖新窗口锁。
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 50, minIntervalMinutes: 30 });
          const uClkLock = await newGateUser();
          const gClkLock = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 锁等待跨窗口目标','推进 M11 复审锁等待验证',50)`,
            [gClkLock, t, a1, uClkLock],
          );
          const tStartL = new Date('2027-11-16T04:00:00.000Z');
          const tPreLockL = new Date('2027-11-16T04:01:00.000Z');
          const tAdvL = new Date('2027-11-16T04:31:00.000Z');
          const cClkL = await makeCandidate({
            userId: uClkLock, purpose: 'contact', triggerKind: 'manual', triggerType: 'm11_review_clock_lock',
            dedupeKey: 'review-clock-lock', expiresAt: new Date(tPreLockL.getTime() + 5 * 60_000), now: tStartL,
          });
          const dClkL = await behaviorMod.decideBehaviorCandidate(t, cClkL.id, { now: tStartL });
          assert(dClkL.decision?.outcome === 'contact', `M11 P1-02 锁等待：联系人决策失败：${JSON.stringify(dClkL.decision)}`);
          await dropDecisionJobs(dClkL.decision.id);
          const oldSuffixL = proactiveMod.proactiveDedupeSuffix(
            t, a1, uClkLock, '2027-11-16', proactiveMod.computeProactiveWindow(tPreLockL.getTime(), 30),
          );
          const newSuffixL = proactiveMod.proactiveDedupeSuffix(
            t, a1, uClkLock, '2027-11-16', proactiveMod.computeProactiveWindow(tAdvL.getTime(), 30),
          );
          assert(oldSuffixL !== newSuffixL, `M11 P1-02 锁等待：测试时钟未跨窗口：${oldSuffixL} === ${newSuffixL}`);
          const { Client: PgLockClient } = await import('pg');
          const holdOldLock = new PgLockClient({ connectionString: process.env.DATABASE_URL });
          const holdNewLock = new PgLockClient({ connectionString: process.env.DATABASE_URL });
          let advancedL = false;
          let preLockCallsL = 0;
          let postLockCallsL = 0;
          let lockOutcomePromise = null;
          try {
            await holdOldLock.connect();
            await holdNewLock.connect();
            await holdOldLock.query('BEGIN');
            await holdOldLock.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`proactive:${oldSuffixL}`]);
            await holdNewLock.query('BEGIN');
            await holdNewLock.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`proactive:${newSuffixL}`]);
            lockOutcomePromise = proactiveMod.runProactiveMessage(t, {
              agentId: a1, userId: uClkLock, jobId: randomUUID(), behaviorDecisionId: dClkL.decision.id, goalId: gClkLock,
              now: tStartL,
              clock: () => {
                if (!advancedL) {
                  preLockCallsL += 1;
                  return tPreLockL;
                }
                postLockCallsL += 1;
                return tAdvL;
              },
            });
            await poll(() => preLockCallsL, (v) => v > 0, 'M11 P1-02 锁等待：执行器到达旧窗口锁', 10_000);
            await sleep(150);
            advancedL = true;
            await holdOldLock.query('COMMIT');
            const earlyL = await Promise.race([
              lockOutcomePromise.then((value) => ({ settled: true, value })),
              sleep(800).then(() => ({ settled: false })),
            ]);
            assert(
              !earlyL.settled,
              `M11 P1-02 锁等待：跨窗口后未先获取新窗口锁即完成：${JSON.stringify(earlyL)}`,
            );
            await holdNewLock.query('COMMIT');
            const outL = await lockOutcomePromise;
            const lExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkL.decision.id])).rows[0];
            const lCand = (await candidatesFor(`AND id=$2`, [cClkL.id]))[0];
            const lRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dClkL.decision.id])).rows[0];
            assert(postLockCallsL > 0, 'M11 P1-02 锁等待：拿锁后未重新取时');
            assert(outL.status === 'skipped' && outL.reasonCode === 'CANDIDATE_EXPIRED', `M11 P1-02 锁等待：拿锁后仍按旧时间执行：${JSON.stringify(outL)}`);
            assert(
              lExec?.state === 'skipped' && lExec?.reason_code === 'CANDIDATE_EXPIRED' &&
                lCand?.state === 'expired' && lRes?.state === 'released',
              `M11 P1-02 锁等待：终态/预留异常：${JSON.stringify({ exec: lExec?.state, reason: lExec?.reason_code, cand: lCand?.state, res: lRes?.state })}`,
            );
            assert(
              Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND user_id=$2 AND event_type='proactive.message.created'`, [t, uClkLock])).rows[0].n) === 0,
              'M11 P1-02 锁等待：跨窗口后仍写入消息事件',
            );
          } finally {
            await holdOldLock.query('ROLLBACK').catch(() => {});
            await holdNewLock.query('ROLLBACK').catch(() => {});
            await holdOldLock.end().catch(() => {});
            await holdNewLock.end().catch(() => {});
            if (lockOutcomePromise) await lockOutcomePromise.catch(() => {});
          }
        } finally {
          for (const name of [toolAwaitExpire, toolLate, toolPaused7]) engineMod.unregisterToolForTest(name);
        }
      }

    // 7B) P2-01～P2-08 回归断言（同租户真实 PG；可控替身不访问外网）。
      {
        const T_B = new Date('2027-11-20T04:00:00.000Z');
        const originalFetch7 = engineMod.getTool('web.fetch_readonly');
        let fetchCalls7 = 0;
        engineMod.registerToolForTest({
          ...originalFetch7,
          execute: async (args) => {
            fetchCalls7 += 1;
            return { status: 200, url: String(args.url), text: 'M11_REVIEW_FETCH_BODY' };
          },
        });
        const simpleArgsB = { safeParse: () => ({ success: true, data: {} }) };
        const toolPausedB = 'm11.test.review_paused_p2';
        try {
          // P2-01：external_action 遇 paused/blocked goal 明确 idle/closed；read defer 恢复不变。
          engineMod.registerToolForTest({
            name: toolPausedB, impactLevel: 'external_reversible', description: 'M11 P2-01 外部动作测试',
            parameters: simpleArgsB, execute: async () => ({ ok: true }),
          });
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 50, minIntervalMinutes: 0 });
          for (const goalState of ['paused', 'blocked']) {
            const gP = randomUUID();
            await db.query(
              `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,priority)
               VALUES ($1,$2,$3,$4,'user_request',$5,'M11 P2-01 目标',$6)`,
              [gP, t, a1, u1, goalState, 50],
            );
            const cand = await makeCandidate({
              purpose: 'external_action', triggerKind: 'event', triggerType: 'm11_p2_01', goalId: gP,
              subjectType: 'goal', subjectId: gP, dedupeKey: `review-p2-01-${goalState}`,
              expiresAt: new Date(T_B.getTime() + 2 * 3600_000), now: T_B,
              triggerInput: { toolName: toolPausedB, arguments: {} },
            });
            const dec = await behaviorMod.decideBehaviorCandidate(t, cand.id, {
              now: T_B, triggerInput: { toolName: toolPausedB, arguments: {} },
            });
            const reason = goalState === 'paused' ? 'TARGET_PAUSED' : 'TARGET_BLOCKED';
            assert(
              dec.decision?.outcome === 'idle' && dec.decision?.reason_code === reason && dec.candidate?.state === 'closed',
              `M11 P2-01：${goalState} external_action 未明确 idle/closed：${JSON.stringify(dec.decision)}`,
            );
            assert(!dec.execution && !dec.execution?.action_request_id, `M11 P2-01：${goalState} external_action 不应建执行/提案`);
            await behaviorMod.scanBehaviorCandidatesForTenant(db, t, new Date(T_B.getTime() + 3600_000));
            const decideJobs = Number((await db.query(
              `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND payload->>'candidateId'=$2`,
              [t, cand.id],
            )).rows[0].n);
            const reqCount = Number((await db.query(
              `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND goal_id=$2 AND tool_name=$3`,
              [t, gP, toolPausedB],
            )).rows[0].n);
            assert(decideJobs === 0 && reqCount === 0, `M11 P2-01：${goalState} 候选 1h 后被重新入队或产生动作：${JSON.stringify({ decideJobs, reqCount })}`);
            const ev = (await db.query(
              `SELECT payload FROM events WHERE tenant_id=$1 AND event_type='behavior.decided' AND aggregate_id=$2`,
              [t, dec.decision.id],
            )).rows[0];
            assert(ev?.payload?.reasonCode === reason, `M11 P2-01：${goalState} 审计事件理由异常：${JSON.stringify(ev)}`);
          }
          // read 遇 paused 仍 defer；恢复 active 后到期重新决策成功。
          const gReadP = randomUUID();
          const urlReadP = 'https://example.com/m11-review-read-paused';
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','paused','M11 P2-01 只读暂停目标',$5,50)`,
            [gReadP, t, a1, u1, `请只读研究 ${urlReadP}`],
          );
          const hashReadP = rules.urlRefHash(urlReadP);
          const cReadP = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: gReadP, goalId: gReadP,
            triggerRef: { url_hash: hashReadP, goal_id: gReadP }, dedupeKey: 'review-p2-01-read-paused',
            expiresAt: new Date(T_B.getTime() + 3 * 3600_000), now: T_B,
          });
          const dReadP = await behaviorMod.decideBehaviorCandidate(t, cReadP.id, { now: T_B, triggerInput: { url: urlReadP } });
          assert(
            dReadP.decision?.outcome === 'defer' && dReadP.decision?.reason_code === 'TARGET_PAUSED' && dReadP.candidate?.state === 'deferred',
            `M11 P2-01：read paused 不应改为 idle：${JSON.stringify(dReadP.decision)}`,
          );
          await db.query(`UPDATE goals SET state='active', updated_at=now() WHERE id=$1 AND tenant_id=$2`, [gReadP, t]);
          const readPDue = new Date(Math.max(T_B.getTime(), new Date(dReadP.candidate.next_review_at).getTime()) + 1000);
          const dReadP2 = await behaviorMod.decideBehaviorCandidate(t, cReadP.id, { now: readPDue, triggerInput: { url: urlReadP } });
          assert(dReadP2.decision?.outcome === 'read' && dReadP2.candidate?.state === 'dispatched', `M11 P2-01：read paused→active 恢复失败：${JSON.stringify(dReadP2.decision)}`);
          await dropDecisionJobs(dReadP2.decision.id);
          engineMod.unregisterToolForTest(toolPausedB);

          // P2-02：执行前重算 URL 哈希，不一致时不得提案/执行/消耗，直接 skipped/INVALID_TARGET。
          const gMis = randomUUID();
          const urlMisA = 'https://example.com/m11-review-url-a';
          const urlMisB = 'https://example.com/m11-review-url-b';
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 P2-02 目标',$5,50)`,
            [gMis, t, a1, u1, `请只读研究 ${urlMisA}`],
          );
          const cMis = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: gMis, goalId: gMis,
            triggerRef: { url_hash: rules.urlRefHash(urlMisA), goal_id: gMis }, dedupeKey: 'review-p2-02-url-mismatch',
            expiresAt: new Date(T_B.getTime() + 2 * 3600_000), now: T_B,
          });
          const dMis = await behaviorMod.decideBehaviorCandidate(t, cMis.id, { now: T_B, triggerInput: { url: urlMisA } });
          assert(dMis.decision?.outcome === 'read', `M11 P2-02：URL 用例决策失败：${JSON.stringify(dMis.decision)}`);
          await dropDecisionJobs(dMis.decision.id);
          const callsBeforeMis = fetchCalls7;
          const runMis = await exploreMod.runScheduledReadonlyExploration(
            t, a1, u1, gMis, urlMisB, null, dMis.decision.id, new Date(T_B.getTime() + 60_000),
          );
          const misExec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dMis.decision.id])).rows[0];
          const misCand = (await candidatesFor(`AND id=$2`, [cMis.id]))[0];
          const misRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dMis.decision.id])).rows[0];
          const misReq = Number((await db.query(
            `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND goal_id=$2`,
            [t, gMis],
          )).rows[0].n);
          assert(runMis.skipped === true && runMis.reason === 'INVALID_TARGET', `M11 P2-02：URL 不一致未跳过：${JSON.stringify(runMis)}`);
          assert(fetchCalls7 === callsBeforeMis && misReq === 0, `M11 P2-02：URL 不一致仍调用工具或创建动作：${JSON.stringify({ calls: fetchCalls7 - callsBeforeMis, misReq })}`);
          assert(
            misExec?.state === 'skipped' && misExec?.reason_code === 'INVALID_TARGET' && misCand?.state === 'closed' && misRes?.state === 'released',
            `M11 P2-02：URL 不一致终态异常：${JSON.stringify({ exec: misExec?.state, reason: misExec?.reason_code, cand: misCand?.state, res: misRes?.state })}`,
          );
          const misAudit = Number((await db.query(
            `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='exploration.readonly_skipped' AND reason_code='INVALID_TARGET' AND target_id=$2`,
            [t, gMis],
          )).rows[0].n);
          assert(misAudit >= 1, 'M11 P2-02：URL 不一致缺少跳过审计');

          // P2-03：同用户不同 dedupeKey 的 contact intake 并发也必须串行合并。
          {
            const uConc = await newGateUser();
            const TConc = new Date(Date.now() + 24 * 3600_000);
            const cA = new PgClient({ connectionString: process.env.DATABASE_URL });
            const cB = new PgClient({ connectionString: process.env.DATABASE_URL });
            await cA.connect();
            await cB.connect();
            try {
              await cA.query('BEGIN');
              const r1 = await behaviorMod.intakeBehaviorCandidateInTx(cA, {
                tenantId: t, agentId: a1, userId: uConc, visibilityScope: 'private', purpose: 'contact',
                triggerKind: 'schedule', triggerType: 'proactive_schedule', dedupeKey: 'review-p2-03-a',
                triggerRef: { marker: 'first' }, nextReviewAt: new Date(TConc.getTime() + 5 * 60_000),
                expiresAt: new Date(TConc.getTime() + 3600_000), now: TConc,
              });
              let p2Done = false;
              await cB.query('BEGIN');
              const p2 = behaviorMod.intakeBehaviorCandidateInTx(cB, {
                tenantId: t, agentId: a1, userId: uConc, visibilityScope: 'private', purpose: 'contact',
                triggerKind: 'attention', triggerType: 'attention_high', dedupeKey: 'review-p2-03-b',
                triggerRef: { marker: 'second' }, nextReviewAt: new Date(TConc.getTime() + 30 * 60_000),
                expiresAt: new Date(TConc.getTime() + 2 * 3600_000), now: TConc,
              });
              p2.then(() => { p2Done = true; });
              await new Promise((r) => setTimeout(r, 300));
              assert(p2Done === false, 'M11 P2-03：不同 dedupeKey 的同用户 contact intake 未被串行化（第二个事务未等待用户锁）');
              await cA.query('COMMIT');
              const r2 = await p2;
              await cB.query('COMMIT');
              assert(
                r2.merged === true && r2.jobEnqueued === false && r2.candidate.id === r1.candidate.id &&
                  Number(r2.candidate.version) === Number(r1.candidate.version) &&
                  new Date(r2.candidate.expires_at).getTime() === new Date(r1.candidate.expires_at).getTime() &&
                  new Date(r2.candidate.next_review_at).getTime() === new Date(r1.candidate.next_review_at).getTime(),
                `M11 P2-03：并发 contact 合并结果/时间/版本异常：${JSON.stringify({ r1, r2 })}`,
              );
              const activeCount = Number((await db.query(
                `SELECT count(*)::int AS n FROM behavior_candidates WHERE tenant_id=$1 AND user_id=$2 AND purpose='contact' AND state IN ('pending','deferred','dispatched','awaiting_user')`,
                [t, uConc],
              )).rows[0].n);
              const jobCount = Number((await db.query(
                `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND aggregate_id=$2`,
                [t, r1.candidate.id],
              )).rows[0].n);
              assert(activeCount === 1 && jobCount === 1, `M11 P2-03：并发 contact 产生多条候选/多 job：${JSON.stringify({ activeCount, jobCount })}`);
            } finally {
              await cA.query('ROLLBACK').catch(() => undefined);
              await cB.query('ROLLBACK').catch(() => undefined);
              await cA.end().catch(() => undefined);
              await cB.end().catch(() => undefined);
            }
          }

          // P2-06：崩溃后重试遇到已存在 succeeded/failed/unknown action_request 必须收敛；只读幂等键日期用本地日。
          await setProactive({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'Asia/Shanghai' }, dailyLimit: 50, minIntervalMinutes: 0 });
          const T6 = new Date('2027-11-20T18:00:00.000Z'); // Asia/Shanghai 2027-11-21 02:00（非静默），UTC 日期仍为 11-20
          const g6 = randomUUID();
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 P2-06 崩溃目标',$5,50)`,
            [g6, t, a1, u1, '请只读研究多个 URL'],
          );
          const localDay6 = rules.localDateKeyFor(T6, 'Asia/Shanghai');
          for (const reqState of ['succeeded', 'unknown_external_outcome', 'failed']) {
            const url = `https://example.com/m11-review-crash-${reqState}`;
            const cand = await makeCandidate({
              purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
              subjectType: 'goal', subjectId: g6, goalId: g6,
              triggerRef: { url_hash: rules.urlRefHash(url), goal_id: g6 }, dedupeKey: `review-p2-06-${reqState}`,
              expiresAt: new Date(T6.getTime() + 2 * 3600_000), now: T6,
            });
            const dec = await behaviorMod.decideBehaviorCandidate(t, cand.id, { now: T6, triggerInput: { url } });
            assert(dec.decision?.outcome === 'read', `M11 P2-06：${reqState} 用例决策失败：${JSON.stringify(dec.decision)}`);
            await dropDecisionJobs(dec.decision.id);
            const idemKey = `explore:${g6}:${url}:${localDay6}`;
            const prop = await actionMod.proposeAction(
              t, a1, { userId: u1, actorType: 'agent_runtime' },
              { toolName: 'web.fetch_readonly', arguments: { url }, rationale: 'M11 P2-06 崩溃重试', goalId: g6, idempotencyKey: idemKey },
            );
            const reqId = prop.request.id;
            await db.query(`UPDATE action_requests SET state=$2, version=version+1, updated_at=$3 WHERE id=$1 AND tenant_id=$4`, [reqId, reqState, T6, t]);
            const callsBefore = fetchCalls7;
            const retry = await exploreMod.runScheduledReadonlyExploration(
              t, a1, u1, g6, url, null, dec.decision.id, new Date(T6.getTime() + 60_000),
            );
            const exec = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
            const candRow = (await candidatesFor(`AND id=$2`, [cand.id]))[0];
            const resRow = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dec.decision.id])).rows[0];
            const reqRows = Number((await db.query(
              `SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND idempotency_key=$2`,
              [t, idemKey],
            )).rows[0].n);
            assert(retry.executed !== true && fetchCalls7 === callsBefore && reqRows === 1, `M11 P2-06：${reqState} 重试重复执行或新建动作：${JSON.stringify({ retry, calls: fetchCalls7 - callsBefore, reqRows })}`);
            const expectState = reqState === 'succeeded' ? 'succeeded' : reqState === 'unknown_external_outcome' ? 'unknown_external_outcome' : 'failed';
            const expectReason = reqState === 'succeeded' ? 'READ_EXECUTED' : reqState === 'unknown_external_outcome' ? 'UNKNOWN_EXTERNAL_OUTCOME' : 'EXECUTION_FAILED';
            assert(
              exec?.state === expectState && exec?.reason_code === expectReason && exec?.action_request_id === reqId &&
                candRow?.state === 'closed' && resRow?.state === 'consumed',
              `M11 P2-06：${reqState} 重试未按成功/失败终态收敛：${JSON.stringify({ exec, cand: candRow?.state, res: resRow?.state })}`,
            );
            if (reqState === 'succeeded') {
              const keyRow = (await db.query(`SELECT idempotency_key FROM action_requests WHERE tenant_id=$1 AND id=$2`, [t, reqId])).rows[0];
              assert(String(keyRow?.idempotency_key ?? '').endsWith(':2027-11-21'), `M11 P2-08：只读幂等键未使用本地日：${keyRow?.idempotency_key}`);
            }
          }
          // P2-06：同一 action_request 关联两个 execution 时，优先命中非终态并隔离已终态记录。
          const gIso = randomUUID();
          const urlIso = 'https://example.com/m11-review-p2-06-isolation';
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 P2-06 隔离目标',$5,50)`,
            [gIso, t, a1, u1, '请只读研究隔离 URL'],
          );
          const propIso = await actionMod.proposeAction(
            t, a1, { userId: u1, actorType: 'agent_runtime' },
            { toolName: 'web.fetch_readonly', arguments: { url: urlIso }, rationale: 'M11 P2-06 多执行隔离', goalId: gIso, idempotencyKey: `review-p2-06-iso:${gIso}` },
          );
          const reqIso = propIso.request.id;
          const cTarget = randomUUID(); const dTarget = randomUUID(); const eTarget = randomUUID();
          const cOther = randomUUID(); const dOther = randomUUID(); const eOther = randomUUID();
          const expIso = new Date(T6.getTime() + 3 * 3600_000);
          await db.query(
            `INSERT INTO behavior_candidates(id,tenant_id,agent_id,user_id,visibility_scope,purpose,trigger_kind,trigger_type,
               trigger_ref,goal_id,dedupe_key,state,reason_code,expires_at,version,created_at,updated_at)
             VALUES ($1,$2,$3,$4,'private','read','schedule','exploration_schedule',$5::jsonb,$6,$7,'dispatched','READ_EXECUTED',$8,2,$9,$9),
                    ($10,$2,$3,$4,'private','read','schedule','exploration_schedule','{}'::jsonb,$6,$11,'closed','ORIGINAL_CLOSED',$8,5,$12,$12)`,
            [cTarget, t, a1, u1, JSON.stringify({ url_hash: rules.urlRefHash(urlIso), goal_id: gIso }), gIso, 'review-p2-06-iso-target', expIso, new Date(T6.getTime() - 10 * 60_000), cOther, 'review-p2-06-iso-other', new Date(T6.getTime() - 60_000)],
          );
          await db.query(
            `INSERT INTO behavior_decisions(id,tenant_id,candidate_id,decision_key,candidate_version,outcome,reason_code,policy_version,decided_at)
             VALUES ($1,$2,$3,'iso-target-v2',2,'read','READ_EXECUTED','m11-test',$4),
                    ($5,$2,$6,'iso-other-v5',5,'idle','ORIGINAL_CLOSED','m11-test',$4)`,
            [dTarget, t, cTarget, T6, dOther, cOther],
          );
          await db.query(
            `INSERT INTO behavior_executions(id,tenant_id,candidate_id,decision_id,executor,state,reason_code,action_request_id,created_at,updated_at)
             VALUES ($1,$2,$3,$4,'readonly_exploration','queued','READ_QUEUED',$5,$6,$6),
                    ($7,$2,$8,$9,'readonly_exploration','skipped','CANDIDATE_EXPIRED',$5,$10,$10)`,
            [eTarget, t, cTarget, dTarget, reqIso, new Date(T6.getTime() - 10 * 60_000), eOther, cOther, dOther, new Date(T6.getTime() - 60_000)],
          );
          await db.query(
            `INSERT INTO behavior_reservations(id,tenant_id,candidate_id,decision_id,bucket,units,state,expires_at,created_at,updated_at)
             VALUES ($1,$2,$3,$4,'review-p2-06-iso-bucket',1,'reserved',$5,$6,$6)`,
            [randomUUID(), t, cTarget, dTarget, expIso, T6],
          );
          await withTransaction((client) => behaviorMod.applyBehaviorActionEvent(client, {
            tenant_id: t, event_type: 'action.succeeded', aggregate_id: reqIso, agent_id: a1, payload: {},
          }, { now: new Date(T6.getTime() + 60_000) }));
          const tExecIso = (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE id=$1`, [eTarget])).rows[0];
          const tCandIso = (await candidatesFor(`AND id=$2`, [cTarget]))[0];
          const tResIso = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, dTarget])).rows[0];
          const oExecIso = (await db.query(`SELECT state, reason_code FROM behavior_executions WHERE id=$1`, [eOther])).rows[0];
          const oCandIso = (await candidatesFor(`AND id=$2`, [cOther]))[0];
          assert(
            tExecIso?.state === 'succeeded' && tExecIso?.reason_code === 'READ_EXECUTED' && tCandIso?.state === 'closed' && tResIso?.state === 'consumed',
            `M11 P2-06：多 execution 隔离未命中非终态目标：${JSON.stringify({ exec: tExecIso, cand: tCandIso?.state, res: tResIso?.state })}`,
          );
          assert(
            oExecIso?.state === 'skipped' && oExecIso?.reason_code === 'CANDIDATE_EXPIRED' && oCandIso?.state === 'closed' &&
              oCandIso?.reason_code === 'ORIGINAL_CLOSED' && Number(oCandIso?.version) === 5,
            `M11 P2-06：多 execution 隔离误改非目标记录：${JSON.stringify({ exec: oExecIso, cand: oCandIso })}`,
          );

          // P2-07：只读超时回 authorized 为非终态，发 action.reauthorized；behavior 不关闭，重试成功可收敛。
          const g7 = randomUUID();
          const url7 = 'https://example.com/m11-review-p2-07-reauthorize';
          const T7 = new Date('2027-11-21T04:00:00.000Z');
          await db.query(
            `INSERT INTO goals(id,tenant_id,agent_id,user_id,origin,state,title,description,priority)
             VALUES ($1,$2,$3,$4,'user_request','active','M11 P2-07 超时对账目标',$5,50)`,
            [g7, t, a1, u1, `请只读研究 ${url7}`],
          );
          const c7 = await makeCandidate({
            purpose: 'read', triggerKind: 'schedule', triggerType: 'exploration_schedule',
            subjectType: 'goal', subjectId: g7, goalId: g7,
            triggerRef: { url_hash: rules.urlRefHash(url7), goal_id: g7 }, dedupeKey: 'review-p2-07-read',
            expiresAt: new Date(T7.getTime() + 2 * 3600_000), now: T7,
          });
          const d7 = await behaviorMod.decideBehaviorCandidate(t, c7.id, { now: T7, triggerInput: { url: url7 } });
          assert(d7.decision?.outcome === 'read', `M11 P2-07：只读决策失败：${JSON.stringify(d7.decision)}`);
          await dropDecisionJobs(d7.decision.id);
          const prop7 = await actionMod.proposeAction(
            t, a1, { userId: u1, actorType: 'agent_runtime' },
            { toolName: 'web.fetch_readonly', arguments: { url: url7 }, rationale: 'M11 P2-07 只读超时', goalId: g7, idempotencyKey: `review-p2-07:${g7}` },
          );
          const req7 = prop7.request.id;
          await behaviorMod.persistBehaviorExecutionActionRequest(t, d7.decision.id, req7, T7);
          await db.query(
            `UPDATE action_requests SET state='executing', version=version+1,
               executing_started_at=now() - interval '2 hours', executing_by=$3, updated_at=now()
             WHERE id=$1 AND tenant_id=$2`,
            [req7, t, a1],
          );
          await db.query(`UPDATE behavior_executions SET state='running', reason_code='READ_RUNNING', updated_at=$3 WHERE tenant_id=$1 AND decision_id=$2`, [t, d7.decision.id, T7]);
          await actionMod.reconcileStaleExecutingActions(t, 30);
          const req7After = (await db.query(`SELECT state FROM action_requests WHERE id=$1 AND tenant_id=$2`, [req7, t])).rows[0];
          const ev7 = await db.query(
            `SELECT event_type, payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type IN ('action.failed','action.reauthorized')`,
            [t, req7],
          );
          const e7 = (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, d7.decision.id])).rows[0];
          const c7Row = (await candidatesFor(`AND id=$2`, [c7.id]))[0];
          const r7Row = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, d7.decision.id])).rows[0];
          assert(req7After?.state === 'authorized', `M11 P2-07：只读超时未回 authorized：${JSON.stringify(req7After)}`);
          assert(
            ev7.rows.some((r) => r.event_type === 'action.reauthorized') && !ev7.rows.some((r) => r.event_type === 'action.failed'),
            `M11 P2-07：只读超时事件契约错误：${JSON.stringify(ev7.rows)}`,
          );
          assert(e7?.state === 'running' && c7Row?.state === 'dispatched' && r7Row?.state === 'reserved', `M11 P2-07：只读超时提前关闭 behavior/消耗预留：${JSON.stringify({ exec: e7?.state, cand: c7Row?.state, res: r7Row?.state })}`);
          const calls7BeforeRetry = fetchCalls7;
          const execRetry7 = await actionMod.executeAction(
            t, a1, { userId: u1, correlationId: randomUUID(), idempotencyKey: `explore-exec:${req7}` }, req7,
          );
          assert(execRetry7?.result?.status === 'succeeded' && fetchCalls7 === calls7BeforeRetry + 1, `M11 P2-07：只读超时后安全重试未成功：${JSON.stringify(execRetry7?.result)}`);
          const e7Final = await poll(
            async () => (await db.query(`SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, d7.decision.id])).rows[0] ?? null,
            (r) => r && r.state === 'succeeded' && r.reason_code === 'READ_EXECUTED',
            'M11 P2-07 重试后 behavior 收敛',
            20_000,
          );
          const c7Final = (await candidatesFor(`AND id=$2`, [c7.id]))[0];
          const r7Final = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, d7.decision.id])).rows[0];
          assert(e7Final?.state === 'succeeded' && c7Final?.state === 'closed' && r7Final?.state === 'consumed', `M11 P2-07：重试成功未收敛 behavior：${JSON.stringify({ exec: e7Final?.state, cand: c7Final?.state, res: r7Final?.state })}`);
          assert(Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='action.failed'`, [t, req7])).rows[0].n) === 0, 'M11 P2-07：只读重试链路仍残留 action.failed');

          // P2-08：到期 decide 分支按 candidate 释放既有 reserved 预留（旧代码用新 decisionId 释放不到）。
          const T8 = new Date('2027-11-25T04:00:00.000Z');
          const c8 = randomUUID(); const d8Old = randomUUID(); const r8 = randomUUID();
          await db.query(
            `INSERT INTO behavior_candidates(id,tenant_id,agent_id,user_id,visibility_scope,purpose,trigger_kind,trigger_type,
               dedupe_key,state,reason_code,next_review_at,expires_at,version,created_at,updated_at)
             VALUES ($1,$2,$3,$4,'private','contact','manual','m11_review_expired_release',
               'review-p2-08-expired-release','deferred','MIN_INTERVAL',$5,$6,2,$7,$7)`,
            [c8, t, a1, u1, new Date(T8.getTime() + 60_000), new Date(T8.getTime() + 2 * 60_000), T8],
          );
          await db.query(
            `INSERT INTO behavior_decisions(id,tenant_id,candidate_id,decision_key,candidate_version,outcome,reason_code,policy_version,decided_at)
             VALUES ($1,$2,$3,'p2-08-old-v1',1,'defer','MIN_INTERVAL','m11-test',$4)`,
            [d8Old, t, c8, T8],
          );
          await db.query(
            `INSERT INTO behavior_reservations(id,tenant_id,candidate_id,decision_id,bucket,units,state,expires_at,created_at,updated_at)
             VALUES ($1,$2,$3,$4,'review-p2-08-bucket',1,'reserved',$5,$6,$6)`,
            [r8, t, c8, d8Old, new Date(T8.getTime() + 2 * 60_000), T8],
          );
          const d8 = await behaviorMod.decideBehaviorCandidate(t, c8, { now: new Date(T8.getTime() + 5 * 60_000) });
          const r8After = (await db.query(`SELECT state FROM behavior_reservations WHERE id=$1`, [r8])).rows[0];
          assert(
            d8.decision?.outcome === 'idle' && d8.decision?.reason_code === 'CANDIDATE_EXPIRED' &&
              d8.candidate?.state === 'expired' && r8After?.state === 'released',
            `M11 P2-08：到期 decide 未释放既有预留：${JSON.stringify({ dec: d8.decision, cand: d8.candidate?.state, res: r8After?.state })}`,
          );
        } finally {
          engineMod.unregisterToolForTest(toolPausedB);
          if (originalFetch7) engineMod.registerToolForTest(originalFetch7);
        }
      }

    } finally {
      await schedulerGuard.query(`SELECT pg_advisory_unlock(hashtext('companion-scheduler'))`).catch(() => undefined);
      await schedulerGuard.end().catch(() => undefined);
      await poolMod.closePool().catch(() => undefined);
      await db.end();
    }
  }

  // ---------- 5.16) M12 从疑问到可引用知识（隔离伙伴，真实 PostgreSQL + Worker） ----------
  {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const mod = (p) => import(pathToFileURL(join(root, p)).href);
    const researchMod = await mod('apps/server/dist/knowledge/research-service.js');
    const knowledgeMod = await mod('apps/server/dist/knowledge/knowledge-service.js');
    const deletionMod = await mod('apps/server/dist/privacy/deletion-service.js');
    const poolMod = await mod('apps/server/dist/db/pool.js');
    const t = me.data.tenantId;
    const u = me.data.user.id;
    const mk = (rel) => join(root, rel);
    void mk;

    const newAgentRes = await apiCall('POST', '/agents', { name: `M12 研究伙伴 ${Date.now().toString().slice(-5)}` });
    assert(newAgentRes.ok && newAgentRes.data?.id, `M12：创建隔离伙伴失败：${newAgentRes.status} ${JSON.stringify(newAgentRes.data)}`);
    const aid = newAgentRes.data.id;
    const AH = { 'X-Agent-Id': aid };

    const seedSource = async (key, opts = {}) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type,
           canonical_url, title, summary, permitted_excerpt, visibility_scope, source_status, deleted_at)
         VALUES ($1,$2,$3,$4,'user',COALESCE($5,'web'),$6,$7,$8,$9,'agent',COALESCE($10,'available'),NULL)`,
        [
          id, t, aid, u, opts.sourceType ?? 'web', opts.url === undefined ? `https://example.com/${key}` : opts.url,
          `M12 来源 ${key}`, `M12 摘要 ${key}`, `M12 摘录 ${key}`, opts.status ?? 'available',
        ],
      );
      return id;
    };
    const seedKnowledge = async (key, opts = {}) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, version, knowledge_type,
           statement, summary, epistemic_status, evidence_refs, relation_refs, visibility_scope, dedupe_key)
         VALUES ($1,$2,$3,$4,$4,1,'fact',$5,$6,$7,'[]'::jsonb,'[]'::jsonb,'agent',$8)`,
        [id, t, aid, u, opts.statement ?? `m12 知识 ${key}`, `M12 摘要 ${key}`, opts.status ?? 'supported', `m12-${key}-${id}`],
      );
      return id;
    };
    const seedEvidence = async (kid, sid, opts = {}) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role,
           excerpt_ref, excerpt_hash, locator, independence_group)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id, t, kid, sid, opts.role ?? 'supports', `m12:${id}`, `m12hash-${id}`, opts.locator ?? `loc-${id.slice(0, 8)}`,
          opts.group ?? `grp-${id.slice(0, 8)}`,
        ],
      );
      return id;
    };
    const waitQuestion = async (qid, pred, label, timeoutMs = 35_000) =>
      poll(
        async () => {
          const r = await apiCall('GET', `/research/questions/${qid}`, undefined, AH);
          return r.ok ? r.data : null;
        },
        (q) => q && pred(q),
        label,
        timeoutMs,
      );
    const createQ = async (body, extra = {}) => {
      const r = await apiCall('POST', '/research/questions', body, { ...AH, ...extra });
      assert(r.status === 201 || r.status === 200, `M12：创建研究问题失败：${r.status} ${JSON.stringify(r.data)}`);
      return r;
    };

    try {
      // 迁移台账/幂等重跑
      const led = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0035%'`);
      assert(led.rows.length === 1, `M12：schema_migrations 未记录 0035：${JSON.stringify(led.rows)}`);
      const migRerun = spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], {
        cwd: root, env: sharedEnv, encoding: 'utf8',
      });
      assert(migRerun.status === 0, `M12：0035 重跑迁移失败：${migRerun.stderr || migRerun.stdout}`);
      const reg = await db.query(
        `SELECT tablename FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('research_questions','research_question_evidence','research_steps','message_citations')
         ORDER BY tablename`,
      );
      assert(
        reg.rows.map((r) => r.tablename).join(',') === 'message_citations,research_question_evidence,research_questions,research_steps',
        `M12：0035 四表缺失：${JSON.stringify(reg.rows)}`,
      );

      // 1) 充分证据 → answered；唯一组计数、证据充分时调用模型一次
      const sA1 = await seedSource('alpha1');
      const sA2 = await seedSource('alpha2');
      const kA1 = await seedKnowledge('alpha1', { status: 'supported', statement: 'm12alpha 核心结论：来源一支持该陈述。' });
      const kA2 = await seedKnowledge('alpha2', { status: 'supported', statement: 'm12alpha 核心结论：来源二提供独立支持。' });
      const eA1 = await seedEvidence(kA1, sA1, { group: 'm12-alpha-g1' });
      const eA1dup = await seedEvidence(kA1, sA2, { group: 'm12-alpha-g1', locator: 'dup-group' });
      const eA2 = await seedEvidence(kA2, sA2, { group: 'm12-alpha-g2' });

      const alphaQ = await createQ({
        question: '  M12Alpha   核心结论是什么？ ',
        stopCondition: '找到至少一个独立支持组并给出结论',
      });
      assert(alphaQ.data.duplicate === false && alphaQ.data.jobEnqueued === true, `M12：首次创建应入队：${JSON.stringify(alphaQ.data)}`);
      const alphaId = alphaQ.data.question.id;
      // 规范化后同一活跃问题重复创建：duplicate=true 且不重复入队（用独立问题降低与 worker 的竞争）。
      const dupQ1 = await createQ({ question: 'm12dup 活跃重复问题？', stopCondition: '无证据即结束', maxModelCalls: 0, maxRounds: 1 });
      const dupQ2 = await apiCall('POST', '/research/questions', { question: '  M12DUP   活跃重复问题？ ', stopCondition: '无证据即结束' }, AH);
      assert(
        dupQ2.status === 200 && dupQ2.data.duplicate === true && dupQ2.data.jobEnqueued === false &&
          dupQ2.data.question.id === dupQ1.data.question.id,
        `M12：活跃重复问题应 duplicate=true 不重复入队：${JSON.stringify({ s: dupQ2.status, d: dupQ2.data })}`,
      );
      const dupJobs = await db.query(
        `SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='research.run' AND aggregate_id=$2`,
        [t, dupQ1.data.question.id],
      );
      assert(Number(dupJobs.rows[0].n) === 1, `M12：活跃重复问题重复入队 Job：${dupJobs.rows[0].n}`);

      const alphaDone = await waitQuestion(alphaId, (q) => ['answered', 'insufficient', 'conflicted', 'stale', 'expired'].includes(q.state), 'M12 alpha 研究完成');
      assert(
        alphaDone.state === 'answered' && alphaDone.roundsUsed === 1 && alphaDone.modelCallsUsed === 1 &&
          typeof alphaDone.conclusion === 'string' && alphaDone.conclusion.length > 0 &&
          alphaDone.reasonCode === 'answered_from_supported_evidence',
        `M12：充分证据研究应为 answered：${JSON.stringify({ state: alphaDone.state, reason: alphaDone.reasonCode, calls: alphaDone.modelCallsUsed, c: alphaDone.conclusion })}`,
      );
      assert(
        alphaDone.citations.length === 2 && alphaDone.citations.every((c) => c.role === 'support') &&
          alphaDone.steps.length === 4 && alphaDone.steps.some((s) => s.stepKind === 'generate_answer' && s.outcome === 'sufficient') &&
          alphaDone.steps.some((s) => s.stepKind === 'evaluate_evidence' && s.independentSupportCount === 2),
        `M12：alpha 引用/步骤/独立组异常：${JSON.stringify({ c: alphaDone.citations, s: alphaDone.steps })}`,
      );
      assert(
        !/https?:\/\/|www\./i.test(alphaDone.conclusion),
        `M12：结论不得包含模型/URL 伪造：${alphaDone.conclusion}`,
      );
      assert(alphaDone.budget && alphaDone.budget.maxRounds === 3 && alphaDone.budget.maxModelCalls === 1, 'M12：详情缺少 budget 摘要');

      // 2) 冲突：证据双方保留，不调用模型
      const sC1 = await seedSource('conflict1');
      const sC2 = await seedSource('conflict2');
      const kC = await seedKnowledge('conflict', { status: 'conflicted', statement: 'm12conflict 的陈述存在支持与反驳双方。' });
      await seedEvidence(kC, sC1, { role: 'supports', group: 'm12-cf-g1' });
      await seedEvidence(kC, sC2, { role: 'refutes', group: 'm12-cf-g2' });
      const cfCreate = await createQ({ question: 'm12conflict 的冲突证据是什么？', stopCondition: '识别冲突并保留双方证据' });
      const cfDone = await waitQuestion(cfCreate.data.question.id, (q) => q.state !== 'open' && q.state !== 'researching', 'M12 conflict 研究完成');
      assert(
        cfDone.state === 'conflicted' && cfDone.reasonCode === 'evidence_conflict' && cfDone.modelCallsUsed === 0 &&
          cfDone.citations.some((c) => c.role === 'support') && cfDone.citations.some((c) => c.role === 'refute') &&
          cfDone.conflicts.supports.length > 0 && cfDone.conflicts.refutes.length > 0 &&
          cfDone.steps.some((s) => s.stepKind === 'generate_answer' && s.outcome === 'skipped' && s.reasonCode === 'evidence_conflict'),
        `M12：冲突研究应保留双方且不调模型：${JSON.stringify({ st: cfDone.state, r: cfDone.reasonCode, calls: cfDone.modelCallsUsed, c: cfDone.citations })}`,
      );

      // 3) 不足：仅候选线索不调用模型、不生成引用
      const sCand = await seedSource('candidate');
      const kCand = await seedKnowledge('candidate', { status: 'candidate', statement: 'm12candidate 只有候选知识线索。' });
      await seedEvidence(kCand, sCand, { group: 'm12-cand-g1' });
      const candCreate = await createQ({ question: 'm12candidate 有什么可引用证据？', stopCondition: '没有可引用证据则结束' });
      const candDone = await waitQuestion(candCreate.data.question.id, (q) => q.state !== 'open' && q.state !== 'researching', 'M12 candidate 研究完成');
      assert(
        candDone.state === 'insufficient' && candDone.reasonCode === 'candidate_only' && candDone.modelCallsUsed === 0 &&
          candDone.citations.length === 0 && typeof candDone.missingEvidence === 'string' && candDone.missingEvidence.includes('候选'),
        `M12：仅候选应为 insufficient/candidate_only 且不调模型：${JSON.stringify({ st: candDone.state, r: candDone.reasonCode, calls: candDone.modelCallsUsed, c: candDone.citations })}`,
      );
      const noneCreate = await createQ({ question: 'm12none 完全没有匹配资料的问题', stopCondition: '无证据则结束' });
      const noneDone = await waitQuestion(noneCreate.data.question.id, (q) => q.state !== 'open' && q.state !== 'researching', 'M12 no_evidence 研究完成');
      assert(
        noneDone.state === 'insufficient' && noneDone.reasonCode === 'no_evidence' && noneDone.modelCallsUsed === 0 && noneDone.citations.length === 0,
        `M12：无证据应为 insufficient/no_evidence：${JSON.stringify({ st: noneDone.state, r: noneDone.reasonCode })}`,
      );

      // 4) 聊天引用闭环：SSE done / 消息 DTO 显式 citations；空引用也显式 []
      const chatRes = await fetch(`${BASE}/api/agents/${aid}/conversation/messages`, {
        method: 'POST',
        headers: headers(AH),
        body: JSON.stringify({ content: 'm12alpha 核心结论是什么？', clientMessageId: `m12-chat-${Date.now()}` }),
      });
      assert(chatRes.ok, `M12：聊天发送失败 ${chatRes.status}`);
      const chatStream = await chatRes.text();
      const m12Done = [...chatStream.matchAll(/event: done\ndata: (.+)/g)].map((m) => JSON.parse(m[1])).pop();
      assert(
        m12Done && Array.isArray(m12Done.citations) && m12Done.citations.length >= 1 &&
          m12Done.citations.some((c) => c.knowledgeId === kA1 || c.knowledgeId === kA2) &&
          m12Done.citations.every((c) => !('excerpt' in c) && (c.sourceUrl === null || /^https?:\/\//i.test(c.sourceUrl))),
        `M12：SSE done 应显式返回引用：${JSON.stringify(m12Done)}`,
      );
      const chatMsgId = m12Done.assistantMessageId;
      const convMsgRes = await apiCall('GET', `/agents/${aid}/conversation/messages?limit=50`, undefined, AH);
      assert(convMsgRes.ok, 'M12：读取会话消息失败');
      const chatAssistant = convMsgRes.data.items.find((m) => m.id === chatMsgId);
      const chatUser = convMsgRes.data.items.find((m) => m.role === 'user' && m.content.includes('m12alpha'));
      assert(
        chatAssistant && Array.isArray(chatAssistant.citations) && chatAssistant.citations.length >= 1 &&
          chatUser && Array.isArray(chatUser.citations) && chatUser.citations.length === 0,
        `M12：消息列表 DTO 应显式 citations（助手非空、用户为空）：${JSON.stringify({ a: chatAssistant, u: chatUser })}`,
      );
      // 5) 知识归档/撤回 → 研究问题 stale、结论与引用清理；消息引用失效并记 meta
      const actionRes = await apiCall(
        'POST', `/knowledge/${kA1}/actions`, { action: 'archive', expectedVersion: 1, reason: 'M12 失效传播测试' }, AH,
      );
      assert(actionRes.ok, `M12：归档知识失败：${actionRes.status} ${JSON.stringify(actionRes.data)}`);
      const alphaStale = await apiCall('GET', `/research/questions/${alphaId}`, undefined, AH);
      assert(
        alphaStale.ok && alphaStale.data.state === 'stale' && alphaStale.data.conclusion === null &&
          alphaStale.data.citations.length === 0 && alphaStale.data.reasonCode === 'evidence_invalidated',
        `M12：知识归档后研究问题应变 stale 且清空结论/引用：${JSON.stringify(alphaStale.data)}`,
      );
      const staleQe = await db.query(`SELECT count(*)::int AS n FROM research_question_evidence WHERE question_id=$1`, [alphaId]);
      assert(Number(staleQe.rows[0].n) === 0, 'M12：stale 研究问题仍残留旧问题证据');
      const msgAfterInvalid = await apiCall('GET', `/agents/${aid}/conversation/messages?limit=50`, undefined, AH);
      const invalidAssistant = msgAfterInvalid.data.items.find((m) => m.id === chatMsgId);
      assert(
        invalidAssistant && invalidAssistant.citationInvalidated === true &&
          Array.isArray(invalidAssistant.citations) && invalidAssistant.citations.length === 0 &&
          invalidAssistant.meta?.citationInvalidatedAt,
        `M12：引用失效后消息应过滤旧引用并标记：${JSON.stringify(invalidAssistant)}`,
      );
      const oldCitationRows = await db.query(`SELECT count(*)::int AS n FROM message_citations WHERE message_id=$1`, [chatMsgId]);
      assert(Number(oldCitationRows.rows[0].n) === 0, 'M12：消息失效后仍残留 message_citations 行');

      // 6) 证据变化（validateKnowledgeForJob）→ stale；来源删除（隐私删除）→ stale + source_deleted
      const sE1 = await seedSource('evolve1');
      const sE2 = await seedSource('evolve2');
      const kE = await seedKnowledge('evolve', { status: 'supported', statement: 'm12evolve 的有效证据集将会变化。' });
      await seedEvidence(kE, sE1, { group: 'm12-ev-g1' });
      const evCreate = await createQ({ question: 'm12evolve 的有效证据是什么？', stopCondition: '得到支持结论' });
      const evDone = await waitQuestion(evCreate.data.question.id, (q) => q.state === 'answered', 'M12 evolve 研究完成');
      assert(evDone.state === 'answered' && evDone.citations.length >= 1, 'M12：evolve 应先 answered');
      await seedEvidence(kE, sE2, { role: 'refutes', group: 'm12-ev-g2' });
      await knowledgeMod.validateKnowledgeForJob(t, { itemIds: [kE], agentId: aid, actorUserId: u });
      const evStale = await apiCall('GET', `/research/questions/${evCreate.data.question.id}`, undefined, AH);
      assert(
        evStale.ok && evStale.data.state === 'stale' && evStale.data.conclusion === null && evStale.data.citations.length === 0,
        `M12：证据变化后历史研究应 stale：${JSON.stringify(evStale.data)}`,
      );

      // 来源删除：冲突问题（引用 sC1/sC2）→ stale，来源/证据清理，研究证据清空
      const delSrc = await apiCall('POST', '/privacy/deletions', { types: ['external_source'], ids: [sC1] });
      assert(delSrc.status === 202 && delSrc.data.id, `M12：来源删除请求失败：${delSrc.status} ${JSON.stringify(delSrc.data)}`);
      const delSrcDone = await poll(
        () => apiCall('GET', '/privacy/deletions'),
        (r) => r.ok && r.data.items.some((d) => d.id === delSrc.data.id && d.status === 'completed'),
        'M12 来源删除传播完成',
        40_000,
      );
      const srcReceipt = delSrcDone.data.items.find((d) => d.id === delSrc.data.id)?.receipt;
      assert(
        srcReceipt && Number(srcReceipt.counts?.researchQuestionsStaled ?? 0) >= 1,
        `M12：来源删除回执应记录被置 stale 的研究问题：${JSON.stringify(srcReceipt?.counts)}`,
      );
      const cfStale = await apiCall('GET', `/research/questions/${cfCreate.data.question.id}`, undefined, AH);
      assert(
        cfStale.ok && cfStale.data.state === 'stale' && cfStale.data.reasonCode === 'source_deleted' &&
          cfStale.data.citations.length === 0 && cfStale.data.conclusion === null,
        `M12：来源删除后研究问题应 stale/source_deleted：${JSON.stringify(cfStale.data)}`,
      );
      const srcRow = await db.query(`SELECT source_status, deleted_at FROM external_sources WHERE id=$1`, [sC1]);
      assert(srcRow.rows[0]?.source_status === 'deleted' && srcRow.rows[0]?.deleted_at, 'M12：来源未清理');

      // 7) 预算/期限/重跑/取消/重复 job
      const sB = await seedSource('budget');
      const kB = await seedKnowledge('budget', { status: 'supported', statement: 'm12budget 预算受控结论。' });
      await seedEvidence(kB, sB, { group: 'm12-budget-g1' });
      const bCreate = await createQ({
        question: 'm12budget 的预算结论是什么？', stopCondition: '一次模型调用内完成', maxRounds: 1, maxModelCalls: 1,
      });
      const bDone = await waitQuestion(bCreate.data.question.id, (q) => q.state === 'answered', 'M12 budget answered');
      assert(bDone.roundsUsed === 1 && bDone.modelCallsUsed === 1, 'M12：预算用例首轮未正常完成');
      const bRun = await apiCall('POST', `/research/questions/${bCreate.data.question.id}/run`, {}, AH);
      assert(
        bRun.status === 409 && bRun.data?.error?.code === 'RESEARCH_BUDGET_EXHAUSTED',
        `M12：轮次耗尽重跑应 409 RESEARCH_BUDGET_EXHAUSTED：${bRun.status} ${JSON.stringify(bRun.data)}`,
      );
      const bExpired = await apiCall('GET', `/research/questions/${bCreate.data.question.id}`, undefined, AH);
      assert(
        bExpired.ok && bExpired.data.state === 'expired' && bExpired.data.reasonCode === 'round_budget_exhausted',
        `M12：轮次耗尽后应转 expired：${JSON.stringify(bExpired.data)}`,
      );

      const costCreate = await createQ({
        question: 'm12budget 的零模型预算是什么？', stopCondition: '不允许模型调用', maxRounds: 2, maxModelCalls: 0,
      });
      const costDone = await waitQuestion(costCreate.data.question.id, (q) => q.state !== 'open' && q.state !== 'researching', 'M12 model budget 0');
      assert(
        costDone.state === 'insufficient' && costDone.reasonCode === 'model_budget_exhausted' &&
          costDone.modelCallsUsed === 0 && costDone.citations.length === 0,
        `M12：maxModelCalls=0 应 insufficient/model_budget_exhausted 且不调用模型：${JSON.stringify({ st: costDone.state, r: costDone.reasonCode, calls: costDone.modelCallsUsed })}`,
      );

      // 期限过期：直接插入 open 问题，runResearchJob 领取即 expired
      const expiredId = randomUUID();
      await db.query(
        `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition,
           state, max_rounds, rounds_used, max_model_calls, model_calls_used, deadline_at)
         VALUES ($1,$2,$3,$4,'m12deadline 过期问题',$5,'截止即过期','open',3,0,1,0, now() - interval '1 hour')`,
        [expiredId, t, aid, u, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
      );
      await researchMod.runResearchJob(t, { questionId: expiredId }, { now: new Date() });
      const expiredRow = await db.query(`SELECT state, reason_code FROM research_questions WHERE id=$1`, [expiredId]);
      assert(expiredRow.rows[0]?.state === 'expired' && expiredRow.rows[0]?.reason_code === 'deadline_exceeded', `M12：过期问题未转 expired/deadline_exceeded：${JSON.stringify(expiredRow.rows[0])}`);

      // 期限过期回归（M15.1 第三轮复核）：问题已处于 researching，但本轮预算检查发现 deadline 已过。
      // run 事务必须回滚，同时回滚外必须单独提交 expired，不能让问题永久卡在 researching。
      const sStuck = await seedSource('stuck');
      const kStuck = await seedKnowledge('stuck', { status: 'supported', statement: 'm12stuck 超时回滚结论。' });
      const eStuck = await seedEvidence(kStuck, sStuck, { group: 'm12-stuck-g1' });
      const stuckId = randomUUID();
      await db.query(
        `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition,
           state, max_rounds, rounds_used, max_model_calls, model_calls_used, deadline_at, version)
         VALUES ($1,$2,$3,$4,'m12stuck 研究问题的结论是什么？',$5,'超时回滚后转 expired','researching',3,1,1,0, now() - interval '1 hour',2)`,
        [stuckId, t, aid, u, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
      );
      await db.query(
        `INSERT INTO research_question_evidence(id, tenant_id, question_id, knowledge_item_id,
           knowledge_evidence_id, external_source_id, role, knowledge_status, citation_index, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'support','supported',1,now())`,
        [randomUUID(), t, stuckId, kStuck, eStuck, sStuck],
      );
      const stuckRes = await researchMod.runResearchJob(t, { questionId: stuckId }, { now: new Date() });
      const stuckRow = await db.query(
        `SELECT state, reason_code, version, next_review_at FROM research_questions WHERE id=$1`,
        [stuckId],
      );
      const stuckEvidence = await db.query(
        `SELECT count(*)::int AS cnt FROM research_question_evidence WHERE tenant_id=$1 AND question_id=$2`,
        [t, stuckId],
      );
      assert(
        stuckRes.skipped === true && stuckRes.reason === 'deadline_exceeded',
        `M12：researching 超时回滚应返回 skipped/deadline_exceeded：${JSON.stringify(stuckRes)}`,
      );
      assert(
        stuckRow.rows[0]?.state === 'expired' &&
          stuckRow.rows[0]?.reason_code === 'deadline_exceeded' &&
          stuckRow.rows[0]?.next_review_at == null &&
          stuckRow.rows[0]?.version === 3,
        `M12：researching 超时回滚后未在回滚外提交 expired/deadline_exceeded：${JSON.stringify(stuckRow.rows[0])}`,
      );
      assert(
        stuckEvidence.rows[0].cnt === 0,
        `M12：researching 超时回滚后仍残留问题证据：${JSON.stringify(stuckEvidence.rows[0])}`,
      );
      const stuckReplay = await researchMod.runResearchJob(t, { questionId: stuckId }, { now: new Date() });
      assert(
        stuckReplay.skipped === true && stuckReplay.reason === 'state_expired',
        `M12：已转 expired 的超时问题后续 job 应跳过：${JSON.stringify(stuckReplay)}`,
      );

      // 成功重跑：轮次 2/2，仍只生成答案一次
      const sR = await seedSource('rerun');
      const kR = await seedKnowledge('rerun', { status: 'supported', statement: 'm12rerun 重跑结论。' });
      await seedEvidence(kR, sR, { group: 'm12-rerun-g1' });
      const rCreate = await createQ({ question: 'm12rerun 的结论是什么？', stopCondition: '允许重跑一次', maxRounds: 2, maxModelCalls: 2 });
      const rFirst = await waitQuestion(rCreate.data.question.id, (q) => q.state === 'answered', 'M12 rerun 首轮');
      assert(rFirst.roundsUsed === 1, 'M12：rerun 首轮轮次异常');
      const rRun = await apiCall('POST', `/research/questions/${rCreate.data.question.id}/run`, {}, AH);
      assert(rRun.ok && rRun.data.jobEnqueued === true, `M12：重跑请求失败：${rRun.status} ${JSON.stringify(rRun.data)}`);
      const rSecond = await waitQuestion(rCreate.data.question.id, (q) => q.state === 'answered' && q.roundsUsed === 2, 'M12 rerun 第二轮');
      assert(rSecond.roundsUsed === 2 && rSecond.modelCallsUsed === 2 && rSecond.citations.length >= 1, 'M12：重跑未完成第二轮预算/引用');
      const rerunIdem = await apiCall('GET', `/ops/jobs?limit=100`, undefined, AH);
      void rerunIdem;

      // 取消：允许非终态，终态后 run 409，直接 job 跳过
      const cancelId = randomUUID();
      await db.query(
        `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition,
           state, max_rounds, rounds_used, max_model_calls, model_calls_used, deadline_at)
         VALUES ($1,$2,$3,$4,'m12cancel 取消问题',$5,'用户取消','open',3,0,1,0, now() + interval '1 day')`,
        [cancelId, t, aid, u, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
      );
      const cCancel = await apiCall('POST', `/research/questions/${cancelId}/cancel`, {}, AH);
      assert(cCancel.ok && cCancel.data.question.state === 'cancelled', `M12：取消失败：${JSON.stringify(cCancel.data)}`);
      const cJob = await researchMod.runResearchJob(t, { questionId: cancelId }, { now: new Date() });
      assert(cJob.skipped === true && cJob.reason === 'state_cancelled', `M12：cancelled 问题 job 应跳过：${JSON.stringify(cJob)}`);
      const cRun = await apiCall('POST', `/research/questions/${cancelId}/run`, {}, AH);
      assert(cRun.status === 409 && cRun.data?.error?.code === 'RESEARCH_INVALID_STATE', `M12：cancelled 重跑应 409 RESEARCH_INVALID_STATE：${JSON.stringify(cRun.data)}`);

      // 并发重复 job + 完成后重复 job：唯一步骤（4 条）与唯一引用，不重复调用模型
      const concId = randomUUID();
      await db.query(
        `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition,
           state, max_rounds, rounds_used, max_model_calls, model_calls_used, deadline_at)
         VALUES ($1,$2,$3,$4,'m12alpha 并发重复任务结论？',$5,'并发出结果','open',3,0,1,0, now() + interval '1 day')`,
        [concId, t, aid, u, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
      );
      const concNow = new Date();
      const concRuns = await Promise.all([
        researchMod.runResearchJob(t, { questionId: concId }, { now: concNow }),
        researchMod.runResearchJob(t, { questionId: concId }, { now: concNow }),
      ]);
      const concQ = await db.query(`SELECT state, rounds_used, model_calls_used FROM research_questions WHERE id=$1`, [concId]);
      const concSteps = await db.query(`SELECT count(*)::int AS n FROM research_steps WHERE question_id=$1`, [concId]);
      const concEv = await db.query(`SELECT count(*)::int AS n FROM research_question_evidence WHERE question_id=$1`, [concId]);
      assert(
        concQ.rows[0]?.state === 'answered' && Number(concQ.rows[0].rounds_used) === 1 && Number(concQ.rows[0].model_calls_used) === 1 &&
          Number(concSteps.rows[0].n) === 4 && Number(concEv.rows[0].n) > 0 && Number(concEv.rows[0].n) <= 20,
        `M12：并发重复 job 产生重复步骤/引用/调用：${JSON.stringify({ q: concQ.rows[0], steps: concSteps.rows[0].n, ev: concEv.rows[0].n, runs: concRuns })}`,
      );
      const replay = await researchMod.runResearchJob(t, { questionId: concId }, { now: new Date() });
      assert(replay.skipped === true && replay.reason === 'state_answered', `M12：完成后重复 job 应跳过：${JSON.stringify(replay)}`);

      // 8) 权限：未登录 401；另一伙伴 404；默认参数/分页/删除接口
      const noAuth = await fetch(`${BASE}/api/research/questions/${alphaId}`);
      assert(noAuth.status === 401, `M12：未登录访问研究 API 应 401，实际 ${noAuth.status}`);
      const otherAgentRes = await apiCall('POST', '/agents', { name: `M12 越权伙伴 ${Date.now().toString().slice(-5)}` });
      assert(otherAgentRes.ok && otherAgentRes.data?.id, 'M12：创建越权测试伙伴失败');
      const otherAgentId = otherAgentRes.data.id;
      const forbiddenGet = await apiCall('GET', `/research/questions/${alphaId}`, undefined, { 'X-Agent-Id': otherAgentId });
      const forbiddenCancel = await apiCall('POST', `/research/questions/${alphaId}/cancel`, {}, { 'X-Agent-Id': otherAgentId });
      const forbiddenDelete = await apiCall('DELETE', `/research/questions/${alphaId}`, undefined, { 'X-Agent-Id': otherAgentId });
      assert(
        forbiddenGet.status === 404 && forbiddenCancel.status === 404 && forbiddenDelete.status === 404,
        `M12：跨伙伴访问应 404：${JSON.stringify([forbiddenGet.status, forbiddenCancel.status, forbiddenDelete.status])}`,
      );
      const listPage = await apiCall('GET', '/research/questions?limit=2', undefined, AH);
      assert(listPage.ok && listPage.data.items.length === 2 && typeof listPage.data.nextCursor === 'string' && listPage.data.nextCursor, `M12：研究问题分页异常：${JSON.stringify(listPage.data)}`);
      const listPage2 = await apiCall('GET', `/research/questions?limit=2&cursor=${encodeURIComponent(listPage.data.nextCursor)}`, undefined, AH);
      assert(listPage2.ok && listPage2.data.items.every((q) => !listPage.data.items.some((x) => x.id === q.id)), 'M12：cursor 分页重复项');
      const badCreate = await apiCall('POST', '/research/questions', { question: '', stopCondition: '' }, AH);
      assert(badCreate.status === 400, `M12：非法创建应 400，实际 ${badCreate.status}`);
      const badDeadline = await apiCall('POST', '/research/questions', {
        question: 'm12 非法期限', stopCondition: 'x', deadlineAt: new Date(Date.now() + 8 * 24 * 3600_000).toISOString(),
      }, AH);
      assert(badDeadline.status === 400, `M12：超过 7 天期限应 400，实际 ${badDeadline.status}`);
      const delTmp = await apiCall('DELETE', `/research/questions/${dupQ1.data.question.id}`, undefined, AH);
      assert(delTmp.ok && delTmp.data.deleted === true, `M12：删除研究问题失败：${JSON.stringify(delTmp.data)}`);

      // 9) 导出：只导出本人 research；不含来源原文/摘要/permitted_excerpt；不含他人问题
      const otherUserId = randomUUID();
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m12','member')`,
        [otherUserId, t, `m12_other_${otherUserId.slice(0, 8)}`],
      );
      const otherQ = randomUUID();
      await db.query(
        `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, deadline_at)
         VALUES ($1,$2,$3,$4,'m12 他人私有问题',$5,'不导出','now'::timestamptz + interval '1 day')`,
        [otherQ, t, aid, otherUserId, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
      );
      const expReq = await apiCall('POST', '/privacy/exports', { types: ['research'] });
      assert(expReq.status === 202 && expReq.data.id, `M12：research 导出请求失败：${expReq.status} ${JSON.stringify(expReq.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/exports'),
        (r) => r.ok && r.data.items.some((x) => x.id === expReq.data.id && x.status === 'succeeded'),
        'M12 research 导出完成',
        30_000,
      );
      const expDl = await fetch(`${BASE}/api/privacy/exports/${expReq.data.id}/download`, { headers: headers() });
      assert(expDl.ok, `M12：research 导出下载失败 ${expDl.status}`);
      const expJson = await expDl.json();
      const expText = JSON.stringify(expJson);
      assert(
        Array.isArray(expJson.researchQuestions) && expJson.researchQuestions.some((q) => q.id === alphaId) &&
          !expJson.researchQuestions.some((q) => q.id === otherQ) &&
          Array.isArray(expJson.researchSteps) && Array.isArray(expJson.researchCitations),
        `M12：research 导出分区/隔离异常：${Object.keys(expJson)}`,
      );
      assert(
        !expText.includes('permitted_excerpt') && !expText.includes('excerptRef') && !expText.includes('M12 摘录'),
        'M12：research 导出泄漏来源原文/摘录字段',
      );
      const staleExportQ = expJson.researchQuestions.find((q) => q.id === alphaId);
      assert(staleExportQ && staleExportQ.conclusion === null, 'M12：导出不应包含 stale 问题已清空前的结论');

      // 10) 账户级删除传播：隔离租户/用户，验证四表清空与回执计数
      {
        const t2 = randomUUID(); const u2 = randomUUID(); const a2 = randomUUID();
        await db.query(`INSERT INTO tenants(id,name) VALUES ($1,'M12 账户删除隔离')`, [t2]);
        await db.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'!m12','owner')`, [u2, t2, `m12_del_${u2.slice(0, 8)}`]);
        await db.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'M12 删除伙伴')`, [a2, t2]);
        const qd = randomUUID();
        await db.query(
          `INSERT INTO research_questions(id,tenant_id,agent_id,user_id,question,question_key,stop_condition,deadline_at)
           VALUES ($1,$2,$3,$4,'m12delete 待删除问题',$5,'x', now() + interval '1 day')`,
          [qd, t2, a2, u2, randomUUID().replace(/-/g, '').repeat(2).slice(0, 64)],
        );
        await db.query(
          `INSERT INTO research_steps(id,tenant_id,question_id,run_id,step_no,step_kind,outcome)
           VALUES ($1,$2,$3,$4,1,'search_knowledge','missing')`,
          [randomUUID(), t2, qd, randomUUID()],
        );
        const delReq = await deletionMod.requestDeletion(t2, u2, { types: ['all'], all: true });
        await deletionMod.propagateDeletion(delReq.id);
        const rem = await db.query(
          `SELECT
             (SELECT count(*)::int FROM research_questions WHERE tenant_id=$1 AND user_id=$2) AS q,
             (SELECT count(*)::int FROM research_question_evidence qe JOIN research_questions q ON q.id=qe.question_id WHERE q.tenant_id=$1) AS e,
             (SELECT count(*)::int FROM research_steps st JOIN research_questions q ON q.id=st.question_id WHERE q.tenant_id=$1) AS s,
             (SELECT count(*)::int FROM message_citations WHERE tenant_id=$1 AND user_id=$2) AS c`,
          [t2, u2],
        );
        assert(
          Number(rem.rows[0].q) === 0 && Number(rem.rows[0].e) === 0 && Number(rem.rows[0].s) === 0 && Number(rem.rows[0].c) === 0,
          `M12：账户级删除后研究/引用表仍有残留：${JSON.stringify(rem.rows[0])}`,
        );
        const jobReceipt = await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1`, [delReq.id]);
        const rc = jobReceipt.rows[0]?.receipt?.counts;
        assert(rc && Number(rc.researchQuestions) >= 1 && Number(rc.researchSteps) >= 1, `M12：账户级删除回执缺少研究计数：${JSON.stringify(rc)}`);
      }

      // 11) 伙伴删除传播：清理隔离伙伴四表，不残留其它伙伴问题
      const agentDel = await apiCall('POST', '/privacy/deletions', { types: ['agent'], ids: [aid] });
      if (agentDel.status === 202 && agentDel.data?.id) {
        await poll(
          () => apiCall('GET', '/privacy/deletions'),
          (r) => r.ok && r.data.items.some((d) => d.id === agentDel.data.id && d.status === 'completed'),
          'M12 伙伴删除传播完成',
          40_000,
        );
        const remAgent = await db.query(
          `SELECT
             (SELECT count(*)::int FROM research_questions WHERE tenant_id=$1 AND agent_id=$2) AS q,
             (SELECT count(*)::int FROM message_citations WHERE tenant_id=$1 AND agent_id=$2) AS c`,
          [t, aid],
        );
        assert(Number(remAgent.rows[0].q) === 0 && Number(remAgent.rows[0].c) === 0, `M12：伙伴删除后研究/引用表残留：${JSON.stringify(remAgent.rows[0])}`);
      }
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  }

  // ---------- 5.17) M13 反馈修正与偏好版本（隔离伙伴，真实 PostgreSQL + Worker） ----------
  {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const mod = (p) => import(pathToFileURL(join(root, p)).href);
    const chatMod = await mod('apps/server/dist/domain/chat-service.js');
    const memMod = await mod('apps/server/dist/domain/memory-service.js');
    const builderMod = await mod('apps/server/dist/context/builder.js');
    const cogMod = await mod('apps/server/dist/context/cognitive-context.js');
    const deletionMod = await mod('apps/server/dist/privacy/deletion-service.js');
    const poolMod = await mod('apps/server/dist/db/pool.js');
    const t = me.data.tenantId;
    const u = me.data.user.id;

    const m13AgentName = `M13 偏好伙伴 ${Date.now().toString().slice(-5)}`;
    const newAgentRes = await apiCall('POST', '/agents', { name: m13AgentName });
    assert(newAgentRes.ok && newAgentRes.data?.id, `M13：创建隔离伙伴失败：${newAgentRes.status} ${JSON.stringify(newAgentRes.data)}`);
    const aid = newAgentRes.data.id;
    const AH = { 'X-Agent-Id': aid };
    const otherAgentRes = await apiCall('POST', '/agents', { name: `M13 越权伙伴 ${Date.now().toString().slice(-5)}` });
    assert(otherAgentRes.ok && otherAgentRes.data?.id, 'M13：创建越权测试伙伴失败');
    const otherAid = otherAgentRes.data.id;
    const OH = { 'X-Agent-Id': otherAid };

    const conv = await chatMod.ensureCanonicalConversation(t, aid, u);
    const convId = conv.id;
    const insertAssistant = async (cid, text) => {
      const mid = randomUUID();
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content) VALUES ($1,$2,$3,'assistant',$4)`,
        [mid, t, cid, text],
      );
      return mid;
    };
    const insertConv = async (title) => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title, merged_into_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, t, aid, u, title, convId],
      );
      const um = (await chatMod.addUserMessage(t, aid, u, id, { content: `${title} 触发消息` })).message.id;
      const am = await insertAssistant(id, `${title} 回复`);
      return { id, um, am };
    };
    const postFeedback = async (msgId, body, extra = AH) => apiCall('POST', `/messages/${msgId}/feedback`, body, extra);
    const assertFeedbackError = async (msgId, body, status, code, label) => {
      const r = await postFeedback(msgId, body);
      assert(
        r.status === status && r.data?.error?.code === code,
        `M13：${label} 应返回 ${status}/${code}，实际 ${r.status} ${JSON.stringify(r.data)}`,
      );
      return r;
    };
    const approve = async (proposalId, extra = AH) => apiCall('POST', `/proposals/${proposalId}/approve`, {}, extra);
    const reject = async (proposalId, extra = AH) => apiCall('POST', `/proposals/${proposalId}/reject`, { reason: 'M13 测试拒绝' }, extra);
    const listPrefs = async (state = 'all', extra = AH) => apiCall('GET', `/preferences?state=${state}&limit=50`, undefined, extra);
    const getProfile = async (profileId) => {
      const r = await listPrefs('all');
      assert(r.ok, `M13：偏好列表失败 ${r.status}`);
      return r.data.items.find((p) => p.id === profileId);
    };
    const buildBoth = async (cid, triggerMessageId) => {
      const params = { tenantId: t, agentId: aid, userId: u, conversationId: cid, triggerMessageId };
      const legacy = await builderMod.buildConversationContextLegacy(params);
      const unified = await cogMod.buildUnifiedConversationContext(params);
      const systemOf = (b) => (b.messages ?? []).filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      return {
        legacyRefs: legacy.selectedPreferenceRefs ?? [],
        unifiedRefs: unified.selectedPreferenceRefs ?? [],
        legacySystem: systemOf(legacy),
        unifiedSystem: systemOf(unified),
        unifiedAll: (unified.messages ?? []).map((m) => m.content).join('\n'),
      };
    };
    const otherOwner = async (label) => {
      const uid = randomUUID();
      const uname = `m13_${label}_${uid.slice(0, 8)}`;
      const ph = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [u])).rows[0]?.password_hash;
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`,
        [uid, t, uname, ph],
      );
      const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: uname, password }),
      });
      assert(res.ok, `M13：第二用户登录失败 ${res.status}`);
      const ck = cookieFrom(res);
      const j = await res.json();
      const call = async (method, path, body, extra = {}) => {
        const r = await fetch(`${BASE}/api${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Cookie: ck,
            'X-CSRF-Token': j.csrfToken,
            ...extra,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
        return { status: r.status, ok: r.ok, data };
      };
      return { uid, call };
    };

    try {
      // 0) 迁移台账/幂等重跑 + 新表/列
      const led = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0036%'`);
      assert(led.rows.length === 1, `M13：schema_migrations 未记录 0036：${JSON.stringify(led.rows)}`);
      const migRerun = spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], {
        cwd: root, env: sharedEnv, encoding: 'utf8',
      });
      assert(migRerun.status === 0, `M13：0036 重跑迁移失败：${migRerun.stderr || migRerun.stdout}`);
      const reg = await db.query(
        `SELECT tablename FROM pg_tables WHERE schemaname='public'
           AND tablename IN ('preference_profiles','preference_versions','memory_corrections')
         ORDER BY tablename`,
      );
      assert(
        reg.rows.map((r) => r.tablename).join(',') === 'memory_corrections,preference_profiles,preference_versions',
        `M13：0036 三表缺失：${JSON.stringify(reg.rows)}`,
      );
      const cols = await db.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema='public' AND table_name='message_feedback'
           AND column_name IN ('category','scope_kind','scope_key','explicit_request','target_kind','proposal_id','target_memory_id','client_request_id')`,
      );
      assert(cols.rows.length === 8, `M13：message_feedback 扩展列缺失：${JSON.stringify(cols.rows)}`);

      const trigger1 = (await chatMod.addUserMessage(t, aid, u, convId, { content: 'M13 初始触发消息' })).message.id;
      const reply1 = await insertAssistant(convId, 'M13 初始助手回复');

      // 1) 普通赞/踩（无说明）：只落 applied 反馈，不入队、不推断候选记忆/偏好/提案
      const pos1 = await postFeedback(reply1, { signal: 'positive', clientRequestId: 'm13-pos-1' });
      assert(
        pos1.ok && pos1.data.feedback?.status === 'applied' && pos1.data.feedback?.jobEnqueued !== true &&
          !pos1.data.proposal && Array.isArray(pos1.data.feedback?.appliedRefs) && pos1.data.feedback.appliedRefs.length === 0,
        `M13：无说明赞应 applied 且无提案：${pos1.status} ${JSON.stringify(pos1.data)}`,
      );
      const pos1Dup = await postFeedback(reply1, { signal: 'positive', clientRequestId: 'm13-pos-1' });
      assert(pos1Dup.ok && pos1Dup.data.feedback?.id === pos1.data.feedback.id, 'M13：clientRequestId 幂等失败');
      const neg1 = await postFeedback(reply1, { signal: 'negative', clientRequestId: 'm13-neg-1' });
      assert(
        neg1.ok && neg1.data.feedback?.status === 'applied' && neg1.data.feedback?.jobEnqueued !== true && !neg1.data.proposal,
        `M13：无说明踩应 applied 且无提案：${JSON.stringify(neg1.data)}`,
      );
      // 确认无说明反馈不会产生记忆/提案/偏好。
      const noInferM = (await db.query(
        `SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND source_refs @> $3::jsonb`,
        [t, aid, JSON.stringify([`message_feedback:${neg1.data.feedback.id}`])],
      )).rows[0].n;
      const noInferP = (await db.query(
        `SELECT count(*)::int AS n FROM reflection_proposals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND target_type IN ('preference','memory')`,
        [t, aid, u],
      )).rows[0].n;
      const noInferPref = (await db.query(
        `SELECT count(*)::int AS n FROM preference_profiles WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
        [t, aid, u],
      )).rows[0].n;
      assert(noInferM === 0 && noInferP === 0 && noInferPref === 0, `M13：无说明反馈产生了推断：${JSON.stringify({ noInferM, noInferP, noInferPref })}`);

      // 2) 普通反馈带说明：入队并生成候选记忆（不生成偏好/提案，不进入上下文）
      const noteSecret = 'M13_SECRET_NOTE 回复太慢且没有重点';
      const negNote = await postFeedback(reply1, { signal: 'negative', note: noteSecret, clientRequestId: 'm13-neg-note-1' });
      assert(
        negNote.ok && negNote.data.feedback?.status === 'pending' && negNote.data.feedback?.jobEnqueued === true,
        `M13：带说明反馈应 pending+入队：${negNote.status} ${JSON.stringify(negNote.data)}`,
      );
      const noteFbId = negNote.data.feedback.id;
      await poll(
        async () => (await db.query(
          `SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND source_refs @> $4::jsonb AND status='candidate'`,
          [t, aid, u, JSON.stringify([`message_feedback:${noteFbId}`])],
        )).rows[0].n,
        (n) => Number(n) === 1,
        'M13 带说明反馈候选记忆生成',
        25_000,
      );
      const candCount = await db.query(
        `SELECT
           (SELECT count(*)::int FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND source_refs @> $3::jsonb AND status='candidate') AS m,
           (SELECT count(*)::int FROM preference_profiles WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$4) AS pref,
           (SELECT count(*)::int FROM reflection_proposals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$4 AND target_type IN ('preference','memory')) AS prop`,
        [t, aid, JSON.stringify([`message_feedback:${noteFbId}`]), u],
      );
      assert(
        Number(candCount.rows[0].m) === 1 && Number(candCount.rows[0].pref) === 0 && Number(candCount.rows[0].prop) === 0,
        `M13：带说明反馈不应生成偏好/提案：${JSON.stringify(candCount.rows[0])}`,
      );
      const builtCand = await buildBoth(convId, trigger1);
      assert(
        !builtCand.legacySystem.includes('M13_SECRET_NOTE') && !builtCand.unifiedSystem.includes('M13_SECRET_NOTE') &&
          builtCand.legacyRefs.length === 0 && builtCand.unifiedRefs.length === 0,
        'M13：未确认候选记忆/反馈说明不得注入上下文',
      );

      // 3) 确认性反馈：一次审批生效、版本 v1；同 clientRequestId 幂等；未批准前不注入上下文
      const prefBody1 = {
        signal: 'preference',
        note: 'M13 明确偏好',
        preference: {
          statement: 'M13PREF_A1 回答先给结论并保持简洁',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: true,
        },
        clientRequestId: 'm13-pref-a1',
      };
      const pref1 = await postFeedback(reply1, prefBody1);
      assert(
        pref1.ok && pref1.data.feedback?.status === 'awaiting_confirmation' &&
          pref1.data.feedback?.targetKind === 'preference' && pref1.data.proposal?.id &&
          pref1.data.proposal?.state === 'proposed' && pref1.data.preview?.before === null &&
          pref1.data.preview?.after === 'M13PREF_A1 回答先给结论并保持简洁',
        `M13：偏好反馈应生成待确认提案与预览：${pref1.status} ${JSON.stringify(pref1.data)}`,
      );
      const pref1Dup = await postFeedback(reply1, prefBody1);
      assert(
        pref1Dup.ok && pref1Dup.data.feedback?.id === pref1.data.feedback.id && pref1Dup.data.proposal?.id === pref1.data.proposal.id,
        'M13：偏好反馈幂等应复用同一反馈/提案',
      );
      const propCount1 = await db.query(
        `SELECT count(*)::int AS n FROM reflection_proposals WHERE tenant_id=$1 AND agent_id=$2 AND proposed_patch->>'feedbackId'=$3`,
        [t, aid, pref1.data.feedback.id],
      );
      assert(Number(propCount1.rows[0].n) === 1, 'M13：同 clientRequestId 重复创建了提案');
      const beforeApprove = await buildBoth(convId, trigger1);
      assert(
        !beforeApprove.legacySystem.includes('M13PREF_A1') && !beforeApprove.unifiedSystem.includes('M13PREF_A1') &&
          beforeApprove.legacyRefs.length === 0 && beforeApprove.unifiedRefs.length === 0,
        'M13：待确认偏好不得注入上下文',
      );
      const ap1 = await approve(pref1.data.proposal.id);
      assert(ap1.ok && ap1.data?.state === 'applied', `M13：偏好提案批准失败：${ap1.status} ${JSON.stringify(ap1.data)}`);
      const listAfterA1 = await listPrefs('all');
      const profA1 = listAfterA1.data?.items?.find((p) => p.currentVersion?.statement?.includes('M13PREF_A1'));
      assert(
        profA1 && profA1.state === 'active' && profA1.currentVersionNo === 1 && profA1.versions.length === 1 &&
          profA1.currentVersion?.statement === 'M13PREF_A1 回答先给结论并保持简洁' &&
          profA1.currentVersion?.explicitRequest === true && profA1.currentVersion?.status === 'active',
        `M13：批准后 profile 状态异常：${JSON.stringify({ profA1, list: listAfterA1.data })}`,
      );
      const profileAId = profA1.id;
      const fbAfterApprove = await db.query(`SELECT status, applied_refs, proposal_id, target_kind FROM message_feedback WHERE id=$1`, [pref1.data.feedback.id]);
      assert(
        fbAfterApprove.rows[0]?.status === 'applied' && fbAfterApprove.rows[0]?.proposal_id === pref1.data.proposal.id &&
          fbAfterApprove.rows[0]?.target_kind === 'preference',
        `M13：批准后反馈状态未同步 applied：${JSON.stringify(fbAfterApprove.rows[0])}`,
      );
      const v1Id = profA1.currentVersion.id;
      const afterA1 = await buildBoth(convId, trigger1);
      assert(
        afterA1.legacyRefs.includes(v1Id) && afterA1.unifiedRefs.includes(v1Id) &&
          afterA1.legacySystem.includes('M13PREF_A1') && afterA1.unifiedSystem.includes('M13PREF_A1') &&
          afterA1.legacySystem.includes('明确要求优先于推断偏好') && afterA1.unifiedSystem.includes('明确要求优先于推断偏好'),
        `M13：批准后的偏好未注入 legacy+unified 上下文：${JSON.stringify({ lr: afterA1.legacyRefs, ur: afterA1.unifiedRefs })}`,
      );
      // 上下文包 meta/top-level 记录 selectedPreferenceRefs
      const pkgRow = await db.query(
        `SELECT package FROM context_packages WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ORDER BY created_at DESC LIMIT 1`,
        [t, aid, u],
      );
      const pkg = pkgRow.rows[0]?.package;
      assert(
        Array.isArray(pkg?.selectedPreferenceRefs) && Array.isArray(pkg?.meta?.selectedPreferenceRefs),
        'M13：context_packages 未持久化 selectedPreferenceRefs',
      );

      // 4) 偏好纠正 v2（旧 v1 superseded）；拒绝分支 feedback rejected
      const pref2 = await postFeedback(reply1, {
        signal: 'correction',
        preference: {
          profileId: profileAId,
          statement: 'M13PREF_A2 回答先给结论并补充一条理由',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: true,
        },
        correction: { target: 'preference' },
        clientRequestId: 'm13-pref-a2',
      });
      assert(pref2.ok && pref2.data.proposal?.id && pref2.data.preview?.before?.includes('M13PREF_A1'), `M13：偏好纠正应带 before/after 预览：${JSON.stringify(pref2.data)}`);
      const ap2 = await approve(pref2.data.proposal.id);
      assert(ap2.ok && ap2.data?.state === 'applied', `M13：v2 批准失败：${JSON.stringify(ap2.data)}`);
      const profA2 = await getProfile(profileAId);
      assert(
        profA2.currentVersionNo === 2 && profA2.versions.length === 2 &&
          profA2.versions.find((v) => v.versionNo === 1)?.status === 'superseded' &&
          profA2.versions.find((v) => v.versionNo === 2)?.status === 'active' &&
          profA2.currentVersion?.statement.includes('M13PREF_A2'),
        `M13：v2 版本历史/旧版本状态异常：${JSON.stringify(profA2)}`,
      );
      const rejectPref = await postFeedback(reply1, {
        signal: 'preference',
        preference: { statement: 'M13PREF_REJECTED 不应生效的偏好', category: 'tone', scopeKind: 'global' },
        clientRequestId: 'm13-pref-rej',
      });
      assert(rejectPref.ok && rejectPref.data.proposal?.id, 'M13：拒绝测试提案创建失败');
      const rejRes = await reject(rejectPref.data.proposal.id);
      assert(rejRes.ok && rejRes.data?.state === 'rejected', `M13：拒绝提案失败：${JSON.stringify(rejRes.data)}`);
      const rejFb = await db.query(`SELECT status, applied_refs FROM message_feedback WHERE id=$1`, [rejectPref.data.feedback.id]);
      assert(rejFb.rows[0]?.status === 'rejected' && JSON.stringify(rejFb.rows[0]?.applied_refs) === '[]', `M13：拒绝后反馈应为 rejected：${JSON.stringify(rejFb.rows[0])}`);
      const rejProfileCount = await db.query(
        `SELECT count(*)::int AS n FROM preference_versions WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND statement LIKE 'M13PREF_REJECTED%'`,
        [t, aid, u],
      );
      assert(Number(rejProfileCount.rows[0].n) === 0, 'M13：被拒绝偏好不应落版本');

      // 5) 明确要求保护：非明确请求不能覆盖 active 明确偏好
      const blocked = await postFeedback(reply1, {
        signal: 'preference',
        preference: {
          profileId: profileAId,
          statement: 'M13PREF_BLOCKED 非明确请求不应覆盖',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: false,
        },
        clientRequestId: 'm13-pref-blocked',
      });
      assert(blocked.ok && blocked.data.proposal?.id, `M13：非明确提案创建失败：${JSON.stringify(blocked.data)}`);
      const apBlocked = await approve(blocked.data.proposal.id);
      assert(
        apBlocked.status === 409 && apBlocked.data?.error?.code === 'PREFERENCE_EXPLICIT_PROTECTED',
        `M13：非明确提案覆盖明确偏好应 409 protected：${apBlocked.status} ${JSON.stringify(apBlocked.data)}`,
      );
      const blockedState = await db.query(
        `SELECT p.state, (SELECT current_version_no FROM preference_profiles WHERE id=$2) AS cv, (SELECT count(*)::int FROM preference_versions WHERE profile_id=$2) AS n
         FROM reflection_proposals p WHERE p.id=$1`,
        [blocked.data.proposal.id, profileAId],
      );
      assert(
        blockedState.rows[0]?.state === 'proposed' && Number(blockedState.rows[0]?.cv) === 2 && Number(blockedState.rows[0]?.n) === 2,
        `M13：明确保护失败后状态应完整回滚：${JSON.stringify(blockedState.rows[0])}`,
      );

      // 6) 乐观锁冲突：stale 提案在 v3 生效后批准必须 409 conflict 且不写版本
      const stalePref = await postFeedback(reply1, {
        signal: 'correction',
        preference: {
          profileId: profileAId,
          statement: 'M13PREF_STALE 过期版本不应生效',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: true,
        },
        correction: { target: 'preference' },
        clientRequestId: 'm13-pref-stale',
      });
      const freshPref = await postFeedback(reply1, {
        signal: 'correction',
        preference: {
          profileId: profileAId,
          statement: 'M13PREF_A3 回答先给结论并最多补充两条理由',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: true,
        },
        correction: { target: 'preference' },
        clientRequestId: 'm13-pref-a3',
      });
      assert(stalePref.ok && freshPref.ok && stalePref.data.proposal?.id && freshPref.data.proposal?.id, 'M13：stale/fresh 提案创建失败');
      const ap3 = await approve(freshPref.data.proposal.id);
      assert(ap3.ok && ap3.data?.state === 'applied', `M13：v3 批准失败：${JSON.stringify(ap3.data)}`);
      const apStale = await approve(stalePref.data.proposal.id);
      assert(
        apStale.status === 409 && apStale.data?.error?.code === 'PREFERENCE_VERSION_CONFLICT',
        `M13：stale 提案批准应 409 conflict：${apStale.status} ${JSON.stringify(apStale.data)}`,
      );
      const v3State = await db.query(
        `SELECT p.state, (SELECT current_version_no FROM preference_profiles WHERE id=$2) AS cv, (SELECT count(*)::int FROM preference_versions WHERE profile_id=$2) AS n
         FROM reflection_proposals p WHERE p.id=$1`,
        [stalePref.data.proposal.id, profileAId],
      );
      assert(
        v3State.rows[0]?.state === 'proposed' && Number(v3State.rows[0]?.cv) === 3 && Number(v3State.rows[0]?.n) === 3,
        `M13：版本冲突失败后状态异常：${JSON.stringify(v3State.rows[0])}`,
      );

      // 7) 回滚到 v1 生成新 v4（不可变历史），重复回滚幂等；撤回后不再注入
      const rbRes = await apiCall('POST', `/preferences/profiles/${profileAId}/rollback`, { versionNo: 1, clientRequestId: 'm13-rb-1' }, AH);
      assert(
        rbRes.ok && rbRes.data?.currentVersionNo === 4 && rbRes.data?.currentVersion?.statement === 'M13PREF_A1 回答先给结论并保持简洁' &&
          rbRes.data?.currentVersion?.sourceKind === 'rollback' && rbRes.data?.versions?.length === 4 &&
          rbRes.data.versions.find((v) => v.versionNo === 3)?.status === 'superseded' &&
          rbRes.data.versions.find((v) => v.versionNo === 4)?.status === 'active',
        `M13：回滚应生成新版本 v4：${rbRes.status} ${JSON.stringify(rbRes.data)}`,
      );
      const rbDup = await apiCall('POST', `/preferences/profiles/${profileAId}/rollback`, { versionNo: 1, clientRequestId: 'm13-rb-1' }, AH);
      assert(rbDup.ok && rbDup.data?.currentVersionNo === 4 && rbDup.data?.versions?.length === 4, 'M13：重复回滚不应新增版本');
      const afterRollback = await buildBoth(convId, trigger1);
      assert(
        afterRollback.legacyRefs.length === 1 && afterRollback.unifiedRefs.length === 1 &&
          afterRollback.legacySystem.includes('M13PREF_A1') && afterRollback.unifiedSystem.includes('M13PREF_A1') &&
          !afterRollback.legacySystem.includes('M13PREF_A3') && !afterRollback.unifiedSystem.includes('M13PREF_A3'),
        'M13：回滚后上下文应切回 v1 且不注入旧 v3',
      );
      const retractRes = await apiCall('POST', `/preferences/profiles/${profileAId}/retract`, { clientRequestId: 'm13-retract-1' }, AH);
      assert(
        retractRes.ok && retractRes.data?.state === 'retracted' && retractRes.data?.currentVersion === null &&
          retractRes.data?.versions.every((v) => v.status === 'superseded' || v.status === 'retracted') &&
          retractRes.data.versions.find((v) => v.versionNo === 4)?.status === 'retracted' &&
          retractRes.data?.versions.length === 4,
        `M13：撤回后应无 active 版本：${retractRes.status} ${JSON.stringify(retractRes.data)}`,
      );
      const retractDup = await apiCall('POST', `/preferences/profiles/${profileAId}/retract`, { clientRequestId: 'm13-retract-1' }, AH);
      assert(retractDup.ok && retractDup.data?.state === 'retracted' && retractDup.data?.versions?.length === 4, 'M13：重复撤回应幂等');
      const afterRetract = await buildBoth(convId, trigger1);
      assert(
        afterRetract.legacyRefs.length === 0 && afterRetract.unifiedRefs.length === 0 &&
          !afterRetract.legacySystem.includes('M13PREF_A1') && !afterRetract.unifiedSystem.includes('M13PREF_A1'),
        'M13：撤回后偏好不得注入上下文',
      );
      const activeList = await listPrefs('active');
      assert(activeList.ok && !activeList.data.items.some((p) => p.id === profileAId), 'M13：active 列表不应含已撤回偏好');
      const rbAfterRetract = await apiCall('POST', `/preferences/profiles/${profileAId}/rollback`, { versionNo: 1 }, AH);
      assert(
        rbAfterRetract.status === 409 && rbAfterRetract.data?.error?.code === 'PREFERENCE_INVALID_STATE',
        `M13：已撤回偏好回滚应 409 invalid state：${rbAfterRetract.status} ${JSON.stringify(rbAfterRetract.data)}`,
      );

      // 8) 范围过滤：conversation 只命中本会话、occasion 只命中匹配场合（legacy+unified）
      const conv2 = await insertConv('M13 模拟面试');
      const conv3 = await insertConv('M13 日常闲聊');
      const convPref = await postFeedback(reply1, {
        signal: 'preference',
        preference: { statement: 'M13PREF_CONV 当前会话请用要点列表', category: 'format', scopeKind: 'conversation', scopeKey: convId },
        clientRequestId: 'm13-pref-conv',
      });
      const occPref = await postFeedback(reply1, {
        signal: 'preference',
        preference: { statement: 'M13PREF_OCC 面试场合请先给鼓励', category: 'tone', scopeKind: 'occasion', scopeKey: ' 面试 ' },
        clientRequestId: 'm13-pref-occ',
      });
      assert(convPref.ok && occPref.ok, `M13：范围偏好创建失败：${convPref.status}/${occPref.status} ${JSON.stringify(convPref.data)} ${JSON.stringify(occPref.data)}`);
      assert((await approve(convPref.data.proposal.id)).ok && (await approve(occPref.data.proposal.id)).ok, 'M13：范围偏好批准失败');
      const pConv = await buildBoth(convId, trigger1);
      assert(
        pConv.legacyRefs.length === 1 && pConv.unifiedRefs.length === 1 &&
          pConv.legacySystem.includes('M13PREF_CONV') && pConv.unifiedSystem.includes('M13PREF_CONV') &&
          !pConv.legacySystem.includes('M13PREF_OCC') && !pConv.unifiedSystem.includes('M13PREF_OCC'),
        'M13：当前会话范围偏好过滤异常',
      );
      const pOcc = await buildBoth(conv2.id, conv2.um);
      assert(
        pOcc.legacyRefs.length === 1 && pOcc.unifiedRefs.length === 1 &&
          pOcc.legacySystem.includes('M13PREF_OCC') && pOcc.unifiedSystem.includes('M13PREF_OCC') &&
          !pOcc.legacySystem.includes('M13PREF_CONV') && !pOcc.unifiedSystem.includes('M13PREF_CONV'),
        'M13：场合范围偏好在匹配场合未注入',
      );
      const pOther = await buildBoth(conv3.id, conv3.um);
      assert(
        pOther.legacyRefs.length === 0 && pOther.unifiedRefs.length === 0 &&
          !pOther.legacySystem.includes('M13PREF_') && !pOther.unifiedSystem.includes('M13PREF_'),
        'M13：无关会话/场合不应注入偏好',
      );

      // 9) 记忆纠正：审批生效（版本+快照+embedding 删除+派生 superseded+事件）、上下文替换、回滚恢复并可重复
      const parentMem = await memMod.createUserMemory(t, aid, u, {
        content: 'M13MEM_OLD 用户喜欢旧版方案', memoryType: 'episodic', confidence: 1, importance: 0.9,
      });
      const memId = parentMem.id;
      const derivedId = randomUUID();
      await db.query(
        `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, memory_type, status, content, provenance_type, derived_from, confidence, importance)
         VALUES ($1,$2,$3,$4,'episodic','active','M13MEM_DERIVED 派生记忆',$5,$6::jsonb,0.7,0.5)`,
        [derivedId, t, aid, u, 'agent_inference', JSON.stringify([memId])],
      );
      const addEmbedding = async (mid) => db.query(
        `INSERT INTO memory_embeddings(id, tenant_id, memory_id, model, dim, embedding)
         VALUES ($1,$2,$3,'m13-fake',1536, array_fill(0.1::real, ARRAY[1536])::vector)`,
        [randomUUID(), t, mid],
      );
      await addEmbedding(memId);
      await addEmbedding(derivedId);
      const corrFb = await postFeedback(reply1, {
        signal: 'correction',
        note: 'M13 记忆纠正说明',
        correction: { target: 'memory', memoryId: memId, correctedContent: 'M13MEM_NEW 用户现在更喜欢新版方案' },
        clientRequestId: 'm13-corr-mem',
      });
      assert(
        corrFb.ok && corrFb.data.proposal?.id && corrFb.data.feedback?.status === 'awaiting_confirmation' &&
          corrFb.data.feedback?.targetKind === 'memory' && corrFb.data.feedback?.targetMemoryId === memId &&
          corrFb.data.preview?.before === 'M13MEM_OLD 用户喜欢旧版方案' &&
          corrFb.data.preview?.after === 'M13MEM_NEW 用户现在更喜欢新版方案',
        `M13：记忆纠正应生成待确认提案与 before/after：${corrFb.status} ${JSON.stringify(corrFb.data)}`,
      );
      const corrPropId = corrFb.data.proposal.id;
      const apCorr = await approve(corrPropId);
      assert(apCorr.ok && apCorr.data?.state === 'applied', `M13：记忆纠正批准失败：${apCorr.status} ${JSON.stringify(apCorr.data)}`);
      const memAfterCorr = await memMod.getMemory(t, aid, u, memId);
      const corrRow = (await db.query(
        `SELECT id, old_content, new_content, memory_version_before, memory_version_after, status, proposal_id, feedback_id
         FROM memory_corrections WHERE tenant_id=$1 AND memory_id=$2 ORDER BY created_at DESC LIMIT 1`,
        [t, memId],
      )).rows[0];
      const versionAfter = await db.query(`SELECT version, provenance_type, content FROM memory_records WHERE id=$1`, [memId]);
      const derivedAfter = await db.query(`SELECT status FROM memory_records WHERE id=$1`, [derivedId]);
      const embLeft = await db.query(`SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])`, [t, [memId, derivedId]]);
      assert(
        memAfterCorr?.content === 'M13MEM_NEW 用户现在更喜欢新版方案' &&
          memAfterCorr?.corrections?.length === 1 && memAfterCorr.corrections[0].id === corrRow?.id &&
          versionAfter.rows[0]?.content === 'M13MEM_NEW 用户现在更喜欢新版方案' &&
          versionAfter.rows[0]?.provenance_type === 'user_assertion' &&
          Number(versionAfter.rows[0]?.version) === Number(parentMem.version) + 1 &&
          corrRow?.old_content === 'M13MEM_OLD 用户喜欢旧版方案' &&
          corrRow?.new_content === 'M13MEM_NEW 用户现在更喜欢新版方案' &&
          Number(corrRow?.memory_version_before) === Number(parentMem.version) &&
          Number(corrRow?.memory_version_after) === Number(parentMem.version) + 1 &&
          corrRow?.status === 'applied' && corrRow?.proposal_id === corrPropId && corrRow?.feedback_id === corrFb.data.feedback.id &&
          derivedAfter.rows[0]?.status === 'superseded' && Number(embLeft.rows[0].n) === 0,
        `M13：记忆纠正生效状态异常：${JSON.stringify({ memAfterCorr, corrRow, versionAfter: versionAfter.rows[0], derivedAfter: derivedAfter.rows[0], embLeft: embLeft.rows[0] })}`,
      );
      const corrEvents = await db.query(
        `SELECT event_type, payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 ORDER BY recorded_at DESC, event_id DESC LIMIT 20`,
        [t, memId],
      );
      const corrEvent = corrEvents.rows.find((e) => e.event_type === 'memory.corrected');
      assert(
        corrEvent && corrEvent.payload?.correctionId === corrRow.id && corrEvent.payload?.proposalId === corrPropId &&
          !JSON.stringify(corrEvent.payload).includes('M13MEM_OLD') && !JSON.stringify(corrEvent.payload).includes('M13MEM_NEW'),
        `M13：memory.corrected 事件缺失或泄漏正文：${JSON.stringify(corrEvent)}`,
      );
      const searchAfterCorr = await memMod.searchMemories({ tenantId: t, agentId: aid, userId: u, queryText: 'M13MEM', limit: 20 });
      assert(
        searchAfterCorr.some((m) => m.id === memId && m.content.includes('M13MEM_NEW')) &&
          !searchAfterCorr.some((m) => m.content.includes('M13MEM_OLD') || m.content.includes('M13MEM_DERIVED') || m.id === derivedId),
        `M13：纠正后检索仍返回旧内容/派生记忆：${JSON.stringify(searchAfterCorr)}`,
      );
      const builtMem = await buildBoth(convId, trigger1);
      assert(
        builtMem.legacySystem.includes('M13MEM_NEW') && builtMem.unifiedAll.includes('M13MEM_NEW') &&
          !builtMem.legacySystem.includes('M13MEM_OLD') && !builtMem.unifiedAll.includes('M13MEM_OLD') &&
          !builtMem.unifiedAll.includes('M13MEM_DERIVED'),
        'M13：纠正后上下文未反映新内容或仍含旧记忆/派生记忆',
      );
      const rbCorr = await apiCall('POST', `/memory-corrections/${corrRow.id}/rollback`, {}, AH);
      assert(
        rbCorr.ok && rbCorr.data?.duplicate === false && rbCorr.data?.memory?.content === 'M13MEM_OLD 用户喜欢旧版方案' &&
          Number(rbCorr.data?.memory?.version) === Number(parentMem.version) + 2,
        `M13：记忆纠正回滚失败：${rbCorr.status} ${JSON.stringify(rbCorr.data)}`,
      );
      const rbCorrDup = await apiCall('POST', `/memory-corrections/${corrRow.id}/rollback`, {}, AH);
      assert(rbCorrDup.ok && rbCorrDup.data?.duplicate === true && rbCorrDup.data?.memory?.content === 'M13MEM_OLD 用户喜欢旧版方案' && Number(rbCorrDup.data?.memory?.version) === Number(parentMem.version) + 2, 'M13：记忆纠正回滚应幂等且不新增版本');
      const corrHistory = await db.query(
        `SELECT id, status, old_content, new_content FROM memory_corrections WHERE tenant_id=$1 AND memory_id=$2 ORDER BY created_at, id`,
        [t, memId],
      );
      assert(
        corrHistory.rows.length === 2 &&
          corrHistory.rows.find((r) => r.id === corrRow.id)?.status === 'rolled_back' &&
          corrHistory.rows.some((r) => r.status === 'applied' && r.old_content === 'M13MEM_NEW 用户现在更喜欢新版方案' && r.new_content === 'M13MEM_OLD 用户喜欢旧版方案'),
        `M13：回滚历史异常：${JSON.stringify(corrHistory.rows)}`,
      );
      const memAfterRb = await memMod.getMemory(t, aid, u, memId);
      assert(memAfterRb.corrections.length === 2 && memAfterRb.content === 'M13MEM_OLD 用户喜欢旧版方案', 'M13：回滚后记忆 corrections 元数据异常');
      const searchAfterRb = await memMod.searchMemories({ tenantId: t, agentId: aid, userId: u, queryText: 'M13MEM', limit: 20 });
      assert(
        searchAfterRb.some((m) => m.id === memId && m.content.includes('M13MEM_OLD')) &&
          !searchAfterRb.some((m) => m.content.includes('M13MEM_NEW') || m.id === derivedId),
        `M13：记忆回滚后检索内容异常：${JSON.stringify(searchAfterRb)}`,
      );
      const embAfterRb = await db.query(`SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [t, memId]);
      assert(Number(embAfterRb.rows[0].n) === 0, 'M13：回滚后应继续删除 embedding');

      // 10) 时间线：真实聚合、phase 映射、稳定倒序、cursor、类型白名单、不泄漏说明原文
      const tl1 = await apiCall('GET', '/growth/timeline?types=feedback,preference,memory&limit=3', undefined, AH);
      assert(
        tl1.ok && Array.isArray(tl1.data.items) && tl1.data.items.length === 3 && typeof tl1.data.nextCursor === 'string' && tl1.data.nextCursor,
        `M13：时间线分页首页异常：${tl1.status} ${JSON.stringify(tl1.data)}`,
      );
      assert(
        tl1.data.items.every((it) => ['feedback', 'preference', 'memory'].includes(it.kind) && Array.isArray(it.refs) && typeof it.title === 'string'),
        `M13：时间线条目结构异常：${JSON.stringify(tl1.data.items)}`,
      );
      const tl2 = await apiCall('GET', `/growth/timeline?types=feedback,preference,memory&limit=50`, undefined, AH);
      assert(tl2.ok && tl2.data.items.length > 3, 'M13：时间线应有更多条目');
      const tlIds = new Set(tl2.data.items.map((it) => it.id));
      assert(tlIds.size === tl2.data.items.length, 'M13：时间线存在重复 ID');
      const occs = tl2.data.items.map((it) => new Date(it.occurredAt).getTime());
      assert(occs.every((v, i) => i === 0 || occs[i - 1] >= v), 'M13：时间线未稳定倒序');
      const tlKinds = new Set(tl2.data.items.map((it) => it.kind));
      for (const k of ['feedback', 'preference', 'memory']) assert(tlKinds.has(k), `M13：时间线缺少类型 ${k}`);
      assert(
        tl2.data.items.some((it) => it.kind === 'feedback' && it.phase === 'completed' && it.resultCode === 'applied') &&
          tl2.data.items.some((it) => it.kind === 'feedback' && (it.phase === 'queued' || it.phase === 'skipped')) &&
          tl2.data.items.some((it) => it.kind === 'preference' && it.title.includes('v')) &&
          tl2.data.items.some((it) => it.kind === 'memory' && it.phase === 'completed'),
        `M13：时间线 phase/标题覆盖不足：${JSON.stringify(tl2.data.items.slice(0, 8))}`,
      );
      const tlPage2 = await apiCall('GET', `/growth/timeline?types=feedback,preference,memory&limit=3&cursor=${encodeURIComponent(tl1.data.nextCursor)}`, undefined, AH);
      assert(
        tlPage2.ok && tlPage2.data.items.every((it) => !tl1.data.items.some((x) => x.id === it.id)),
        `M13：时间线 cursor 分页重复：${JSON.stringify(tlPage2.data)}`,
      );
      const tlAllText = JSON.stringify(tl2.data.items);
      assert(!tlAllText.includes('M13_SECRET_NOTE') && !tlAllText.includes('M13MEM_OLD') && !tlAllText.includes('M13MEM_NEW'), 'M13：时间线泄漏反馈说明或记忆正文');
      const tlBad = await apiCall('GET', '/growth/timeline?types=unknown_type', undefined, AH);
      assert(tlBad.status === 400, `M13：未知时间线类型应 400：${tlBad.status}`);
      const evLeak = await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND payload::text LIKE '%M13_SECRET_NOTE%'`,
        [t],
      );
      const auLeak = await db.query(
        `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND metadata_redacted::text LIKE '%M13_SECRET_NOTE%'`,
        [t],
      );
      assert(Number(evLeak.rows[0].n) === 0 && Number(auLeak.rows[0].n) === 0, 'M13：事件/审计记录了反馈说明原文');
      const badNote = await postFeedback(reply1, { signal: 'negative', note: 'M13_SECRET_NOTE ' + 'x'.repeat(400) });
      assert(
        badNote.status === 400 && !JSON.stringify(badNote.data).includes('M13_SECRET_NOTE'),
        `M13：非法超长说明应 400 且不回显原文：${badNote.status} ${JSON.stringify(badNote.data)}`,
      );

      // 11) 导出：feedback/preferences 分区且仅本人数据
      const other = await otherOwner('export');
      const otherProfileId = randomUUID();
      const otherFb = randomUUID();
      const otherMsg = randomUUID();
      const otherConv = randomUUID();
      await db.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M13 他人会话')`,
        [otherConv, t, aid, other.uid],
      );
      await db.query(
        `INSERT INTO messages(id, tenant_id, conversation_id, role, content) VALUES ($1,$2,$3,'assistant','M13 他人回复')`,
        [otherMsg, t, otherConv],
      );
      await db.query(
        `INSERT INTO message_feedback(id, tenant_id, agent_id, user_id, conversation_id, message_id, signal, status)
         VALUES ($1,$2,$3,$4,$5,$6,'positive','applied')`,
        [otherFb, t, aid, other.uid, otherConv, otherMsg],
      );
      await db.query(
        `INSERT INTO preference_profiles(id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no)
         VALUES ($1,$2,$3,$4,$5,'other','active',0)`,
        [otherProfileId, t, aid, other.uid, 'f'.repeat(64)],
      );
      const expReq = await apiCall('POST', '/privacy/exports', { types: ['feedback', 'preferences'] }, AH);
      assert(expReq.status === 202 && expReq.data?.id, `M13：导出请求失败：${expReq.status} ${JSON.stringify(expReq.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/exports', undefined, AH),
        (r) => r.ok && r.data.items.some((x) => x.id === expReq.data.id && x.status === 'succeeded'),
        'M13 feedback/preferences 导出完成',
        30_000,
      );
      const expDl = await fetch(`${BASE}/api/privacy/exports/${expReq.data.id}/download`, { headers: headers(AH) });
      assert(expDl.ok, `M13：导出下载失败 ${expDl.status}`);
      const expJson = await expDl.json();
      const expText = JSON.stringify(expJson);
      assert(
        Array.isArray(expJson.messageFeedback) && expJson.messageFeedback.some((f) => f.id === pos1.data.feedback.id) &&
          Array.isArray(expJson.preferenceProfiles) && expJson.preferenceProfiles.some((p) => p.id === profileAId) &&
          Array.isArray(expJson.preferenceVersions) && expJson.preferenceVersions.some((v) => v.profile_id === profileAId) &&
          Array.isArray(expJson.memoryCorrections) && expJson.memoryCorrections.some((c) => c.id === corrRow.id),
        `M13：导出缺少 feedback/preferences 分区数据：${Object.keys(expJson)}`,
      );
      assert(
        !expJson.messageFeedback.some((f) => f.id === otherFb) &&
          !expJson.preferenceProfiles.some((p) => p.id === otherProfileId) &&
          !expText.includes('M13 他人回复'),
        'M13：导出包含他人反馈/偏好',
      );

      // 12) 跨用户/跨 agent 隔离：读取不泄漏、写操作 404、批准不生效
      const otherIso = await otherOwner('iso');
      const prefsOtherUser = await otherIso.call('GET', '/preferences?state=all', undefined, AH);
      assert(prefsOtherUser.ok && prefsOtherUser.data.items.length === 0, `M13：第二用户偏好列表泄漏：${JSON.stringify(prefsOtherUser.data)}`);
      const retractOtherUser = await otherIso.call('POST', `/preferences/profiles/${profileAId}/retract`, { clientRequestId: 'x' }, AH);
      assert(retractOtherUser.status === 404, `M13：跨用户撤回应 404：${retractOtherUser.status}`);
      const feedbackOtherUser = await otherIso.call('POST', `/messages/${reply1}/feedback`, { signal: 'positive' }, AH);
      assert(feedbackOtherUser.status === 404, `M13：跨用户写反馈应 404：${feedbackOtherUser.status}`);
      const readFbOtherUser = await otherIso.call('GET', `/messages/${reply1}/feedback`, undefined, AH);
      assert(readFbOtherUser.status === 404, `M13：跨用户读反馈应 404：${readFbOtherUser.status}`);
      const timelineOtherUser = await otherIso.call('GET', '/growth/timeline?limit=50', undefined, AH);
      assert(timelineOtherUser.ok && timelineOtherUser.data.items.length === 0, `M13：第二用户时间线泄漏：${JSON.stringify(timelineOtherUser.data?.items?.length)}`);
      const rbCorrOtherUser = await otherIso.call('POST', `/memory-corrections/${corrRow.id}/rollback`, {}, AH);
      assert(rbCorrOtherUser.status === 404, `M13：跨用户回滚记忆纠正应 404：${rbCorrOtherUser.status}`);
      const approveOtherUser = await otherIso.call('POST', `/proposals/${blocked.data.proposal.id}/approve`, {}, AH);
      assert(!approveOtherUser.ok && [403, 404].includes(approveOtherUser.status), `M13：跨用户批准应拒绝：${approveOtherUser.status}`);
      const blockedStill = await db.query(`SELECT state FROM reflection_proposals WHERE id=$1`, [blocked.data.proposal.id]);
      assert(blockedStill.rows[0]?.state === 'proposed', 'M13：跨用户批准不应改变提案状态');
      const prefsOtherAgent = await listPrefs('all', OH);
      assert(prefsOtherAgent.ok && prefsOtherAgent.data.items.length === 0, 'M13：跨 agent 偏好列表泄漏');
      const retractOtherAgent = await apiCall('POST', `/preferences/profiles/${(await activeList.data.items[0]?.id) ?? profileAId}/retract`, { clientRequestId: 'x' }, OH);
      assert(retractOtherAgent.status === 404, `M13：跨 agent 撤回应 404：${retractOtherAgent.status}`);
      const feedbackOtherAgent = await postFeedback(reply1, { signal: 'positive' }, OH);
      assert(feedbackOtherAgent.status === 404, `M13：跨 agent 写反馈应 404：${feedbackOtherAgent.status}`);
      const timelineOtherAgent = await apiCall('GET', '/growth/timeline?limit=50', undefined, OH);
      assert(timelineOtherAgent.ok && timelineOtherAgent.data.items.length === 0, 'M13：跨 agent 时间线泄漏');

      // 13) 删除传播：记忆删除清理 corrections 并拒绝 pending 纠正提案；会话删除拒绝引用反馈的提案；伙伴删除清三表
      const memDel = await memMod.createUserMemory(t, aid, u, {
        content: 'M13MEM_DEL_PENDING 待删除记忆', memoryType: 'episodic', confidence: 1, importance: 0.5,
      });
      const delMemFb = await postFeedback(reply1, {
        signal: 'correction',
        correction: { target: 'memory', memoryId: memDel.id, correctedContent: 'M13MEM_DEL_NEW 不应生效' },
        clientRequestId: 'm13-del-mem-corr',
      });
      assert(delMemFb.ok && delMemFb.data.proposal?.id, `M13：待删除记忆纠正提案创建失败：${JSON.stringify(delMemFb.data)}`);
      const memDelJob = await apiCall('POST', '/privacy/deletions', { types: ['memory'], ids: [memId, memDel.id] }, AH);
      assert(memDelJob.status === 202 && memDelJob.data?.id, `M13：记忆删除请求失败：${memDelJob.status}`);
      await poll(
        () => apiCall('GET', '/privacy/deletions', undefined, AH),
        (r) => r.ok && r.data.items.some((x) => x.id === memDelJob.data.id && x.status === 'completed'),
        'M13 记忆删除传播完成',
        40_000,
      );
      const memDelReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1`, [memDelJob.data.id])).rows[0]?.receipt;
      const memDelRem = await db.query(
        `SELECT
           (SELECT count(*)::int FROM memory_records WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND status <> 'tombstoned') AS m,
           (SELECT count(*)::int FROM memory_corrections WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])) AS c,
           (SELECT state FROM reflection_proposals WHERE id=$3) AS ps,
           (SELECT status FROM message_feedback WHERE id=$4) AS fs`,
        [t, [memId, memDel.id], delMemFb.data.proposal.id, delMemFb.data.feedback.id],
      );
      assert(
        Number(memDelRem.rows[0].m) === 0 && Number(memDelRem.rows[0].c) === 0 &&
          memDelRem.rows[0].ps === 'rejected' && memDelRem.rows[0].fs === 'rejected' &&
          Number(memDelReceipt?.counts?.memoryCorrections ?? 0) >= 2,
        `M13：记忆删除后纠正/提案残留或回执缺计数：${JSON.stringify({ rem: memDelRem.rows[0], receipt: memDelReceipt })}`,
      );

      const convDel = await insertConv('M13 待删除会话');
      const prefDelFb = await postFeedback(convDel.am, {
        signal: 'preference',
        preference: { statement: 'M13PREF_DEL_CONV 随会话删除不应可批准', category: 'topic', scopeKind: 'global' },
        clientRequestId: 'm13-del-conv-pref',
      });
      assert(prefDelFb.ok && prefDelFb.data.proposal?.id, `M13：待删除会话偏好提案创建失败：${JSON.stringify(prefDelFb.data)}`);
      const convDelJob = await apiCall('DELETE', `/conversations/${convDel.id}`, undefined, AH);
      assert(convDelJob.status === 202 && convDelJob.data?.id, `M13：会话删除请求失败：${convDelJob.status} ${JSON.stringify(convDelJob.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/deletions', undefined, AH),
        (r) => r.ok && r.data.items.some((x) => x.id === convDelJob.data.id && x.status === 'completed'),
        'M13 会话删除传播完成',
        40_000,
      );
      const convDelRem = await db.query(
        `SELECT
           (SELECT count(*)::int FROM message_feedback WHERE tenant_id=$1 AND conversation_id=$2) AS f,
           (SELECT state FROM reflection_proposals WHERE id=$3) AS ps,
           (SELECT proposed_patch FROM reflection_proposals WHERE id=$3) AS patch`,
        [t, convDel.id, prefDelFb.data.proposal.id],
      );
      assert(
        Number(convDelRem.rows[0].f) === 0 && convDelRem.rows[0].ps === 'rejected' &&
          JSON.stringify(convDelRem.rows[0].patch) === '{}',
        `M13：会话删除后反馈/提案未清理：${JSON.stringify(convDelRem.rows[0])}`,
      );

      // 伙伴删除传播：三表与反馈零残留，回执包含新计数
      const agentDel = await apiCall('DELETE', `/agents/${aid}`, { confirmName: m13AgentName });
      if (agentDel.status === 202 && agentDel.data?.id) {
        await poll(
          () => apiCall('GET', '/privacy/deletions'),
          (r) => r.ok && r.data.items.some((d) => d.id === agentDel.data.id && d.status === 'completed'),
          'M13 伙伴删除传播完成',
          40_000,
        );
        const remAgent = await db.query(
          `SELECT
             (SELECT count(*)::int FROM preference_profiles WHERE tenant_id=$1 AND agent_id=$2) AS p,
             (SELECT count(*)::int FROM preference_versions WHERE tenant_id=$1 AND agent_id=$2) AS v,
             (SELECT count(*)::int FROM memory_corrections WHERE tenant_id=$1 AND agent_id=$2) AS c,
             (SELECT count(*)::int FROM message_feedback WHERE tenant_id=$1 AND agent_id=$2) AS f`,
          [t, aid],
        );
        const agentReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1`, [agentDel.data.id])).rows[0]?.receipt;
        assert(
          Number(remAgent.rows[0].p) === 0 && Number(remAgent.rows[0].v) === 0 &&
            Number(remAgent.rows[0].c) === 0 && Number(remAgent.rows[0].f) === 0 &&
            Number(agentReceipt?.counts?.preferenceProfiles ?? 0) >= 1 &&
            Number(agentReceipt?.counts?.preferenceVersions ?? 0) >= 1 &&
            Number(agentReceipt?.counts?.memoryCorrections ?? 0) >= 0,
          `M13：伙伴删除后残留或回执异常：${JSON.stringify({ rem: remAgent.rows[0], receipt: agentReceipt })}`,
        );
      } else {
        assert(false, `M13：伙伴删除请求失败：${agentDel.status} ${JSON.stringify(agentDel.data)}`);
      }

      // 14) 账户级删除传播（隔离租户+用户）：三表/反馈/待确认提案零残留，回执计数
      {
        const t2 = randomUUID(); const u2 = randomUUID(); const a2 = randomUUID();
        await db.query(`INSERT INTO tenants(id,name) VALUES ($1,'M13 账户删除隔离')`, [t2]);
        await db.query(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'!m13','owner')`, [u2, t2, `m13_del_${u2.slice(0, 8)}`]);
        await db.query(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'M13 删除伙伴')`, [a2, t2]);
        const c2 = randomUUID();
        const m2 = randomUUID();
        await db.query(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'M13 删除会话')`, [c2, t2, a2, u2]);
        await db.query(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'assistant','M13 删除回复')`, [m2, t2, c2]);
        const f2 = randomUUID();
        await db.query(
          `INSERT INTO message_feedback(id,tenant_id,agent_id,user_id,conversation_id,message_id,signal,status)
           VALUES ($1,$2,$3,$4,$5,$6,'negative','pending')`,
          [f2, t2, a2, u2, c2, m2],
        );
        const p2 = randomUUID();
        await db.query(
          `INSERT INTO preference_profiles(id,tenant_id,agent_id,user_id,profile_key,category,state,current_version_no)
           VALUES ($1,$2,$3,$4,$5,'format','active',1)`,
          [p2, t2, a2, u2, 'e'.repeat(64)],
        );
        await db.query(
          `INSERT INTO preference_versions(id,tenant_id,agent_id,user_id,profile_id,version_no,statement,normalized_claims,category,scope_kind,source_kind,status)
           VALUES ($1,$2,$3,$4,$5,1,'M13DEL_PREF','[\"M13DEL_PREF\"]'::jsonb,'format','global','feedback','active')`,
          [randomUUID(), t2, a2, u2, p2],
        );
        const prop2 = randomUUID();
        await db.query(
          `INSERT INTO reflection_proposals(id,tenant_id,agent_id,user_id,target_type,operation,proposed_patch,state)
           VALUES ($1,$2,$3,$4,'preference','add',$5::jsonb,'proposed')`,
          [prop2, t2, a2, u2, JSON.stringify({ feedbackId: f2, statement: 'M13DEL_PREF', profileKey: 'e'.repeat(64) })],
        );
        const p3 = randomUUID();
        await db.query(
          `INSERT INTO preference_profiles(id,tenant_id,agent_id,user_id,profile_key,category,state,current_version_no)
           VALUES ($1,$2,$3,$4,$5,'tone','active',1)`,
          [p3, t2, a2, u2, 'd'.repeat(64)],
        );
        await db.query(
          `INSERT INTO preference_versions(id,tenant_id,agent_id,user_id,profile_id,version_no,statement,normalized_claims,category,scope_kind,source_kind,status,source_feedback_id,source_proposal_id)
           VALUES ($1,$2,$3,$4,$5,1,'M13DEL_PREF2','[\"M13DEL_PREF2\"]'::jsonb,'tone','global','feedback','active',$6,$7)`,
          [randomUUID(), t2, a2, u2, p3, f2, prop2],
        );
        const mm2 = (await memMod.createUserMemory(t2, a2, u2, { content: 'M13DEL_MEM 账户删除记忆', memoryType: 'episodic', confidence: 1, importance: 0.5 })).id;
        await db.query(
          `INSERT INTO memory_corrections(id,tenant_id,agent_id,user_id,memory_id,old_content,new_content,memory_version_before,memory_version_after,status)
           VALUES ($1,$2,$3,$4,$5,'old','new',1,2,'applied')`,
          [randomUUID(), t2, a2, u2, mm2],
        );
        const delReq = await deletionMod.requestDeletion(t2, u2, { types: ['all'], all: true });
        await deletionMod.propagateDeletion(delReq.id);
        const rem2 = await db.query(
          `SELECT
             (SELECT count(*)::int FROM preference_profiles WHERE tenant_id=$1 AND user_id=$2) AS p,
             (SELECT count(*)::int FROM preference_versions WHERE tenant_id=$1 AND user_id=$2) AS v,
             (SELECT count(*)::int FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2) AS c,
             (SELECT count(*)::int FROM message_feedback WHERE tenant_id=$1 AND user_id=$2) AS f,
             (SELECT count(*)::int FROM reflection_proposals WHERE tenant_id=$1 AND user_id=$2 AND target_type IN ('preference','memory') AND state IN ('proposed','validating')) AS pr`,
          [t2, u2],
        );
        assert(
          Number(rem2.rows[0].p) === 0 && Number(rem2.rows[0].v) === 0 && Number(rem2.rows[0].c) === 0 &&
            Number(rem2.rows[0].f) === 0 && Number(rem2.rows[0].pr) === 0,
          `M13：账户级删除后偏好/纠正/反馈仍有残留：${JSON.stringify(rem2.rows[0])}`,
        );
        const jobReceipt = await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1`, [delReq.id]);
        const rc = jobReceipt.rows[0]?.receipt?.counts;
        assert(
          rc && Number(rc.preferenceProfiles) >= 2 && Number(rc.preferenceVersions) >= 2 &&
            Number(rc.memoryCorrections) >= 1 && Number(rc.messageFeedback) >= 1,
          `M13：账户级删除回执缺少偏好/纠正/反馈计数：${JSON.stringify(rc)}`,
        );
      }
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  }

  // ---------- 5.18) M14 关系节奏与主动表达（隔离伙伴，真实 PostgreSQL + Worker；模型为 fake，不是真实推理） ----------
  {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const mod = (p) => import(pathToFileURL(join(root, p)).href);
    const chatMod = await mod('apps/server/dist/domain/chat-service.js');
    const deletionMod = await mod('apps/server/dist/privacy/deletion-service.js');
    const behaviorMod = await mod('apps/server/dist/domain/behavior-service.js');
    const rulesMod = await mod('apps/server/dist/domain/behavior-rules.js');
    const proactiveMod = await mod('apps/server/dist/domain/proactive-service.js');
    const goalRelMod = await mod('apps/server/dist/domain/goal-relationship-service.js');
    const schedulerMod = await mod('apps/server/dist/domain/scheduler-service.js');
    const poolMod = await mod('apps/server/dist/db/pool.js');
    const t = me.data.tenantId;
    const u = me.data.user.id;

    // 确保主租户测试用户有 cloud.llm 同意（主动消息 gate 要求），并设置当前非静默窗口。
    const consentCount = Number((await db.query(
      `SELECT count(*)::int AS n FROM consent_grants WHERE tenant_id=$1 AND user_id=$2 AND revoked_at IS NULL AND 'cloud.llm' = ANY(scopes)`,
      [t, u],
    )).rows[0].n);
    if (consentCount === 0) {
      await db.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         VALUES ($1,$2,$3,$4::text[],'M14 主动消息集成云模型同意','{}'::text[],'approved_cloud','standard')`,
        [randomUUID(), t, u, ['cloud.llm']],
      );
    }
    const curUTCHour = new Date().getUTCHours();
    const putM14Pro = await apiCall('PUT', '/settings/proactive', {
      enabled: true,
      quietHours: { start: `${String((curUTCHour + 6) % 24).padStart(2, '0')}:00`, end: `${String((curUTCHour + 7) % 24).padStart(2, '0')}:00`, timezone: 'UTC' },
      dailyLimit: 50,
      minIntervalMinutes: 0,
    });
    assert(putM14Pro.ok && putM14Pro.data?.enabled === true, `M14：保存主动设置失败：${putM14Pro.status} ${JSON.stringify(putM14Pro.data)}`);

    const ensureRelationship = async (agentId, userId, status = 'active') => {
      const cur = await db.query(`SELECT id FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, agentId, userId]);
      if (cur.rows[0]) {
        if (status === 'active') await db.query(`UPDATE relationship_states SET status='active', updated_at=now() WHERE id=$1 AND status <> 'active'`, [cur.rows[0].id]);
        return;
      }
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), t, agentId, userId, status]);
    };
    const agentSvcMod = await mod('apps/server/dist/domain/agent-service.js');
    const mkAgent = async (label) => {
      const name = `M14 ${label} ${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 900 + 100)}`;
      // 直接调用伙伴创建服务准备隔离夹具，避免多个隔离伙伴集中在同一窗口触发 POST /agents 的每分钟限流。
      const created = await agentSvcMod.createAgent(t, u, { name }, null);
      assert(created?.id, `M14：创建隔离伙伴失败：${JSON.stringify(created)}`);
      await ensureRelationship(created.id, u, 'active');
      return { id: created.id, name, AH: { 'X-Agent-Id': created.id } };
    };
    const aAns = await mkAgent('研究回答');
    const aCf = await mkAgent('研究冲突');
    const aIns = await mkAgent('研究不足');
    const aBusy = await mkAgent('联系忙碌');
    const aPause = await mkAgent('联系控制');
    const aRel = await mkAgent('关系清理');
    const aPriv = await mkAgent('隐私删除');

    const seedResearch = async (agentId, key, kind) => {
      const insSource = async (suffix) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type,
             canonical_url, title, summary, permitted_excerpt, visibility_scope, source_status, deleted_at)
           VALUES ($1,$2,$3,$4,'user','web',$5,$6,$7,$8,'agent','available',NULL)`,
          [id, t, agentId, u, `https://example.com/m14/${key}/${suffix}`, `M14 来源 ${key} ${suffix}`, `摘要 ${key} ${suffix}`, `摘录 ${key} ${suffix}`],
        );
        return id;
      };
      const insKnowledge = async (suffix, status, statement) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, version, knowledge_type,
             statement, summary, epistemic_status, evidence_refs, relation_refs, visibility_scope, dedupe_key)
           VALUES ($1,$2,$3,$4,$4,1,'fact',$5,$6,$7,'[]'::jsonb,'[]'::jsonb,'agent',$8)`,
          [id, t, agentId, u, statement, `M14 知识摘要 ${key} ${suffix}`, status, `m14-${key}-${suffix}-${id}`],
        );
        return id;
      };
      const insEvidence = async (kid, sid, role, group) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role,
             excerpt_ref, excerpt_hash, locator, independence_group)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [id, t, kid, sid, role, `m14:${id}`, `m14hash-${id}`, `loc-${id.slice(0, 8)}`, group],
        );
      };
      if (kind === 'answered') {
        const s1 = await insSource('a1');
        const s2 = await insSource('a2');
        const k1 = await insKnowledge('a1', 'supported', `M14 ${key} 核心结论：来源一支持。`);
        const k2 = await insKnowledge('a2', 'supported', `M14 ${key} 核心结论：来源二独立支持。`);
        await insEvidence(k1, s1, 'supports', `m14-${key}-g1`);
        await insEvidence(k2, s2, 'supports', `m14-${key}-g2`);
      } else if (kind === 'conflicted') {
        const s1 = await insSource('c1');
        const s2 = await insSource('c2');
        const k = await insKnowledge('c', 'conflicted', `M14 ${key} 陈述存在支持与反驳双方。`);
        await insEvidence(k, s1, 'supports', `m14-${key}-g1`);
        await insEvidence(k, s2, 'refutes', `m14-${key}-g2`);
      } else {
        // M15.1：第 2 步会从授权来源抽取可验证片段；不足场景必须使用与问题无关的来源，避免被新证据补齐。
        const s1 = randomUUID();
        await db.query(
          `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type,
             canonical_url, title, summary, permitted_excerpt, visibility_scope, source_status, deleted_at)
           VALUES ($1,$2,$3,$4,'user','web',$5,$6,$7,$8,'agent','available',NULL)`,
          [s1, t, agentId, u, `https://example.com/m14/${key}/unrelated`, '无关的园艺资料', '与本问题无关的摘要', '只讨论浇水与土壤。'],
        );
        const k = await insKnowledge('i', 'candidate', `M14 ${key} 只有候选线索。`);
        await insEvidence(k, s1, 'supports', `m14-${key}-g1`);
      }
      const qRes = await apiCall('POST', '/research/questions', {
        question: `M14 ${key} 的核心结论是什么？`,
        stopCondition: '根据现有证据给出或保留未决',
      }, { 'X-Agent-Id': agentId });
      assert(qRes.status === 201 || qRes.status === 200, `M14：创建研究问题失败：${qRes.status} ${JSON.stringify(qRes.data)}`);
      return qRes.data.question.id;
    };
    const waitQuestionRow = async (qid, label) =>
      poll(
        async () => (await db.query(`SELECT id, agent_id, user_id, state, version, question, conclusion FROM research_questions WHERE id=$1 AND tenant_id=$2`, [qid, t])).rows[0] ?? null,
        (q) => q && !['open', 'researching'].includes(q.state),
        label,
        50_000,
      );
    const waitCandidateByDedupe = async (agentId, dedupeKey, label) =>
      poll(
        async () => (await db.query(
          `SELECT * FROM behavior_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 ORDER BY created_at DESC LIMIT 1`,
          [t, agentId, u, dedupeKey],
        )).rows[0] ?? null,
        (c) => !!c,
        label,
        50_000,
      );
    const waitShareMessage = async (qid, agentId, label) =>
      poll(
        async () => (await db.query(
          `SELECT m.id, m.meta, m.content, m.created_at
           FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE m.tenant_id=$1 AND c.user_id=$3 AND c.agent_id=$4
             AND c.deleted_at IS NULL AND m.deleted_at IS NULL
             AND m.meta->>'proactive'='true'
             AND m.meta->'proactiveContext'->'source'->>'id'=$2
           ORDER BY m.created_at DESC LIMIT 1`,
          [t, qid, u, agentId],
        )).rows[0] ?? null,
        (m) => !!m,
        label,
        55_000,
      );
    const makeContactCandidateAndDecision = async (agentId, opts = {}) => {
      const cid = randomUUID();
      const now = opts.now ?? new Date();
      await db.query(
        `INSERT INTO behavior_candidates(id, tenant_id, agent_id, user_id, visibility_scope, purpose, trigger_kind, trigger_type,
           trigger_ref, subject_type, contact_topic_key, dedupe_key, state, expires_at, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'private','contact','manual',$5,$6::jsonb,$7,$8,$9,'pending',$10,1,$11,$11)`,
        [
          cid, t, agentId, opts.userId ?? u, opts.triggerType ?? 'm14_manual', JSON.stringify(opts.triggerRef ?? {}),
          opts.subjectType ?? 'none', opts.topicKey ?? 'goal_follow_up', opts.dedupeKey ?? `m14-cand-${cid}`,
          new Date(now.getTime() + 2 * 3600_000), now,
        ],
      );
      const dec = await behaviorMod.decideBehaviorCandidate(t, cid, { now });
      assert(dec.decision?.id, `M14：候选决策失败：${JSON.stringify(dec)}`);
      // 删除自动入队的 decide/proactive job，避免 Worker 抢先执行；测试按需手工调用或仅验证清理。
      await db.query(`DELETE FROM jobs WHERE tenant_id=$1 AND payload->>'behaviorDecisionId'=$2`, [t, dec.decision.id]);
      await db.query(
        `DELETE FROM jobs WHERE tenant_id=$1 AND job_type='behavior.decide' AND aggregate_id=$2`,
        [t, cid],
      );
      return { candidateId: cid, decisionId: dec.decision.id, decision: dec.decision };
    };
    const otherUser = async (label, role = 'owner') => {
      const uid = randomUUID();
      const uname = `m14_${label}_${uid.slice(0, 8)}`;
      const ph = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [u])).rows[0]?.password_hash;
      await db.query(
        `INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,$5)`,
        [uid, t, uname, ph, role],
      );
      const res = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: uname, password }),
      });
      assert(res.ok, `M14：第二用户登录失败 ${res.status}`);
      const ck = cookieFrom(res);
      const j = await res.json();
      const call = async (method, path, body, extra = {}) => {
        const r = await fetch(`${BASE}/api${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', Cookie: ck, 'X-CSRF-Token': j.csrfToken, ...extra },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await r.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
        return { status: r.status, ok: r.ok, data };
      };
      return { uid, uname, call, csrfToken: j.csrfToken, cookie: ck };
    };

    try {
      // 1) 迁移台账/重跑 + 表/列/索引
      const led = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0037%'`);
      assert(led.rows.length === 1, `M14：schema_migrations 未记录 0037：${JSON.stringify(led.rows)}`);
      const migRerun = spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], {
        cwd: root, env: sharedEnv, encoding: 'utf8',
      });
      assert(migRerun.status === 0, `M14：0037 重跑迁移失败：${migRerun.stderr || migRerun.stdout}`);
      const tbl = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename='contact_controls'`);
      assert(tbl.rows.length === 1, 'M14：contact_controls 表缺失');
      const ccCols = await db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='contact_controls'`,
      );
      for (const c of ['id','tenant_id','agent_id','user_id','kind','topic_key','source_message_id','state','idempotency_key','created_at','updated_at','resumed_at']) {
        assert(ccCols.rows.some((r) => r.column_name === c), `M14：contact_controls 缺列 ${c}`);
      }
      const topicCol = await db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_candidates' AND column_name='contact_topic_key'`,
      );
      assert(topicCol.rows.length === 1, 'M14：behavior_candidates.contact_topic_key 缺失');
      const idx = (await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename IN ('contact_controls','behavior_candidates')`)).rows.map((r) => r.indexname);
      for (const name of ['contact_controls_active_uidx','contact_controls_idem_uidx','contact_controls_owner_idx','behavior_candidates_contact_topic_idx']) {
        assert(idx.includes(name), `M14：缺少索引 ${name}：${JSON.stringify(idx)}`);
      }

      // 2) answered 全链路：研究完成事件 → proactive-research-share → behavior decide → proactive.message（fake provider）
      const qAns = await seedResearch(aAns.id, 'answered', 'answered');
      const qAnsRow = await waitQuestionRow(qAns, 'M14 answered 研究完成');
      assert(qAnsRow.state === 'answered', `M14：answered 问题状态异常：${JSON.stringify(qAnsRow)}`);
      const ansEvent = await poll(
        async () => (await db.query(
          `SELECT event_id, aggregate_version, payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='research.question_completed' LIMIT 1`,
          [t, qAns],
        )).rows[0] ?? null,
        (e) => !!e,
        'M14 answered 领域事件',
        40_000,
      );
      assert(
        ansEvent.aggregate_version === qAnsRow.version && ansEvent.payload?.state === 'answered' && ansEvent.payload?.version === qAnsRow.version &&
          Object.keys(ansEvent.payload ?? {}).sort().join(',') === 'questionId,state,version',
        `M14：research.question_completed payload 不安全或版本不符：${JSON.stringify(ansEvent)}`,
      );
      const ansCand = await waitCandidateByDedupe(aAns.id, `research-share:${qAns}:v${qAnsRow.version}`, 'M14 answered 研究分享候选');
      assert(
        ansCand.purpose === 'contact' && ansCand.contact_topic_key === 'research_share' &&
          ansCand.trigger_type === 'research_question_completed' &&
          ansCand.trigger_ref?.researchQuestionId === qAns && ansCand.trigger_ref?.shareKind === 'research_answer' &&
          ansCand.trigger_ref?.version === qAnsRow.version && ansCand.trigger_ref?.state === 'answered',
        `M14：answered 研究分享候选字段异常：${JSON.stringify(ansCand)}`,
      );
      const ansMsg = await waitShareMessage(qAns, aAns.id, 'M14 answered 研究分享主动消息');
      const ansMeta = typeof ansMsg.meta === 'string' ? JSON.parse(ansMsg.meta) : ansMsg.meta;
      assert(
        ansMeta.proactive === true && ansMeta.reason && ansMeta.jobId &&
          ansMeta.proactiveContext?.version === 1 && ansMeta.proactiveContext?.topicKey === 'research_share' &&
          ansMeta.proactiveContext?.topicLabel === '研究结果分享' && ansMeta.proactiveContext?.shareKind === 'research_answer' &&
          ansMeta.proactiveContext?.source?.type === 'research_question' && ansMeta.proactiveContext?.source?.id === qAns &&
          ansMeta.proactiveContext?.whyNow === '你之前提出的研究问题刚刚有了结果',
        `M14：answered 主动消息 meta/proactiveContext 异常：${JSON.stringify(ansMeta)}`,
      );
      const ansEv = (await db.query(
        `SELECT payload FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='proactive.message.created' LIMIT 1`,
        [t, ansMsg.id],
      )).rows[0];
      assert(
        ansEv?.payload?.proactiveContext?.topicKey === 'research_share' &&
          ansEv?.payload?.proactiveContext?.shareKind === 'research_answer' &&
          ansEv?.payload?.proactiveContext?.source?.id === qAns,
        `M14：answered proactive.message.created 事件缺少 proactiveContext：${JSON.stringify(ansEv)}`,
      );
      const ansAudit = (await db.query(
        `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='proactive.share_candidate_created' AND metadata_redacted->>'questionId'=$2`,
        [t, qAns],
      )).rows[0].n;
      assert(ansAudit >= 1, 'M14：缺少 proactive.share_candidate_created 审计');
      const ansExec = (await db.query(
        `SELECT e.state, e.message_id, e.reason_code FROM behavior_executions e JOIN behavior_decisions d ON d.id=e.decision_id
         WHERE e.tenant_id=$1 AND e.message_id=$2 LIMIT 1`,
        [t, ansMsg.id],
      )).rows[0];
      assert(ansExec?.state === 'succeeded' && ansExec?.reason_code === 'CONTACT_SENT', `M14：answered 行为执行结果异常：${JSON.stringify(ansExec)}`);
      // 历史消息列表 DTO 同型 proactiveContext
      const ansConv = await chatMod.ensureCanonicalConversation(t, aAns.id, u);
      const ansList = await apiCall('GET', `/agents/${aAns.id}/conversation/messages?limit=50`, undefined, aAns.AH);
      assert(ansList.ok, `M14：读取消息列表失败：${ansList.status} ${JSON.stringify(ansList.data)}`);
      const listedAns = (ansList.data.items ?? []).find((m) => m.id === ansMsg.id);
      assert(
        listedAns?.proactiveContext?.topicKey === 'research_share' && listedAns?.proactiveContext?.source?.id === qAns,
        `M14：消息列表 proactiveContext 与 meta 不同型：${JSON.stringify(listedAns)}`,
      );
      assert(ansConv.id, 'M14：canonical conversation 缺失');

      // 3) conflicted 全链路：shareKind=research_conflict，whyNow 表达证据不一致
      const qCf = await seedResearch(aCf.id, 'conflicted', 'conflicted');
      const qCfRow = await waitQuestionRow(qCf, 'M14 conflicted 研究完成');
      assert(qCfRow.state === 'conflicted', `M14：conflicted 问题状态异常：${JSON.stringify(qCfRow)}`);
      const cfCand = await waitCandidateByDedupe(aCf.id, `research-share:${qCf}:v${qCfRow.version}`, 'M14 conflicted 研究分享候选');
      assert(
        cfCand.contact_topic_key === 'research_share' && cfCand.trigger_ref?.shareKind === 'research_conflict' &&
          cfCand.trigger_ref?.state === 'conflicted' && cfCand.trigger_ref?.version === qCfRow.version,
        `M14：conflicted 研究分享候选字段异常：${JSON.stringify(cfCand)}`,
      );
      const cfMsg = await waitShareMessage(qCf, aCf.id, 'M14 conflicted 研究分享主动消息');
      const cfMeta = typeof cfMsg.meta === 'string' ? JSON.parse(cfMsg.meta) : cfMsg.meta;
      assert(
        cfMeta.proactiveContext?.shareKind === 'research_conflict' &&
          cfMeta.proactiveContext?.topicKey === 'research_share' &&
          cfMeta.proactiveContext?.whyNow === '关于你之前的研究问题出现了不一致的证据',
        `M14：conflicted 主动消息上下文异常：${JSON.stringify(cfMeta)}`,
      );
      // 冲突/分歧不改变关系状态
      const cfRel = (await db.query(`SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aCf.id, u])).rows[0];
      assert(cfRel?.status === 'active', `M14：研究证据冲突后关系状态被改变：${JSON.stringify(cfRel)}`);

      // 4) insufficient 不发研究完成事件、不建候选、不发消息
      const qIns = await seedResearch(aIns.id, 'insufficient', 'insufficient');
      const qInsRow = await waitQuestionRow(qIns, 'M14 insufficient 研究完成');
      assert(qInsRow.state === 'insufficient', `M14：insufficient 问题状态异常：${JSON.stringify(qInsRow)}`);
      await new Promise((r) => setTimeout(r, 2500));
      const insEvCount = Number((await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='research.question_completed'`,
        [t, qIns],
      )).rows[0].n);
      const insCandCount = Number((await db.query(
        `SELECT count(*)::int AS n FROM behavior_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key LIKE $4`,
        [t, aIns.id, u, `research-share:${qIns}:%`],
      )).rows[0].n);
      assert(insEvCount === 0 && insCandCount === 0, `M14：insufficient 不应发事件/建候选：${JSON.stringify({ insEvCount, insCandCount })}`);

      // 5) awaiting_user 活跃 contact 候选时 CONTACT_BUSY：不合并、不重置、写抑制审计
      const busyCandId = randomUUID();
      await db.query(
        `INSERT INTO behavior_candidates(id, tenant_id, agent_id, user_id, visibility_scope, purpose, trigger_kind, trigger_type,
           dedupe_key, state, reason_code, expires_at, next_review_at, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'private','contact','manual','m14_busy_existing','m14-busy-existing','awaiting_user','PROPOSAL_CREATED',$5,$5,1,now(),now())`,
        [busyCandId, t, aBusy.id, u, new Date(Date.now() + 3600_000)],
      );
      const qBusy = await seedResearch(aBusy.id, 'busy', 'answered');
      const qBusyRow = await waitQuestionRow(qBusy, 'M14 busy 研究完成');
      assert(qBusyRow.state === 'answered', `M14：busy 研究未 answered：${JSON.stringify(qBusyRow)}`);
      await poll(
        async () => (await db.query(
          `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='proactive.share_suppressed'
             AND reason_code='CONTACT_BUSY' AND metadata_redacted->>'questionId'=$2`,
          [t, qBusy],
        )).rows[0].n,
        (n) => Number(n) >= 1,
        'M14 CONTACT_BUSY 抑制审计',
        45_000,
      );
      const busyCandAfter = (await db.query(`SELECT state, version, reason_code, updated_at FROM behavior_candidates WHERE id=$1`, [busyCandId])).rows[0];
      assert(busyCandAfter?.state === 'awaiting_user' && Number(busyCandAfter?.version) === 1, `M14：CONTACT_BUSY 误改已有候选：${JSON.stringify(busyCandAfter)}`);
      const busyNewCand = Number((await db.query(
        `SELECT count(*)::int AS n FROM behavior_candidates WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key LIKE $4`,
        [t, aBusy.id, u, `research-share:${qBusy}:%`],
      )).rows[0].n);
      assert(busyNewCand === 0, 'M14：CONTACT_BUSY 时仍创建了研究分享候选');
      const busyMsg = (await db.query(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.user_id=$2 AND c.agent_id=$4 AND m.meta->'proactiveContext'->'source'->>'id'=$3`,
        [t, u, qBusy, aBusy.id],
      )).rows[0].n;
      assert(Number(busyMsg) === 0, 'M14：CONTACT_BUSY 时仍写入主动消息');

      // 6-9) 控制 API/并发门禁/pause_all/时间线为确定性测试：暂时冻结后台 worker，避免调度竞态造成夹具漂移。
      workerProcess.kill('SIGSTOP');
      // 6) 控制 API：CSRF/owner/source/topic 校验、隔离、reduce 取消 pending job（含旧格式派生）、candidate 关闭
      const pConv = await chatMod.ensureCanonicalConversation(t, aPause.id, u);
      const mkAssistantMsg = async (convId, agentId, userId, content, meta) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, created_at) VALUES ($1,$2,$3,'assistant',$4,$5::jsonb,$6)`,
          [id, t, convId, content, JSON.stringify(meta), new Date()],
        );
        return id;
      };
      const srcReduce = await mkAssistantMsg(pConv.id, aPause.id, u, 'M14_SECRET_SOURCE_CONTENT', {
        proactive: true,
        proactiveContext: {
          version: 1,
          whyNow: '你之前提出的研究问题刚刚有了结果',
          source: { type: 'research_question', id: null, label: '研究结果分享' },
          topicKey: 'research_share',
          topicLabel: '研究结果分享',
          shareKind: 'research_answer',
        },
      });
      const nonProactiveMsg = await mkAssistantMsg(pConv.id, aPause.id, u, '普通助手消息', {});
      const cGoal = await mkAssistantMsg(pConv.id, aPause.id, u, '目标消息无主动标记', { proactive: true, goalId: randomUUID(), reason: 'goal_follow_up' });

      // 校验错误
      const noCsrf = await fetch(`${BASE}/api/contact-controls`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: headers().Cookie, 'X-Agent-Id': aPause.id },
        body: JSON.stringify({ kind: 'pause_all', clientRequestId: 'm14-no-csrf' }),
      });
      assert(noCsrf.status === 403, `M14：缺少 CSRF 应 403，实际 ${noCsrf.status}`);
      const member = await otherUser('member', 'member');
      const memberCall = await member.call('POST', '/contact-controls', { kind: 'pause_all', clientRequestId: 'm14-member' }, { 'X-Agent-Id': aPause.id });
      assert(memberCall.status === 403, `M14：member 应被 owner-only 拒绝：${memberCall.status} ${JSON.stringify(memberCall.data)}`);
      const badPauseTopic = await apiCall('POST', '/contact-controls', { kind: 'pause_all', topicKey: 'goal_follow_up', clientRequestId: 'm14-bad-pause' }, aPause.AH);
      assert(badPauseTopic.status === 400, `M14：pause_all 带 topicKey 应 400：${badPauseTopic.status} ${JSON.stringify(badPauseTopic.data)}`);
      const badReduceNoSrc = await apiCall('POST', '/contact-controls', { kind: 'reduce_topic', topicKey: 'research_share', clientRequestId: 'm14-bad-reduce' }, aPause.AH);
      assert(badReduceNoSrc.status === 400, `M14：reduce 缺 sourceMessageId 应 400：${badReduceNoSrc.status} ${JSON.stringify(badReduceNoSrc.data)}`);
      const mismatch = await apiCall('POST', '/contact-controls', { kind: 'reduce_topic', topicKey: 'goal_follow_up', sourceMessageId: srcReduce, clientRequestId: 'm14-mismatch' }, aPause.AH);
      assert(mismatch.status === 422 && mismatch.data?.error?.code === 'CONTACT_CONTROL_TOPIC_MISMATCH', `M14：topic 不匹配应 422：${mismatch.status} ${JSON.stringify(mismatch.data)}`);
      const badSource = await apiCall('POST', '/contact-controls', { kind: 'reduce_topic', topicKey: 'research_share', sourceMessageId: nonProactiveMsg, clientRequestId: 'm14-bad-source' }, aPause.AH);
      assert(badSource.status === 422 && badSource.data?.error?.code === 'CONTACT_CONTROL_SOURCE_INVALID', `M14：非主动源消息应 422：${badSource.status} ${JSON.stringify(badSource.data)}`);
      const missingSource = await apiCall('POST', '/contact-controls', { kind: 'reduce_topic', topicKey: 'research_share', sourceMessageId: randomUUID(), clientRequestId: 'm14-missing-source' }, aPause.AH);
      assert(missingSource.status === 404, `M14：不存在源消息应 404：${missingSource.status} ${JSON.stringify(missingSource.data)}`);

      // 构造 pending proactive jobs 与候选（旧格式/现代格式/跨用户隔离）
      const mkPendingCandidate = async (id, topicKey, state = 'pending') => {
        await db.query(
          `INSERT INTO behavior_candidates(id, tenant_id, agent_id, user_id, visibility_scope, purpose, trigger_kind, trigger_type,
             contact_topic_key, dedupe_key, state, expires_at, version, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'private','contact','manual','m14_control_cancel',$5,$6,$7,$8,1,now(),now())`,
          [id, t, aPause.id, u, topicKey, `m14-cancel-${id}`, state, new Date(Date.now() + 3600_000)],
        );
      };
      const mkDecision = async (id, candidateId, key) => {
        await db.query(
          `INSERT INTO behavior_decisions(id, tenant_id, candidate_id, decision_key, candidate_version, outcome, reason_code, policy_version, decided_at)
           VALUES ($1,$2,$3,$4,1,'contact','CONTACT_SENT','m14-test',now())`,
          [id, t, candidateId, key],
        );
      };
      const mkPendingJob = async (payload) => {
        const id = randomUUID();
        await db.query(
          `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, partition_key, idempotency_key, payload, priority, max_attempts, available_at, expires_at)
           VALUES ($1,$2,'proactive.message',$3,'m14-pending',$4,$5::jsonb,100,3,now() + interval '1 day', now() + interval '2 days')`,
          [id, t, u, `m14-pending-${id}`, JSON.stringify(payload)],
        );
        return id;
      };
      // 隔离夹具：清理前序主动消息用例遗留的 pending 任务，避免 pause_all 计数受调度时序影响。
      await db.query(`UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, updated_at=now() WHERE tenant_id=$1 AND job_type='proactive.message' AND status='pending'`, [t]);
      const cGoalPending = randomUUID(); const cSharePending = randomUUID(); const cOtherTopicPending = randomUUID();
      await mkPendingCandidate(cGoalPending, 'goal_follow_up', 'pending');
      await mkPendingCandidate(cSharePending, 'research_share', 'pending');
      await mkPendingCandidate(cOtherTopicPending, 'relationship_checkin', 'pending');
      const dGoal = randomUUID(); const dShare = randomUUID();
      await mkDecision(dGoal, cGoalPending, `m14-d-goal-${dGoal}`);
      await mkDecision(dShare, cSharePending, `m14-d-share-${dShare}`);
      const jobOldShare = await mkPendingJob({ agentId: aPause.id, userId: u, behaviorDecisionId: dGoal }); // 旧格式，派生 goal_follow_up
      const jobModernShare = await mkPendingJob({ agentId: aPause.id, userId: u, behaviorDecisionId: dShare, topicKey: 'research_share' });
      const jobPayloadTopic = await mkPendingJob({ agentId: aPause.id, userId: u, topicKey: 'research_share' });
      const jobOtherAgent = await mkPendingJob({ agentId: aAns.id, userId: u, topicKey: 'research_share' });
      const jobGoalKeep = await mkPendingJob({ agentId: aPause.id, userId: u, topicKey: 'goal_follow_up' });
      const jobLegacyNoIds = await mkPendingJob({ behaviorDecisionId: dShare }); // 旧格式缺 agent/user，经 decision→candidate 派生 research_share

      // 跨用户隔离：第二 owner 不能读取/恢复本用户控制，且其 control 不出现在本用户列表
      const user2 = await otherUser('iso', 'owner');
      const otherControlId = randomUUID();
      await db.query(
        `INSERT INTO contact_controls(id, tenant_id, agent_id, user_id, kind, topic_key, idempotency_key, state)
         VALUES ($1,$2,$3,$4,'pause_all',NULL,'m14-other-user-control','active')`,
        [otherControlId, t, aPause.id, user2.uid],
      );
      const isoGet = await user2.call('GET', '/contact-controls?state=active&limit=50', undefined, { 'X-Agent-Id': aPause.id });
      assert(
        isoGet.ok && isoGet.data.items.length === 1 && isoGet.data.items[0].id === otherControlId,
        `M14：跨用户联系控制列表隔离异常：${JSON.stringify(isoGet.data)}`,
      );
      const isoAll = await user2.call('GET', '/contact-controls?state=all&limit=50', undefined, { 'X-Agent-Id': aPause.id });
      assert(
        isoAll.ok && isoAll.data.items.length === 1 && isoAll.data.items[0].id === otherControlId,
        `M14：跨用户联系控制历史列表泄漏：${JSON.stringify(isoAll.data)}`,
      );
      const isoResume = await user2.call('POST', `/contact-controls/${otherControlId}/resume`, { clientRequestId: 'm14-iso-resume' }, { 'X-Agent-Id': aPause.id });
      // otherControlId 属于 user2，故该调用应成功；真正跨用户恢复应 404（用稍后创建的 u control 验证）
      assert(isoResume.ok, `M14：本人恢复自己的控制失败：${isoResume.status} ${JSON.stringify(isoResume.data)}`);

      const reduceRes = await apiCall('POST', '/contact-controls', {
        kind: 'reduce_topic', topicKey: 'research_share', sourceMessageId: srcReduce, clientRequestId: 'm14-reduce-1',
      }, aPause.AH);
      assert(reduceRes.status === 201 && reduceRes.data?.control?.id && reduceRes.data?.created === true, `M14：创建 reduce 控制失败：${reduceRes.status} ${JSON.stringify(reduceRes.data)}`);
      const reduceId = reduceRes.data.control.id;
      assert(
        Number(reduceRes.data.cancelledJobCount) === 3 && Number(reduceRes.data.closedCandidateCount) === 1,
        `M14：reduce 取消/关闭计数异常：${JSON.stringify(reduceRes.data)}`,
      );
      const jobStatuses = async (ids) => Object.fromEntries(
        (await db.query(`SELECT id, status FROM jobs WHERE id = ANY($1::uuid[])`, [ids])).rows.map((r) => [r.id, r.status]),
      );
      const js1 = await jobStatuses([jobOldShare, jobModernShare, jobPayloadTopic, jobOtherAgent, jobGoalKeep, jobLegacyNoIds]);
      assert(
        js1[jobModernShare] === 'cancelled' && js1[jobPayloadTopic] === 'cancelled' && js1[jobLegacyNoIds] === 'cancelled' &&
          js1[jobOldShare] === 'pending' && js1[jobGoalKeep] === 'pending' && js1[jobOtherAgent] === 'pending',
        `M14：reduce 取消 job 范围错误：${JSON.stringify(js1)}`,
      );
      const candStates = Object.fromEntries(
        (await db.query(`SELECT id, state, reason_code FROM behavior_candidates WHERE id = ANY($1::uuid[])`, [[cGoalPending, cSharePending, cOtherTopicPending]])).rows.map((r) => [r.id, r]),
      );
      assert(
        candStates[cSharePending]?.state === 'closed' && candStates[cSharePending]?.reason_code === 'TOPIC_REDUCED' &&
          candStates[cGoalPending]?.state === 'pending' && candStates[cOtherTopicPending]?.state === 'pending',
        `M14：reduce 关闭候选范围错误：${JSON.stringify(candStates)}`,
      );
      const closedAudit = Number((await db.query(
        `SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='behavior.candidate_closed' AND target_id=$2`,
        [t, cSharePending],
      )).rows[0].n);
      assert(closedAudit >= 1, 'M14：关闭候选缺少 behavior.candidate_closed 审计');
      const reduceDup = await apiCall('POST', '/contact-controls', {
        kind: 'reduce_topic', topicKey: 'research_share', sourceMessageId: srcReduce, clientRequestId: 'm14-reduce-1',
      }, aPause.AH);
      assert(reduceDup.ok && reduceDup.data?.control?.id === reduceId && reduceDup.data?.created === false, `M14：联系控制 clientRequestId 幂等失败：${reduceDup.status} ${JSON.stringify(reduceDup.data)}`);
      const listActive = await apiCall('GET', '/contact-controls?state=active&limit=50', undefined, aPause.AH);
      assert(listActive.ok && listActive.data.items.some((c) => c.id === reduceId && c.kind === 'reduce_topic' && c.topicKey === 'research_share'), `M14：列表未包含 active reduce 控制：${JSON.stringify(listActive.data)}`);
      const listPage = await apiCall('GET', '/contact-controls?state=all&limit=1', undefined, aPause.AH);
      assert(listPage.ok && listPage.data.items.length === 1, `M14：联系控制分页 limit 异常：${JSON.stringify(listPage.data)}`);
      const crossResume = await user2.call('POST', `/contact-controls/${reduceId}/resume`, { clientRequestId: 'm14-cross-resume' }, { 'X-Agent-Id': aPause.id });
      assert(crossResume.status === 404 && crossResume.data?.error?.code === 'CONTACT_CONTROL_NOT_FOUND', `M14：跨用户恢复应 404：${crossResume.status} ${JSON.stringify(crossResume.data)}`);
      const resume1 = await apiCall('POST', `/contact-controls/${reduceId}/resume`, { clientRequestId: 'm14-resume-1' }, aPause.AH);
      assert(resume1.ok && resume1.data?.control?.state === 'resumed' && resume1.data?.changed === true, `M14：恢复 reduce 控制失败：${resume1.status} ${JSON.stringify(resume1.data)}`);
      const resume2 = await apiCall('POST', `/contact-controls/${reduceId}/resume`, { clientRequestId: 'm14-resume-2' }, aPause.AH);
      assert(resume2.ok && resume2.data?.changed === false && resume2.data?.control?.state === 'resumed', 'M14：重复恢复应幂等 changed=false');
      const resumedEv = Number((await db.query(
        `SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND aggregate_id=$2 AND event_type='contact_control.resumed'`,
        [t, reduceId],
      )).rows[0].n);
      assert(resumedEv === 1, `M14：contact_control.resumed 事件应唯一，实际 ${resumedEv}`);

      // 7) 第 3 层门禁：并发控制（最终事务拿到 contact lock 后复检）→ 跳过 CONTACT_PAUSED、释放预留、无消息
      const fcGoalId = randomUUID();
      await db.query(
        `INSERT INTO goals(id, tenant_id, agent_id, user_id, origin, motivation, state, title)
         VALUES ($1,$2,$3,$4,'user_request','user_request','active','M14 final guard 目标')`,
        [fcGoalId, t, aPause.id, u],
      );
      const fc = await makeContactCandidateAndDecision(aPause.id, { topicKey: 'goal_follow_up', triggerType: 'm14_final_guard' });
      const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await locker.connect();
      const finalCtlId = randomUUID();
      try {
        await locker.query('BEGIN');
        await locker.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`contact-control:${t}:${aPause.id}:${u}`]);
        await locker.query(
          `INSERT INTO contact_controls(id, tenant_id, agent_id, user_id, kind, topic_key, idempotency_key, state)
           VALUES ($1,$2,$3,$4,'pause_all',NULL,'m14-final-concurrency','active')`,
          [finalCtlId, t, aPause.id, u],
        );
        // 此时控制未提交：预检看不到；模型调用完成后最终事务会在 contact lock 上等待。
        const finalPromise = proactiveMod.runProactiveMessage(t, {
          agentId: aPause.id, userId: u, jobId: randomUUID(), behaviorDecisionId: fc.decisionId, goalId: fcGoalId,
        });
        await new Promise((r) => setTimeout(r, 500));
        await locker.query('COMMIT');
        const finalOut = await finalPromise;
        assert(finalOut.status === 'skipped' && finalOut.reasonCode === 'CONTACT_PAUSED', `M14：最终事务并发控制未跳过 CONTACT_PAUSED：${JSON.stringify(finalOut)}`);
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end().catch(() => undefined);
      }
      const fcExec = (await db.query(`SELECT state, reason_code, message_id FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2`, [t, fc.decisionId])).rows[0];
      const fcCand = (await db.query(`SELECT state, reason_code FROM behavior_candidates WHERE id=$1`, [fc.candidateId])).rows[0];
      const fcRes = (await db.query(`SELECT state FROM behavior_reservations WHERE tenant_id=$1 AND decision_id=$2`, [t, fc.decisionId])).rows[0];
      assert(
        fcExec?.state === 'skipped' && fcExec?.reason_code === 'CONTACT_PAUSED' && fcExec?.message_id === null &&
          fcCand?.state === 'closed' && fcRes?.state === 'released',
        `M14：最终门禁跳过终态/预留异常：${JSON.stringify({ exec: fcExec, cand: fcCand, res: fcRes })}`,
      );
      const fcSkipAudit = (await db.query(
        `SELECT metadata_redacted FROM audit_records WHERE tenant_id=$1 AND action='proactive.message.skipped' AND reason_code='CONTACT_PAUSED' AND target_id=$2 AND created_at > now() - interval '2 minutes' ORDER BY created_at DESC LIMIT 1`,
        [t, u],
      )).rows[0];
      assert(fcSkipAudit?.metadata_redacted?.phase === 'final', `M14：最终门禁跳过审计 phase!=final：${JSON.stringify(fcSkipAudit)}`);
      // 释放直接写入的 pause_all 控制，避免占用 active 唯一索引，后续走 API 创建 pause_all。
      const resumeFinal = await apiCall('POST', `/contact-controls/${finalCtlId}/resume`, { clientRequestId: 'm14-resume-final' }, aPause.AH);
      assert(resumeFinal.ok && resumeFinal.data?.control?.state === 'resumed' && resumeFinal.data?.changed === true, `M14：恢复并发控制失败：${resumeFinal.status} ${JSON.stringify(resumeFinal.data)}`);

      // 8) pause_all：取消全部匹配 pair 的 pending job、关闭 pending/deferred contact 候选；跨 agent 不误取消
      const pendingContactBeforePause = Number((await db.query(
        `SELECT count(*)::int AS n FROM behavior_candidates
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact' AND state IN ('pending','deferred')`,
        [t, aPause.id, u],
      )).rows[0].n);
      assert(pendingContactBeforePause >= 2, `M14：pause_all 前待关闭候选不足：${pendingContactBeforePause}`);
      const pauseRes = await apiCall('POST', '/contact-controls', {
        kind: 'pause_all', sourceMessageId: srcReduce, clientRequestId: 'm14-pause-1',
      }, aPause.AH);
      assert(pauseRes.status === 201 && pauseRes.data?.control?.kind === 'pause_all' && Number(pauseRes.data?.cancelledJobCount) === 2 && Number(pauseRes.data?.closedCandidateCount) === pendingContactBeforePause, `M14：pause_all 汇总异常：${pauseRes.status} ${JSON.stringify({ pendingContactBeforePause, data: pauseRes.data })}`);
      const pauseId = pauseRes.data.control.id;
      const pageAfterPause = await apiCall('GET', '/contact-controls?state=all&limit=1', undefined, aPause.AH);
      assert(
        pageAfterPause.ok && pageAfterPause.data.items.length === 1 && typeof pageAfterPause.data.nextCursor === 'string',
        `M14：联系控制分页游标异常：${JSON.stringify(pageAfterPause.data)}`,
      );
      const js2 = await jobStatuses([jobOldShare, jobGoalKeep, jobOtherAgent]);
      assert(js2[jobOldShare] === 'cancelled' && js2[jobGoalKeep] === 'cancelled' && js2[jobOtherAgent] === 'pending', `M14：pause_all 取消范围错误：${JSON.stringify(js2)}`);
      const cs2 = (await db.query(`SELECT id, state FROM behavior_candidates WHERE id = ANY($1::uuid[])`, [[cGoalPending, cOtherTopicPending]])).rows;
      assert(cs2.every((r) => r.state === 'closed'), `M14：pause_all 未关闭全部 contact 候选：${JSON.stringify(cs2)}`);
      // 清理手造未使用 job，避免后续干扰
      await db.query(`UPDATE jobs SET status='cancelled', updated_at=now() WHERE id=$1 AND status='pending'`, [jobOtherAgent]);

      // 9) 时间线：contact_control 创建/恢复、proactive requested/created/skipped，且不泄漏正文
      const tl = await apiCall('GET', '/growth/timeline?types=contact_control,proactive&limit=100', undefined, aPause.AH);
      assert(tl.ok && Array.isArray(tl.data.items), `M14：时间线请求失败：${tl.status} ${JSON.stringify(tl.data)}`);
      const tlItems = tl.data.items;
      assert(
        tlItems.some((it) => it.kind === 'contact_control' && it.resultCode === 'created') &&
          tlItems.some((it) => it.kind === 'contact_control' && it.resultCode === 'resumed') &&
          tlItems.some((it) => it.kind === 'proactive' && it.resultCode === 'skipped' && it.phase === 'skipped'),
        `M14：时间线条目缺失：${JSON.stringify(tlItems.map((i) => [i.kind, i.resultCode, i.phase]))}`,
      );
      const tlText = JSON.stringify(tlItems);
      assert(!tlText.includes('M14_SECRET_SOURCE_CONTENT'), 'M14：时间线泄漏联系控制源消息正文');
      const ansTl = await apiCall('GET', '/growth/timeline?types=proactive&limit=100', undefined, aAns.AH);
      assert(
        ansTl.ok &&
          ansTl.data.items.some((it) => it.resultCode === 'requested' && it.phase === 'attempted') &&
          ansTl.data.items.some((it) => it.resultCode === 'created' && it.phase === 'completed' && String(it.summary ?? '').includes('研究结果分享')),
        `M14：answered 主动消息时间线 requested/created 区分异常：${JSON.stringify(ansTl.data?.items?.slice?.(0, 5))}`,
      );

      workerProcess.kill('SIGCONT');
      // 10) 关系清理/guard：Agent 不得因 no_reply 暂停关系；用户暂停清理 job/候选且不建 control；恢复不补发
      const relBefore = (await db.query(`SELECT id, status, version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aRel.id, u])).rows[0];
      let guardDenied = false;
      try {
        await goalRelMod.transitionRelationshipInTx(db, {
          tenantId: t, agentId: aRel.id, userId: u, toState: 'paused_by_user', expectedVersion: Number(relBefore.version),
          actorType: 'agent_runtime', reason: 'no_reply',
        });
      } catch { guardDenied = true; }
      assert(guardDenied, 'M14：Agent 因 no_reply 暂停关系未被 guard 拒绝');
      const relAfterDenied = (await db.query(`SELECT status, version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aRel.id, u])).rows[0];
      assert(relAfterDenied?.status === 'active' && Number(relAfterDenied?.version) === Number(relBefore.version), 'M14：guard 拒绝后关系仍被修改');
      const relCandId = randomUUID(); const relDecisionId = randomUUID();
      await db.query(
        `INSERT INTO behavior_candidates(id, tenant_id, agent_id, user_id, visibility_scope, purpose, trigger_kind, trigger_type,
           contact_topic_key, dedupe_key, state, expires_at, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'private','contact','manual','m14_rel_cleanup','goal_follow_up',$5,'pending',$6,1,now(),now())`,
        [relCandId, t, aRel.id, u, `m14-rel-${relCandId}`, new Date(Date.now() + 3600_000)],
      );
      await mkDecision(relDecisionId, relCandId, `m14-rel-dec-${relDecisionId}`);
      const relJobId = await mkPendingJob({ agentId: aRel.id, userId: u, behaviorDecisionId: relDecisionId });
      const relBeforePause = (await db.query(`SELECT version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aRel.id, u])).rows[0];
      const relPause = await apiCall('POST', '/relationship/transitions', { toState: 'paused_by_user', expectedVersion: Number(relBeforePause.version) }, aRel.AH);
      assert(relPause.ok, `M14：用户暂停关系失败：${relPause.status} ${JSON.stringify(relPause.data)}`);
      const relJobAfter = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [relJobId])).rows[0];
      const relCandAfter = (await db.query(`SELECT state, reason_code FROM behavior_candidates WHERE id=$1`, [relCandId])).rows[0];
      const relControls = Number((await db.query(`SELECT count(*)::int AS n FROM contact_controls WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aRel.id, u])).rows[0].n);
      assert(relJobAfter?.status === 'cancelled' && relCandAfter?.state === 'closed' && relCandAfter?.reason_code === 'RELATIONSHIP_PAUSED' && relControls === 0, `M14：关系暂停清理异常：${JSON.stringify({ job: relJobAfter, cand: relCandAfter, relControls })}`);
      const relResume = await apiCall('POST', '/relationship/transitions', { toState: 'active', expectedVersion: Number(relBeforePause.version) + 1 }, aRel.AH);
      assert(relResume.ok, `M14：恢复关系失败：${relResume.status} ${JSON.stringify(relResume.data)}`);
      const relJobResumed = (await db.query(`SELECT status FROM jobs WHERE id=$1`, [relJobId])).rows[0];
      const relNewJobs = Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='proactive.message' AND status='pending' AND payload->>'agentId'=$2`, [t, aRel.id])).rows[0].n);
      assert(relJobResumed?.status === 'cancelled' && relNewJobs === 0, 'M14：恢复关系后补发/复活了主动消息 job');

      // 7 天未回复（隔离租户）关系不变
      const t7 = randomUUID(); const a7 = randomUUID(); const u7 = randomUUID();
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M14 七天未回复')`, [t7]);
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'!m14_7d','owner')`, [u7, t7, `m14_7d_${u7.slice(0, 8)}`]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M14 七天伙伴')`, [a7, t7]);
      await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`, [randomUUID(), t7, a7, u7]);
      await db.query(
        `INSERT INTO app_settings(tenant_id, key, value, updated_at) VALUES ($1,'proactive',$2::jsonb,now())`,
        [t7, JSON.stringify({ enabled: true, quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' }, dailyLimit: 5, minIntervalMinutes: 0 })],
      );
      await schedulerMod.scanSchedulesForTenant(db, t7, new Date(Date.now() + 7 * 24 * 3600_000));
      const rel7 = (await db.query(`SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t7, a7, u7])).rows[0];
      assert(rel7?.status === 'active', `M14：7 天未回复后关系被自动改变：${JSON.stringify(rel7)}`);

      // 反馈不修改关系状态（M13 语义保持不变）
      const feedbackOnProactive = await apiCall('POST', `/messages/${ansMsg.id}/feedback`, { signal: 'negative', clientRequestId: 'm14-feedback-no-rel' }, aAns.AH);
      assert(feedbackOnProactive.ok, `M14：对主动消息提交反馈失败：${feedbackOnProactive.status} ${JSON.stringify(feedbackOnProactive.data)}`);
      const ansRelAfterFeedback = (await db.query(`SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`, [t, aAns.id, u])).rows[0];
      assert(ansRelAfterFeedback?.status === 'active', `M14：普通反馈改变了关系状态：${JSON.stringify(ansRelAfterFeedback)}`);

      // 11) 隐私：导出 contact_controls 只含本人数据；源消息删除保留控制并 SET NULL；账户/伙伴删除清理计数与零残留
      const expReq = await apiCall('POST', '/privacy/exports', { types: ['contact_controls'] });
      assert(expReq.status === 202 && expReq.data?.id, `M14：创建 contact_controls 导出失败：${expReq.status} ${JSON.stringify(expReq.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/exports'),
        (r) => r.ok && r.data.items.some((x) => x.id === expReq.data.id && x.status === 'succeeded'),
        'M14 contact_controls 导出完成',
        30_000,
      );
      const expDl = await fetch(`${BASE}/api/privacy/exports/${expReq.data.id}/download`, { headers: headers() });
      assert(expDl.ok, `M14：下载导出失败 ${expDl.status}`);
      const expJson = await expDl.json();
      assert(Array.isArray(expJson.contactControls), `M14：导出缺少 contactControls 分区：${JSON.stringify(Object.keys(expJson))}`);
      assert(
        expJson.contactControls.some((c) => c.id === pauseId) && !expJson.contactControls.some((c) => c.id === otherControlId),
        `M14：导出 contactControls 范围异常：${JSON.stringify(expJson.contactControls)}`,
      );
      assert(!JSON.stringify(expJson).includes('M14_SECRET_SOURCE_CONTENT'), 'M14：导出泄漏源消息正文');

      // 源消息删除后控制保留且 source_message_id SET NULL
      const tmpConv = await chatMod.ensureCanonicalConversation(t, aPriv.id, u);
      const tmpSrc = await mkAssistantMsg(tmpConv.id, aPriv.id, u, '临时源消息', {
        proactive: true,
        proactiveContext: { version: 1, whyNow: '来源时间', source: { type: 'behavior', id: null, label: '主动关心' }, topicKey: 'proactive_contact', topicLabel: '主动关心' },
      });
      const tmpCtl = await apiCall('POST', '/contact-controls', { kind: 'reduce_topic', topicKey: 'proactive_contact', sourceMessageId: tmpSrc, clientRequestId: 'm14-src-delete' }, aPriv.AH);
      assert(tmpCtl.status === 201, `M14：创建临时控制失败：${tmpCtl.status} ${JSON.stringify(tmpCtl.data)}`);
      await db.query(`DELETE FROM messages WHERE id=$1 AND tenant_id=$2`, [tmpSrc, t]);
      const keptCtl = (await db.query(`SELECT state, source_message_id FROM contact_controls WHERE id=$1`, [tmpCtl.data.control.id])).rows[0];
      assert(keptCtl?.state === 'active' && keptCtl?.source_message_id === null, `M14：源消息删除后控制未保留或未 SET NULL：${JSON.stringify(keptCtl)}`);

      // 伙伴删除清理 contact_controls 并回执计数（真实 DELETE /agents/:id 路由）
      const delAgent = await apiCall('DELETE', `/agents/${aPriv.id}`, { confirmName: aPriv.name });
      assert(delAgent.status === 202 && delAgent.data?.id, `M14：删除伙伴请求失败：${delAgent.status} ${JSON.stringify(delAgent.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/deletions'),
        (r) => r.ok && r.data.items.some((x) => x.id === delAgent.data.id && x.status === 'completed'),
        'M14 伙伴删除完成',
        45_000,
      );
      const remPartner = Number((await db.query(`SELECT count(*)::int AS n FROM contact_controls WHERE tenant_id=$1 AND agent_id=$2`, [t, aPriv.id])).rows[0].n);
      const partnerReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delAgent.data.id, t])).rows[0]?.receipt;
      assert(remPartner === 0 && Number(partnerReceipt?.counts?.contactControls ?? 0) >= 1, `M14：伙伴删除联系控制残留/计数异常：${JSON.stringify({ remPartner, counts: partnerReceipt?.counts })}`);

      // 账户级删除清理 contact_controls 并回执计数
      const uDel = randomUUID(); const aDel = randomUUID(); const delCtlId = randomUUID();
      const phDel = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [u])).rows[0].password_hash;
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [uDel, t, `m14_del_${uDel.slice(0, 8)}`, phDel]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M14 删除账户伙伴')`, [aDel, t]);
      await db.query(
        `INSERT INTO contact_controls(id, tenant_id, agent_id, user_id, kind, topic_key, idempotency_key, state)
         VALUES ($1,$2,$3,$4,'pause_all',NULL,'m14-account-delete','active')`,
        [delCtlId, t, aDel, uDel],
      );
      const delReq = await deletionMod.requestDeletion(t, uDel, { types: ['all'], all: true });
      await deletionMod.propagateDeletion(delReq.id);
      const remUser = Number((await db.query(`SELECT count(*)::int AS n FROM contact_controls WHERE tenant_id=$1 AND user_id=$2`, [t, uDel])).rows[0].n);
      const userReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delReq.id, t])).rows[0]?.receipt;
      assert(remUser === 0 && Number(userReceipt?.counts?.contactControls ?? 0) >= 1, `M14：账户删除联系控制残留/计数异常：${JSON.stringify({ remUser, counts: userReceipt?.counts })}`);
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  }


  // ---------- 5.19) M15 单次采集/声明/实时会话/迟到丢弃/设备模拟器/删除传播（真实 PostgreSQL + Worker；fake 多模态能力，非真实推理） ----------
  {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const mod = (p) => import(pathToFileURL(join(root, p)).href);
    const chatMod = await mod('apps/server/dist/domain/chat-service.js');
    const agentSvc = await mod('apps/server/dist/domain/agent-service.js');
    const deletionMod = await mod('apps/server/dist/privacy/deletion-service.js');
    const mediaSvc = await mod('apps/server/dist/media/media-service.js');
    const claimsSvc = await mod('apps/server/dist/media/media-claims-service.js');
    const sessionSvc = await mod('apps/server/dist/media/media-session-service.js');
    const sessionWorker = await mod('apps/server/dist/media/media-session-worker.js');
    const ttsSvc = await mod('apps/server/dist/media/media-session-tts-service.js');
    const simSvc = await mod('apps/server/dist/device/device-simulator-service.js');
    const poolMod = await mod('apps/server/dist/db/pool.js');
    const fsMod = await import('node:fs');
    const t = me.data.tenantId;
    const u = me.data.user.id;

    const makeWav = (ms = 1000, sr = 8000) => {
      const samples = Math.floor((sr * ms) / 1000);
      const buf = Buffer.alloc(44 + samples * 2);
      buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
      buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
      buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
      // 合成语音分片含可听正弦波，避免命中 B5 静音跳过（静音跳过由 9.11 单独覆盖）。
      for (let i = 0; i < samples; i++) {
        const v = Math.round(Math.sin((i / sr) * 2 * Math.PI * 440) * 0.25 * 32767);
        buf.writeInt16LE(v, 44 + i * 2);
      }
      return buf;
    };
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11), Buffer.from([0xff, 0xd9])]);
    const mkAgent = async (label) => {
      const name = `M15 ${label} ${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 900 + 100)}`;
      const created = await agentSvc.createAgent(t, u, { name }, null);
      return { id: created.id, name, AH: { 'X-Agent-Id': created.id } };
    };
    const a = await mkAgent('感知主');
    const aOther = await mkAgent('越权对照');
    const conv = await chatMod.ensureCanonicalConversation(t, a.id, u);
    const uploadMultipart = async (path, buf, filename, extraHeaders = {}) => {
      const form = new FormData();
      form.append('file', new Blob([buf]), filename);
      const res = await fetch(`${BASE}/api${path}`, {
        method: 'POST',
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
          ...extraHeaders,
        },
        body: form,
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
      return { status: res.status, ok: res.ok, data };
    };
    const insertConsent = async (tenantId, userId, scopes) => {
      const cid = randomUUID();
      await db.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         VALUES ($1,$2,$3,$4::text[],'M15 媒体集成同意','{}'::text[],'approved_cloud','standard')`,
        [cid, tenantId, userId, scopes],
      );
      return cid;
    };

    // M15 fake 多模态能力路由（仅集成测试 fake 连接，不代表真实视觉/语音推理 provider）
    const m15FakeConn = randomUUID();
    await db.query(
      `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
       VALUES ($1,$2,'m15-fake-multimodal','M15 Fake 多模态连接','fake','["vision.analyze","audio.transcribe"]'::jsonb,'{}'::jsonb)`,
      [m15FakeConn, t],
    );
    for (const cap of ['vision.analyze', 'audio.transcribe']) {
      await db.query(
        `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
         VALUES ($1,$2,$3,$4,$5,$6,true)`,
        [randomUUID(), t, `m15-${cap}`, cap, m15FakeConn, cap === 'vision.analyze' ? 'fake-vision' : 'fake-audio-transcribe'],
      );
    }
    // M15 fake TTS 能力路由（仅集成测试 fake 连接，延迟可控；真实 TTS provider 未配置，不代表真实语音合成）
    const m15FakeTtsConn = randomUUID();
    await db.query(
      `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
       VALUES ($1,$2,'m15-fake-tts','M15 Fake TTS 连接','fake','["audio.synthesize"]'::jsonb,'{"fakeAudioDelayMs":150,"fakeAudioDurationMs":420}'::jsonb)`,
      [m15FakeTtsConn, t],
    );
    try {
      // 1) 迁移 0038/0039 台账/幂等重跑 + 真实表列索引
      const led = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0038%'`);
      assert(led.rows.length === 1, `M15：schema_migrations 未记录 0038：${JSON.stringify(led.rows)}`);
      const led39 = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0039%'`);
      assert(led39.rows.length === 1, `M15：schema_migrations 未记录 0039：${JSON.stringify(led39.rows)}`);
      const migRerun = spawnSync(process.execPath, [join(root, 'apps/server/dist/db/migrate.js')], { cwd: root, env: sharedEnv, encoding: 'utf8' });
      assert(migRerun.status === 0, `M15：0038/0039 重跑迁移失败：${migRerun.stderr || migRerun.stdout}`);
      const mcols = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='media_objects' AND column_name IN ('capture_source','capture_purpose')`);
      assert(mcols.rows.length === 2, 'M15：media_objects 缺少 capture_source/capture_purpose');
      const ttsCols = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='media_session_tts_requests' AND column_name IN ('session_id','turn_id','epoch','state','media_id','reason')`);
      assert(ttsCols.rows.length === 6, `M15：media_session_tts_requests 列缺失：${JSON.stringify(ttsCols.rows)}`);
      for (const tbl of ['media_claims','media_sessions','media_session_chunks','media_session_turns','media_session_tts_requests','device_simulators','device_simulator_commands']) {
        const r = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename=$1`, [tbl]);
        assert(r.rows.length === 1, `M15：缺少表 ${tbl}`);
      }
      const idxs = (await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public'`)).rows.map((r) => r.indexname);
      for (const name of ['media_sessions_one_active_uidx','media_claims_media_idx','device_simulator_commands_sim_idx','media_session_tts_session_idx','media_session_tts_turn_idx','media_session_tts_turn_active_uidx']) {
        assert(idxs.includes(name), `M15：缺少索引 ${name}`);
      }

      // 2) 单次采集上传（真实 multipart 路由）+ 捕捉参数/魔数校验 + 声明/推断区分
      const cAudioConsent = await insertConsent(t, u, ['media.audio', 'media.image', 'cloud.llm']);
      const mediaOne = await uploadMultipart(
        `/media?retentionClass=session&conversationId=${conv.id}&captureSource=camera&capturePurpose=chat`,
        jpeg, 'camera.jpg', a.AH,
      );
      assert(mediaOne.status === 201 && mediaOne.data?.media?.captureSource === 'camera', `M15：相机采集上传失败：${mediaOne.status} ${JSON.stringify(mediaOne.data)}`);
      const mediaId = mediaOne.data.media.mediaId;
      const badCombo = await uploadMultipart(
        `/media?retentionClass=session&conversationId=${conv.id}&captureSource=microphone&capturePurpose=chat`,
        jpeg, 'bad.jpg', a.AH,
      );
      assert(badCombo.status === 422 && badCombo.data?.error?.code === 'MEDIA_CAPTURE_INVALID', `M15：非法采集组合未拒绝：${badCombo.status} ${JSON.stringify(badCombo.data)}`);
      const badMagic = await uploadMultipart(
        `/media?retentionClass=session&conversationId=${conv.id}&captureSource=camera&capturePurpose=chat`,
        Buffer.from('not-an-image'), 'fake.jpg', a.AH,
      );
      assert(badMagic.status === 415 && badMagic.data?.error?.code === 'MEDIA_UNSUPPORTED', `M15：伪造图片魔数未拒绝：${badMagic.status} ${JSON.stringify(badMagic.data)}`);
      const crossMeta = await apiCall('GET', `/media/${mediaId}/meta`, undefined, aOther.AH);
      assert(crossMeta.status === 404, `M15：非归属伙伴可读取媒体元数据：${crossMeta.status}`);

      const claimRes = await apiCall('POST', `/media/${mediaId}/claims`, { text: 'M15 用户说明：这是客厅台灯' }, a.AH);
      assert(claimRes.status === 201 && claimRes.data?.claim?.text?.includes('客厅台灯'), `M15：创建用户说明失败：${claimRes.status} ${JSON.stringify(claimRes.data)}`);
      const obsInfId = randomUUID();
      await db.query(
        `INSERT INTO observations(id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
           provenance_type, source_ref, confidence, observed_at, privacy_scope, retention_class, consent_ref,
           raw_object_ref, provenance_source, provenance_processing, epistemic_status, visibility_scope, owner_user_id)
         VALUES ($1,$2,$3,$4,$5,'image','vision_description',$6::jsonb,'inference',$7,0.6,now(),'agent_local','session',NULL,$7,
                 'system_generated','["inferred"]'::jsonb,'inferred','private',$4)`,
        [obsInfId, t, a.id, u, conv.id, JSON.stringify({ text: 'M15 模型推断：画面里有一盏台灯', mediaId }), mediaId],
      );
      const metaRes = await apiCall('GET', `/media/${mediaId}/meta`, undefined, a.AH);
      assert(metaRes.ok && metaRes.data.claims.length === 1 && metaRes.data.claims[0].label === '你提供的说明/已确认', `M15：声明标签异常：${JSON.stringify(metaRes.data)}`);
      assert(metaRes.data.inferences.length === 1 && metaRes.data.inferences[0].label === '模型推断' && metaRes.data.inferences[0].epistemicStatus === 'inferred', `M15：推断标签异常：${JSON.stringify(metaRes.data.inferences)}`);

      // 3) 实时会话：单活跃约束/分片处理/乱序/旧 epoch/暂停/恢复/迟到回复丢弃/打断/结束清理
      const sres = await apiCall('POST', '/media/sessions', { mode: 'audio', conversationId: conv.id }, a.AH);
      assert(sres.status === 201 && sres.data?.session?.state === 'active' && sres.data.session.epoch === 1, `M15：开始语音会话失败：${sres.status} ${JSON.stringify(sres.data)}`);
      const sid = sres.data.session.id;
      const secondStart = await apiCall('POST', '/media/sessions', { mode: 'audio', conversationId: conv.id }, a.AH);
      assert(secondStart.status === 409, `M15：单活跃会话约束未生效：${secondStart.status} ${JSON.stringify(secondStart.data)}`);
      const ch0 = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=0&kind=audio`, makeWav(1000), 'c0.wav', a.AH);
      assert(ch0.status === 201 && ch0.data?.chunk?.status === 'received', `M15：上传语音分片失败：${ch0.status} ${JSON.stringify(ch0.data)}`);
      const detail0 = await poll(
        () => apiCall('GET', `/media/sessions/${sid}`, undefined, a.AH),
        (r) => r.ok && r.data.chunks.some((c) => c.seq === 0 && c.status === 'processed'),
        'M15 分片 seq0 处理完成',
        30_000,
      );
      const chunk0 = detail0.data.chunks.find((c) => c.seq === 0);
      assert(chunk0.observationId && detail0.data.transcripts.length === 1, `M15：分片未生成转写观察：${JSON.stringify(detail0.data)}`);
      const obsChunk = (await db.query(`SELECT modality, provenance_source, epistemic_status, visibility_scope, raw_object_ref, content FROM observations WHERE id=$1`, [chunk0.observationId])).rows[0];
      assert(obsChunk?.modality === 'audio' && obsChunk.provenance_source === 'system_generated' && obsChunk.epistemic_status === 'inferred' && obsChunk.visibility_scope === 'private' && obsChunk.content?.inferred === true, `M15：分片观察推断标记异常：${JSON.stringify(obsChunk)}`);
      const dupSeq = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=0&kind=audio`, makeWav(1000), 'c0.wav', a.AH);
      assert(dupSeq.status === 201 && dupSeq.data?.duplicate === true, `M15：重复 seq 未幂等返回：${dupSeq.status} ${JSON.stringify(dupSeq.data)}`);
      const ch2 = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=2&kind=audio`, makeWav(500), 'c2.wav', a.AH);
      assert(ch2.status === 201, `M15：上传 seq2 失败：${ch2.status} ${JSON.stringify(ch2.data)}`);
      const outOfOrder = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=1&kind=audio`, makeWav(500), 'c1.wav', a.AH);
      assert(outOfOrder.status === 409 && outOfOrder.data?.error?.code === 'MEDIA_SESSION_OUT_OF_ORDER', `M15：乱序分片未拒绝：${outOfOrder.status} ${JSON.stringify(outOfOrder.data)}`);
      await poll(
        () => apiCall('GET', `/media/sessions/${sid}`, undefined, a.AH),
        (r) => r.ok && r.data.chunks.filter((c) => c.status === 'processed').length >= 2,
        'M15 seq2 处理完成',
        30_000,
      );
      const pauseRes = await apiCall('POST', `/media/sessions/${sid}/actions`, { action: 'pause' }, a.AH);
      assert(pauseRes.ok && pauseRes.data.session.state === 'paused' && pauseRes.data.session.epoch === 1, `M15：暂停会话失败：${JSON.stringify(pauseRes.data)}`);
      const uploadPaused = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=3&kind=audio`, makeWav(500), 'c3.wav', a.AH);
      assert(uploadPaused.status === 409 && uploadPaused.data?.error?.code === 'MEDIA_SESSION_INVALID_ACTION', `M15：暂停中分片未拒绝：${uploadPaused.status} ${JSON.stringify(uploadPaused.data)}`);
      const resumeRes = await apiCall('POST', `/media/sessions/${sid}/actions`, { action: 'resume' }, a.AH);
      assert(resumeRes.ok && resumeRes.data.session.state === 'active' && resumeRes.data.session.epoch === 2, `M15：恢复会话未升 epoch：${JSON.stringify(resumeRes.data)}`);
      const oldEpoch = await uploadMultipart(`/media/sessions/${sid}/chunks?epoch=1&seq=3&kind=audio`, makeWav(500), 'old.wav', a.AH);
      assert(oldEpoch.status === 409 && oldEpoch.data?.error?.code === 'MEDIA_SESSION_OLD_EPOCH', `M15：旧 epoch 分片未拒绝：${oldEpoch.status} ${JSON.stringify(oldEpoch.data)}`);

      // 直接调用服务注入可控回复生成器：冻结当前 epoch 的未处理分片状态后提交一轮，同时暂停 -> 迟到回复丢弃且不写助手消息。
      const chOldPaused = await sessionSvc.uploadMediaSessionChunk(t, a.id, u, sid, { epoch: 2, seq: 0, kind: 'audio', buffer: makeWav(500) }, null);
      await poll(
        () => apiCall('GET', `/media/sessions/${sid}`, undefined, a.AH),
        (r) => r.ok && r.data.chunks.some((c) => c.epoch === 2 && c.seq === 0 && c.status === 'processed'),
        'M15 epoch2 分片处理完成',
        30_000,
      );
      const lateTurn = await sessionSvc.submitMediaSessionTurn(t, a.id, u, sid, {
        replyGenerator: async () => ({ text: 'M15 迟到回复不应写入', model: 'fake-scripted' }),
        beforeReplyCommit: async () => {
          await sessionSvc.actionMediaSession(t, a.id, u, sid, 'pause');
        },
      });
      assert(lateTurn.discarded === true && lateTurn.reason === 'session_paused' && lateTurn.reply === null, `M15：迟到回复未丢弃：${JSON.stringify(lateTurn)}`);
      const lateAssistant = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' AND meta->>'turnId'=$3`, [t, conv.id, lateTurn.turnId])).rows[0].n);
      assert(lateAssistant === 0, 'M15：迟到回复写入了助手消息');
      const lateAudit = await db.query(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='media.session_turn_discarded' AND target_id=$2`, [t, lateTurn.turnId]).catch(async () => {
        return db.query(`SELECT count(*)::int AS n FROM audit_records WHERE tenant_id=$1 AND action='media.session_turn_discarded' AND target_id=$2`, [t, lateTurn.turnId]);
      });
      assert(Number(lateAudit.rows[0].n) >= 1, 'M15：迟到回复丢弃缺少审计记录');
      const resume2 = await apiCall('POST', `/media/sessions/${sid}/actions`, { action: 'resume' }, a.AH);
      assert(resume2.ok && resume2.data.session.epoch === 3, `M15：第二次恢复 epoch 异常：${JSON.stringify(resume2.data)}`);
      const chE3 = await sessionSvc.uploadMediaSessionChunk(t, a.id, u, sid, { epoch: 3, seq: 0, kind: 'audio', buffer: makeWav(500) }, null);
      await poll(
        () => apiCall('GET', `/media/sessions/${sid}`, undefined, a.AH),
        (r) => r.ok && r.data.chunks.some((c) => c.epoch === 3 && c.seq === 0 && c.status === 'processed'),
        'M15 epoch3 分片处理完成',
        30_000,
      );
      const goodTurn = await sessionSvc.submitMediaSessionTurn(t, a.id, u, sid, {
        replyGenerator: async () => ({ text: 'M15 正常回复（脚本 fake）', model: 'fake-scripted' }),
      });
      assert(goodTurn.discarded === false && goodTurn.state === 'completed' && goodTurn.reply?.text.includes('正常回复'), `M15：正常轮次未提交：${JSON.stringify(goodTurn)}`);
      const goodMsg = (await db.query(`SELECT content, meta FROM messages WHERE id=$1`, [goodTurn.assistantMessageId])).rows[0];
      assert(goodMsg?.meta?.turnId === goodTurn.turnId && goodMsg.meta.source === 'media_session', `M15：助手消息元数据异常：${JSON.stringify(goodMsg)}`);
      // M15.1：已消费片段不得被下一轮重复领取；无新片段直接 empty，不插轮、不写消息、不调用模型。
      let emptyReplyCalls = 0;
      const emptyTurn = await sessionSvc.submitMediaSessionTurn(t, a.id, u, sid, {
        replyGenerator: async () => { emptyReplyCalls += 1; return { text: '不应生成', model: 'fake-scripted' }; },
      });
      assert(emptyTurn.empty === true && emptyTurn.state === 'empty' && emptyTurn.turnId === null && emptyTurn.reply === null && emptyReplyCalls === 0, `M15.1：无新片段未返回 empty：${JSON.stringify(emptyTurn)} calls=${emptyReplyCalls}`);
      const chE3b = await sessionSvc.uploadMediaSessionChunk(t, a.id, u, sid, { epoch: 3, seq: 1, kind: 'audio', buffer: makeWav(500) }, null);
      await poll(
        () => apiCall('GET', `/media/sessions/${sid}`, undefined, a.AH),
        (r) => r.ok && r.data.chunks.some((c) => c.epoch === 3 && c.seq === 1 && c.status === 'processed'),
        'M15.1 epoch3 seq1 分片处理完成',
        30_000,
      );
      const interruptTurn = await sessionSvc.submitMediaSessionTurn(t, a.id, u, sid, {
        replyGenerator: async () => ({ text: 'M15 被打断回复', model: 'fake-scripted' }),
        beforeReplyCommit: async () => {
          await sessionSvc.actionMediaSession(t, a.id, u, sid, 'interrupt');
        },
      });
      assert(interruptTurn.discarded === true && interruptTurn.reason === 'turn_interrupted', `M15：打断后迟到回复未丢弃：${JSON.stringify(interruptTurn)}`);
      const intState = (await db.query(`SELECT state FROM media_session_turns WHERE id=$1`, [interruptTurn.turnId])).rows[0];
      assert(intState?.state === 'interrupted', `M15：被打断轮次状态异常：${JSON.stringify(intState)}`);

      const endSid1 = await apiCall('POST', `/media/sessions/${sid}/actions`, { action: 'end' }, a.AH);
      assert(endSid1.ok && endSid1.data.session.state === 'ended', `M15：结束第一会话失败：${JSON.stringify(endSid1.data)}`);
      const paths1 = (await db.query(`SELECT storage_path, status FROM media_session_chunks WHERE session_id=$1`, [sid])).rows;
      assert(paths1.every((r) => (r.status === 'discarded' || r.status === 'processed') && r.storage_path === ''), `M15：第一会话结束后分片状态/路径异常：${JSON.stringify(paths1)}`);

      // 处理中暂停：分片在提交门禁被丢弃，观察不落库（真实 worker 处理器注入暂停钩子）
      const st2 = await apiCall('POST', '/media/sessions', { mode: 'audio', conversationId: conv.id }, a.AH);
      assert(st2.status === 201, `M15：新会话失败：${st2.status} ${JSON.stringify(st2.data)}`);
      const sid2 = st2.data.session.id;
      const chDrop = await sessionSvc.uploadMediaSessionChunk(t, a.id, u, sid2, { epoch: 1, seq: 0, kind: 'audio', buffer: makeWav(400) }, null);
      const dropRes = await sessionWorker.processMediaSessionChunk(chDrop.chunk.id, {
        resolveChunk: async () => ({ observationType: 'transcript', content: 'M15 迟到转写不应落库', model: 'fake-scripted' }),
        beforePersist: async () => { await sessionSvc.actionMediaSession(t, a.id, u, sid2, 'pause'); },
      });
      assert(dropRes.outcome === 'discarded' && dropRes.reason === 'session_paused', `M15：处理中暂停后分片未丢弃：${JSON.stringify(dropRes)}`);
      const droppedObs = Number((await db.query(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND raw_object_ref=$2`, [t, chDrop.chunk.id])).rows[0].n);
      assert(droppedObs === 0, 'M15：被丢弃分片仍写入观察');
      const endSession2 = await apiCall('POST', `/media/sessions/${sid2}/actions`, { action: 'end' }, a.AH);
      assert(endSession2.ok, `M15：结束第二会话失败：${endSession2.status}`);

      // 撤销：会话终态 + 自动撤销关联同意 + 分片文件清理
      const st3 = await apiCall('POST', '/media/sessions', { mode: 'video', conversationId: conv.id }, a.AH);
      assert(st3.status === 201, `M15：视频会话开启失败：${st3.status} ${JSON.stringify(st3.data)}`);
      const sid3 = st3.data.session.id;
      const chV = await uploadMultipart(`/media/sessions/${sid3}/chunks?epoch=1&seq=0&kind=frame`, jpeg, 'frame.jpg', a.AH);
      assert(chV.status === 201, `M15：视频帧上传失败：${chV.status} ${JSON.stringify(chV.data)}`);
      const revokeRes = await apiCall('POST', `/media/sessions/${sid3}/actions`, { action: 'revoke' }, a.AH);
      assert(revokeRes.ok && revokeRes.data.session.state === 'revoked', `M15：撤销会话失败：${JSON.stringify(revokeRes.data)}`);
      const consentAfter = (await db.query(`SELECT revoked_at FROM consent_grants WHERE id=$1`, [cAudioConsent])).rows[0];
      assert(consentAfter?.revoked_at !== null, 'M15：撤销会话未撤销关联媒体同意');
      const pathAfter = (await db.query(`SELECT storage_path FROM media_session_chunks WHERE session_id=$1`, [sid3])).rows;
      assert(pathAfter.every((r) => r.storage_path === ''), 'M15：撤销后分片路径未清理');

      // 3.5) 按需语音 TTS：复用 voice.speak/audio.synthesize 网关 + 0039 绑定表；fake TTS 非真实语音合成
      // 路由到 M15 fake TTS 连接（保留既有默认路由唯一性；延迟 150ms，时长 420ms）
      const existingTtsRoute = await db.query(
        `SELECT id FROM capability_routes WHERE tenant_id=$1 AND capability_key='audio.synthesize' AND is_default=true LIMIT 1`,
        [t],
      );
      if (existingTtsRoute.rows[0]) {
        await db.query(
          `UPDATE capability_routes SET primary_connection_id=$1, primary_model='fake-audio-synthesize' WHERE id=$2`,
          [m15FakeTtsConn, existingTtsRoute.rows[0].id],
        );
      } else {
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
           VALUES ($1,$2,'m15-audio-synthesize','audio.synthesize',$3,'fake-audio-synthesize',true)`,
          [randomUUID(), t, m15FakeTtsConn],
        );
      }
      const allowedTtsMetaKeys = new Set(['sessionId', 'ttsId', 'turnId', 'epoch', 'mediaId', 'result', 'reason', 'late']);
      const assertTtsAuditSafe = async (ttsId, forbiddenText) => {
        const audits = (await db.query(
          `SELECT action, metadata_redacted AS metadata FROM audit_records WHERE tenant_id=$1 AND target_id=$2 AND action LIKE 'media.session_tts_%' ORDER BY created_at`,
          [t, ttsId],
        )).rows;
        for (const row of audits) {
          const meta = row.metadata ?? {};
          const raw = JSON.stringify(meta);
          assert(!raw.includes(forbiddenText) && !raw.includes('不得入审计'), `M15 TTS：审计泄漏回复正文：${raw}`);
          for (const k of Object.keys(meta)) {
            assert(allowedTtsMetaKeys.has(k), `M15 TTS：审计出现未允许字段 ${k}：${raw}`);
          }
        }
        return audits;
      };
      const startTtsSession = async (label) => {
        await insertConsent(t, u, ['media.audio', 'media.image', 'cloud.llm']);
        const sr = await apiCall('POST', '/media/sessions', { mode: 'audio', conversationId: conv.id }, a.AH);
        assert(sr.status === 201 && sr.data?.session?.state === 'active' && sr.data.session.epoch === 1, `M15 TTS(${label})：创建会话失败：${sr.status} ${JSON.stringify(sr.data)}`);
        const sidT = sr.data.session.id;
        const up = await uploadMultipart(`/media/sessions/${sidT}/chunks?epoch=1&seq=0&kind=audio`, makeWav(400), `${label}.wav`, a.AH);
        assert(up.status === 201, `M15 TTS(${label})：上传分片失败：${up.status} ${JSON.stringify(up.data)}`);
        await poll(
          () => apiCall('GET', `/media/sessions/${sidT}`, undefined, a.AH),
          (r) => r.ok && r.data.chunks.some((c) => c.epoch === 1 && c.seq === 0 && c.status === 'processed'),
          `M15 TTS(${label}) 分片处理完成`,
          30_000,
        );
        const replyText = `M15 TTS(${label}) 回复正文_不得入审计`;
        const rep = await sessionSvc.submitMediaSessionTurn(t, a.id, u, sidT, {
          replyGenerator: async () => ({ text: replyText, model: 'fake-scripted' }),
        });
        assert(rep.discarded === false && rep.state === 'completed' && rep.epoch === 1 && rep.assistantMessageId, `M15 TTS(${label})：轮次未完成：${JSON.stringify(rep)}`);
        return { sid: sidT, turnId: rep.turnId, assistantMessageId: rep.assistantMessageId, epoch: rep.epoch, replyText };
      };

      // 3.5.1) HTTP 路由真实链路：POST tts -> voiceSpeak -> audio.synthesize(fake) -> 媒体对象；复用/详情/越权/无正文审计
      const sReady = await startTtsSession('ready');
      const readyMsgCountBefore = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [t, conv.id])).rows[0].n);
      const ttsHttp = await apiCall('POST', `/media/sessions/${sReady.sid}/turns/${sReady.turnId}/tts`, { epoch: 1 }, a.AH);
      assert(
        ttsHttp.ok && ttsHttp.data?.state === 'ready' && ttsHttp.data?.discarded === false && ttsHttp.data?.mediaId && ttsHttp.data?.url === `/api/media/${ttsHttp.data.mediaId}` && ttsHttp.data?.mimeType === 'audio/wav',
        `M15 TTS：按需语音生成失败：${ttsHttp.status} ${JSON.stringify(ttsHttp.data)}`,
      );
      const ttsAudioRes = await fetch(`${BASE}/api/media/${ttsHttp.data.mediaId}`, { headers: { ...headers(), ...a.AH } });
      assert(ttsAudioRes.ok, `M15 TTS：生成音频不可读取：${ttsAudioRes.status}`);
      const ttsAudioBytes = Buffer.from(await ttsAudioRes.arrayBuffer());
      assert(ttsAudioBytes.length >= 44 && ttsAudioBytes.subarray(0, 4).toString('ascii') === 'RIFF', 'M15 TTS：生成媒体不是合法 WAV');
      const ttsReuse = await apiCall('POST', `/media/sessions/${sReady.sid}/turns/${sReady.turnId}/tts`, { epoch: 1 }, a.AH);
      assert(ttsReuse.ok && ttsReuse.data?.reused === true && ttsReuse.data?.ttsId === ttsHttp.data.ttsId && ttsReuse.data?.mediaId === ttsHttp.data.mediaId, `M15 TTS：重复请求未复用：${ttsReuse.status} ${JSON.stringify(ttsReuse.data)}`);
      const ttsCross = await apiCall('POST', `/media/sessions/${sReady.sid}/turns/${sReady.turnId}/tts`, { epoch: 1 }, aOther.AH);
      assert(ttsCross.status === 404, `M15 TTS：非归属伙伴可请求语音：${ttsCross.status}`);
      const ttsBadEpoch = await apiCall('POST', `/media/sessions/${sReady.sid}/turns/${sReady.turnId}/tts`, { epoch: 2 }, a.AH);
      assert(ttsBadEpoch.status === 409 && ttsBadEpoch.data?.error?.code === 'MEDIA_SESSION_OLD_EPOCH', `M15 TTS：旧 epoch 请求未拒绝：${ttsBadEpoch.status} ${JSON.stringify(ttsBadEpoch.data)}`);
      const ttsDetail = await apiCall('GET', `/media/sessions/${sReady.sid}`, undefined, a.AH);
      assert(
        ttsDetail.ok && Array.isArray(ttsDetail.data.ttsRequests) && ttsDetail.data.ttsRequests.some((x) => x.id === ttsHttp.data.ttsId && x.state === 'ready' && x.turnId === sReady.turnId && x.mediaId === ttsHttp.data.mediaId),
        `M15 TTS：会话详情缺少 TTS 绑定：${JSON.stringify(ttsDetail.data?.ttsRequests)}`,
      );
      const readyAudits = await assertTtsAuditSafe(ttsHttp.data.ttsId, sReady.replyText);
      assert(readyAudits.some((x) => x.action === 'media.session_tts_requested') && readyAudits.some((x) => x.action === 'media.session_tts_ready'), `M15 TTS：缺少 requested/ready 审计：${JSON.stringify(readyAudits.map((x) => x.action))}`);
      const readyMsgCountAfter = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [t, conv.id])).rows[0].n);
      assert(readyMsgCountAfter === readyMsgCountBefore, 'M15 TTS：生成语音写入了额外 assistant 消息');
      const endReady = await apiCall('POST', `/media/sessions/${sReady.sid}/actions`, { action: 'end' }, a.AH);
      assert(endReady.ok, `M15 TTS：结束 ready 会话失败：${endReady.status}`);
      const readyDetailAfterEnd = await apiCall('GET', `/media/sessions/${sReady.sid}`, undefined, a.AH);
      assert(
        readyDetailAfterEnd.ok && readyDetailAfterEnd.data.ttsRequests.some((x) => x.id === ttsHttp.data.ttsId && x.state === 'discarded' && x.reason === 'session_ended'),
        `M15 TTS：结束会话未作废 ready 语音：${JSON.stringify(readyDetailAfterEnd.data?.ttsRequests)}`,
      );
      const ttsAudioAfterEnd = await fetch(`${BASE}/api/media/${ttsHttp.data.mediaId}`, { headers: { ...headers(), ...a.AH } });
      assert(ttsAudioAfterEnd.status === 404, `M15 TTS：结束会话后音频仍可读取：${ttsAudioAfterEnd.status}`);

      // 3.5.2) 可控延迟 fake TTS：pause/end/revoke/interrupt 后迟到结果被服务端门禁丢弃、媒体立即吊销、不写消息、审计无正文
      const runLateTtsRace = async (label, action, expectedReason) => {
        const s = await startTtsSession(label);
        const msgBefore = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [t, conv.id])).rows[0].n);
        const upMedia = await uploadMultipart(`/media?retentionClass=session&conversationId=${conv.id}`, makeWav(300), `${label}-tts.wav`, a.AH);
        assert(upMedia.status === 201 && upMedia.data?.media?.mediaId, `M15 TTS(${label})：迟到媒体夹具上传失败：${upMedia.status} ${JSON.stringify(upMedia.data)}`);
        const lateMediaId = upMedia.data.media.mediaId;
        let releaseSynth = () => {};
        const synthGate = new Promise((resolve) => { releaseSynth = resolve; });
        let markEntered = () => {};
        const entered = new Promise((resolve) => { markEntered = resolve; });
        const pending = ttsSvc.synthesizeMediaSessionTurnSpeech(t, a.id, u, s.sid, s.turnId, { epoch: s.epoch }, {
          synthesize: async (input) => {
            assert(input.text === s.replyText, `M15 TTS(${label})：合成输入正文不符`);
            markEntered();
            await synthGate;
            return { mediaId: lateMediaId, mimeType: 'audio/wav', durationMs: 300, url: `/api/media/${lateMediaId}`, viaPlugin: true };
          },
        });
        await entered;
        const actBody = action === 'interrupt' ? { action: 'interrupt', turnId: s.turnId } : { action };
        const act = await apiCall('POST', `/media/sessions/${s.sid}/actions`, actBody, a.AH);
        assert(act.ok, `M15 TTS(${label})：动作 ${action} 失败：${act.status} ${JSON.stringify(act.data)}`);
        if (action === 'interrupt') {
          assert(Number(act.data?.ttsDiscardedCount ?? 0) >= 1, `M15 TTS(${label})：打断未记录 TTS 作废：${JSON.stringify(act.data)}`);
        }
        releaseSynth();
        const late = await pending;
        assert(
          late.state === 'discarded' && late.discarded === true && late.reason === expectedReason && late.mediaId === null && late.url === null && late.mimeType === null,
          `M15 TTS(${label})：迟到 TTS 未按预期丢弃：${JSON.stringify(late)}`,
        );
        const ttsRow = (await db.query(`SELECT state, reason, media_id FROM media_session_tts_requests WHERE id=$1`, [late.ttsId])).rows[0];
        assert(ttsRow?.state === 'discarded' && ttsRow.reason === expectedReason && ttsRow.media_id === null, `M15 TTS(${label})：TTS 台账状态异常：${JSON.stringify(ttsRow)}`);
        const mediaRow = (await db.query(`SELECT deleted_at FROM media_objects WHERE id=$1`, [lateMediaId])).rows[0];
        assert(mediaRow?.deleted_at !== null, `M15 TTS(${label})：迟到 TTS 媒体未立即吊销`);
        const mediaGet = await fetch(`${BASE}/api/media/${lateMediaId}`, { headers: { ...headers(), ...a.AH } });
        assert(mediaGet.status === 404, `M15 TTS(${label})：迟到 TTS 媒体仍可读取：${mediaGet.status}`);
        const msgAfter = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant'`, [t, conv.id])).rows[0].n);
        assert(msgAfter === msgBefore, `M15 TTS(${label})：迟到 TTS 写入了 assistant 消息`);
        const lateAudits = await assertTtsAuditSafe(late.ttsId, s.replyText);
        assert(
          lateAudits.some((x) => x.action === 'media.session_tts_discarded' && x.metadata?.reason === expectedReason && x.metadata?.result === 'discarded'),
          `M15 TTS(${label})：缺少 discarded 审计：${JSON.stringify(lateAudits.map((x) => x.metadata))}`,
        );
        const lateEvent = Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='media.session_tts_discarded' AND aggregate_id=$2`, [t, late.ttsId])).rows[0].n);
        assert(lateEvent >= 1, `M15 TTS(${label})：缺少 discarded 事件`);
        const cleanupJob = await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [t, `media-tts-late-discard:${late.ttsId}`]);
        assert(Number(cleanupJob.rows[0].n) >= 1, `M15 TTS(${label})：缺少媒体清理任务`);
        if (action === 'pause' || action === 'interrupt') {
          const endAct = await apiCall('POST', `/media/sessions/${s.sid}/actions`, { action: 'end' }, a.AH);
          assert(endAct.ok, `M15 TTS(${label})：收尾结束会话失败：${endAct.status}`);
        }
        return late;
      };
      await runLateTtsRace('pause', 'pause', 'session_paused');
      await runLateTtsRace('end', 'end', 'session_ended');
      await runLateTtsRace('revoke', 'revoke', 'session_revoked');
      await runLateTtsRace('interrupt', 'interrupt', 'interrupted');

      // 3.6) M15.1 轮次冻结/幂等/失败保留原轮次显式重试/十轮语音十段次
      await insertConsent(t, u, ['media.audio', 'media.image', 'cloud.llm']);
      const m151Start = await sessionSvc.startMediaSession(t, a.id, u, { mode: 'audio', conversationId: conv.id }, null);
      const m151Sid = m151Start.id;
      const m151UploadProcessed = async (seq) => {
        const up = await sessionSvc.uploadMediaSessionChunk(t, a.id, u, m151Sid, { epoch: 1, seq, kind: 'audio', buffer: makeWav(400) }, null);
        await poll(
          () => apiCall('GET', `/media/sessions/${m151Sid}`, undefined, a.AH),
          (r) => r.ok && r.data.chunks.some((c) => c.epoch === 1 && c.seq === seq && c.status === 'processed' && c.observationId),
          `M15.1 session seq${seq} 处理完成`,
          30_000,
        );
        return up.chunk.id;
      };
      const m151Chunk0 = await m151UploadProcessed(0);
      const m151Chunk1 = await m151UploadProcessed(1);
      let m151IdemCalls = 0;
      const m151IdemGenerator = async () => { m151IdemCalls += 1; return { text: 'M15.1 幂等回复', model: 'fake-scripted' }; };
      const m151Idem1 = await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
        requestId: 'm151-idem-request-1', throughSeq: 0, replyGenerator: m151IdemGenerator,
      });
      assert(m151Idem1.state === 'completed' && m151Idem1.duplicate === false && m151Idem1.reply?.text === 'M15.1 幂等回复', `M15.1 幂等首轮失败：${JSON.stringify(m151Idem1)}`);
      const m151ChunkRows1 = (await db.query(`SELECT id, turn_id FROM media_session_chunks WHERE id = ANY($1::uuid[])`, [[m151Chunk0, m151Chunk1]])).rows;
      const m151TurnOf = (id) => m151ChunkRows1.find((r) => r.id === id)?.turn_id;
      assert(m151TurnOf(m151Chunk0) === m151Idem1.turnId && m151TurnOf(m151Chunk1) === null, `M15.1 冻结边界串轮：${JSON.stringify(m151ChunkRows1)}`);
      const m151Idem2 = await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
        requestId: 'm151-idem-request-1', throughSeq: 0, replyGenerator: m151IdemGenerator,
      });
      assert(m151Idem2.duplicate === true && m151Idem2.turnId === m151Idem1.turnId && m151IdemCalls === 1, `M15.1 幂等重放异常：${JSON.stringify(m151Idem2)} calls=${m151IdemCalls}`);
      let m151ConflictCode = '';
      try {
        await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
          requestId: 'm151-idem-request-1', throughSeq: 1, replyGenerator: m151IdemGenerator,
        });
      } catch (err) {
        m151ConflictCode = err?.code || String(err);
      }
      assert(m151ConflictCode === 'IDEMPOTENCY_CONFLICT' && m151IdemCalls === 1, `M15.1 异参幂等未拒绝：${m151ConflictCode}`);

      let m151FailedTurnId = null;
      let m151FailedCode = '';
      try {
        await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
          requestId: 'm151-fail-request-1', throughSeq: 1,
          replyGenerator: async () => { throw new Error('M15.1 模拟模型失败'); },
        });
      } catch (err) {
        m151FailedCode = err?.code || '';
        m151FailedTurnId = err?.details?.turnId || null;
      }
      assert(m151FailedCode === 'INTERNAL_ERROR' && m151FailedTurnId, `M15.1 模型失败未返回可重试 turnId：${m151FailedCode}/${m151FailedTurnId}`);
      const m151FailedRow = (await db.query(`SELECT state, user_message_id, request_id FROM media_session_turns WHERE id=$1`, [m151FailedTurnId])).rows[0];
      assert(m151FailedRow?.state === 'failed' && !!m151FailedRow.user_message_id, `M15.1 失败轮次/用户消息未保留：${JSON.stringify(m151FailedRow)}`);
      const m151Chunk1AfterFail = (await db.query(`SELECT turn_id FROM media_session_chunks WHERE id=$1`, [m151Chunk1])).rows[0];
      assert(m151Chunk1AfterFail?.turn_id === m151FailedTurnId, `M15.1 失败轮次片段归属未保留：${JSON.stringify(m151Chunk1AfterFail)}`);
      const m151Retry = await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
        requestId: 'm151-retry-request-1', retryTurnId: m151FailedTurnId,
        replyGenerator: async () => ({ text: 'M15.1 重试成功回复', model: 'fake-scripted' }),
      });
      assert(m151Retry.state === 'completed' && m151Retry.turnId === m151FailedTurnId && m151Retry.reply?.text === 'M15.1 重试成功回复', `M15.1 显式重试原轮次失败：${JSON.stringify(m151Retry)}`);
      const m151UserMsgCount = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND meta->>'sessionId'=$3`, [t, conv.id, m151Sid])).rows[0].n);
      assert(m151UserMsgCount === 2, `M15.1 失败重试重复写入用户消息：${m151UserMsgCount}`);

      for (let round = 0; round < 10; round += 1) {
        const seq = round + 2;
        const chunkId = await m151UploadProcessed(seq);
        const res = await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
          requestId: `m151-round-request-${round}-${seq}`, throughSeq: seq,
          replyGenerator: async () => ({ text: `M15.1 第${round}轮语音回复`, model: 'fake-scripted' }),
        });
        assert(res.state === 'completed' && res.reply?.text === `M15.1 第${round}轮语音回复`, `M15.1 第${round}轮语音未完成：${JSON.stringify(res)}`);
        const boundRow = (await db.query(`SELECT turn_id FROM media_session_chunks WHERE id=$1`, [chunkId])).rows[0];
        assert(boundRow?.turn_id === res.turnId, `M15.1 第${round}轮片段未唯一绑定：${JSON.stringify(boundRow)}`);
      }
      const m151TurnCounts = (await db.query(
        `SELECT state, count(*)::int AS n FROM media_session_turns WHERE session_id=$1 GROUP BY state ORDER BY state`, [m151Sid],
      )).rows;
      const m151TurnTotal = m151TurnCounts.reduce((acc, r) => acc + Number(r.n), 0);
      const m151AssistantCount = Number((await db.query(`SELECT count(*)::int AS n FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND role='assistant' AND meta->>'sessionId'=$3`, [t, conv.id, m151Sid])).rows[0].n);
      assert(m151TurnTotal === 12 && m151AssistantCount === 12, `M15.1 十轮语音轮次/回复数异常：turns=${JSON.stringify(m151TurnCounts)} total=${m151TurnTotal} assistant=${m151AssistantCount}`);
      const m151BoundChunks = await db.query(
        `SELECT count(*)::int AS n, count(DISTINCT turn_id)::int AS turns, count(*) FILTER (WHERE turn_id IS NULL)::int AS unbound
           FROM media_session_chunks WHERE session_id=$1 AND epoch=1 AND status='processed'`, [m151Sid],
      );
      assert(m151BoundChunks.rows[0].n === 12 && m151BoundChunks.rows[0].turns === 12 && m151BoundChunks.rows[0].unbound === 0, `M15.1 十二片段未一一归属：${JSON.stringify(m151BoundChunks.rows[0])}`);
      const m151End = await sessionSvc.actionMediaSession(t, a.id, u, m151Sid, 'end');
      assert(m151End.session.state === 'ended', `M15.1 收尾结束会话失败：${JSON.stringify(m151End)}`);
      // 已完成 requestId 在会话结束后重放：台账必须优先于终态检查，返回既有回执而不是 MEDIA_SESSION_TERMINAL。
      const m151ReplayAfterEnd = await sessionSvc.submitMediaSessionTurn(t, a.id, u, m151Sid, {
        requestId: 'm151-idem-request-1', throughSeq: 0, replyGenerator: m151IdemGenerator,
      });
      assert(m151ReplayAfterEnd.duplicate === true && m151ReplayAfterEnd.turnId === m151Idem1.turnId && m151ReplayAfterEnd.state === 'completed', `M15.1 会话结束后幂等重放未返回既有回执：${JSON.stringify(m151ReplayAfterEnd)}`);
      // 未清理的过期会话也不能接收新分片：上传应先提交 expired 终态并拒绝。
      const m151ExpiredStart = await sessionSvc.startMediaSession(t, a.id, u, { mode: 'audio', conversationId: conv.id }, null);
      await db.query(`UPDATE media_sessions SET expires_at=$2 WHERE id=$1`, [m151ExpiredStart.id, new Date(Date.now() - 60_000)]);
      let expiredUploadCode = '';
      try {
        await sessionSvc.uploadMediaSessionChunk(t, a.id, u, m151ExpiredStart.id, { epoch: 1, seq: 0, kind: 'audio', buffer: makeWav(200) }, null);
      } catch (err) {
        expiredUploadCode = err?.code || String(err);
      }
      const m151ExpiredRow = (await db.query(`SELECT state, end_reason FROM media_sessions WHERE id=$1`, [m151ExpiredStart.id])).rows[0];
      assert(expiredUploadCode === 'MEDIA_SESSION_TERMINAL' && m151ExpiredRow?.state === 'expired' && m151ExpiredRow?.end_reason === 'max_duration', `M15.1 过期会话上传边界异常：code=${expiredUploadCode} session=${JSON.stringify(m151ExpiredRow)}`);

      // 控制器时钟扫描：空闲断线 -> 重连宽限过期，分片物理文件删除（独立租户避免影响主租户）
      const tSweep = randomUUID(); const uSweep = randomUUID(); const aSweep = randomUUID(); const cSweep = randomUUID();
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15 扫描租户')`, [tSweep]);
      const swFakeConn = randomUUID();
      await db.query(
        `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
         VALUES ($1,$2,'m15-sweep-fake','M15 扫描 Fake 多模态连接','fake','["vision.analyze","audio.transcribe"]'::jsonb,'{}'::jsonb)`,
        [swFakeConn, tSweep],
      );
      await db.query(
        `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
         VALUES ($1,$2,'m15-sweep-audio','audio.transcribe',$3,'fake-audio-transcribe',true)`,
        [randomUUID(), tSweep, swFakeConn],
      );
      const ph = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [u])).rows[0].password_hash;
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [uSweep, tSweep, `m15_sweep_${uSweep.slice(0, 8)}`, ph]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15 扫描伙伴')`, [aSweep, tSweep]);
      await db.query(`INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M15 扫描会话')`, [cSweep, tSweep, aSweep, uSweep]);
      await db.query(
        `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
         VALUES ($1,$2,$3,ARRAY['media.audio','media.image'],'M15 扫描同意','{}'::text[],'approved_cloud','standard')`,
        [randomUUID(), tSweep, uSweep],
      );
      const baseTime = new Date('2026-12-21T00:00:00.000Z');
      const sweepS = await sessionSvc.startMediaSession(tSweep, aSweep, uSweep, { mode: 'audio', conversationId: cSweep }, null, { now: baseTime });
      const sweepChunk = await sessionSvc.uploadMediaSessionChunk(tSweep, aSweep, uSweep, sweepS.id, { epoch: 1, seq: 0, kind: 'audio', buffer: makeWav(300) }, null, { now: baseTime });
      const sweepChunkRow = (await db.query(`SELECT storage_path FROM media_session_chunks WHERE id=$1`, [sweepChunk.chunk.id])).rows[0];
      const sweepFilePath = join(DATA_DIR, 'media-sessions', sweepChunkRow.storage_path);
      assert(fsMod.existsSync(sweepFilePath), 'M15：分片物理文件未落盘');
      const sw1 = await sessionSvc.sweepMediaSessions(new Date(baseTime.getTime() + 31_000), tSweep);
      assert(sw1.disconnected === 1, `M15：空闲 30s 未转 disconnected：${JSON.stringify(sw1)}`);
      const sw2 = await sessionSvc.sweepMediaSessions(new Date(baseTime.getTime() + 92_000), tSweep);
      assert(sw2.expired === 1, `M15：断线宽限 60s 未过期：${JSON.stringify(sw2)}`);
      const sweepRow = (await db.query(`SELECT state, end_reason FROM media_sessions WHERE id=$1`, [sweepS.id])).rows[0];
      assert(sweepRow?.state === 'expired' && sweepRow.end_reason === 'reconnect_timeout', `M15：扫描终态异常：${JSON.stringify(sweepRow)}`);
      assert(!fsMod.existsSync(sweepFilePath), 'M15：过期会话分片物理文件未删除');
      const sweepChunkAfter = (await db.query(`SELECT status, storage_path FROM media_session_chunks WHERE id=$1`, [sweepChunk.chunk.id])).rows[0];
      assert((sweepChunkAfter?.status === 'discarded' || sweepChunkAfter?.status === 'processed') && sweepChunkAfter.storage_path === '', `M15：过期分片状态/路径异常：${JSON.stringify(sweepChunkAfter)}`);
      // 暂停超时 + 最大时长
      const pS = await sessionSvc.startMediaSession(tSweep, aSweep, uSweep, { mode: 'audio', conversationId: cSweep }, null, { now: new Date(baseTime.getTime() + 200_000) });
      await sessionSvc.actionMediaSession(tSweep, aSweep, uSweep, pS.id, 'pause', { now: new Date(baseTime.getTime() + 200_000) });
      const swP = await sessionSvc.sweepMediaSessions(new Date(baseTime.getTime() + 200_000 + 121_000), tSweep);
      assert(swP.expired === 1, `M15：暂停 2min 未过期：${JSON.stringify(swP)}`);
      const pRow = (await db.query(`SELECT state, end_reason FROM media_sessions WHERE id=$1`, [pS.id])).rows[0];
      assert(pRow?.state === 'expired' && pRow.end_reason === 'paused_timeout', `M15：暂停超时原因异常：${JSON.stringify(pRow)}`);

      // 4) 设备模拟器：模拟状态/版本冲突/幂等命令/非法动作/跨伙伴 404，无真实设备控制
      const simCreate = await apiCall('POST', '/device-simulators', { deviceType: 'light', name: 'M15 台灯' }, a.AH);
      assert(simCreate.status === 201 && simCreate.data?.simulator?.simulated === true && simCreate.data.simulator.version === 1, `M15：创建设备模拟器失败：${simCreate.status} ${JSON.stringify(simCreate.data)}`);
      const simId = simCreate.data.simulator.id;
      const simPatch = await apiCall('PATCH', `/device-simulators/${simId}/state`, { state: { power: true }, version: 1 }, a.AH);
      assert(simPatch.ok && simPatch.data?.simulator?.version === 2 && simPatch.data.simulator.state.power === true, `M15：更新模拟器状态失败：${JSON.stringify(simPatch.data)}`);
      const simStale = await apiCall('PATCH', `/device-simulators/${simId}/state`, { state: { power: false }, version: 1 }, a.AH);
      assert(simStale.status === 409 && simStale.data?.error?.code === 'DEVICE_SIMULATOR_CONFLICT', `M15：模拟器版本冲突未拒绝：${simStale.status} ${JSON.stringify(simStale.data)}`);
      const simCmd = await apiCall('POST', `/device-simulators/${simId}/commands`, { action: 'set_volume', payload: { level: 55 }, idempotencyKey: 'm15-cmd-1' }, a.AH);
      assert(simCmd.ok && simCmd.data?.duplicate === false && simCmd.data?.command?.status === 'simulated_succeeded' && simCmd.data.command.result?.simulated === true, `M15：模拟命令失败：${JSON.stringify(simCmd.data)}`);
      const simCmdDup = await apiCall('POST', `/device-simulators/${simId}/commands`, { action: 'set_volume', payload: { level: 55 }, idempotencyKey: 'm15-cmd-1' }, a.AH);
      assert(simCmdDup.ok && simCmdDup.data?.duplicate === true, `M15：模拟命令幂等异常：${JSON.stringify(simCmdDup.data)}`);
      const simAfter = (await db.query(`SELECT state, version FROM device_simulators WHERE id=$1`, [simId])).rows[0];
      assert(Number(simAfter.version) === 3 && Number(simAfter.state.volume) === 55, `M15：模拟器状态未按命令更新：${JSON.stringify(simAfter)}`);
      const simBad = await apiCall('POST', `/device-simulators/${simId}/commands`, { action: 'set_led', payload: { color: 'pink' }, idempotencyKey: 'm15-cmd-bad' }, a.AH);
      assert(simBad.status === 422 && simBad.data?.error?.code === 'DEVICE_SIMULATOR_INVALID', `M15：非法模拟动作未拒绝：${simBad.status} ${JSON.stringify(simBad.data)}`);
      const simCross = await apiCall('GET', `/device-simulators/${simId}/commands`, undefined, aOther.AH);
      assert(simCross.status === 404, `M15：其他伙伴可读取模拟器命令：${simCross.status}`);
      const simAudit = await db.query(`SELECT metadata_redacted AS metadata FROM audit_records WHERE tenant_id=$1 AND action='device.simulator.command' AND metadata_redacted->>'simulatorId'=$2 ORDER BY created_at DESC LIMIT 1`, [t, simId]);
      const simMeta = simAudit.rows[0]?.metadata;
      const simAuditLeaksPayload =
        !simMeta ||
        simMeta.simulated !== true ||
        simMeta.simulatorId !== simId ||
        simMeta.action !== 'set_volume' ||
        Object.prototype.hasOwnProperty.call(simMeta, 'level') ||
        Object.prototype.hasOwnProperty.call(simMeta, 'payload') ||
        Object.values(simMeta).some((v) => v === 55 || v === '55');
      assert(!simAuditLeaksPayload, `M15：模拟器审计异常：${JSON.stringify(simAudit.rows[0])}`);

      // 5) 媒体删除传播：观察/世界/记忆/来源/证据/知识/上下文包/声明/研究引用清理 + 物理文件删除 + 幂等审计事件
      const worldId = randomUUID();
      await db.query(
        `INSERT INTO world_entries(id, tenant_id, agent_id, user_id, conversation_id, observation_id, statement, source_refs, status, dedupe_key)
         VALUES ($1,$2,$3,$4,$5,$6,'M15 媒体派生世界条目',$7::jsonb,'candidate',$8)`,
        [worldId, t, a.id, u, conv.id, obsInfId, JSON.stringify([`observation:${obsInfId}`, `media:${mediaId}`]), `m15-world-${worldId}`],
      );
      const memId = randomUUID();
      await db.query(
        `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
           provenance_type, source_refs, evidence_refs, derived_from, confidence, importance, dedupe_key, visibility_scope, clarity)
         VALUES ($1,$2,$3,$4,$4,'episodic','active','M15 媒体派生记忆','inference',$5::jsonb,$5::jsonb,$5::jsonb,0.7,0.5,$6,'private','vivid')`,
        [memId, t, a.id, u, JSON.stringify([`media:${mediaId}`, `observation:${obsInfId}`]), `m15-mem-${memId}`],
      );
      const srcId = randomUUID();
      await db.query(
        `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
           visibility_scope, source_status, raw_object_ref)
         VALUES ($1,$2,$3,$4,'user','web',NULL,'M15 媒体来源','agent','available',$5)`,
        [srcId, t, a.id, u, `media:${mediaId}`],
      );
      const kid = randomUUID();
      await db.query(
        `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, version, knowledge_type, statement, summary,
           epistemic_status, evidence_refs, relation_refs, visibility_scope, dedupe_key)
         VALUES ($1,$2,$3,$4,$4,1,'fact','M15 媒体支持的结论','M15 摘要','supported','[]'::jsonb,'[]'::jsonb,'agent',$5)`,
        [kid, t, a.id, u, `m15-kn-${kid}`],
      );
      const evId = randomUUID();
      await db.query(
        `INSERT INTO knowledge_evidence(id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_ref, excerpt_hash, locator, independence_group)
         VALUES ($1,$2,$3,$4,'supports',$5,$6,$7,$8)`,
        [evId, t, kid, srcId, `m15:${evId}`, `m15hash-${evId}`, `loc-${evId.slice(0, 8)}`, `m15-g-${evId}`],
      );
      const ctxId = randomUUID();
      await db.query(
        `INSERT INTO context_packages(id, tenant_id, agent_id, user_id, session_id, task_type, policy_version, package)
         VALUES ($1,$2,$3,$4,$5,'conversation','m15',$6::jsonb)`,
        [ctxId, t, a.id, u, conv.id, JSON.stringify({ mediaRef: `media:${mediaId}`, raw: 'M15_SECRET_CONTEXT' })],
      );
      const imp = await apiCall('GET', `/media/${mediaId}/impact`, undefined, a.AH);
      assert(imp.ok && imp.data.observations >= 1 && imp.data.worldEntries >= 1 && imp.data.externalSources === 1 && imp.data.mediaClaims === 1, `M15：删除影响预览计数异常：${JSON.stringify(imp.data)}`);
      const mediaPathRow = (await db.query(`SELECT storage_path FROM media_objects WHERE id=$1`, [mediaId])).rows[0];
      const mediaFilePath = join(DATA_DIR, 'media', mediaPathRow.storage_path);
      assert(fsMod.existsSync(mediaFilePath), 'M15：单次采集媒体文件未落盘');
      const delRes = await apiCall('DELETE', `/media/${mediaId}`, undefined, a.AH);
      assert(delRes.ok && delRes.data?.ok === true && delRes.data?.impact?.observations >= 1, `M15：媒体删除失败：${delRes.status} ${JSON.stringify(delRes.data)}`);
      await poll(
        () => Promise.resolve(fsMod.existsSync(mediaFilePath)),
        (exists) => exists === false,
        'M15 媒体物理文件清理',
        20_000,
      );
      const mediaRowAfter = (await db.query(`SELECT deleted_at, metadata FROM media_objects WHERE id=$1`, [mediaId])).rows[0];
      assert(mediaRowAfter.deleted_at !== null, 'M15：媒体未软删');
      const mediaGetAfter = await fetch(`${BASE}/api/media/${mediaId}`, { headers: { ...headers(), ...a.AH } });
      assert(mediaGetAfter.status === 404, `M15：删除后媒体仍可读取：${mediaGetAfter.status}`);
      const claimAfterDel = await apiCall('POST', `/media/${mediaId}/claims`, { text: '删除后补说明' }, a.AH);
      assert(claimAfterDel.status === 404, `M15：删除后仍可新增声明：${claimAfterDel.status}`);
      const obsAfter = Number((await db.query(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [t, obsInfId])).rows[0].n);
      const worldAfter = Number((await db.query(`SELECT count(*)::int AS n FROM world_entries WHERE id=$1`, [worldId])).rows[0].n);
      const memAfter = (await db.query(`SELECT status, content, evidence_refs, source_refs FROM memory_records WHERE id=$1`, [memId])).rows[0];
      const srcAfter = (await db.query(`SELECT source_status, deleted_at, raw_object_ref, title FROM external_sources WHERE id=$1`, [srcId])).rows[0];
      const knAfter = (await db.query(`SELECT epistemic_status, evidence_refs FROM knowledge_items WHERE id=$1`, [kid])).rows[0];
      const evAfter = Number((await db.query(`SELECT count(*)::int AS n FROM knowledge_evidence WHERE id=$1`, [evId])).rows[0].n);
      const ctxAfter = (await db.query(`SELECT package FROM context_packages WHERE id=$1`, [ctxId])).rows[0];
      const claimCountAfter = Number((await db.query(`SELECT count(*)::int AS n FROM media_claims WHERE media_id=$1`, [mediaId])).rows[0].n);
      assert(obsAfter === 0, 'M15：删除后观察残留');
      assert(worldAfter === 0, 'M15：删除后世界条目残留');
      assert(memAfter?.status === 'tombstoned' && memAfter.content === '' || memAfter?.status === 'tombstoned', `M15：媒体派生记忆未墓碑化：${JSON.stringify(memAfter)}`);
      assert(srcAfter?.source_status === 'deleted' && srcAfter.deleted_at !== null && srcAfter.raw_object_ref === null, `M15：外部来源未清理：${JSON.stringify(srcAfter)}`);
      assert(knAfter?.epistemic_status === 'retracted', `M15：仅由媒体支持的知识未撤回：${JSON.stringify(knAfter)}`);
      assert(evAfter === 0, 'M15：知识证据未删除');
      const ctxAfterText = ctxAfter ? JSON.stringify(ctxAfter) : '';
      assert(!ctxAfterText.includes('M15_SECRET_CONTEXT'), `M15：上下文包未脱敏：${JSON.stringify(ctxAfter)}`);
      assert(claimCountAfter === 0, 'M15：用户说明未随媒体删除');
      const mediaEvents = Number((await db.query(`SELECT count(*)::int AS n FROM events WHERE tenant_id=$1 AND event_type='media.deleted' AND aggregate_id=$2`, [t, mediaId])).rows[0].n);
      assert(mediaEvents >= 1, 'M15：缺少 media.deleted 事件');

      // 6) 导出：媒体元数据分区 + 不可读引用（再上传一张活媒体用于区分 readable；撤销后重新授予新同意）
      await insertConsent(t, u, ['media.image', 'media.audio', 'cloud.llm']);
      const mediaLive = await uploadMultipart(`/media?retentionClass=user_managed&conversationId=${conv.id}&captureSource=file&capturePurpose=record`, jpeg, 'live.jpg', a.AH);
      assert(mediaLive.status === 201, `M15：第二张媒体上传失败：${mediaLive.status}`);
      const liveId = mediaLive.data.media.mediaId;
      await apiCall('POST', `/media/${liveId}/claims`, { text: 'M15 活媒体说明' }, a.AH);
      const expReq = await apiCall('POST', '/privacy/exports', { types: ['media'] }, a.AH);
      assert(expReq.status === 202 && expReq.data?.id, `M15：创建 media 导出失败：${expReq.status} ${JSON.stringify(expReq.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/exports', undefined, a.AH),
        (r) => r.ok && r.data.items.some((x) => x.id === expReq.data.id && x.status === 'succeeded'),
        'M15 media 导出完成',
        30_000,
      );
      const expDl = await fetch(`${BASE}/api/privacy/exports/${expReq.data.id}/download`, { headers: { ...headers(), ...a.AH } });
      assert(expDl.ok, `M15：下载 media 导出失败：${expDl.status}`);
      const expJson = await expDl.json();
      assert(Array.isArray(expJson.mediaObjects) && Array.isArray(expJson.mediaClaims) && Array.isArray(expJson.mediaSessions) && Array.isArray(expJson.deviceSimulators), `M15：导出缺少媒体分区：${JSON.stringify(Object.keys(expJson))}`);
      const expDeleted = expJson.mediaObjects.find((m) => m.mediaId === mediaId);
      const expLive = expJson.mediaObjects.find((m) => m.mediaId === liveId);
      assert(expDeleted && expDeleted.readable === false && expLive && expLive.readable === true, `M15：导出媒体可读引用异常：${JSON.stringify({ expDeleted, expLive })}`);
      assert(!JSON.stringify(expJson).includes('M15 模型推断'), 'M15：媒体导出泄漏推断正文');

      // 7) 伙伴删除清理媒体域与设备模拟器并回执计数（真实 DELETE /agents/:id 路由）
      const delAgent = await apiCall('DELETE', `/agents/${a.id}`, { confirmName: a.name });
      assert(delAgent.status === 202 && delAgent.data?.id, `M15：删除伙伴请求失败：${delAgent.status} ${JSON.stringify(delAgent.data)}`);
      await poll(
        () => apiCall('GET', '/privacy/deletions'),
        (r) => r.ok && r.data.items.some((x) => x.id === delAgent.data.id && x.status === 'completed'),
        'M15 伙伴删除完成',
        45_000,
      );
      const rem = (await db.query(
        `SELECT
           (SELECT count(*)::int FROM media_claims WHERE tenant_id=$1 AND agent_id=$2) AS mc,
           (SELECT count(*)::int FROM media_sessions WHERE tenant_id=$1 AND agent_id=$2) AS ms,
           (SELECT count(*)::int FROM media_session_chunks WHERE tenant_id=$1 AND agent_id=$2) AS msc,
           (SELECT count(*)::int FROM media_session_turns WHERE tenant_id=$1 AND agent_id=$2) AS mst,
           (SELECT count(*)::int FROM media_session_tts_requests WHERE tenant_id=$1 AND agent_id=$2) AS mtt,
           (SELECT count(*)::int FROM device_simulators WHERE tenant_id=$1 AND agent_id=$2) AS ds,
           (SELECT count(*)::int FROM device_simulator_commands WHERE tenant_id=$1 AND agent_id=$2) AS dsc`,
        [t, a.id],
      )).rows[0];
      assert(Object.values(rem).every((n) => Number(n) === 0), `M15：伙伴删除媒体/模拟器残留：${JSON.stringify(rem)}`);
      const delReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delAgent.data.id, t])).rows[0]?.receipt;
      assert(Number(delReceipt?.counts?.deviceSimulators ?? 0) >= 1 && Number(delReceipt?.counts?.mediaSessions ?? 0) >= 3 && Number(delReceipt?.counts?.mediaObjects ?? 0) >= 1, `M15：伙伴删除媒体域回执计数异常：${JSON.stringify(delReceipt?.counts)}`);

      // 8) 账户级删除清理媒体域 + 设备模拟器（隔离账户，真实 PG）
      const tDel = randomUUID(); const uDel = randomUUID(); const aDel = randomUUID(); const cDel = randomUUID();
      await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15 账户删除租户')`, [tDel]);
      await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [uDel, tDel, `m15_del_${uDel.slice(0, 8)}`, ph]);
      await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15 删除伙伴')`, [aDel, tDel]);
      await db.query(`INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M15 删除会话')`, [cDel, tDel, aDel, uDel]);
      const delConsent = await insertConsent(tDel, uDel, ['media.audio', 'media.image', 'cloud.llm']);
      const simDel = await simSvc.createDeviceSimulator(tDel, aDel, uDel, { deviceType: 'generic', name: 'M15 删除模拟器' }, null);
      await simSvc.submitSimulatorCommand(tDel, aDel, uDel, simDel.id, { action: 'set_power', payload: { on: true }, idempotencyKey: 'm15-del-cmd' }, null);
      const sessDel = await sessionSvc.startMediaSession(tDel, aDel, uDel, { mode: 'audio', conversationId: cDel }, null);
      const delChunk = await sessionSvc.uploadMediaSessionChunk(tDel, aDel, uDel, sessDel.id, { epoch: 1, seq: 0, kind: 'audio', buffer: makeWav(300) }, null);
      const delChunkPath = join(DATA_DIR, 'media-sessions', (await db.query(`SELECT storage_path FROM media_session_chunks WHERE id=$1`, [delChunk.chunk.id])).rows[0].storage_path);
      const delMediaStored = await mediaSvc.storeMedia({
        tenantId: tDel, agentId: aDel, userId: uDel, conversationId: cDel, buffer: jpeg, filename: 'del.jpg', retentionClass: 'session', captureSource: 'camera', capturePurpose: 'chat',
      });
      const delMediaPath = join(DATA_DIR, 'media', (await db.query(`SELECT storage_path FROM media_objects WHERE id=$1`, [delMediaStored.mediaId])).rows[0].storage_path);
      assert(fsMod.existsSync(delChunkPath) && fsMod.existsSync(delMediaPath), 'M15：账户删除夹具文件未落盘');
      const delReq = await deletionMod.requestDeletion(tDel, uDel, { types: ['all'], all: true });
      await poll(
        async () => (await db.query(`SELECT status FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delReq.id, tDel])).rows[0],
        (row) => row?.status === 'completed',
        'M15 账户删除完成',
        45_000,
      );
      const remAcc = (await db.query(
        `SELECT
           (SELECT count(*)::int FROM media_sessions WHERE tenant_id=$1 AND user_id=$2) AS ms,
           (SELECT count(*)::int FROM media_session_chunks WHERE tenant_id=$1 AND user_id=$2) AS msc,
           (SELECT count(*)::int FROM media_session_turns WHERE tenant_id=$1 AND user_id=$2) AS mst,
           (SELECT count(*)::int FROM media_session_tts_requests WHERE tenant_id=$1 AND user_id=$2) AS mtt,
           (SELECT count(*)::int FROM device_simulators WHERE tenant_id=$1 AND user_id=$2) AS ds,
           (SELECT count(*)::int FROM device_simulator_commands WHERE tenant_id=$1 AND user_id=$2) AS dsc,
           (SELECT count(*)::int FROM media_objects WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL) AS mo`,
        [tDel, uDel],
      )).rows[0];
      assert(Object.values(remAcc).every((n) => Number(n) === 0), `M15：账户删除媒体/模拟器残留：${JSON.stringify(remAcc)}`);
      const accReceipt = (await db.query(`SELECT receipt FROM deletion_jobs WHERE id=$1 AND tenant_id=$2`, [delReq.id, tDel])).rows[0]?.receipt;
      assert(Number(accReceipt?.counts?.mediaSessions ?? 0) >= 1 && Number(accReceipt?.counts?.deviceSimulators ?? 0) >= 1 && Number(accReceipt?.counts?.deviceSimulatorCommands ?? 0) >= 1 && Number(accReceipt?.counts?.mediaObjects ?? 0) >= 1, `M15：账户删除回执计数异常：${JSON.stringify(accReceipt?.counts)}`);
      await poll(
        () => Promise.resolve(fsMod.existsSync(delChunkPath) || fsMod.existsSync(delMediaPath)),
        (exists) => exists === false,
        'M15 账户删除物理文件清理',
        10_000,
      );
      assert(!fsMod.existsSync(delChunkPath) && !fsMod.existsSync(delMediaPath), 'M15：账户删除后媒体夹具物理文件仍存在');
      // ---------- 9) M15.1 复核阻塞项回归（隔离租户；真实 PostgreSQL + 构建产物服务模块） ----------
      {
        const prefMod = await mod('apps/server/dist/domain/preference-rules.js');
        const gwMod = await mod('apps/server/dist/capabilities/gateway.js');
        const configMod = await mod('apps/server/dist/config.js');
        const mediaDelSvc = await mod('apps/server/dist/media/media-deletion-service.js');
        const schedulerSvc = await mod('apps/server/dist/domain/scheduler-service.js');
        const memorySvc = await mod('apps/server/dist/domain/memory-service.js');
        const researchRules = await mod('apps/server/dist/domain/research-rules.js');
        const researchMod = await mod('apps/server/dist/knowledge/research-service.js');
        const pluginMod = await mod('apps/server/dist/plugins/manager.js');
        const goalMod = await mod('apps/server/dist/domain/goal-relationship-service.js');
        const planMod = await mod('apps/server/dist/domain/planning-service.js');
        const crypto = await import('node:crypto');
        const phRow = (await db.query(`SELECT password_hash FROM users WHERE id=$1`, [u])).rows[0];

        // 9.1 偏好场合匹配：带图/主动分享不得误命中照片类偏好，维修上下文优先。
        assert(prefMod.detectPreferenceScenario('帮我看看这张照片的构图') === 'photo_review', 'M15.1 复核：照片点评场景识别失败');
        assert(prefMod.detectPreferenceScenario('手机照片打不开，帮我维修') === 'repair', 'M15.1 复核：维修场景优先级失败');
        assert(prefMod.occasionMatches('照片点评', null, '帮我看看这个', null, { hasImage: true, scenario: 'chat' }) === false, 'M15.1 复核：普通聊天带图误命中照片偏好');
        assert(prefMod.occasionMatches('照片点评', null, '帮我看看这个', null, { hasImage: true, scenario: 'proactive_share', sceneText: '主动分享 daily' }) === false, 'M15.1 复核：主动分享误命中照片偏好');
        assert(prefMod.occasionMatches('照片点评', null, '帮我看看这个', null, { hasImage: true, scenario: 'photo_review' }) === true, 'M15.1 复核：明确照片点评场景未命中照片偏好');
        assert(prefMod.occasionMatches('照片', null, '手机照片打不开，帮我维修', null, { hasImage: true, scenario: 'repair' }) === false, 'M15.1 复核：维修上下文误命中照片偏好');
        assert(prefMod.preferenceScopeMatches({ scopeKind: 'occasion', scopeKey: '照片' }, { latestUserText: '今天天气不错', hasImage: true, scenario: 'proactive_share', sceneText: '主动分享 daily' }) === false, 'M15.1 复核：preferenceScopeMatches 未传场景/附件');

        // 9.2 费用预算估算：价格未知按保守预留，不按 0；全 0 单价免费估算为 0。
        const pricedConn = { config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2, perImage: 0.5, perAudioSecond: 0.01, perCharacter: 0.001 } } };
        const visionReserve = gwMod.estimateBudgetReserve(pricedConn, 'vision.analyze', { imageCount: 2 });
        assert(visionReserve.pricingKnown === true && Math.abs(visionReserve.reserveUsd - 1) < 1e-9, `M15.1 复核：视觉预留估算错误：${JSON.stringify(visionReserve)}`);
        const unknownTranscribe = gwMod.estimateBudgetReserve(pricedConn, 'audio.transcribe', {});
        assert(unknownTranscribe.pricingKnown === false && unknownTranscribe.reserveUsd > 0, `M15.1 复核：未知计费量未按保守预留：${JSON.stringify(unknownTranscribe)}`);
        const missingPricing = gwMod.estimateBudgetReserve({ config: {} }, 'llm.chat', { messages: [{ role: 'user', content: 'hi' }] });
        assert(missingPricing.pricingKnown === false && missingPricing.reserveUsd > 0, `M15.1 复核：缺失价格未按保守预留：${JSON.stringify(missingPricing)}`);
        const freeReserve = gwMod.estimateBudgetReserve({ config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } } }, 'llm.chat', { messages: [{ role: 'user', content: 'hi' }] });
        assert(freeReserve.pricingKnown === true && freeReserve.reserveUsd === 0, `M15.1 复核：全 0 单价免费能力预留应 0：${JSON.stringify(freeReserve)}`);

        // 9.2b 历史 cost_known=false 的免费/fake/本地调用不得污染付费日预算；真正付费连接上的未知成本仍须保守计入。
        {
          const T5 = randomUUID(), U5 = randomUUID(), A5 = randomUUID();
          await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.1 预算租户')`, [T5]);
          await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U5, T5, `m151_budget_${U5.slice(0, 8)}`, phRow.password_hash]);
          await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.1 预算伙伴')`, [A5, T5]);
          await insertConsent(T5, U5, ['cloud.llm']);
          const mkConn = async (key, adapter, config, dataPolicy) => {
            const id = randomUUID();
            await db.query(
              `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, base_url, declared_capabilities, config, data_policy)
               VALUES ($1,$2,$3,$4,$5,$6,'["llm.chat"]'::jsonb,$7::jsonb,$8::jsonb)`,
              [id, T5, key, `M15.1 预算 ${key}`, adapter, adapter === 'fake' ? null : 'http://127.0.0.1:9/v1', JSON.stringify(config), JSON.stringify(dataPolicy)],
            );
            return id;
          };
          const paidConnId = await mkConn('m151-paid', 'openai_compatible', { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0.01, outputPer1k: 0.02 } }, { processingLocation: 'approved_cloud', allowPrivateNetwork: true });
          const fakeConnId = await mkConn('m151-free-fake', 'fake', {}, { processingLocation: 'approved_cloud' });
          const localConnId = await mkConn('m151-free-local', 'openai_compatible', { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } }, { processingLocation: 'local_only', allowPrivateNetwork: true });
          const freeZeroConnId = await mkConn('m151-free-zero', 'openai_compatible', { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } }, { processingLocation: 'approved_cloud', allowPrivateNetwork: true });
          await db.query(
            `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
             VALUES ($1,$2,'m151-budget-paid','llm.chat',$3,'paid-model',true)`,
            [randomUUID(), T5, paidConnId],
          );
          const insertUnknownUsage = async (connectionId, key) => {
            await db.query(
              `INSERT INTO usage_records(id, tenant_id, provider_id, connection_id, capability_key, model, task_type, total_tokens, cost, cost_known, created_at)
               VALUES ($1,$2,$3,$4,'llm.chat','m','conversation',100,NULL,false,now())`,
              [randomUUID(), T5, key, connectionId],
            );
          };
          await insertUnknownUsage(fakeConnId, 'm151-free-fake');
          await insertUnknownUsage(localConnId, 'm151-free-local');
          await insertUnknownUsage(freeZeroConnId, 'm151-free-zero');
          const prevBudgetEnv = process.env.PAID_DAILY_BUDGET_USD;
          const prevReserveEnv = process.env.PAID_UNKNOWN_COST_RESERVE_USD;
          process.env.PAID_DAILY_BUDGET_USD = '0.025';
          process.env.PAID_UNKNOWN_COST_RESERVE_USD = '0.02';
          configMod.resetConfigCacheForTests();
          try {
            let freeHistoryErr = null;
            try {
              await gwMod.callCapability(T5, { agentId: A5, userId: U5, taskType: 'conversation' }, 'llm.chat', { messages: [{ role: 'user', content: 'budget probe' }] });
            } catch (err) {
              freeHistoryErr = err;
            }
            assert(freeHistoryErr?.code !== 'BUDGET_EXCEEDED', `M15.1 复核：免费/fake/本地未知费用历史污染付费预算：${JSON.stringify(freeHistoryErr)}`);
            const reservedAfterProbe = (await db.query(`SELECT count(*)::int AS n FROM usage_budget_reservations WHERE tenant_id=$1 AND status='reserved'`, [T5])).rows[0].n;
            assert(Number(reservedAfterProbe) === 0, `M15.1 复核：付费探针失败后预留未释放：${reservedAfterProbe}`);
            await insertUnknownUsage(paidConnId, 'm151-paid');
            let paidErr = null;
            try {
              await gwMod.callCapability(T5, { agentId: A5, userId: U5, taskType: 'conversation' }, 'llm.chat', { messages: [{ role: 'user', content: 'budget probe 2' }] });
            } catch (err) {
              paidErr = err;
            }
            assert(paidErr?.code === 'BUDGET_EXCEEDED', `M15.1 复核：付费连接的未知成本未保守计入预算：${JSON.stringify(paidErr)}`);
          } finally {
            if (prevBudgetEnv === undefined) delete process.env.PAID_DAILY_BUDGET_USD; else process.env.PAID_DAILY_BUDGET_USD = prevBudgetEnv;
            if (prevReserveEnv === undefined) delete process.env.PAID_UNKNOWN_COST_RESERVE_USD; else process.env.PAID_UNKNOWN_COST_RESERVE_USD = prevReserveEnv;
            configMod.resetConfigCacheForTests();
          }
        }

        // 9.3 普通聊天真实 HTTP 路由来源 + 媒体删除正文脱敏（隔离租户 T2）
        const T2 = randomUUID(), U2 = randomUUID(), A2 = randomUUID(), C2 = randomUUID();
        const uname2 = `m151_review_${U2.slice(0, 8)}`;
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.1 复核租户')`, [T2]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U2, T2, uname2, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.1 复核伙伴')`, [A2, T2]);
        await db.query(`INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M15.1 复核会话')`, [C2, T2, A2, U2]);
        await insertConsent(T2, U2, ['media.audio', 'media.image', 'cloud.llm']);
        // 为真实聊天路由准备 fake 的 llm.chat / vision.analyze / audio.transcribe 连接与运行时路由。
        const fakeCaps2 = [
          ['llm.chat', 'llm', 'fake-llm'],
          ['vision.analyze', 'vision', 'fake-vision'],
          ['audio.transcribe', 'audio', 'fake-audio-transcribe'],
        ];
        for (const [cap, key, model] of fakeCaps2) {
          const connId = randomUUID();
          await db.query(
            `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
             VALUES ($1,$2,$3,$4,'fake',$5::jsonb,'{}'::jsonb)`,
            [connId, T2, `m151-${key}-${T2.slice(0, 8)}`, `M15.1 复核 Fake ${key}`, JSON.stringify([cap])],
          );
          await db.query(
            `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
             VALUES ($1,$2,$3,$4,$5,$6,true)`,
            [randomUUID(), T2, `m151-${key}-${T2.slice(0, 8)}`, cap, connId, model],
          );
        }
        // 使用真实 /api/auth/login + Cookie/CSRF 以 T2 用户身份走普通聊天 HTTP 路由。
        const t2LoginRes = await fetch(`${BASE}/api/auth/login`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: uname2, password }),
        });
        const t2LoginData = await t2LoginRes.json();
        const t2Cookie = cookieFrom(t2LoginRes);
        const t2Csrf = t2LoginData.csrfToken;
        assert(t2LoginRes.ok && t2Cookie && t2Csrf, `M15.1 复核：T2 登录失败 ${t2LoginRes.status} ${JSON.stringify(t2LoginData)}`);
        const t2Headers = { 'Content-Type': 'application/json', Cookie: t2Cookie, 'X-CSRF-Token': t2Csrf };
        const sendT2Chat = async (payload) => {
          const res = await fetch(`${BASE}/api/agents/${A2}/conversation/messages`, {
            method: 'POST', headers: t2Headers, body: JSON.stringify(payload),
          });
          const text = await res.text();
          assert(res.status === 200 && text.includes('event: done'), `M15.1 复核：普通聊天真实路由失败 ${res.status} ${text.slice(0, 500)}`);
          return text;
        };
        const messageByClientId = async (clientMessageId) => (await db.query(
          `SELECT id, role, content, meta, client_message_id FROM messages
            WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=$3`,
          [T2, C2, clientMessageId],
        )).rows[0];
        const assistantReplyOf = async (userMessageId) => (await db.query(
          `SELECT id, role, content, meta FROM messages
            WHERE tenant_id=$1 AND conversation_id=$2 AND reply_to_message_id=$3 AND role='assistant' AND deleted_at IS NULL`,
          [T2, C2, userMessageId],
        )).rows[0];

        const mExplicit = await mediaSvc.storeMedia({
          tenantId: T2, agentId: A2, userId: U2, conversationId: C2, buffer: jpeg, filename: 'm151-explicit.jpg',
          retentionClass: 'user_managed', captureSource: 'file', capturePurpose: 'chat',
        });
        await sendT2Chat({ content: 'M151_EXPLICIT_KEEP 这是我拍的照片说明', clientMessageId: 'm151-explicit-media', mediaIds: [mExplicit.mediaId] });
        const explicit = { message: await messageByClientId('m151-explicit-media') };
        assert(explicit.message && explicit.message.role === 'user' && explicit.message.meta?.inputProvenance === 'user_assertion' && explicit.message.meta?.skipMemoryExtract !== true && JSON.stringify(explicit.message.meta ?? {}).includes(mExplicit.mediaId), `M15.1 复核：真实路由显式陈述来源/附件元数据异常：${JSON.stringify(explicit.message?.meta)}`);
        const explicitObs = (await db.query(`SELECT provenance_type, epistemic_status FROM observations WHERE source_ref=$1 AND tenant_id=$2`, [explicit.message.id, T2])).rows;
        assert(explicitObs.some((o) => o.provenance_type === 'user_assertion' && o.epistemic_status === 'asserted'), `M15.1 复核：真实路由显式陈述未写入用户观察：${JSON.stringify(explicitObs)}`);
        const explicitReply = await assistantReplyOf(explicit.message.id);
        assert(explicitReply && explicitReply.meta?.mediaDerived === true && Array.isArray(explicitReply.meta?.mediaIds) && explicitReply.meta.mediaIds.includes(mExplicit.mediaId) && explicitReply.meta?.skipMemoryExtract !== true, `M15.1 复核：普通助手回复缺少媒体派生元数据：${JSON.stringify(explicitReply?.meta)}`);

        const mPlaceholder = await mediaSvc.storeMedia({
          tenantId: T2, agentId: A2, userId: U2, conversationId: C2, buffer: jpeg, filename: 'm151-placeholder.jpg',
          retentionClass: 'user_managed', captureSource: 'file', capturePurpose: 'chat',
        });
        await sendT2Chat({ content: '', clientMessageId: 'm151-placeholder', mediaIds: [mPlaceholder.mediaId] });
        const placeholderMsg = { message: await messageByClientId('m151-placeholder') };
        assert(placeholderMsg.message?.role === 'system' && placeholderMsg.message.meta?.synthetic === true && placeholderMsg.message.meta?.inputProvenance === 'system_context' && placeholderMsg.message.meta?.skipMemoryExtract === true && placeholderMsg.message.meta?.inputKind === 'placeholder', `M15.1 复核：真实路由纯图占位标记异常：${JSON.stringify(placeholderMsg.message?.meta)}`);
        const placeholderObs = (await db.query(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [T2, placeholderMsg.message.id])).rows[0].n;
        assert(Number(placeholderObs) === 0, `M15.1 复核：真实路由纯图占位仍写用户陈述观察：${placeholderObs}`);
        const placeholderReply = await assistantReplyOf(placeholderMsg.message.id);
        assert(placeholderReply && placeholderReply.meta?.skipMemoryExtract === true && placeholderReply.meta?.mediaDerived === true, `M15.1 复核：纯图占位回复未继承跳过记忆/媒体派生标记：${JSON.stringify(placeholderReply?.meta)}`);
        const latestBeforeDelete = await chatMod.listMessagesLatest(T2, A2, U2, C2, { limit: 100 });
        assert(!latestBeforeDelete.items.some((m) => m.id === placeholderMsg.message.id), 'M15.1 复核：纯图合成占位出现在历史窗口（删除前）');

        const mAudio = await mediaSvc.storeMedia({
          tenantId: T2, agentId: A2, userId: U2, conversationId: C2, buffer: Buffer.from(makeWav(300)), filename: 'm151-audio.wav',
          retentionClass: 'user_managed', captureSource: 'file', capturePurpose: 'chat',
        });
        await sendT2Chat({ content: '', clientMessageId: 'm151-transcript', mediaIds: [mAudio.mediaId] });
        const transcriptMsg = { message: await messageByClientId('m151-transcript') };
        assert(transcriptMsg.message?.meta?.inputProvenance === 'agent_inference' && transcriptMsg.message.meta?.inputKind === 'transcript' && transcriptMsg.message.meta?.transcriptionOf === mAudio.mediaId && transcriptMsg.message.meta?.skipMemoryExtract === true && typeof transcriptMsg.message.content === 'string' && transcriptMsg.message.content.includes('演示语音转写'), `M15.1 复核：真实路由自动转写来源/跳过记忆标记异常：${JSON.stringify(transcriptMsg.message?.meta)}`);
        const transObs = (await db.query(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [T2, transcriptMsg.message.id])).rows[0].n;
        assert(Number(transObs) === 0, `M15.1 复核：真实路由自动转写仍写用户陈述观察：${transObs}`);
        const transcriptReply = await assistantReplyOf(transcriptMsg.message.id);
        assert(transcriptReply && transcriptReply.meta?.skipMemoryExtract === true && transcriptReply.meta?.mediaDerived === true, `M15.1 复核：自动转写回复未继承跳过记忆/媒体派生标记：${JSON.stringify(transcriptReply?.meta)}`);
        const transcriptContent = transcriptMsg.message.content;

        // 删除三份媒体：转写/占位/两条真实助手回复应清正文并保留语义 meta；显式文字保留但清除附件引用。
        const delExplicit = await mediaDelSvc.deleteMediaWithDependencies(T2, A2, U2, mExplicit.mediaId);
        const delPlaceholder = await mediaDelSvc.deleteMediaWithDependencies(T2, A2, U2, mPlaceholder.mediaId);
        const delAudio = await mediaDelSvc.deleteMediaWithDependencies(T2, A2, U2, mAudio.mediaId);
        const totalRedacted = [delExplicit, delPlaceholder, delAudio].reduce((n, r) => n + Number(r.impact?.messagesRedacted ?? 0), 0);
        assert(totalRedacted >= 5, `M15.1 复核：媒体删除未脱敏真实路由生成的消息正文：${JSON.stringify([delExplicit.impact, delPlaceholder.impact, delAudio.impact])}`);
        const afterIds = [explicit.message.id, placeholderMsg.message.id, transcriptMsg.message.id, explicitReply.id, placeholderReply.id, transcriptReply.id];
        const afterMsgs = (await db.query(`SELECT id, content, meta FROM messages WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [T2, afterIds])).rows;
        const byId = new Map(afterMsgs.map((r) => [r.id, r]));
        const trAfter = byId.get(transcriptMsg.message.id);
        const phAfter = byId.get(placeholderMsg.message.id);
        const keepAfter = byId.get(explicit.message.id);
        const exReplyAfter = byId.get(explicitReply.id);
        const phReplyAfter = byId.get(placeholderReply.id);
        const trReplyAfter = byId.get(transcriptReply.id);
        assert(trAfter?.content === '[媒体内容已删除]' && trAfter?.meta?.mediaDeleted === true && trAfter?.meta?.inputProvenance === 'agent_inference' && trAfter?.meta?.skipMemoryExtract === true, `M15.1 复核：真实转写消息删除后正文/meta 异常：${JSON.stringify(trAfter)}`);
        assert(phAfter?.content === '[媒体内容已删除]' && phAfter?.meta?.mediaDeleted === true && phAfter?.meta?.synthetic === true && phAfter?.meta?.inputProvenance === 'system_context', `M15.1 复核：真实占位消息删除后正文/meta 异常（synthetic 须保留）：${JSON.stringify(phAfter)}`);
        for (const [label, row, mustSkip] of [['显式媒体回复', exReplyAfter, false], ['占位回复', phReplyAfter, true], ['转写回复', trReplyAfter, true]]) {
          assert(row?.content === '[媒体内容已删除]' && row?.meta?.mediaDeleted === true && (!mustSkip || row?.meta?.skipMemoryExtract === true), `M15.1 复核：真实${label}删除后正文/meta 异常：${JSON.stringify(row)}`);
        }
        assert(keepAfter?.content.includes('M151_EXPLICIT_KEEP') && keepAfter?.meta?.mediaDeleted !== true && !JSON.stringify(keepAfter?.meta ?? {}).includes(mExplicit.mediaId), `M15.1 复核：真实路由显式陈述删除媒体后正文处理异常：${JSON.stringify(keepAfter)}`);
        const searchAfterDelete = await chatMod.searchConversationMessages(T2, A2, U2, C2, { query: transcriptContent.slice(0, 12) });
        assert(!JSON.stringify(searchAfterDelete).includes(transcriptContent) && !JSON.stringify(searchAfterDelete).includes('演示语音转写') && searchAfterDelete.items.every((it) => it.unavailable === true || it.content === undefined), `M15.1 复核：搜索仍泄漏真实转写正文：${JSON.stringify(searchAfterDelete)}`);
        const locatedDeleted = await chatMod.locateConversationMessage(T2, A2, U2, C2, transcriptMsg.message.id);
        assert(locatedDeleted.unavailable === true && !JSON.stringify(locatedDeleted).includes('演示语音转写') && (locatedDeleted.items?.length ?? 0) === 0, `M15.1 复核：历史定位仍返回真实转写正文：${JSON.stringify(locatedDeleted)}`);
        const latestAfterPlaceholder = await chatMod.listMessagesLatest(T2, A2, U2, C2, { limit: 100 });
        assert(!latestAfterPlaceholder.items.some((m) => m.id === placeholderMsg.message.id), 'M15.1 复核：纯图合成占位在删除后仍出现在历史窗口（meta.synthetic 丢失）');

        // 9.4 /memories 本地时区日期筛选 + 分页（不再只取前 50 条）
        const memIds = [];
        for (let i = 0; i < 55; i += 1) {
          const mid = randomUUID();
          memIds.push(mid);
          await db.query(
            `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, memory_type, status, content, provenance_type, updated_at)
             VALUES ($1,$2,$3,$4,'semantic','active',$5,'user_assertion','2026-12-19T17:00:00Z')`,
            [mid, T2, A2, U2, `M151 分页记忆 ${String(i).padStart(2, '0')}`],
          );
        }
        const tzMemId = randomUUID();
        await db.query(
          `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, memory_type, status, content, provenance_type, updated_at)
           VALUES ($1,$2,$3,$4,'semantic','active','M151 时区记忆','user_assertion','2026-12-20T16:30:00Z')`,
          [tzMemId, T2, A2, U2],
        );
        const priorMemId = randomUUID();
        await db.query(
          `INSERT INTO memory_records(id, tenant_id, agent_id, user_id, memory_type, status, content, provenance_type, updated_at)
           VALUES ($1,$2,$3,$4,'semantic','active','M151 前日UTC记忆','user_assertion','2026-12-20T10:00:00Z')`,
          [priorMemId, T2, A2, U2],
        );
        const tzList = await memorySvc.listMemories(T2, A2, U2, { dateFrom: '2026-12-21', dateTo: '2026-12-21', timeZone: 'Asia/Shanghai', limit: 50 });
        assert(tzList.items.some((m) => m.id === tzMemId) && !tzList.items.some((m) => m.id === priorMemId), `M15.1 复核：/memories 本地时区过滤异常：${JSON.stringify(tzList.items.map((m) => m.content).slice(0, 3))}`);
        const page1 = await memorySvc.listMemories(T2, A2, U2, { limit: 50 });
        assert(page1.items.length === 50 && page1.nextCursor, `M15.1 复核：记忆首页分页异常：${page1.items.length}/${page1.nextCursor}`);
        const page2 = await memorySvc.listMemories(T2, A2, U2, { limit: 50, cursor: page1.nextCursor });
        const allMemIds = new Set([...page1.items.map((m) => m.id), ...page2.items.map((m) => m.id)]);
        assert(page2.items.length >= 6 && allMemIds.size === page1.items.length + page2.items.length && allMemIds.size >= 56, `M15.1 复核：记忆第二页未加载或重复：${page1.items.length}+${page2.items.length} uniq=${allMemIds.size}`);

        // 9.5 研究复审调度：到期 answered/conflicted/insufficient 问题被重开并幂等入队
        const T3 = randomUUID(), U3 = randomUUID(), A3 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.1 复审租户')`, [T3]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U3, T3, `m151_review_sched_${U3.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.1 复审伙伴')`, [A3, T3]);
        const nowSched = new Date('2026-12-21T12:00:00.000Z');
        const dueQ = randomUUID();
        await db.query(
          `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, state, rounds_used, max_rounds, model_calls_used, max_model_calls, deadline_at, answered_at, next_review_at)
           VALUES ($1,$2,$3,$4,'M15.1 复审到期问题',$5,'到期复审',$6,2,3,1,1,$7,$8,$9)`,
          [dueQ, T3, A3, U3, crypto.createHash('sha256').update(`due-${dueQ}`).digest('hex'), 'answered', new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-21T11:00:00Z')],
        );
        const scanResSched = await schedulerSvc.scanSchedulesForTenant(db, T3, nowSched);
        assert(scanResSched.dueResearchQuestions === 1, `M15.1 复核：调度扫描未发现到期研究问题：${JSON.stringify(scanResSched)}`);
        const dueRow = (await db.query(`SELECT state, rounds_used, model_calls_used, reason_code, next_review_at, deadline_at FROM research_questions WHERE id=$1`, [dueQ])).rows[0];
        assert(dueRow.state === 'open' && dueRow.rounds_used === 0 && dueRow.model_calls_used === 0 && dueRow.reason_code === 'scheduled_review' && dueRow.next_review_at === null, `M15.1 复核：到期研究问题重开状态异常：${JSON.stringify(dueRow)}`);
        const dueJobs = (await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='research.run' AND idempotency_key LIKE $2`, [T3, `research.review:${dueQ}:%`])).rows[0].n;
        assert(Number(dueJobs) === 1, `M15.1 复核：研究复审未入队/重复入队：${dueJobs}`);

        // 9.5b 调度重开与入队事务化：预置同幂等键 Job 令 enqueueJob 返回 false，
        // 必须回滚“重开为 open / 清空 next_review_at”，问题仍保持原终态等待下一轮重试。
        const dueQFail = randomUUID();
        const failReviewAt = new Date('2026-12-21T11:45:00.000Z');
        await db.query(
          `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, state, rounds_used, max_rounds, model_calls_used, max_model_calls, deadline_at, answered_at, next_review_at)
           VALUES ($1,$2,$3,$4,'M15.1 复审入队失败回滚问题',$5,'失败注入','answered',1,3,1,1,$6,$7,$8)`,
          [dueQFail, T3, A3, U3, crypto.createHash('sha256').update(`due-fail-${dueQFail}`).digest('hex'), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T00:00:00Z'), failReviewAt],
        );
        const failJobKey = `research.review:${dueQFail}:${failReviewAt.getTime()}`;
        const failJobId = randomUUID();
        await db.query(
          `INSERT INTO jobs(id, tenant_id, job_type, aggregate_id, partition_key, idempotency_key, payload, priority, max_attempts, available_at, expires_at)
           VALUES ($1,$2,'research.run',$3,$4,$5,'{}'::jsonb,100,8,$6,NULL)`,
          [failJobId, T3, dueQFail, `research:${dueQFail}`, failJobKey, failReviewAt],
        );
        await schedulerSvc.scanSchedulesForTenant(db, T3, nowSched);
        const failAfter = (await db.query(`SELECT state, reason_code, next_review_at FROM research_questions WHERE id=$1`, [dueQFail])).rows[0];
        assert(failAfter.state === 'answered' && failAfter.reason_code !== 'scheduled_review' && failAfter.next_review_at && new Date(failAfter.next_review_at).getTime() === failReviewAt.getTime(), `M15.1 复核：入队失败后问题未回滚到原终态/next_review_at：${JSON.stringify(failAfter)}`);
        const failJobsAfter = (await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T3, failJobKey])).rows[0].n;
        assert(Number(failJobsAfter) === 1, `M15.1 复核：失败注入 Job 台账异常：${failJobsAfter}`);
        await db.query(`DELETE FROM jobs WHERE id=$1 AND tenant_id=$2`, [failJobId, T3]);
        await schedulerSvc.scanSchedulesForTenant(db, T3, nowSched);
        const failRetry = (await db.query(`SELECT state, rounds_used, model_calls_used, reason_code, next_review_at FROM research_questions WHERE id=$1`, [dueQFail])).rows[0];
        const failJobsRetry = (await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T3, failJobKey])).rows[0].n;
        assert(failRetry.state === 'open' && failRetry.rounds_used === 0 && failRetry.model_calls_used === 0 && failRetry.reason_code === 'scheduled_review' && failRetry.next_review_at === null && Number(failJobsRetry) === 1, `M15.1 复核：障碍移除后复审未成功重开/入队：${JSON.stringify({ failRetry, failJobsRetry })}`);

        const dueQ2 = randomUUID();
        await db.query(
          `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, state, rounds_used, max_rounds, model_calls_used, max_model_calls, deadline_at, answered_at, next_review_at)
           VALUES ($1,$2,$3,$4,'M15.1 复审状态计数问题',$5,'到期复审','insufficient',1,3,0,1,$6,$7,$8)`,
          [dueQ2, T3, A3, U3, crypto.createHash('sha256').update(`due2-${dueQ2}`).digest('hex'), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-21T11:30:00Z')],
        );
        const schedStatus = await schedulerSvc.getSchedulerStatus(T3, nowSched, db);
        assert(schedStatus.counts?.dueResearchQuestions === 1, `M15.1 复核：调度状态未统计 dueResearchQuestions：${JSON.stringify(schedStatus.counts)}`);

        // 9.6 研究跨用户私有知识隔离 + 摘录 hash 独立性分组 + 统一核验写入 supported
        const T4 = randomUUID(), UA = randomUUID(), UB = randomUUID(), A4 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.1 研究隔离租户')`, [T4]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [UA, T4, `m151_research_a_${UA.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'member')`, [UB, T4, `m151_research_b_${UB.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.1 研究伙伴')`, [A4, T4]);
        const fakeConn2 = randomUUID();
        await db.query(
          `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
           VALUES ($1,$2,'m151-review-fake','M15.1 复核 Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
          [fakeConn2, T4],
        );
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
           VALUES ($1,$2,'m151-review-llm','llm.chat',$3,'fake-llm',true)`,
          [randomUUID(), T4, fakeConn2],
        );
        await insertConsent(T4, UA, ['cloud.llm']);
        const question = 'm151zsource 的结论是什么？';
        const excerpt = 'm151zsource 的结论是有帮助。';
        const terms = researchRules.buildSourceSearchTerms(question, 10);
        const sentences = excerpt.split(/(?<=[。！？.!?\n])/).map((s) => s.trim()).filter(Boolean);
        const matches = sentences.filter((s) => terms.some((t) => s.toLowerCase().includes(t.toLowerCase())));
        const chosen = (matches.length > 0 ? matches.slice(0, 2).join(' ') : excerpt.slice(0, 360)).slice(0, 480);
        const excerptHash = crypto.createHash('sha256').update(chosen.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')).digest('hex');
        const dedupeKey = `research-snippet:${excerptHash}`;
        for (const [n, pageHash] of [['one', 'pagehash-one'], ['two', 'pagehash-two']]) {
          const sid = randomUUID();
          await db.query(
            `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title, summary, permitted_excerpt, content_hash, visibility_scope, source_status, deleted_at)
             VALUES ($1,$2,$3,$4,'user','web',$5,NULL,NULL,$6,$7,'agent','available',NULL)`,
            [sid, T4, A4, UA, `https://example.com/m151-review-${n}`, excerpt, pageHash],
          );
        }
        const otherKnowledgeId = randomUUID();
        await db.query(
          `INSERT INTO knowledge_items(id, tenant_id, agent_id, user_id, owner_user_id, version, knowledge_type, statement, summary, epistemic_status, evidence_refs, relation_refs, visibility_scope, dedupe_key)
           VALUES ($1,$2,$3,$4,$4,1,'fact','M151_OTHER_PRIVATE 其他用户私有知识','其他用户私有摘要','candidate','[]'::jsonb,'[]'::jsonb,'user',$5)`,
          [otherKnowledgeId, T4, A4, UB, dedupeKey],
        );
        const q4 = randomUUID();
        await db.query(
          `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, state, deadline_at)
           VALUES ($1,$2,$3,$4,$5,$6,'给出有证据结论',$7,$8)`,
          [q4, T4, A4, UA, question, crypto.createHash('sha256').update(`research-${q4}`).digest('hex'), 'open', new Date(Date.now() + 3600_000)],
        );
        await researchMod.runResearchJob(T4, { questionId: q4 }, { now: new Date() });
        const otherAfter = (await db.query(
          `SELECT epistemic_status, last_validated_at, (SELECT count(*)::int FROM knowledge_evidence ke WHERE ke.knowledge_item_id=$1) AS ev FROM knowledge_items WHERE id=$1`,
          [otherKnowledgeId],
        )).rows[0];
        assert(otherAfter.epistemic_status === 'candidate' && otherAfter.last_validated_at === null && Number(otherAfter.ev) === 0, `M15.1 复核：研究读取/修改了其他用户私有知识：${JSON.stringify(otherAfter)}`);
        const newKnowledge = (await db.query(
          `SELECT id, epistemic_status, last_validated_at FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2 AND dedupe_key=$3 AND owner_user_id=$4 AND id<>$5`,
          [T4, A4, dedupeKey, UA, otherKnowledgeId],
        )).rows;
        assert(newKnowledge.length === 1 && newKnowledge[0].epistemic_status === 'supported' && newKnowledge[0].epistemic_status !== 'validated' && newKnowledge[0].last_validated_at !== null, `M15.1 复核：研究抽取未按统一核验落 supported：${JSON.stringify(newKnowledge)}`);
        const evNew = (await db.query(
          `SELECT independence_group, count(*)::int AS n FROM knowledge_evidence WHERE knowledge_item_id=$1 GROUP BY independence_group`,
          [newKnowledge[0].id],
        )).rows;
        assert(evNew.length === 1 && Number(evNew[0].n) === 2 && evNew[0].independence_group === `excerpt:${excerptHash}`, `M15.1 复核：同摘录跨页未按摘录 hash 分为同一独立组：${JSON.stringify(evNew)}`);
        // 反例不得默认挂到已有支持知识上：独立创建反例知识项
        const negSource = randomUUID();
        await db.query(
          `INSERT INTO external_sources(id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title, summary, permitted_excerpt, content_hash, visibility_scope, source_status, deleted_at)
           VALUES ($1,$2,$3,$4,'user','web','https://example.com/m151-review-neg',NULL,NULL,$5,'pagehash-neg','agent','available',NULL)`,
          [negSource, T4, A4, UA, 'm151zsource 的结论是错误误区，不推荐使用。'],
        );
        const q4b = randomUUID();
        await db.query(
          `INSERT INTO research_questions(id, tenant_id, agent_id, user_id, question, question_key, stop_condition, state, deadline_at)
           VALUES ($1,$2,$3,$4,$5,$6,'保留冲突双方证据',$7,$8)`,
          [q4b, T4, A4, UA, question, crypto.createHash('sha256').update(`research-neg-${q4b}`).digest('hex'), 'open', new Date(Date.now() + 3600_000)],
        );
        await researchMod.runResearchJob(T4, { questionId: q4b }, { now: new Date() });
        const supportRow = (await db.query(`SELECT epistemic_status FROM knowledge_items WHERE id=$1`, [newKnowledge[0].id])).rows[0];
        const conflictRows = (await db.query(
          `SELECT ki.id, ki.epistemic_status, count(ke.id)::int AS ev FROM knowledge_items ki LEFT JOIN knowledge_evidence ke ON ke.knowledge_item_id=ki.id
           WHERE ki.tenant_id=$1 AND ki.agent_id=$2 AND ki.statement LIKE '反例/%' GROUP BY ki.id, ki.epistemic_status`,
          [T4, A4],
        )).rows;
        assert(conflictRows.length === 1 && conflictRows[0].id !== newKnowledge[0].id && conflictRows[0].ev >= 1, `M15.1 复核：refutes 反例未独立成项或误挂支持知识：${JSON.stringify({ conflictRows, supportRow })}`);

        // 9.7 M15.2 A4 插件能力路由三态（真实 PostgreSQL + 真实网关，拒绝/待确认零模型调用、fixed 不回退默认）
        const mig0042 = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0042%'`);
        assert(mig0042.rows.some((r) => String(r.version).startsWith('0042')), `M15.2 A4：迁移 0042 未应用：${JSON.stringify(mig0042.rows)}`);
        const T5 = randomUUID(), U5 = randomUUID(), A5 = randomUUID();
        const CONN5 = randomUUID(), R_DEFAULT = randomUUID(), R_ALT = randomUUID();
        const MANIFEST5 = {
          manifestVersion: 1,
          id: 'm152-route-probe',
          name: 'M15.2 路由三态探针',
          version: '1.0.0',
          apiVersion: '1',
          kind: 'input_processor',
          entry: { type: 'process', command: 'node', args: ['index.js'] },
          requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
          permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 30000 },
          configSchema: { type: 'object', properties: {} },
          limits: { timeoutMs: 30000 },
        };
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.2 A4 路由三态租户')`, [T5]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U5, T5, `m152_route_${U5.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.2 A4 伙伴')`, [A5, T5]);
        await insertConsent(T5, U5, ['cloud.llm']);
        await db.query(
          `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
           VALUES ($1,$2,'m152-fake-llm','M15.2 A4 Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
          [CONN5, T5],
        );
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled)
           VALUES ($1,$2,'M15.2 默认路由','llm.chat',$3,'fake-llm',true,true)`,
          [R_DEFAULT, T5, CONN5],
        );
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled)
           VALUES ($1,$2,'M15.2 非默认指定路由','llm.chat',$3,'fake-llm-alt',false,true)`,
          [R_ALT, T5, CONN5],
        );
        const INSTALL5 = randomUUID(), INSTANCE5 = randomUUID();
        await db.query(
          `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, source, trust_level)
           VALUES ($1,$2,'m152-route-probe','1.0.0',$3::jsonb,'upload','third_party')`,
          [INSTALL5, T5, JSON.stringify(MANIFEST5)],
        );
        await db.query(
          `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, enabled)
           VALUES ($1,$2,$3,'m152-route-instance','M15.2 A4 第三方实例',true)`,
          [INSTANCE5, T5, INSTALL5],
        );
        const usageCount5 = async () => Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T5])).rows[0].n);
        const reservationCount5 = async () => Number((await db.query(`SELECT count(*)::int AS n FROM usage_budget_reservations WHERE tenant_id=$1`, [T5])).rows[0].n);
        const latestUsageModel5 = async () => (await db.query(`SELECT model FROM usage_records WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 1`, [T5])).rows[0]?.model ?? null;
        const callPlugin5 = () =>
          pluginMod.executePluginCapabilityCall(T5, INSTANCE5, 'third_party', { userId: U5, agentId: A5 }, 'llm.chat', {
            messages: [{ role: 'user', content: 'M15.2 A4 ping' }],
          }, null);
        const expectPluginErr5 = async (fn, label) => {
          try {
            await fn();
          } catch (err) {
            return err;
          }
          throw new Error(`M15.2 A4：${label} 应失败但成功`);
        };
        const listBinding5 = async () => {
          const listed = await pluginMod.listPlugins(T5);
          return listed.bindings.find((b) => b.pluginInstanceId === INSTANCE5 && b.capabilityKey === 'llm.chat');
        };

        const legacyPending = await listBinding5();
        assert(legacyPending?.mode === 'pending_confirmation' && legacyPending.available === false && legacyPending.reason === 'pending_confirmation' && legacyPending.resolvedRoute === null, `M15.2 A4：旧第三方空绑定未标待确认：${JSON.stringify(legacyPending)}`);
        const beforePending = { u: await usageCount5(), r: await reservationCount5() };
        const pendingErr = await expectPluginErr5(callPlugin5, '待确认空绑定调用');
        assert(pendingErr.code === 'PLUGIN_NOT_ALLOWED' && pendingErr.details?.reason === 'pending_confirmation', `M15.2 A4：待确认空绑定错误异常：${pendingErr.code} ${JSON.stringify(pendingErr.details)}`);
        assert((await usageCount5()) === beforePending.u && (await reservationCount5()) === beforePending.r, 'M15.2 A4：待确认空绑定仍发起模型调用/预留');

        await pluginMod.setInstanceBindings(T5, INSTANCE5, [{ capabilityKey: 'llm.chat', mode: 'fixed', routeId: R_ALT }], { userId: U5 });
        const fixedView = await listBinding5();
        assert(fixedView?.mode === 'fixed' && fixedView.available === true && fixedView.resolvedRoute?.routeId === R_ALT && fixedView.resolvedRoute?.routeName === 'M15.2 非默认指定路由' && fixedView.resolvedRoute?.pricingState === 'unknown', `M15.2 A4：fixed 解析展示异常：${JSON.stringify(fixedView)}`);
        const beforeFixedCall = await usageCount5();
        await callPlugin5();
        assert((await usageCount5()) === beforeFixedCall + 1 && (await latestUsageModel5()) === 'fake-llm-alt', `M15.2 A4：fixed 未实际走指定路由：model=${await latestUsageModel5()}`);

        await db.query(`UPDATE capability_routes SET enabled=false WHERE id=$1 AND tenant_id=$2`, [R_ALT, T5]);
        const fixedDisabledView = await listBinding5();
        assert(fixedDisabledView?.available === false && fixedDisabledView.reason === 'fixed_route_unavailable', `M15.2 A4：fixed 失效未标不可用：${JSON.stringify(fixedDisabledView)}`);
        const beforeFixedDisabled = await usageCount5();
        const fixedDisabledErr = await expectPluginErr5(callPlugin5, 'fixed 路由停用调用');
        assert(fixedDisabledErr.code === 'ROUTE_NOT_CONFIGURED', `M15.2 A4：fixed 路由停用错误应为 ROUTE_NOT_CONFIGURED：${fixedDisabledErr.code}`);
        assert((await usageCount5()) === beforeFixedDisabled, 'M15.2 A4：fixed 路由停用后仍调用/回退默认');

        await pluginMod.setInstanceBindings(T5, INSTANCE5, [{ capabilityKey: 'llm.chat', mode: 'deny' }], { userId: U5 });
        const deniedView = await listBinding5();
        assert(deniedView?.mode === 'deny' && deniedView.available === false && deniedView.reason === 'denied_by_owner' && deniedView.resolvedRoute === null, `M15.2 A4：deny 解析异常：${JSON.stringify(deniedView)}`);
        const beforeDeny = await usageCount5();
        const denyErr = await expectPluginErr5(callPlugin5, 'deny 调用');
        assert(denyErr.code === 'PLUGIN_NOT_ALLOWED' && denyErr.details?.reason === 'denied_by_owner', `M15.2 A4：deny 错误异常：${denyErr.code}`);
        assert((await usageCount5()) === beforeDeny, 'M15.2 A4：deny 仍发起调用');

        await pluginMod.setInstanceBindings(T5, INSTANCE5, [{ capabilityKey: 'llm.chat', mode: 'default' }], { userId: U5 });
        const defaultView = await listBinding5();
        assert(defaultView?.mode === 'default' && defaultView.available === true && defaultView.resolvedRoute?.routeId === R_DEFAULT, `M15.2 A4：default 解析展示异常：${JSON.stringify(defaultView)}`);
        const beforeDefaultCall = await usageCount5();
        await callPlugin5();
        assert((await usageCount5()) === beforeDefaultCall + 1 && (await latestUsageModel5()) === 'fake-llm', `M15.2 A4：default 未走 is_default 路由：model=${await latestUsageModel5()}`);

        await db.query(`UPDATE capability_routes SET is_default=false WHERE id=$1 AND tenant_id=$2`, [R_DEFAULT, T5]);
        const noDefaultView = await listBinding5();
        assert(noDefaultView?.available === false && noDefaultView.reason === 'no_default_route', `M15.2 A4：无默认路由时未停止：${JSON.stringify(noDefaultView)}`);
        const beforeNoDefault = await usageCount5();
        const noDefaultErr = await expectPluginErr5(callPlugin5, '无默认路由调用');
        assert(noDefaultErr.code === 'ROUTE_NOT_CONFIGURED', `M15.2 A4：无默认路由应 ROUTE_NOT_CONFIGURED：${noDefaultErr.code}`);
        assert((await usageCount5()) === beforeNoDefault, 'M15.2 A4：无默认路由时仍任取启用路由并调用');

        // 旧客户端提交空值不得扩大权限：第三方映射 deny，且显式空对象/省略均不会恢复默认。
        await pluginMod.setInstanceBindings(T5, INSTANCE5, [{ capabilityKey: 'llm.chat', routeId: null }], { userId: U5 });
        const legacyClientDeny = await listBinding5();
        assert(legacyClientDeny?.mode === 'deny' && legacyClientDeny.available === false, `M15.2 A4：旧客户端空绑定被扩大权限：${JSON.stringify(legacyClientDeny)}`);

        // 第一方旧缺行保留 default 语义；恢复默认路由后可解析。
        await db.query(`UPDATE capability_routes SET is_default=true WHERE id=$1 AND tenant_id=$2`, [R_DEFAULT, T5]);
        const INSTALL6 = randomUUID(), INSTANCE6 = randomUUID();
        await db.query(
          `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, source, trust_level)
           VALUES ($1,$2,'m152-route-first','1.0.0',$3::jsonb,'builtin','first_party')`,
          [INSTALL6, T5, JSON.stringify(MANIFEST5)],
        );
        await db.query(
          `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, enabled)
           VALUES ($1,$2,$3,'m152-route-first-instance','M15.2 A4 第一方实例',true)`,
          [INSTANCE6, T5, INSTALL6],
        );
        const listedAfterFirst = await pluginMod.listPlugins(T5);
        const firstMissing = listedAfterFirst.bindings.find((b) => b.pluginInstanceId === INSTANCE6 && b.capabilityKey === 'llm.chat');
        assert(firstMissing?.mode === 'default' && firstMissing.available === true && firstMissing.resolvedRoute?.routeId === R_DEFAULT, `M15.2 A4：第一方旧缺行未保留 default：${JSON.stringify(firstMissing)}`);

        // 9.8 M15.2 A2 目标规划时机（真实 PostgreSQL + 真实调度/规划服务；fake provider 只证明确定性调度与零/一次调用，不代表真实模型效果）
        const mig0043 = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0043%'`);
        assert(mig0043.rows.some((r) => String(r.version).startsWith('0043')), `M15.2 A2：迁移 0043 未应用：${JSON.stringify(mig0043.rows)}`);
        const T6 = randomUUID(), U6 = randomUUID(), A6 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.2 A2 规划时机租户')`, [T6]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U6, T6, `m152_goal_${U6.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.2 A2 伙伴')`, [A6, T6]);
        await db.query(`INSERT INTO relationship_states(id, tenant_id, agent_id, user_id, status) VALUES ($1,$2,$3,$4,'active')`, [randomUUID(), T6, A6, U6]);
        await insertConsent(T6, U6, ['cloud.llm']);
        const conn6 = randomUUID();
        await db.query(
          `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
           VALUES ($1,$2,'m152-goal-fake','M15.2 A2 Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
          [conn6, T6],
        );
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
           VALUES ($1,$2,'M15.2 A2 llm','llm.chat',$3,'fake-llm',true)`,
          [randomUUID(), T6, conn6],
        );
        const baseMs = Date.now();
        const dueIso = new Date(baseMs + 2 * 3600_000).toISOString();
        const firstIso = new Date(baseMs + 3600_000).toISOString();

        // 只记录：即使有截止时间也不触发调度、不调用模型
        const recordGoal = await goalMod.createUserGoal(T6, A6, U6, {
          title: 'M15.2 只记录目标（含 URL 也不应自动探索）',
          description: '参考 https://example.com/m152-record-only',
          planningMode: 'record',
          dueAt: dueIso,
          timezone: 'Asia/Shanghai',
        });
        const recordRow = (await db.query(`SELECT planning_mode, due_at, next_plan_at FROM goals WHERE id=$1`, [recordGoal.id])).rows[0];
        assert(recordRow.planning_mode === 'record' && recordRow.due_at instanceof Date && recordRow.next_plan_at === null, `M15.2 A2：只记录目标存储异常：${JSON.stringify({ planning_mode: recordRow.planning_mode, next_plan_at: recordRow.next_plan_at })}`);
        const scanRecord = await schedulerSvc.scanSchedulesForTenant(db, T6, new Date(baseMs + 3 * 3600_000));
        const recordJobs = Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='goal.plan'`, [T6])).rows[0].n);
        assert(Number(scanRecord.dueGoals) === 0 && recordJobs === 0, `M15.2 A2：只记录目标被调度/入队：${JSON.stringify({ dueGoals: scanRecord.dueGoals, recordJobs })}`);
        const usageBeforeRecord = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T6])).rows[0].n);
        const recordRun = await planMod.runGoalPlan(T6, recordGoal.id, { jobId: randomUUID(), now: new Date(baseMs + 3 * 3600_000) });
        const usageAfterRecord = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T6])).rows[0].n);
        assert(recordRun.status === 'skipped' && recordRun.reasonCode === 'GOAL_RECORD_ONLY' && usageAfterRecord === usageBeforeRecord, `M15.2 A2：只记录目标仍执行/调用模型：${JSON.stringify(recordRun)}`);

        // 指定时间规划一次：事务内写入计划版本/入队依据；提前一分钟不入队，刚到期只入队一次；双 Worker 最多一次有效执行
        const scheduledGoal = await goalMod.createUserGoal(T6, A6, U6, {
          title: 'M15.2 指定时间规划一次',
          planningMode: 'scheduled',
          firstPlanAt: firstIso,
          dueAt: dueIso,
          timezone: 'Asia/Shanghai',
        });
        const firstMs = new Date(firstIso).getTime();
        const scheduledRow = (await db.query(`SELECT planning_mode, plan_version, first_plan_at, next_plan_at, due_at FROM goals WHERE id=$1`, [scheduledGoal.id])).rows[0];
        assert(scheduledRow.planning_mode === 'scheduled_once' && Number(scheduledRow.plan_version) === 1 && new Date(scheduledRow.first_plan_at).getTime() === firstMs && new Date(scheduledRow.next_plan_at).getTime() === firstMs && new Date(scheduledRow.due_at).getTime() === new Date(dueIso).getTime(), `M15.2 A2：指定时间规划存储/UTC 异常：${JSON.stringify(scheduledRow)}`);
        const schedKey = `goal.plan:${scheduledGoal.id}:1:${firstMs}`;
        const jobCount = async () => Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T6, schedKey])).rows[0].n);
        assert((await jobCount()) === 1, 'M15.2 A2：创建指定时间目标未在事务内入队或重复入队');
        await schedulerSvc.scanSchedulesForTenant(db, T6, new Date(firstMs - 60_000));
        assert((await jobCount()) === 1 && Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND job_type='goal.plan'`, [T6])).rows[0].n) === 1, 'M15.2 A2：提前一分钟误触发规划');
        await schedulerSvc.scanSchedulesForTenant(db, T6, new Date(firstMs));
        await schedulerSvc.scanSchedulesForTenant(db, T6, new Date(firstMs + 1));
        assert((await jobCount()) === 1, 'M15.2 A2：刚到期/重复调度导致重复入队');
        const beforeDup = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T6])).rows[0].n);
        const dupRes = await Promise.all([
          planMod.runGoalPlan(T6, scheduledGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: firstIso, now: new Date(firstMs) }),
          planMod.runGoalPlan(T6, scheduledGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: firstIso, now: new Date(firstMs) }),
        ]);
        const afterDup = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T6])).rows[0].n);
        const nonSkipped = dupRes.filter((r) => !(r.status === 'skipped' && ['GOAL_ALREADY_PLANNED', 'GOAL_NOT_ACTIVE'].includes(r.reasonCode)));
        const afterRunRow = (await db.query(`SELECT next_plan_at, last_plan_status, last_plan_at FROM goals WHERE id=$1`, [scheduledGoal.id])).rows[0];
        assert(nonSkipped.length === 1, `M15.2 A2：双 Worker/双击不是最多一次有效执行：${JSON.stringify(dupRes)}`);
        assert(afterRunRow.next_plan_at === null && afterRunRow.last_plan_status && afterDup - beforeDup <= 1, `M15.2 A2：单次目标完成后仍保留自动规划或调用超过一次：${JSON.stringify({ afterRunRow, delta: afterDup - beforeDup, dupRes })}`);
        // 完成后再次执行旧任务必须失效（不再自动规划）
        const rerun = await planMod.runGoalPlan(T6, scheduledGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: firstIso, now: new Date(firstMs + 1000) });
        assert(rerun.status === 'skipped' && ['GOAL_ALREADY_PLANNED', 'GOAL_NOT_ACTIVE', 'PLAN_VERSION_STALE'].includes(rerun.reasonCode), `M15.2 A2：单次目标完成后仍重复执行：${JSON.stringify(rerun)}`);
        // 手动重试沿用同一 plan_version + first_plan_at 逻辑标识（attempt 递增），可再次执行一次
        const retryInfo = await goalMod.retryUserGoalPlan(T6, A6, U6, scheduledGoal.id);
        assert(retryInfo.enqueued === true && Number(retryInfo.attempt) >= 1 && retryInfo.planVersion === 1 && retryInfo.triggerAt === firstIso, `M15.2 A2：手动重试未沿用同一逻辑执行标识：${JSON.stringify(retryInfo)}`);
        const retryRun = await planMod.runGoalPlan(T6, scheduledGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: firstIso, attempt: retryInfo.attempt, manualRetry: true, now: new Date(firstMs + 2000) });
        assert(!(retryRun.status === 'skipped' && retryRun.reasonCode === 'GOAL_ALREADY_PLANNED'), `M15.2 A2：手动重试被误判为已完成：${JSON.stringify(retryRun)}`);
        assert((await db.query(`SELECT next_plan_at FROM goals WHERE id=$1`, [scheduledGoal.id])).rows[0].next_plan_at === null, 'M15.2 A2：手动重试后单次目标又恢复自动调度');

        // 改期使旧任务失效；新计划版本写入新入队依据
        const reschedGoal = await goalMod.createUserGoal(T6, A6, U6, {
          title: 'M15.2 改期失效旧任务',
          planningMode: 'scheduled',
          firstPlanAt: new Date(baseMs + 4 * 3600_000).toISOString(),
        });
        const reschedOldTrigger = new Date(baseMs + 4 * 3600_000).toISOString();
        const reschedNewTrigger = new Date(baseMs + 6 * 3600_000).toISOString();
        const updated = await goalMod.updateUserGoalSchedule(T6, A6, U6, reschedGoal.id, {
          planningMode: 'scheduled',
          firstPlanAt: reschedNewTrigger,
          expectedVersion: reschedGoal.version,
        });
        assert(Number(updated.planVersion) === 2 && new Date(updated.nextPlanAt).getTime() === new Date(reschedNewTrigger).getTime(), `M15.2 A2：改期未递增计划版本/写新触发时间：${JSON.stringify({ planVersion: updated.planVersion, nextPlanAt: updated.nextPlanAt })}`);
        const staleRes = await planMod.runGoalPlan(T6, reschedGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: reschedOldTrigger, now: new Date(baseMs + 5 * 3600_000) });
        assert(staleRes.status === 'skipped' && staleRes.reasonCode === 'PLAN_VERSION_STALE', `M15.2 A2：改期后旧任务未失效：${JSON.stringify(staleRes)}`);
        const newJobCount = Number((await db.query(`SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T6, `goal.plan:${reschedGoal.id}:2:${new Date(reschedNewTrigger).getTime()}`])).rows[0].n);
        assert(newJobCount === 1, 'M15.2 A2：改期后新计划版本未入队');
        // 暂停/取消后旧任务不得执行
        const pausedGoal = await goalMod.createUserGoal(T6, A6, U6, {
          title: 'M15.2 暂停后旧任务失效',
          planningMode: 'scheduled',
          firstPlanAt: new Date(baseMs + 7 * 3600_000).toISOString(),
        });
        const paused = await goalMod.transitionGoal(T6, A6, U6, pausedGoal.id, 'paused', pausedGoal.version);
        const pausedRun = await planMod.runGoalPlan(T6, pausedGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: new Date(baseMs + 7 * 3600_000).toISOString(), now: new Date(baseMs + 7 * 3600_000) });
        assert(paused.state === 'paused' && pausedRun.status === 'skipped' && pausedRun.reasonCode === 'GOAL_NOT_ACTIVE', `M15.2 A2：暂停后旧任务仍执行：${JSON.stringify(pausedRun)}`);
        const cancelledGoal = await goalMod.createUserGoal(T6, A6, U6, {
          title: 'M15.2 取消后旧任务失效',
          planningMode: 'scheduled',
          firstPlanAt: new Date(baseMs + 8 * 3600_000).toISOString(),
        });
        const cancelled = await goalMod.transitionGoal(T6, A6, U6, cancelledGoal.id, 'cancelled', cancelledGoal.version);
        const cancelledRun = await planMod.runGoalPlan(T6, cancelledGoal.id, { jobId: randomUUID(), planVersion: 1, triggerAt: new Date(baseMs + 8 * 3600_000).toISOString(), now: new Date(baseMs + 8 * 3600_000) });
        assert(cancelled.state === 'cancelled' && cancelledRun.status === 'skipped' && cancelledRun.reasonCode === 'GOAL_NOT_ACTIVE', `M15.2 A2：取消后旧任务仍执行：${JSON.stringify(cancelledRun)}`);
        // 过去时间/截止冲突校验
        let pastRejected = false;
        try {
          await goalMod.createUserGoal(T6, A6, U6, { title: '过去规划', planningMode: 'scheduled', firstPlanAt: new Date(baseMs - 60_000).toISOString() });
        } catch (err) { pastRejected = /必须晚于当前时间/.test(String(err?.message ?? err)); }
        assert(pastRejected, 'M15.2 A2：过去规划时间未被拒绝');
        let conflictRejected = false;
        try {
          await goalMod.createUserGoal(T6, A6, U6, { title: '截止冲突', planningMode: 'scheduled', firstPlanAt: new Date(baseMs + 9 * 3600_000).toISOString(), dueAt: new Date(baseMs + 8 * 3600_000).toISOString() });
        } catch (err) { conflictRejected = /不能晚于截止时间/.test(String(err?.message ?? err)); }
        assert(conflictRejected, 'M15.2 A2：规划时间晚于截止时间未被拒绝');

        // 9.9 M15.2 A3 第三方 ZIP 预览→安装→审批→幂等创建实例→预检阻止→绑定/额度→升级/回退→卸载（真实 PostgreSQL；无容器沙箱为确定性阻止，不代表真实容器运行）
        const mig0044 = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0044%'`);
        assert(mig0044.rows.some((r) => String(r.version).startsWith('0044')), `M15.2 A3：迁移 0044 未应用：${JSON.stringify(mig0044.rows)}`);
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
        const expectPluginErr = async (fn) => {
          try {
            await fn();
            return null;
          } catch (err) {
            return { code: err?.code, details: err?.details, message: String(err?.message ?? err) };
          }
        };
        const T7 = randomUUID(), U7 = randomUUID(), A7 = randomUUID(), CONN7 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.2 A3 插件全链路租户')`, [T7]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U7, T7, `m152_plugin_${U7.slice(0, 8)}`, phRow.password_hash]);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.2 A3 伙伴')`, [A7, T7]);
        await insertConsent(T7, U7, ['cloud.llm']);
        await db.query(
          `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
           VALUES ($1,$2,'m152-a3-fake-llm','M15.2 A3 Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
          [CONN7, T7],
        );
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default)
           VALUES ($1,$2,'M15.2 A3 llm','llm.chat',$3,'fake-llm',true)`,
          [randomUUID(), T7, CONN7],
        );
        const manifestV1 = {
          manifestVersion: 1,
          id: 'm152-photo-example',
          name: 'M15.2 摄影整理示例插件',
          version: '1.0.0',
          apiVersion: '1',
          kind: 'input_processor',
          author: 'M15.2 合成测试作者',
          description: '仅用于升级/回退/权限链路验证的合成插件',
          entry: { type: 'process', command: 'node', args: ['index.js'] },
          requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
          permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 30000 },
          provides: { actions: ['photo.metadata'] },
          configSchema: { type: 'object', properties: {} },
        };
        const zipV1 = makeStoredZip({ 'plugin.json': JSON.stringify(manifestV1), 'index.js': '// synthetic fixture, never executed without container sandbox\n' });
        const zipV2 = makeStoredZip({
          'plugin.json': JSON.stringify({ ...manifestV1, version: '2.0.0', author: 'M15.2 合成测试作者 v2' }),
          'index.js': '// synthetic fixture v2\n',
        });
        const preview1 = await pluginMod.previewPluginZip(T7, zipV1);
        assert(
          preview1.manifest.id === 'm152-photo-example' && preview1.version === '1.0.0' && preview1.author === 'M15.2 合成测试作者' &&
            /^[0-9a-f]{64}$/.test(preview1.checksum) && preview1.requiredCapabilities.includes('llm.chat') &&
            preview1.duplicate === null && preview1.validation.ok === true && preview1.source === 'upload',
          `M15.2 A3：ZIP 预览字段异常：${JSON.stringify({ id: preview1.manifest?.id, version: preview1.version, author: preview1.author, duplicate: preview1.duplicate, checksum: preview1.checksum })}`,
        );
        const install1 = await pluginMod.installPluginZip(T7, zipV1, { userId: U7 });
        const INSTALL_V1 = String(install1.installation.id);
        assert(install1.installation.version === '1.0.0' && install1.pendingApproval && install1.pendingApproval.capabilities.includes('llm.chat'), `M15.2 A3：安装结果异常：${JSON.stringify(install1)}`);
        const dupInstall = await expectPluginErr(() => pluginMod.installPluginZip(T7, zipV1, { userId: U7 }));
        assert(dupInstall?.code === 'PLUGIN_ALREADY_EXISTS' && dupInstall.details?.existingInstallation?.id === INSTALL_V1, `M15.2 A3：重复版本未定位已有安装：${JSON.stringify(dupInstall)}`);
        const previewDup = await pluginMod.previewPluginZip(T7, zipV1);
        assert(previewDup.duplicate?.id === INSTALL_V1, `M15.2 A3：重复版本预览未定位已有安装：${JSON.stringify(previewDup.duplicate)}`);
        const installCountV1 = Number((await db.query(`SELECT count(*)::int AS n FROM plugin_installations WHERE tenant_id=$1 AND plugin_id='m152-photo-example' AND version='1.0.0'`, [T7])).rows[0].n);
        assert(installCountV1 === 1, `M15.2 A3：重复安装创建了重复记录：${installCountV1}`);
        const beforeApprove = await expectPluginErr(() =>
          pluginMod.createInstance(T7, { installationId: INSTALL_V1, instanceKey: 'photo-inst', displayName: '摄影整理', config: {}, platformBinding: {}, enabled: false }, { userId: U7 }),
        );
        assert(beforeApprove?.code === 'PLUGIN_INSTALL_INVALID', `M15.2 A3：未审批安装允许创建实例：${JSON.stringify(beforeApprove)}`);
        const approved1 = await pluginMod.approveInstallation(T7, INSTALL_V1, { userId: U7 });
        assert(approved1.ok === true && Array.isArray(approved1.approvedPermissions.capabilities) && approved1.approvedPermissions.capabilities.includes('llm.chat'), `M15.2 A3：审批结果异常：${JSON.stringify(approved1)}`);
        const createdInst = await pluginMod.createInstance(
          T7,
          { installationId: INSTALL_V1, instanceKey: 'photo-inst', displayName: '摄影整理', config: { mode: 'fixture' }, platformBinding: {}, enabled: false, clientRequestId: 'a3-create-photo-inst-001' },
          { userId: U7 },
        );
        const INST7 = String(createdInst.id);
        assert(createdInst.enabled === false, 'M15.2 A3：创建实例应保持停用');
        const replayInst = await pluginMod.createInstance(
          T7,
          { installationId: INSTALL_V1, instanceKey: 'photo-inst', displayName: '摄影整理', config: { mode: 'fixture' }, platformBinding: {}, enabled: false, clientRequestId: 'a3-create-photo-inst-001' },
          { userId: U7 },
        );
        assert(String(replayInst.id) === INST7 && replayInst.replayed === true, `M15.2 A3：重复点击未幂等返回同一实例：${JSON.stringify({ first: INST7, replay: replayInst.id, replayed: replayInst.replayed })}`);
        const dupKeyErr = await expectPluginErr(() =>
          pluginMod.createInstance(T7, { installationId: INSTALL_V1, instanceKey: 'photo-inst', displayName: '另一个', config: {}, platformBinding: {}, enabled: false, clientRequestId: 'a3-create-photo-inst-002' }, { userId: U7 }),
        );
        assert(dupKeyErr?.code === 'PLUGIN_ALREADY_EXISTS', `M15.2 A3：不同请求复用唯一键未拒绝：${JSON.stringify(dupKeyErr)}`);
        assert(Number((await db.query(`SELECT count(*)::int AS n FROM plugin_instances WHERE tenant_id=$1 AND instance_key='photo-inst'`, [T7])).rows[0].n) === 1, 'M15.2 A3：实例重复创建');
        // 绑定：第三方默认 deny；显式固定/默认/禁止仍沿用 A4 规则。
        const preflightBlocked = await pluginMod.preflightInstanceEnable(T7, INST7);
        if (!preflightBlocked.sandbox.thirdPartyRunnable) {
          assert(preflightBlocked.canEnable === false && preflightBlocked.reasons.some((r) => r.code === 'sandbox_unconfigured'), `M15.2 A3：缺少容器沙箱时预检未阻止：${JSON.stringify(preflightBlocked)}`);
          const enableErr = await expectPluginErr(() => pluginMod.updateInstance(T7, INST7, { expectedVersion: 1, enabled: true }, { userId: U7 }));
          assert(enableErr?.code === 'PLUGIN_INSTALL_INVALID' && enableErr.details?.preflight?.reasons?.some((r) => r.code === 'sandbox_unconfigured'), `M15.2 A3：缺少容器沙箱时仍允许启动：${JSON.stringify(enableErr)}`);
          const trialErr = await expectPluginErr(() => pluginMod.trialRunInstance(T7, INST7, { userId: U7 }));
          assert(trialErr?.code === 'PLUGIN_INSTALL_INVALID' && trialErr.details?.preflight?.reasons?.some((r) => r.code === 'sandbox_unconfigured'), `M15.2 A3：第三方缺沙箱样例运行未阻止：${JSON.stringify(trialErr)}`);
        }
        const defaultBindings = (await pluginMod.listPlugins(T7)).bindings.filter((b) => b.pluginInstanceId === INST7);
        assert(defaultBindings.length === 1 && defaultBindings[0].mode === 'deny', `M15.2 A3：第三方初始绑定应为 deny：${JSON.stringify(defaultBindings)}`);
        const callA3 = () => pluginMod.executePluginCapabilityCall(T7, INST7, 'third_party', { userId: U7, agentId: A7 }, 'llm.chat', { messages: [{ role: 'user', content: 'A3 额度测试' }] });
        const usageA3Count = async () => Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T7, INST7])).rows[0].n);
        const denyA3 = await expectPluginErr(callA3);
        assert(denyA3?.code === 'PLUGIN_NOT_ALLOWED' && (await usageA3Count()) === 0, `M15.2 A3：deny 绑定仍产生模型用量：${JSON.stringify(denyA3)}`);
        await pluginMod.setInstanceBindings(T7, INST7, [{ capabilityKey: 'llm.chat', mode: 'default' }], { userId: U7 });
        const quotaSet = await pluginMod.setInstanceQuota(T7, INST7, { maxCallsPerDay: 1, maxBackgroundPerHour: 1, maxCostUsdPerDay: null }, { userId: U7 });
        assert(quotaSet.quota.maxCallsPerDay === 1 && quotaSet.quota.maxBackgroundPerHour === 1, `M15.2 A3：额度保存异常：${JSON.stringify(quotaSet)}`);
        await callA3();
        assert((await usageA3Count()) === 1, 'M15.2 A3：插件调用未在 usage_records 归属 plugin_instance_id');
        const quotaErr = await expectPluginErr(callA3);
        assert(quotaErr?.code === 'RESOURCE_BUDGET_EXCEEDED' && quotaErr.details?.reason === 'plugin_quota_exceeded' && quotaErr.details?.quota === 'maxCallsPerDay', `M15.2 A3：调用额度未在调用前阻止：${JSON.stringify(quotaErr)}`);
        assert((await usageA3Count()) === 1, 'M15.2 A3：额度阻止后仍发起模型调用');
        const listedAfterQuota = await pluginMod.listPlugins(T7);
        const instView = listedAfterQuota.instances.find((x) => x.id === INST7);
        assert(instView?.quota?.maxCallsPerDay === 1 && Number(instView?.usage?.callsToday) >= 1, `M15.2 A3：列表未展示实例额度/用量：${JSON.stringify(instView?.quota)} ${JSON.stringify(instView?.usage)}`);
        const zeroQuota = await pluginMod.setInstanceQuota(T7, INST7, { maxCallsPerDay: 0, maxBackgroundPerHour: null, maxCostUsdPerDay: null }, { userId: U7 });
        const zeroErr = await expectPluginErr(callA3);
        assert(zeroQuota.quota.maxCallsPerDay === 0 && zeroErr?.details?.reason === 'plugin_quota_exceeded', `M15.2 A3：零额度未与未设置区分并阻止：${JSON.stringify(zeroErr)}`);
        await pluginMod.setInstanceQuota(T7, INST7, { maxCallsPerDay: 5, maxBackgroundPerHour: null, maxCostUsdPerDay: 0 }, { userId: U7 });
        const costZeroErr = await expectPluginErr(callA3);
        assert(costZeroErr?.code === 'RESOURCE_BUDGET_EXCEEDED' && ['plugin_quota_exceeded', 'plugin_cost_unknown'].includes(costZeroErr?.details?.reason), `M15.2 A3：零费用额度未阻止付费调用：${JSON.stringify(costZeroErr)}`);
        await pluginMod.setInstanceQuota(T7, INST7, { maxCallsPerDay: null, maxBackgroundPerHour: null, maxCostUsdPerDay: null }, { userId: U7 });
        // 第一方无副作用样例运行（真实子进程健康握手，不调用模型）
        const builtinWeb = await pluginMod.installBuiltinPlugin(T7, 'web-expression', { userId: U7 });
        const trialWeb = await pluginMod.trialRunInstance(T7, String(builtinWeb.instance.id), { userId: U7 });
        assert(
          trialWeb.ok === true && trialWeb.sample.sideEffects === 'none' && trialWeb.health.status === 'ok' &&
            trialWeb.usage.callsToday >= 1 && /不等同|不等于/.test(String(trialWeb.note)),
          `M15.2 A3：第一方样例运行/用量展示异常：${JSON.stringify(trialWeb)}`,
        );
        const webAfterTrial = (await db.query(`SELECT enabled FROM plugin_instances WHERE id=$1`, [String(builtinWeb.instance.id)])).rows[0];
        assert(webAfterTrial?.enabled === false, 'M15.2 A3：禁用实例样例运行后不应改变 enabled 状态');
        // 升级到 v2 → 待审批停用 → 审批 → 回退到 v1；失败/活跃引用处理
        const upgraded = await pluginMod.upgradeInstance(T7, INST7, zipV2, { userId: U7 });
        const INSTALL_V2 = String(upgraded.installation.id);
        assert(
          upgraded.ok === true && String(upgraded.instance.installationId) === INSTALL_V2 && upgraded.instance.enabled === false &&
            upgraded.requiresApproval === true && upgraded.installation.version === '2.0.0' && Number(upgraded.instance.version) === 2,
          `M15.2 A3：升级到 v2 状态异常：${JSON.stringify({ inst: upgraded.instance, req: upgraded.requiresApproval })}`,
        );
        const preV2 = await pluginMod.preflightInstanceEnable(T7, INST7);
        assert(preV2.canEnable === false && preV2.reasons.some((r) => r.code === 'permissions_not_approved'), `M15.2 A3：升级到未审批版本后预检未阻止：${JSON.stringify(preV2.reasons)}`);
        await pluginMod.approveInstallation(T7, INSTALL_V2, { userId: U7 });
        const rolled = await pluginMod.rollbackInstance(T7, INST7, { userId: U7 });
        assert(
          rolled.ok === true && String(rolled.instance.installationId) === INSTALL_V1 && rolled.instance.enabled === false &&
            rolled.installation.version === '1.0.0' && Number(rolled.instance.version) === 3,
          `M15.2 A3：回退到 v1 状态异常：${JSON.stringify(rolled.instance)}`,
        );
        const uninstallV2 = await pluginMod.uninstallInstallation(T7, INSTALL_V2, { userId: U7 });
        assert(uninstallV2.ok === true, 'M15.2 A3：未被引用的 v2 版本应可卸载');
        const uninstallInUse = await expectPluginErr(() => pluginMod.uninstallInstallation(T7, INSTALL_V1, { userId: U7 }));
        assert(
          uninstallInUse?.code === 'PLUGIN_IN_USE' && Array.isArray(uninstallInUse.details?.dependentInstances) &&
            uninstallInUse.details.dependentInstances.some((i) => i.id === INST7) && typeof uninstallInUse.details?.migrationPath === 'string',
          `M15.2 A3：活跃引用时未阻止卸载或缺少迁移路径：${JSON.stringify(uninstallInUse)}`,
        );
        const deletionPreview = await pluginMod.previewInstanceDeletion(T7, INST7);
        assert(Number(deletionPreview.dependencies.bindings) >= 1 && Number(deletionPreview.dependencies.usageRecords) >= 1 && deletionPreview.dataOptions.length >= 2, `M15.2 A3：删除前依赖/数据选项缺失：${JSON.stringify(deletionPreview)}`);
        const deletedInst = await pluginMod.deleteInstance(T7, INST7, { userId: U7 }, { deleteData: false });
        assert(deletedInst.ok === true && deletedInst.auditRetained === true, 'M15.2 A3：删除实例结果异常');
        const uninstallV1 = await pluginMod.uninstallInstallation(T7, INSTALL_V1, { userId: U7 });
        assert(uninstallV1.ok === true, 'M15.2 A3：删除实例后卸载 v1 失败');
        const remainInstall = Number((await db.query(`SELECT count(*)::int AS n FROM plugin_installations WHERE tenant_id=$1 AND plugin_id='m152-photo-example'`, [T7])).rows[0].n);
        assert(remainInstall === 0, `M15.2 A3：卸载后仍残留安装记录：${remainInstall}`);
        await pluginMod.stopInstance(String(builtinWeb.instance.id)).catch(() => undefined);
      }

      // 9.10 M15.2 B1/B2 调用归属、并发预算、缓存输入分段计价、未知结果对账、后台保留量（真实 PostgreSQL）
      {
        const gwMod = await mod('apps/server/dist/capabilities/gateway.js');
        const ledgerMod = await mod('apps/server/dist/capabilities/budget-ledger.js');
        const pricingMod = await mod('apps/server/dist/capabilities/pricing.js');
        const queueMod = await mod('apps/server/dist/jobs/queue.js');
        const mig0045 = await db.query(`SELECT version FROM schema_migrations WHERE version LIKE '0045%'`);
        assert(mig0045.rows.some((r) => String(r.version).startsWith('0045')), `M15.2 B1/B2：迁移 0045 未应用：${JSON.stringify(mig0045.rows)}`);

        // 缓存输入已含在总输入内：只对未缓存部分按 inputPer1k、缓存部分按 cachedInputPer1k 计费，禁止重复累加。
        const cachedCost = pricingMod.computeUsageCost(
          { version: 'v1', currency: 'USD', inputPer1k: 1, cachedInputPer1k: 0.25, outputPer1k: 2 },
          { capabilityKey: 'llm.chat', inputTokens: 1000, cacheInputTokens: 400, outputTokens: 500 },
        );
        assert(cachedCost.costKnown === true && Math.abs(cachedCost.cost - 1.7) < 1e-9, `M15.2 B1：缓存输入分段计价错误：${JSON.stringify(cachedCost)}`);

        const T8 = randomUUID(), U8 = randomUUID(), A8 = randomUUID();
        const G8 = randomUUID(), MS8 = randomUUID(), PL8 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.2 B1/B2 预算账本租户')`, [T8]);
        await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,$4,'owner')`, [U8, T8, `m152_ledger_${U8.slice(0, 8)}`, 'x']);
        await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.2 预算伙伴')`, [A8, T8]);
        await insertConsent(T8, U8, ['cloud.llm']);
        const mkConn8 = async (key, adapter, config, dataPolicy, caps) => {
          const id = randomUUID();
          await db.query(
            `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, base_url, declared_capabilities, config, data_policy)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb)`,
            [id, T8, key, `M15.2 预算 ${key}`, adapter, adapter === 'fake' ? null : 'http://127.0.0.1:9/v1', JSON.stringify(caps), JSON.stringify(config), JSON.stringify(dataPolicy)],
          );
          return id;
        };
        const fakeConn8 = await mkConn8('m152-fake', 'fake', {}, { processingLocation: 'approved_cloud' }, ['llm.chat']);
        const fakeRoute8 = randomUUID();
        await db.query(
          `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled)
           VALUES ($1,$2,'m152-fake-route','llm.chat',$3,'fake-llm',false,true)`,
          [fakeRoute8, T8, fakeConn8],
        );
        const paidConn8 = await mkConn8('m152-paid-vision', 'openai_compatible', { pricing: { version: 'v1', currency: 'USD', perImage: 0.08 } }, { processingLocation: 'approved_cloud', allowPrivateNetwork: true }, ['vision.analyze']);
        const conn8 = {
          id: paidConn8,
          adapter: 'openai_compatible',
          config: { pricing: { version: 'v1', currency: 'USD', perImage: 0.08 } },
          data_policy: { processingLocation: 'approved_cloud' },
        };
        // 9.10.1 全操作 callId/attemptId 持久化 + 同 attemptId 重复回执不生成第二笔用量
        const corr8 = randomUUID();
        const fixedCall = randomUUID();
        const fixedAttempt = randomUUID();
        const fakeCall = await gwMod.callCapability(
          T8,
          { agentId: A8, userId: U8, taskType: 'conversation', source: 'chat', routeId: fakeRoute8, correlationId: corr8, callId: fixedCall, attemptId: fixedAttempt },
          'llm.chat',
          { messages: [{ role: 'user', content: 'B1 调用归属' }] },
        );
        assert(fakeCall.meta.callId === fixedCall && fakeCall.meta.attemptId === fixedAttempt, `M15.2 B1：返回 meta 缺少 callId/attemptId：${JSON.stringify({ c: fakeCall.meta.callId, a: fakeCall.meta.attemptId })}`);
        const usageRow8 = (await db.query(
          `SELECT call_id, attempt_id, correlation_id, result_status, measurement_source, source FROM usage_records WHERE tenant_id=$1 AND attempt_id=$2`,
          [T8, fixedAttempt],
        )).rows;
        assert(usageRow8.length === 1 && usageRow8[0].call_id === fixedCall && usageRow8[0].correlation_id === corr8 && usageRow8[0].source === 'chat' && usageRow8[0].result_status === 'succeeded', `M15.2 B1：usage_records 归属字段异常：${JSON.stringify(usageRow8)}`);
        const dupReceipt = await gwMod.callCapability(
          T8,
          { agentId: A8, userId: U8, taskType: 'conversation', source: 'chat', routeId: fakeRoute8, correlationId: corr8, callId: fixedCall, attemptId: fixedAttempt },
          'llm.chat',
          { messages: [{ role: 'user', content: 'B1 重复回执' }] },
        );
        assert(dupReceipt.meta.attemptId === fixedAttempt, 'M15.2 B1：固定 attemptId 未保留');
        assert(Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND attempt_id=$2`, [T8, fixedAttempt])).rows[0].n) === 1, 'M15.2 B1：同一 attemptId 重复回执写入了第二笔用量');

        // 9.10.2 Job 关联根持久化（用户操作根 / 独立任务自身根）
        const jobOwn = randomUUID();
        const ownRootKey = `m152-root-own-${randomUUID()}`;
        await queueMod.enqueueJob(db, { tenantId: T8, jobType: 'm152.root.probe', idempotencyKey: ownRootKey, payload: { probe: true } });
        const jobOwnRow = (await db.query(`SELECT id, correlation_id, root_id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T8, ownRootKey])).rows[0];
        assert(jobOwnRow && jobOwnRow.correlation_id === jobOwnRow.id && jobOwnRow.root_id === jobOwnRow.id, `M15.2 B1：独立任务未持久化自身根标识：${JSON.stringify(jobOwnRow)}`);
        const inheritedKey = `m152-root-inherit-${randomUUID()}`;
        await queueMod.enqueueJob(db, { tenantId: T8, jobType: 'm152.root.probe', idempotencyKey: inheritedKey, payload: { correlationId: corr8 } });
        const jobInherited = (await db.query(`SELECT correlation_id, root_id FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T8, inheritedKey])).rows[0];
        assert(jobInherited?.correlation_id === corr8 && jobInherited?.root_id === corr8, `M15.2 B1：任务未继承用户操作 correlationId：${JSON.stringify(jobInherited)}`);

        // 9.10.3 多作用域限额同时生效 + 并发只剩一个可用（0.10 限额，两个 Worker 各请求 0.08）
        const limitIds = [];
        for (const [scopeType, scopeId] of [
          ['tenant', T8],
          ['agent', A8],
          ['user', U8],
          ['task_category', 'vision.analyze'],
          ['goal', G8],
          ['media_session', MS8],
          ['plugin_instance', PL8],
          ['call', '*'],
        ]) {
          const row = await ledgerMod.upsertBudgetLimit(T8, {
            scopeType,
            scopeId,
            period: scopeType === 'call' ? 'call' : 'day',
            limitUsd: 0.1,
            currency: 'USD',
            timezone: 'Asia/Shanghai',
            hardCap: true,
            reserveForForegroundUsd: 0,
            enabled: true,
          });
          limitIds.push(row.id);
        }
        const listedLimits = await ledgerMod.listBudgetLimits(T8);
        assert(listedLimits.length === 8 && listedLimits.some((l) => l.scopeType === 'goal' && l.timezone === 'Asia/Shanghai'), `M15.2 B2：预算限额列表异常：${JSON.stringify(listedLimits)}`);
        const ctxBase8 = {
          agentId: A8,
          userId: U8,
          taskType: 'vision.analyze',
          source: 'chat',
          priorityClass: 'foreground',
          correlationId: corr8,
          goalId: G8,
          mediaSessionId: MS8,
          pluginInstanceId: PL8,
        };
        const mkReserve = (attemptId, conn = conn8) =>
          ledgerMod.reserveBudgetForAttempt({
            tenantId: T8,
            ctx: ctxBase8,
            capabilityKey: 'vision.analyze',
            conn,
            input: { imageCount: 1 },
            callId: randomUUID(),
            attemptId,
          });
        const mkConnView = (perImage) => ({
          id: paidConn8,
          adapter: 'openai_compatible',
          config: { pricing: { version: 'v1', currency: 'USD', perImage } },
          data_policy: { processingLocation: 'approved_cloud' },
        });
        const conn40 = mkConnView(0.04);
        const conn20 = mkConnView(0.02);
        const a8a = randomUUID(), a8b = randomUUID();
        const concurrent8 = await Promise.allSettled([mkReserve(a8a), mkReserve(a8b)]);
        const ok8 = concurrent8.filter((r) => r.status === 'fulfilled' && r.value);
        const fail8 = concurrent8.filter((r) => r.status === 'rejected');
        assert(ok8.length === 1 && fail8.length === 1 && fail8[0].reason?.code === 'BUDGET_EXCEEDED', `M15.2 B2：并发预算未按原子性只放行一个：${JSON.stringify(concurrent8.map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason?.code)))}`);
        const winner8 = ok8[0].value;
        const winnerAttempt = winner8.attemptId;
        const scopesRecorded = Number((await db.query(`SELECT count(*)::int AS n FROM usage_budget_reservation_limits WHERE reservation_id=$1`, [winner8.id])).rows[0].n);
        assert(scopesRecorded === 8, `M15.2 B2：预留未同时登记全部适用限额：${scopesRecorded}`);
        const loserAttempt = winnerAttempt === a8a ? a8b : a8a;
        // 结算 0.05（低于预留 0.08）：释放差额；重复相同回执幂等，只留一笔 usage
        const rec1 = await ledgerMod.reconcileUsageAttempt(T8, winnerAttempt, { actualCost: 0.05, costKnown: true, currency: 'USD' });
        const rec1Again = await ledgerMod.reconcileUsageAttempt(T8, winnerAttempt, { actualCost: 0.05, costKnown: true, currency: 'USD' });
        assert(rec1.changed === true && rec1.reservationStatus === 'settled' && rec1Again.changed === false && Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND attempt_id=$2`, [T8, winnerAttempt])).rows[0].n) === 1, `M15.2 B2：重复对账未保持幂等：${JSON.stringify({ rec1, rec1Again })}`);
        // 已用 0.05，新请求 0.04 允许；另一个 0.04 并发只有一个成功（剩 0.05 空间）
        const a8c = randomUUID(), a8d = randomUUID();
        const round2 = await Promise.allSettled([mkReserve(a8c, conn40), mkReserve(a8d, conn40)]);
        assert(round2.filter((r) => r.status === 'fulfilled' && r.value).length === 1 && round2.some((r) => r.status === 'rejected' && r.reason?.code === 'BUDGET_EXCEEDED'), `M15.2 B2：并发余量 0.05 未只放行一个 0.04：${JSON.stringify(round2.map((r) => (r.status === 'fulfilled' ? r.value?.reservedUsd : r.reason?.code)))}`);
        const winner2 = round2.find((r) => r.status === 'fulfilled' && r.value).value;
        // 未知外部结果：pending_reconcile 保留预留金额，期间新请求被阻止；迟到回执只补差/结清
        await ledgerMod.settleBudgetReservation({ reservationId: winner2.id, actualCost: null, costKnown: false, pendingReconcile: true });
        const pendingRow = (await db.query(`SELECT status FROM usage_budget_reservations WHERE id=$1`, [winner2.id])).rows[0];
        assert(pendingRow?.status === 'pending_reconcile', `M15.2 B2：未知外部结果未保留 pending_reconcile：${JSON.stringify(pendingRow)}`);
        const blockedWhilePending = await mkReserve(randomUUID(), conn40).then(() => null).catch((e) => e);
        assert(blockedWhilePending?.code === 'BUDGET_EXCEEDED', `M15.2 B2：pending_reconcile 占用期间仍放行新预算：${JSON.stringify(blockedWhilePending?.code)}`);
        const lateReceipt = await ledgerMod.reconcileUsageAttempt(T8, winner2.attemptId, { actualCost: 0.04, costKnown: true, currency: 'USD' });
        assert(lateReceipt.changed === true && lateReceipt.reservationStatus === 'settled', `M15.2 B2：迟到回执未结清：${JSON.stringify(lateReceipt)}`);
        // 已用 0.09；清空余量：0.02 被拒（0.09+0.02>0.10）
        const tooMuch = await mkReserve(randomUUID(), conn20).then(() => null).catch((e) => e);
        assert(tooMuch?.code === 'BUDGET_EXCEEDED', `M15.2 B2：超出限额未拒绝：${JSON.stringify(tooMuch?.code)}`);
        // 删除限额
        for (const id of limitIds) await ledgerMod.deleteBudgetLimit(T8, id);
        assert((await ledgerMod.listBudgetLimits(T8)).length === 0, 'M15.2 B2：删除预算限额失败');
        // 9.10.4 后台不得占用前台保留量
        await ledgerMod.upsertBudgetLimit(T8, {
          scopeType: 'tenant', scopeId: T8, period: 'day', limitUsd: 0.3, currency: 'USD', hardCap: true,
          reserveForForegroundUsd: 0.15, enabled: true,
        });
        const conn70 = { id: paidConn8, adapter: 'openai_compatible', config: { pricing: { version: 'v1', currency: 'USD', perImage: 0.16 } }, data_policy: { processingLocation: 'approved_cloud' } };
        const bgErr = await ledgerMod.reserveBudgetForAttempt({
          tenantId: T8, ctx: { ...ctxBase8, priorityClass: 'background' }, capabilityKey: 'vision.analyze', conn: conn70, input: { imageCount: 1 }, callId: randomUUID(), attemptId: randomUUID(),
        }).then(() => null).catch((e) => e);
        assert(bgErr?.code === 'BUDGET_EXCEEDED' && bgErr.details?.foregroundReserved === true, `M15.2 B2：后台任务占用了前台保留预算：${JSON.stringify({ code: bgErr?.code, details: bgErr?.details })}`);
        const fgRes = await ledgerMod.reserveBudgetForAttempt({
          tenantId: T8, ctx: { ...ctxBase8, priorityClass: 'foreground' }, capabilityKey: 'vision.analyze', conn: conn70, input: { imageCount: 1 }, callId: randomUUID(), attemptId: randomUUID(),
        });
        assert(fgRes && Math.abs(fgRes.reservedUsd - 0.16) < 1e-9, `M15.2 B2：前台预算被后台保留误伤：${JSON.stringify(fgRes)}`);
        await ledgerMod.releaseBudgetReservation(fgRes.id, 'test_cleanup');

        // 9.10.5 硬金额上限 + 缺价格：进入待配置价格（PRICE_NOT_CONFIGURED），不按 0 放行
        const T9 = randomUUID();
        await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.2 B2 未知价格租户')`, [T9]);
        await ledgerMod.upsertBudgetLimit(T9, {
          scopeType: 'tenant', scopeId: T9, period: 'day', limitUsd: 1, currency: 'USD', timezone: 'UTC', hardCap: true, enabled: true,
        });
        const connNoPrice = { id: randomUUID(), adapter: 'openai_compatible', config: {}, data_policy: { processingLocation: 'approved_cloud' } };
        const priceErr = await ledgerMod.reserveBudgetForAttempt({
          tenantId: T9, ctx: { taskType: 'llm.chat', priorityClass: 'foreground' }, capabilityKey: 'llm.chat', conn: connNoPrice,
          input: { messages: [{ role: 'user', content: 'no price' }] }, callId: randomUUID(), attemptId: randomUUID(),
        }).then(() => null).catch((e) => e);
        assert(priceErr?.code === 'PRICE_NOT_CONFIGURED' && /price_not_configured/.test(String(priceErr?.details?.reason ?? '')), `M15.2 B2：硬上限下缺价格未进入待配置价格：${JSON.stringify({ code: priceErr?.code, details: priceErr?.details })}`);
        const incidents9 = await db.query(`SELECT kind FROM usage_budget_incidents WHERE tenant_id=$1`, [T9]);
        assert(incidents9.rows.some((r) => r.kind === 'unknown_price'), 'M15.2 B2：缺价格拒绝未写核算事件');
        // 9.11 B3/B4/B5 上下文按需分区、权限隔离复用缓存、增量提取与感知降频
        const partitionMod = await mod('apps/server/dist/context/partition.js');
        const extractHandlerMod = await mod('apps/server/dist/jobs/memory-extract-handler.js');
        const reuseMod = await mod('apps/server/dist/context/reuse-cache.js');
        const greetingPlan = partitionMod.planContextPartition({ text: '晚安', taskType: 'conversation' });
        assert(greetingPlan.taskClass === 'greeting' && greetingPlan.budget.allowMemory === false && greetingPlan.budget.allowKnowledge === false, `M15.2 B3：纯问候分区未禁用记忆/知识：${JSON.stringify(greetingPlan)}`);
        const recallPlan = partitionMod.planContextPartition({ text: '别再这么叫我' });
        assert(recallPlan.taskClass === 'memory_recall' && recallPlan.budget.allowMemory === true, 'M15.2 B3：短纠正未保留上下文');

        const reuseScope = {
          tenantId: T8, userId: U8, agentId: A8, audience: 'private',
          authorizationVersion: 'auth-v1', sourceVersion: 'src-v1', taskType: 'conversation', model: 'fake-llm', templateVersion: 'v1',
        };
        await reuseMod.putContextReuseCache(reuseScope, { probe: 'reuse-v1' }, new Date(Date.now() + 60_000));
        const reused = await reuseMod.getContextReuseCache(reuseScope);
        assert(reused?.probe === 'reuse-v1', `M15.2 B4：合法范围缓存未命中：${JSON.stringify(reused)}`);
        const crossUser = await reuseMod.getContextReuseCache({ ...reuseScope, userId: randomUUID() });
        assert(crossUser === null, 'M15.2 B4：缓存跨用户复用');
        const crossAuth = await reuseMod.getContextReuseCache({ ...reuseScope, authorizationVersion: 'auth-v2' });
        assert(crossAuth === null, 'M15.2 B4：撤权后仍命中旧缓存');
        const invalidated = await reuseMod.invalidateContextReuseCache({ tenantId: T8, userId: U8 });
        assert(invalidated >= 1 && (await reuseMod.getContextReuseCache(reuseScope)) === null, 'M15.2 B4：失效缓存未删除');

        const convGreeting8 = randomUUID(), msgUser8 = randomUUID(), msgAssistant8 = randomUUID();
        await db.query(`INSERT INTO conversations(id, tenant_id, agent_id, user_id, title) VALUES ($1,$2,$3,$4,'M15.2 B4 问候')`, [convGreeting8, T8, A8, U8]);
        await db.query(
          `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta) VALUES ($1,$2,$3,'user','晚安','{}'::jsonb),($4,$2,$3,'assistant','晚安，早点休息。','{}'::jsonb)`,
          [msgUser8, T8, convGreeting8, msgAssistant8],
        );
        const usageBeforeGreeting = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T8])).rows[0].n);
        await extractHandlerMod.handleMemoryExtractJob({
          id: randomUUID(), tenant_id: T8, correlation_id: randomUUID(),
          payload: { conversationId: convGreeting8, assistantMessageId: msgAssistant8 },
        });
        const runGreeting = (await db.query(
          `SELECT outcome, reason, extracted_count FROM memory_extraction_runs WHERE conversation_id=$1 AND assistant_message_id=$2 ORDER BY created_at DESC LIMIT 1`,
          [convGreeting8, msgAssistant8],
        )).rows[0];
        assert(runGreeting?.outcome === 'skipped' && runGreeting?.reason === 'pure_greeting_no_new_fact', `M15.2 B4：纯问候未生成跳过回执：${JSON.stringify(runGreeting)}`);
        const usageAfterGreeting = Number((await db.query(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1`, [T8])).rows[0].n);
        assert(usageAfterGreeting === usageBeforeGreeting, 'M15.2 B4：纯问候触发了付费模型调用');
        const progressGreeting = (await db.query(
          `SELECT processed_count, last_reason FROM memory_extraction_progress WHERE tenant_id=$1 AND conversation_id=$2`,
          [T8, convGreeting8],
        )).rows[0];
        assert(Number(progressGreeting?.processed_count) >= 2 && progressGreeting?.last_reason === 'pure_greeting_no_new_fact', `M15.2 B4：增量进度未推进：${JSON.stringify(progressGreeting)}`);

        const mediaRules = await mod('apps/server/dist/media/perception-rules.js');
        const silentWav = Buffer.alloc(44 + 3200);
        silentWav.write('RIFF', 0); silentWav.writeUInt32LE(36 + 3200, 4); silentWav.write('WAVE', 8); silentWav.write('fmt ', 12);
        silentWav.writeUInt32LE(16, 16); silentWav.writeUInt16LE(1, 20); silentWav.writeUInt16LE(1, 22); silentWav.writeUInt32LE(16000, 24);
        silentWav.writeUInt32LE(32000, 28); silentWav.writeUInt16LE(2, 32); silentWav.writeUInt16LE(16, 34); silentWav.write('data', 36); silentWav.writeUInt32LE(3200, 40);
        assert(mediaRules.analyzeAudioBuffer(silentWav).silent === true, 'M15.2 B5：静音分片未被本地跳过');
        const loudWav = Buffer.from(silentWav);
        loudWav.writeInt16LE(16000, 44 + 1500); loudWav.writeInt16LE(-16000, 44 + 1502);
        assert(mediaRules.analyzeAudioBuffer(loudWav).silent === false, 'M15.2 B5：短促高能量片段被误判为静音');
        // 9.12 D 角色形象包：导入/预览/绑定/回退引用/卸载不改记忆与人格
        const charMod = await mod('apps/server/dist/characters/character-pack-service.js');
        const fsMod = await import('node:fs');
        const spriteZip = fsMod.readFileSync('characters/examples/sprites-demo/dist/sprite-demo-1.0.0.zip');
        const badZip = fsMod.readFileSync('characters/tests/bad-path/dist/bad-path-demo-1.0.0.zip');
        const badPreview = await charMod.validateCharacterPackZip(badZip);
        assert(badPreview.ok === false && badPreview.errors.some((e) => e.field === 'base') && badPreview.errors.some((e) => String(e.file ?? '').includes('evil.js')), `M15.2 D：错误形象包未逐字段拒绝：${JSON.stringify(badPreview.errors)}`);
        const memBeforeAppearance = Number((await db.query(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND user_id=$2`, [T8, U8])).rows[0].n);
        const importedPack = await charMod.importCharacterPack({ tenantId: T8, createdBy: U8, zip: spriteZip });
        assert(importedPack.packKey === 'sprite-demo' && importedPack.version === '1.0.0' && importedPack.assetPaths.includes('expressions/happy.png'), 'M15.2 D：示例表情包导入失败');
        const packList = await charMod.listCharacterPacks(T8);
        assert(packList.some((p) => p.id === importedPack.id && p.assetPaths.includes('expressions/speaking.png')), 'M15.2 D：包列表缺资源');
        const initialAppearance = await charMod.getAgentAppearance(T8, A8, U8);
        assert(initialAppearance === null || initialAppearance.packId !== importedPack.id, 'M15.2 D：预览/导入不应直接改变绑定');
        const boundAppearance = await charMod.bindAgentAppearance({ tenantId: T8, agentId: A8, packId: importedPack.id, visible: true, updatedBy: U8 });
        assert(boundAppearance?.packId === importedPack.id && boundAppearance.manifest.renderer === 'sprite', 'M15.2 D：绑定外观失败');
        assert(boundAppearance.assets['illustrations/calm.png']?.url.includes(`/api/characters/packs/${importedPack.id}/assets/`), 'M15.2 D：资源 URL 未按归属生成');
        const assetData = await charMod.getCharacterPackAsset(T8, importedPack.id, 'expressions/happy.png');
        assert(assetData.mime === 'image/png' && assetData.content.length > 20, 'M15.2 D：资源读取失败');
        let crossTenantAssetBlocked = false;
        try { await charMod.getCharacterPackAsset(T9, importedPack.id, 'expressions/happy.png'); } catch { crossTenantAssetBlocked = true; }
        assert(crossTenantAssetBlocked, 'M15.2 D：跨租户读取了形象资源');
        let referencedDeleteBlocked = false;
        try { await charMod.deleteCharacterPack(T8, importedPack.id); } catch (e) { referencedDeleteBlocked = e?.code === 'PLUGIN_IN_USE'; }
        assert(referencedDeleteBlocked, 'M15.2 D：被引用形象包未阻止删除');
        await charMod.setDisplayPrefs(T8, U8, A8, { hidden: true, scale: 0.8 });
        const hiddenAppearance = await charMod.getAgentAppearance(T8, A8, U8);
        assert(hiddenAppearance.display.hidden === true && hiddenAppearance.display.scale === 0.8, 'M15.2 D：用户本地显示偏好未独立保存');
        const memAfterAppearance = Number((await db.query(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND user_id=$2`, [T8, U8])).rows[0].n);
        assert(memAfterAppearance === memBeforeAppearance, 'M15.2 D：外观变化触发了记忆变化');
        await charMod.clearAgentAppearance(T8, A8);
        const deletedPack = await charMod.deleteCharacterPack(T8, importedPack.id);
        assert(deletedPack.deleted === true && (await charMod.listCharacterPacks(T8)).every((p) => p.id !== importedPack.id), 'M15.2 D：解除绑定后卸载失败');
        const restored = await charMod.getAgentAppearance(T8, A8, U8);
        assert(restored === null, 'M15.2 D：卸载后未回到默认头像');
      }

      // 清理隔离租户的 consent 引用不影响断言（删除保留 consent_grants 属于既有隐私策略）
    } finally {
      await poolMod.closePool().catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  }

  // ---------- 6) 导出（按类型、可下载）FIX-19/22 ----------
  const expCreate = await apiCall('POST', '/privacy/exports', { types: ['memories', 'conversations'] });
  assert(expCreate.status === 202 && expCreate.data.id, `导出请求应返回 202：${expCreate.status} ${JSON.stringify(expCreate.data)}`);
  const expDone = await poll(
    () => apiCall('GET', '/privacy/exports'),
    (r) => r.ok && r.data.items.some((x) => x.id === expCreate.data.id && x.status === 'succeeded'),
    '导出任务完成',
    30_000,
  );
  assert(expDone, '导出未完成');
  const dl = await fetch(`${BASE}/api/privacy/exports/${expCreate.data.id}/download`, { headers: headers() });
  assert(dl.ok, `导出下载失败 ${dl.status}`);
  const exportJson = await dl.json();
  assert(Array.isArray(exportJson.types) && exportJson.types.includes('memories'), '导出文件缺少 types');
  assert('memories' in exportJson && 'conversations' in exportJson, '导出文件缺少请求的类型分区');

  // ---------- 7) 全量删除传播（FIX-05/06） ----------
  const delRes = await apiCall('POST', '/privacy/deletions', { types: ['memory'], all: true });
  assert(delRes.status === 202 && delRes.data.id, `删除请求应返回 202：${delRes.status} ${JSON.stringify(delRes.data)}`);
  const delDone = await poll(
    () => apiCall('GET', '/privacy/deletions'),
    (r) => r.ok && r.data.items.some((d) => d.id === delRes.data.id && d.status === 'completed'),
    '删除传播任务完成',
    40_000,
  );
  const receipt = delDone.data.items.find((d) => d.id === delRes.data.id)?.receipt;
  assert(receipt && typeof receipt === 'object', '删除任务缺少回执');
  const memAfter = await apiCall('GET', '/memories?limit=100');
  assert(memAfter.ok && memAfter.data.items.length === 0, `删除后记忆仍可见（${memAfter.data?.items?.length} 条）`);
  // 删除后再次下载历史导出应被拒绝（文件已清理 → 410/EXPIRED 或 404）
  const dlAfter = await fetch(`${BASE}/api/privacy/exports/${expCreate.data.id}/download`, { headers: headers() });
  assert(!dlAfter.ok, '删除后历史导出文件仍可下载');

  // ---------- 8) 已删除消息不可导出（FIX-22 校验） ----------
  console.log('[integration] 通过：setup/login、SSE 与幂等、行动提案→同意→执行/幂等/冲突、Worker outbox/Job、M5.6 反馈闭环（记忆候选+Goal evidence+重复消费幂等）与反思生成（proposed/去重/非法输出进死信+审计）、M6 受控自主性（主动设置/默认预算/调度状态、主动消息门控与幂等、goal.plan 提案与预算阻断、interest.review 提案与无效输出审计）、M7 能力中心（连接/路由/能力状态、fake 连接迁移、同步能力调用、连接 CRUD/版本冲突/引用 409、私有网络策略、用量 connection_id/capability_key）、M8 伙伴系统（多伙伴创建/重名 409、人设卡版本/冲突/回滚、记忆卡新增/幂等/修订/置顶/每日衰减、单对话与记忆召回注入、切换/归档/恢复/异步删除传播）、导出下载、删除传播与回执。');
  cleanup();
  process.exit(0);
}

main().catch((err) => fail(err instanceof Error ? err.stack : String(err)));
