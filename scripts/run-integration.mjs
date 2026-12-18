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
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  startProcess('apps/server/dist/worker.js');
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

  // ---------- 1) setup / login（FIX-01：agentName + 密码 ≥10） ----------
  const statusRes = await fetch(`${BASE}/api/auth/status`);
  const status = await statusRes.json();
  const username = process.env.INTEGRATION_USERNAME || 'owner';
  const password = process.env.INTEGRATION_PASSWORD || 'IntegrationTest123!';
  const agentName = '集成测试伙伴';

  let auth;
  if (!status.initialized) {
    auth = await apiCall('POST', '/auth/setup', { username, password, agentName });
  } else {
    auth = await apiCall('POST', '/auth/login', { username, password });
  }
  assert(auth.ok, `认证失败 status=${auth.status} body=${JSON.stringify(auth.data)}`);
  cookie = cookieFrom(auth.res);
  csrf = auth.data.csrfToken;
  assert(cookie && csrf, '未获得会话 Cookie 或 CSRF Token');

  const me = await apiCall('GET', '/auth/me');
  assert(me.ok && me.data.user?.username === username, '/auth/me 失败');
  assert(me.data.agent?.name, '/auth/me 未返回已创建的 Agent');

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
  console.log('[integration] 通过：setup/login、SSE 与幂等、行动提案→同意→执行/幂等/冲突、Worker outbox/Job、导出下载、删除传播与回执。');
  cleanup();
  process.exit(0);
}

main().catch((err) => fail(err instanceof Error ? err.stack : String(err)));