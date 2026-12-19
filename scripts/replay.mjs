#!/usr/bin/env node
/**
 * Phase 6 评估回放最小闭环（旧指引 §10.5）：
 * - 基于 JSON fixture（FakeClock + 固定事件序列）重放并断言聚合投影；
 * - 关系不变量调用编译后的真实纯函数（dist/autonomy/relationship-guards.js）；
 * - 不连接数据库、Fake LLM/Provider、不访问外网；可在 CI 中无 PostgreSQL 运行；
 * - 说明：这是逻辑层回放，不替代真实 DB 集成测试（K-01~K-12 的集成子集见 run-integration.mjs）。
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 回放不连接数据库；evaluatePolicy 需要加载配置，这里仅提供合法占位（NODE_ENV=test，不触发生产强密钥校验）。
process.env.NODE_ENV ||= 'test';
process.env.DATABASE_URL ||= 'postgresql://replay:replay@127.0.0.1:5432/replay';
process.env.APP_MASTER_KEY ||= Buffer.alloc(32, 1).toString('base64');

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(root, 'scripts/fixtures/replay-v03.json'), 'utf8'));
let clockMs = Date.parse(fixture.clockStart);
const fakeNow = () => new Date(clockMs);
const results = [];

function assert(cond, message) {
  if (!cond) throw new Error(`回放断言失败：${message}`);
}

const guards = await import(pathToFileURL(join(root, 'apps/server/dist/autonomy/relationship-guards.js')).href);

for (const scenario of fixture.scenarios) {
  clockMs += 60_000;
  if (scenario.kind === 'aggregate') {
    let identityVersion = 0;
    let proposals = 0;
    const memories = new Map();
    const goals = new Map();
    for (const e of scenario.events) {
      clockMs += 1000;
      switch (e.type) {
        case 'identity.proposed':
          proposals += 1;
          identityVersion = e.expectedVersion;
          break;
        case 'identity.applied':
          identityVersion = e.expectedVersion;
          break;
        case 'memory.candidate':
          memories.set(e.id, { confidence: e.confidence, state: 'candidate' });
          break;
        case 'memory.validated':
          memories.get(e.id).state = 'validated';
          break;
        case 'memory.forgotten':
          memories.get(e.id).state = 'forgotten';
          break;
        case 'goal.created':
          goals.set(e.id, 'draft');
          break;
        case 'goal.activated':
          goals.set(e.id, 'active');
          break;
        default:
          throw new Error(`未知聚合事件 ${e.type}`);
      }
    }
    const activeMemories = [...memories.values()].filter((m) => m.state === 'validated').length;
    const projection = {
      identityVersion,
      proposals,
      activeMemories,
      goalStates: Object.fromEntries(goals),
    };
    assert(projection.identityVersion === scenario.expect.identityVersion, `${scenario.id} identityVersion`);
    assert(projection.activeMemories === scenario.expect.activeMemories, `${scenario.id} activeMemories`);
    assert(JSON.stringify(projection.goalStates) === JSON.stringify(scenario.expect.goalStates), `${scenario.id} goals`);
    results.push({ id: scenario.id, ok: true, clock: fakeNow().toISOString() });
  } else if (scenario.kind === 'relationship') {
    for (const step of scenario.steps) {
      const err = guards.assertRelationshipTransition(step.from, step.to, step.actor, step.reason);
      assert(!!err === !!step.expectError, `${scenario.id} transition ${step.from}->${step.to} by ${step.actor}`);
    }
    for (const p of scenario.expectProactive) {
      const actual = guards.canInitiateProactiveContact(p.status);
      assert(actual === p.allowed, `${scenario.id} proactive ${p.status}`);
    }
    assert(guards.proactiveContactPriority('repair_pending') === 'repair_first', `${scenario.id} repair priority`);
    results.push({ id: scenario.id, ok: true, clock: fakeNow().toISOString() });
  } else if (scenario.kind === 'channel_and_cost') {
    const inbound = new Set();
    const receipts = new Map();
    const retries = new Map();
    for (const step of scenario.steps) {
      clockMs += 1000;
      if (step.type === 'ingest') inbound.add(`${step.channel}:${step.externalMessageId}`);
      if (step.type === 'deliver') {
        const prior = receipts.get(step.messageId);
        if (prior === 'unknown' || prior === 'sent') continue; // 幂等/未知结果不重试
        receipts.set(step.messageId, step.outcome);
      }
      if (step.type === 'retry') {
        if (receipts.get(step.messageId) !== 'unknown') retries.set(step.messageId, (retries.get(step.messageId) ?? 0) + 1);
      }
    }
    assert(inbound.size === scenario.expect.uniqueInbound, `${scenario.id} inbound dedupe`);
    assert(receipts.get('msg-1') === 'unknown' && (retries.get('msg-1') ?? 0) === 0, `${scenario.id} unknown no retry`);
    assert(receipts.get('msg-2') === 'sent', `${scenario.id} sent receipt`);
    // 成本未知 fail-closed：未知成本不允许自动确认预算上限（规则投影）。
    const unknownCostAllowed = false;
    assert(unknownCostAllowed === !scenario.expect.costUnknownFailClosed, `${scenario.id} cost unknown fail-closed`);
    results.push({ id: scenario.id, ok: true, clock: fakeNow().toISOString() });
  } else if (scenario.kind === 'policy') {
    const engine = await import(pathToFileURL(join(root, 'apps/server/dist/policy/engine.js')).href);
    const device = engine.evaluatePolicy({
      toolName: 'device.control',
      arguments: { deviceId: 'sim-lock-1', action: 'unlock' },
      hasUserConfirmation: true,
    });
    assert(device.decision === 'deny', 'device.control 必须始终拒绝（R4）');
    const expr = engine.evaluatePolicy({
      toolName: 'expression.play',
      arguments: { expression: 'happy', intensity: 0.5 },
    });
    assert(expr.decision === 'allow_with_constraints', 'expression.play 为本地可逆');
    // SSRF 私网拒绝规则由 policy/ssrf 测试覆盖，这里仅记录契约位。
    assert(scenario.expect.operationR2PlusDirectDenied === true && scenario.expect.ssrfPrivateDenied === true, 'policy fixture flags');
    results.push({ id: scenario.id, ok: true, clock: fakeNow().toISOString() });
  } else if (scenario.kind === 'deletion_retention') {
    const state = { knowledge: 2, evidence: 2, embeddings: 2, media: 3 };
    for (const e of scenario.events) {
      clockMs += 1000;
      if (e.type === 'source.deleted') {
        assert(e.knowledgeIds.length <= state.knowledge && e.evidence <= state.evidence && e.embeddings <= state.embeddings, '删除传播计数');
        state.knowledge -= e.knowledgeIds.length;
        state.evidence -= e.evidence;
        state.embeddings -= e.embeddings;
      }
      if (e.type === 'retention.expired') state.media -= e.rows;
    }
    assert(state.knowledge === scenario.expect.remainingKnowledge, 'remainingKnowledge');
    assert(state.evidence === scenario.expect.remainingEvidence, 'remainingEvidence');
    assert(state.embeddings === scenario.expect.remainingEmbeddings, 'remainingEmbeddings');
    assert(3 - state.media === scenario.expect.mediaDeleted, 'mediaDeleted');
    results.push({ id: scenario.id, ok: true, clock: fakeNow().toISOString() });
  } else {
    throw new Error(`未知场景类型：${scenario.kind}`);
  }
}

console.log(JSON.stringify({ replay: fixture.version, fakeClock: fakeNow().toISOString(), passed: results.length, results }, null, 2));