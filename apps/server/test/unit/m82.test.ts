import { beforeEach, describe, expect, it, vi } from 'vitest';

const q = vi.fn();
vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => q(...args),
  getPool: () => ({ query: q }),
  withTransaction: async (fn: (c: { query: typeof q }) => Promise<unknown>) => fn({ query: q }),
}));
vi.mock('../../src/domain/identity-service.js', () => ({
  ensureIdentity: vi.fn().mockResolvedValue(undefined),
  DEFAULT_INVARIANTS: ['核心不变量'],
  IDENTITY_COLUMNS: '*',
}));
const loadMemoryCardForContext = vi.fn();
vi.mock('../../src/domain/memory-card-service.js', () => ({
  loadMemoryCardForContext: (...args: unknown[]) => loadMemoryCardForContext(...args),
  MEMORY_CARD_BUDGET_TOKENS: 800,
}));
const searchMemories = vi.fn();
vi.mock('../../src/domain/memory-service.js', () => ({
  searchMemories: (...args: unknown[]) => searchMemories(...args),
}));
const recordMemoryRecall = vi.fn();
vi.mock('../../src/domain/memory-decay-service.js', () => ({
  recordMemoryRecall: (...args: unknown[]) => recordMemoryRecall(...args),
}));
const getMessageForContext = vi.fn();
const getRecentMessages = vi.fn();
vi.mock('../../src/domain/chat-service.js', () => ({
  getMessageForContext: (...args: unknown[]) => getMessageForContext(...args),
  getRecentMessages: (...args: unknown[]) => getRecentMessages(...args),
}));
const retrieveKnowledge = vi.fn();
vi.mock('../../src/knowledge/retrieval-service.js', () => ({
  retrieveKnowledge: (...args: unknown[]) => retrieveKnowledge(...args),
}));

import {
  buildConversationContext,
  buildConversationContextLegacy,
  type BuiltContext,
} from '../../src/context/builder.js';
import {
  buildRecordVisibilitySql,
  buildUnifiedGoalPlanContext,
  buildUnifiedInterestReviewContext,
  buildUnifiedProactiveContext,
  buildUnifiedReflectionContext,
  compareContextSummaries,
  computeMandatoryBudget,
  isKnowledgeVisibleForAudience,
  isRecordVisible,
  knowledgeAllowedScopesForAudience,
  loadCognitiveAnchors,
  renderCognitiveAnchorParts,
  summarizeContextForCompare,
  triggerRefsFor,
  trimSectionLines,
  validateAudience,
} from '../../src/context/cognitive-context.js';
import { buildProactiveMessages } from '../../src/llm/prompts/proactive.js';
import {
  buildGoalPlanMessages,
  buildInterestReviewMessages,
} from '../../src/llm/prompts/planning.js';
import { buildReflectionMessages } from '../../src/llm/prompts/reflection.js';
import { loadConfig, resetConfigCacheForTests } from '../../src/config.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';
const CONV = '55555555-5555-4555-8555-555555555555';
const GROUP = '66666666-6666-4666-8666-666666666666';
const IDENTITY_ID = '77777777-7777-4777-8777-777777777777';
const REL_ID = '88888888-8888-4888-8888-888888888888';
const MSG_ID = '99999999-9999-4999-8999-999999999999';
const MEM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KNOW_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GOAL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const INTEREST_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACTION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const WORLD_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const ANCHOR_ROW = {
  identity: {
    id: IDENTITY_ID,
    version: 2,
    display_name: 'Pilgrim',
    tagline: '克制而可靠',
    background: '长期陪伴者背景正文',
    core_values: ['诚实'],
    personality_traits: ['温和'],
    self_concept: ['观察者'],
    speaking_style: { tone: '简洁' },
    boundaries: ['不打扰'],
    scene_tones: { default: '平静' },
    invariants: ['尊重用户自主权', '不泄露隐私'],
  },
  relationship: {
    id: REL_ID,
    status: 'active',
    version: 3,
    boundaries: ['夜间勿扰'],
    communication_preferences: { style: 'short' },
    commitments: ['按时提醒'],
    shared_context_refs: [],
  },
};

function loadEnv(engine: 'unified' | 'legacy' = 'unified') {
  resetConfigCacheForTests();
  loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
    APP_MASTER_KEY: '0123456789abcdef0123456789abcdef',
    CONTEXT_TOKEN_BUDGET: '4000',
    POLICY_VERSION: 'policy-test',
    KNOWLEDGE_CONTEXT_BUDGET_RATIO: '0.12',
    CONTEXT_ENGINE: engine,
  } as unknown as NodeJS.ProcessEnv);
}

function sqlOf(call: unknown[]): string {
  return String(call[0] ?? '');
}

function getPackages(): Array<{ task: string; session: unknown; pkg: Record<string, unknown> }> {
  return q.mock.calls
    .filter((c) => sqlOf(c).includes('INSERT INTO context_packages'))
    .map((c) => {
      const params = c[1] as unknown[];
      if (params.length >= 8) {
        return {
          task: String(params[5]),
          session: params[4],
          pkg: JSON.parse(String(params[7])) as Record<string, unknown>,
        };
      }
      return {
        task: 'conversation',
        session: params[4],
        pkg: JSON.parse(String(params[6])) as Record<string, unknown>,
      };
    });
}

beforeEach(() => {
  q.mockReset();
  loadMemoryCardForContext.mockReset();
  searchMemories.mockReset();
  recordMemoryRecall.mockReset().mockResolvedValue(undefined);
  getMessageForContext.mockReset();
  getRecentMessages.mockReset();
  retrieveKnowledge.mockReset();
  loadEnv('unified');

  q.mockImplementation(async (sql: string) => {
    const s = String(sql);
    if (s.includes('AS identity') && s.includes('relationship_states')) {
      return { rows: [ANCHOR_ROW], rowCount: 1 };
    }
    if (s.includes('FROM identity_snapshots')) {
      return {
        rows: [
          {
            id: IDENTITY_ID,
            version: 2,
            display_name: 'Pilgrim',
            tagline: '克制而可靠',
            background: '',
            core_values: [],
            personality_traits: [],
            self_concept: [],
            speaking_style: {},
            boundaries: [],
            scene_tones: {},
            invariants: ['尊重用户自主权'],
          },
        ],
        rowCount: 1,
      };
    }
    if (s.includes('FROM relationship_states')) {
      return { rows: [{ id: REL_ID, status: 'active', boundaries: [], version: 3 }], rowCount: 1 };
    }
    if (s.includes('FROM world_states')) {
      return { rows: [{ id: WORLD_ID, facts: ['世界事实正文'], version: 4 }], rowCount: 1 };
    }
    if (s.includes('FROM goals')) {
      return { rows: [{ id: GOAL_ID, title: '目标正文', state: 'active', version: 2, description: 'd', priority: 5, evidence_refs: [] }], rowCount: 1 };
    }
    if (s.includes('FROM interest_profiles')) {
      return {
        rows: [{ id: INTEREST_ID, display_name: '摄影', state: 'active', affinity: '0.8', version: 1 }],
        rowCount: 1,
      };
    }
    if (s.includes('FROM memory_records')) {
      return { rows: [{ id: MEM_ID, content: '记忆卡正文', status: 'active', created_at: new Date('2026-12-01T00:00:00Z') }], rowCount: 1 };
    }
    if (s.includes('FROM action_requests')) {
      return { rows: [{ id: ACTION_ID, tool_name: 'web.search', state: 'succeeded', goal_id: GOAL_ID }], rowCount: 1 };
    }
    if (s.includes('FROM messages m')) {
      return { rows: [{ id: MSG_ID, role: 'user', content: '历史消息正文' }], rowCount: 1 };
    }
    if (s.includes('FROM observations')) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes('FROM events')) {
      return { rows: [{ id: ACTION_ID }], rowCount: 1 };
    }
    if (s.includes('INSERT INTO context_packages')) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

describe('M8.2 可见域硬规则', () => {
  it('private/internal 仅本人或兼容 NULL owner，拒绝群聊与他人私有记录', () => {
    const ctx = { tenantId: TENANT, userId: USER };
    expect(isRecordVisible({ visibilityScope: 'private', ownerUserId: USER }, { scope: 'private' }, ctx)).toBe(true);
    expect(isRecordVisible({ visibilityScope: 'private', ownerUserId: null }, { scope: 'private' }, ctx)).toBe(true);
    expect(isRecordVisible({ visibilityScope: 'private', ownerUserId: OTHER_USER }, { scope: 'private' }, ctx)).toBe(false);
    expect(isRecordVisible({ visibilityScope: 'group', groupId: GROUP }, { scope: 'internal' }, ctx)).toBe(false);
    expect(isRecordVisible({ visibilityScope: 'public' }, { scope: 'internal' }, ctx)).toBe(false);
    expect(isRecordVisible({ visibilityScope: 'private', ownerUserId: USER, tenantId: 'other' }, { scope: 'private' }, ctx)).toBe(false);
  });

  it('group 只允许 public 或同群记录，缺少 groupId 直接拒绝', () => {
    const audience = { scope: 'group' as const, groupId: GROUP };
    const ctx = { tenantId: TENANT, userId: USER };
    expect(isRecordVisible({ visibilityScope: 'public' }, audience, ctx)).toBe(true);
    expect(isRecordVisible({ visibilityScope: 'group', groupId: GROUP }, audience, ctx)).toBe(true);
    expect(isRecordVisible({ visibilityScope: 'group', groupId: 'other' }, audience, ctx)).toBe(false);
    expect(isRecordVisible({ visibilityScope: 'private', ownerUserId: USER }, audience, ctx)).toBe(false);
    expect(() => validateAudience({ scope: 'group', groupId: '  ' })).toThrow(/groupId/);
  });

  it('知识 ACL：群聊排除 user 私有域，私聊/内部保留四域；跨用户/跨租户拒绝', () => {
    expect(knowledgeAllowedScopesForAudience({ scope: 'group', groupId: GROUP })).toEqual(['agent', 'tenant', 'public']);
    expect(knowledgeAllowedScopesForAudience({ scope: 'private' })).toEqual(['user', 'agent', 'tenant', 'public']);
    const base = { tenantId: TENANT, agentId: AGENT, userId: USER };
    const knowledge = { tenantId: TENANT, agentId: AGENT, ownerUserId: USER, visibilityScope: 'user' };
    expect(isKnowledgeVisibleForAudience(knowledge, { ...base, audience: { scope: 'private' } })).toBe(true);
    expect(isKnowledgeVisibleForAudience(knowledge, { ...base, audience: { scope: 'group', groupId: GROUP } })).toBe(false);
    expect(
      isKnowledgeVisibleForAudience({ ...knowledge, ownerUserId: OTHER_USER }, { ...base, audience: { scope: 'private' } }),
    ).toBe(false);
    expect(
      isKnowledgeVisibleForAudience({ ...knowledge, tenantId: 'other' }, { ...base, audience: { scope: 'private' } }),
    ).toBe(false);
    expect(isKnowledgeVisibleForAudience({ ...knowledge, visibilityScope: 'public' }, { ...base, audience: { scope: 'group', groupId: GROUP } })).toBe(true);
  });

  it('参数化 SQL 生成器与纯函数口径一致', () => {
    expect(buildRecordVisibilitySql('memory_records', { scope: 'private' }, { userIdPlaceholder: '$3' })).toContain(
      "visibility_scope='private'",
    );
    expect(
      buildRecordVisibilitySql('messages', { scope: 'group', groupId: GROUP }, { userIdPlaceholder: '$3', groupIdPlaceholder: '$6', columnPrefix: 'm.' }),
    ).toContain("m.group_id=$6");
    expect(() =>
      buildRecordVisibilitySql('messages', { scope: 'group', groupId: GROUP }, { userIdPlaceholder: '$3' }),
    ).toThrow(/groupId/);
  });

  it('触发引用只包含 ID/来源映射', () => {
    expect(triggerRefsFor({ kind: 'user_message', messageId: MSG_ID })).toEqual([`message:${MSG_ID}`]);
    expect(triggerRefsFor({ kind: 'observation', observationId: ACTION_ID, eventId: GOAL_ID })).toEqual([
      `observation:${ACTION_ID}`,
      `event:${GOAL_ID}`,
    ]);
    expect(triggerRefsFor({ kind: 'goal', goalId: GOAL_ID })).toEqual([`goal:${GOAL_ID}`]);
    expect(triggerRefsFor({ kind: 'interest', interestId: INTEREST_ID })).toEqual([`interest:${INTEREST_ID}`]);
    expect(triggerRefsFor({ kind: 'job', jobId: GOAL_ID, source: 'manual', conversationId: CONV })).toEqual([
      `job:${GOAL_ID}`,
      'trigger:manual',
      `conversation:${CONV}`,
    ]);
  });
});

describe('M8.2 锚点读取与渲染', () => {
  it('单条 SQL 同时读取最新身份与关系，关系缺失时不伪造 version', async () => {
    q.mockResolvedValueOnce({ rows: [{ identity: ANCHOR_ROW.identity, relationship: null }], rowCount: 1 });
    const anchor = await loadCognitiveAnchors(TENANT, AGENT, USER);
    expect(q).toHaveBeenCalledTimes(1);
    expect(sqlOf(q.mock.calls[0]!)).toContain('identity_snapshots');
    expect(sqlOf(q.mock.calls[0]!)).toContain('relationship_states');
    expect(anchor.identity.version).toBe(2);
    expect(anchor.relationship.exists).toBe(false);
    expect(anchor.relationship.id).toBeNull();
    expect(anchor.relationship.version).toBeNull();
    expect(anchor.relationship.status).toBe('active');
  });

  it('身份读取失败必须抛错，不允许空身份继续调模型', async () => {
    q.mockResolvedValueOnce({ rows: [{ identity: null, relationship: null }], rowCount: 1 });
    await expect(loadCognitiveAnchors(TENANT, AGENT, USER)).rejects.toThrow(/身份快照读取失败/);
  });

  it('共享渲染包含来源、边界/沟通偏好，并按预算裁剪 extras', () => {
    const anchor = {
      agentId: AGENT,
      userId: USER,
      identity: {
        id: IDENTITY_ID,
        version: 2,
        displayName: 'Pilgrim',
        tagline: '克制而可靠',
        background: '很长的背景'.repeat(100),
        coreValues: ['诚实'],
        personalityTraits: ['温和'],
        selfConcept: ['观察者'],
        speakingStyle: { tone: '简洁' },
        boundaries: ['不打扰'],
        sceneTones: { default: '平静' },
        invariants: ['尊重用户自主权', '不泄露隐私'],
      },
      relationship: {
        exists: true,
        id: REL_ID,
        status: 'active',
        version: 3,
        boundaries: ['夜间勿扰'],
        communicationPreferences: { style: 'short' },
        commitments: [],
        sharedContextRefs: [],
      },
    };
    const out = renderCognitiveAnchorParts(anchor, { identityBudget: 120, relationshipBudget: 120 });
    expect(out.identitySourceRef).toBe(`identity:${AGENT}:v2`);
    expect(out.identitySnapshotRef).toBe(`identity_snapshot:${IDENTITY_ID}`);
    expect(out.identityText).toContain('尊重用户自主权');
    expect(out.identityExtraTrimmed).toBe(true);
    expect(out.relationshipSourceRef).toBe(`relationship:${REL_ID}:v3`);
    expect(out.relationshipText).toContain('夜间勿扰');
    expect(out.relationshipText).toContain('沟通偏好');
    expect(out.provenanceRefs).toEqual([
      `identity:${AGENT}:v2`,
      `identity_snapshot:${IDENTITY_ID}`,
      `relationship:${REL_ID}:v3`,
    ]);
  });
});

describe('M8.2 预算裁剪与对照摘要', () => {
  it('强制部分溢出时可选预算降为 0 并记录 mandatoryOverflow', () => {
    const plan = computeMandatoryBudget(5, ['系统策略'.repeat(20), '当前输入'.repeat(20)]);
    expect(plan.mandatoryOverflow).toBe(true);
    expect(plan.optionalBudget).toBe(0);
  });

  it('可选分区先去重再按预算裁剪，记录 trimReason 且不含正文审计', () => {
    const res = trimSectionLines({
      name: 'memories',
      budget: 20,
      lines: [
        { id: 'm1', text: '第一条记忆内容\n' },
        { id: 'm1', text: '第一条记忆内容\n' },
        { id: 'm2', text: '第二条记忆内容'.repeat(20) },
      ],
    });
    expect(res.duplicateCount).toBe(1);
    expect(res.trimmed).toBe(true);
    expect(res.trimReason).toContain('duplicate:memories');
    expect(res.selectedIds).toEqual(['m1']);
    expect(res.text).toContain('第一条记忆内容');
  });

  it('对照摘要仅包含 refs/版本/来源/裁剪原因，compare 可发现差异', async () => {
    loadMemoryCardForContext.mockResolvedValue([
      { id: MEM_ID, content: '不应进入摘要的记忆正文', section: 'about_user', clarity: 'vivid', status: 'active', provenanceType: 'user_assertion', pinned: false, importance: 0.5, confidence: 0.8, updatedAt: new Date().toISOString() },
    ]);
    getMessageForContext.mockResolvedValue({ id: MSG_ID, role: 'user', content: '当前输入正文', meta: {}, createdAt: '2026-12-20T00:00:00Z' });
    getRecentMessages.mockResolvedValue([]);
    retrieveKnowledge.mockResolvedValue({ items: [], usedVector: false, embeddingModel: null, warnings: [], totalCandidates: 0 });
    const built = await buildConversationContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      conversationId: CONV,
      triggerMessageId: MSG_ID,
    });
    const snapshot = (built as BuiltContext & { snapshot: Parameters<typeof summarizeContextForCompare>[0] }).snapshot;
    const summary = summarizeContextForCompare(snapshot);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('不应进入摘要的记忆正文');
    expect(serialized).not.toContain('当前输入正文');
    expect(summary.selectedRefs.memory).toEqual([MEM_ID]);
    expect(compareContextSummaries(summary, summary).equal).toBe(true);
    const changed = { ...summary, selectedRefs: { ...summary.selectedRefs, memory: [] } };
    expect(compareContextSummaries(summary, changed).equal).toBe(false);
  });
});

describe('M8.2 对话统一上下文（可信锚点 + 不可信数据 + 审计）', () => {
  function setupConversationMocks(inputContent = '当前输入正文') {
    getMessageForContext.mockResolvedValue({ id: MSG_ID, role: 'user', content: inputContent, meta: {}, createdAt: '2026-12-20T00:00:00Z' });
    getRecentMessages.mockResolvedValue([
      { id: ACTION_ID, role: 'assistant', content: '历史回复正文' },
    ]);
    loadMemoryCardForContext.mockResolvedValue([
      { id: MEM_ID, content: '记忆卡正文不应进审计', section: 'about_user', clarity: 'vivid', status: 'active', provenanceType: 'user_assertion', pinned: false, importance: 0.5, confidence: 0.8, updatedAt: new Date().toISOString() },
    ]);
    recordMemoryRecall.mockResolvedValue(undefined);
    retrieveKnowledge.mockResolvedValue({
      items: [
        {
          id: KNOW_ID,
          knowledgeType: 'fact',
          statement: '知识正文不应进审计',
          summary: null,
          domainTags: [],
          epistemicStatus: 'supported',
          confidence: 0.8,
          visibilityScope: 'tenant',
          evidenceCount: 1,
          independentSupportCount: 0,
          sourceIds: [ACTION_ID],
          sourceLabels: ['来源标题'],
          score: 0.9,
          matchMode: 'keyword',
        },
      ],
      usedVector: false,
      embeddingModel: null,
      warnings: [],
      totalCandidates: 1,
    });
  }

  it('身份/关系在可信系统区，世界/目标/记忆/知识在 [UNTRUSTED DATA]，当前输入永不裁剪', async () => {
    setupConversationMocks('当前输入'.repeat(40));
    const built = await buildConversationContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      conversationId: CONV,
      triggerMessageId: MSG_ID,
    });
    const system = built.messages[0]!;
    const dataMsg = built.messages.find((m) => m.role === 'user' && m.content.startsWith('[UNTRUSTED DATA'));
    const last = built.messages[built.messages.length - 1]!;
    expect(system.role).toBe('system');
    expect(system.content).toContain(`identity:${AGENT}:v2`);
    expect(system.content).toContain(`identity_snapshot:${IDENTITY_ID}`);
    expect(system.content).toContain(`relationship:${REL_ID}:v3`);
    expect(system.content).not.toContain('记忆卡正文不应进审计');
    expect(system.content).not.toContain('知识正文不应进审计');
    expect(dataMsg?.content).toContain('[UNTRUSTED DATA');
    expect(dataMsg?.content).toContain('记忆卡正文不应进审计');
    expect(dataMsg?.content).toContain('知识正文不应进审计');
    expect(dataMsg?.content).not.toContain(`identity:${AGENT}:v2`);
    expect(last.content).toContain('当前输入'.repeat(40));
    expect(loadMemoryCardForContext).toHaveBeenCalledWith(
      expect.objectContaining({ audience: { scope: 'private' } }),
    );
    expect(retrieveKnowledge).toHaveBeenCalledWith(
      expect.objectContaining({
        visibilityContext: expect.objectContaining({ allowedScopes: ['user', 'agent', 'tenant', 'public'] }),
      }),
    );
    const pkgs = getPackages();
    expect(pkgs).toHaveLength(1);
    expect(pkgs[0]!.task).toBe('conversation');
    expect(pkgs[0]!.session).toBe(CONV);
    const pkgText = JSON.stringify(pkgs[0]!.pkg);
    expect(pkgText).not.toContain('记忆卡正文不应进审计');
    expect(pkgText).not.toContain('知识正文不应进审计');
    expect(pkgText).not.toContain('世界事实正文');
    expect(pkgText).not.toContain('当前输入');
    const meta = pkgs[0]!.pkg.meta as Record<string, unknown>;
    expect(meta.engine).toBe('unified');
    expect(meta.taskType).toBe('conversation');
    expect(meta.triggerRefs).toEqual([`message:${MSG_ID}`]);
    expect((meta.selectedRefs as Record<string, string[]>).memory).toEqual([MEM_ID]);
    expect((meta.selectedRefs as Record<string, string[]>).knowledge).toEqual([KNOW_ID]);
    expect((pkgs[0]!.pkg.sections as Array<Record<string, unknown>>)[0]).not.toHaveProperty('text');
    expect((pkgs[0]!.pkg.sections as Array<Record<string, unknown>>)[0]).not.toHaveProperty('content');
  });

  it('群聊上下文请求知识 ACL 排除 user，且记忆读取使用 group 受众', async () => {
    setupConversationMocks();
    await buildConversationContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      conversationId: CONV,
      triggerMessageId: MSG_ID,
      visibility: { scope: 'group', groupId: GROUP },
    });
    expect(loadMemoryCardForContext).toHaveBeenCalledWith(
      expect.objectContaining({ audience: { scope: 'group', groupId: GROUP } }),
    );
    expect(retrieveKnowledge).toHaveBeenCalledWith(
      expect.objectContaining({
        visibilityContext: expect.objectContaining({
          allowedScopes: ['agent', 'tenant', 'public'],
          groupId: GROUP,
        }),
      }),
    );
    expect(searchMemories).not.toHaveBeenCalled();
  });

  it('强制部分超预算时保留全部强制内容、可选预算为 0 并标记 mandatoryOverflow', async () => {
    loadEnv('unified');
    resetConfigCacheForTests();
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
      APP_MASTER_KEY: '0123456789abcdef0123456789abcdef',
      CONTEXT_TOKEN_BUDGET: '20',
      POLICY_VERSION: 'policy-test',
      KNOWLEDGE_CONTEXT_BUDGET_RATIO: '0.12',
      CONTEXT_ENGINE: 'unified',
    } as unknown as NodeJS.ProcessEnv);
    setupConversationMocks('很长的当前输入'.repeat(80));
    const built = await buildConversationContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      conversationId: CONV,
      triggerMessageId: MSG_ID,
    });
    const last = built.messages[built.messages.length - 1]!;
    expect(last.content).toContain('很长的当前输入'.repeat(80));
    expect(loadMemoryCardForContext).not.toHaveBeenCalled();
    const pkgMeta = (getPackages()[0]!.pkg.meta) as Record<string, unknown>;
    expect(pkgMeta.mandatoryOverflow).toBe(true);
    expect(pkgMeta.trimReasons).toContain('mandatory_overflow');
    const sections = getPackages()[0]!.pkg.sections as Array<Record<string, unknown>>;
    const memorySection = sections.find((s) => s.name === 'memories');
    expect(memorySection?.budget).toBe(0);
  });

  it('CONTEXT_ENGINE=legacy 时对话入口回退旧结构且仍可构造', async () => {
    loadEnv('legacy');
    getMessageForContext.mockResolvedValue({ id: MSG_ID, role: 'user', content: '旧路径当前输入', meta: {}, createdAt: '2026-12-20T00:00:00Z' });
    getRecentMessages.mockResolvedValue([]);
    loadMemoryCardForContext.mockResolvedValue([
      { id: MEM_ID, content: '旧路径记忆正文', section: 'about_user', clarity: 'vivid', status: 'active', provenanceType: 'user_assertion', pinned: false, importance: 0.5, confidence: 0.8, updatedAt: new Date().toISOString() },
    ]);
    recordMemoryRecall.mockResolvedValue(undefined);
    retrieveKnowledge.mockResolvedValue({ items: [], usedVector: false, embeddingModel: null, warnings: [], totalCandidates: 0 });
    const built = await buildConversationContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      conversationId: CONV,
      triggerMessageId: MSG_ID,
    });
    // legacy 把记忆等数据继续放在 system 消息中（保持旧 prompt 结构）。
    expect(built.messages[0]!.content).toContain('旧路径记忆正文');
    expect(built.messages[built.messages.length - 1]!.content).toContain('旧路径当前输入');
    const legacyPkg = getPackages().at(-1)!.pkg;
    expect((legacyPkg.meta as Record<string, unknown>).engine).toBeUndefined();
    void buildConversationContextLegacy;
  });
});

describe('M8.2 主动/规划/兴趣复审/反思上下文与 Prompt', () => {
  it('主动消息统一上下文：private 可见域、锚点可信区、数据区不可信、写 proactive 审计', async () => {
    q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('AS identity')) return { rows: [ANCHOR_ROW], rowCount: 1 };
      if (s.includes('FROM goals')) return { rows: [{ id: GOAL_ID, title: '目标正文' }], rowCount: 1 };
      if (s.includes('FROM interest_profiles')) return { rows: [{ id: INTEREST_ID, display_name: '摄影' }], rowCount: 1 };
      if (s.includes('FROM messages m')) return { rows: [{ id: MSG_ID, role: 'user', content: '最近消息正文' }], rowCount: 1 };
      if (s.includes('INSERT INTO context_packages')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const ctx = await buildUnifiedProactiveContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      userName: 'owner',
      conversationId: CONV,
      trigger: { kind: 'goal', goalId: GOAL_ID },
    });
    expect(ctx.snapshot.taskType).toBe('proactive');
    expect(ctx.snapshot.audience).toEqual({ scope: 'private' });
    expect(ctx.snapshot.triggerRefs).toEqual([`goal:${GOAL_ID}`]);
    expect(ctx.anchorText).toContain(`identity:${AGENT}:v2`);
    expect(ctx.anchorText).toContain(`relationship:${REL_ID}:v3`);
    const pkg = getPackages()[0]!;
    expect(pkg.task).toBe('proactive');
    expect(pkg.session).toBe(CONV);
    expect((pkg.pkg.meta as Record<string, unknown>).selectedRefs).toBeTruthy();
    const messages = buildProactiveMessages({ ...ctx });
    expect(messages[0]!.content).toContain(`identity:${AGENT}:v2`);
    expect(messages[0]!.content).toContain('夜间勿扰');
    expect(messages[1]!.content).toContain('[UNTRUSTED DATA]');
    expect(messages[1]!.content).not.toContain(`identity:${AGENT}:v2`);
    expect(messages[1]!.content).not.toContain('夜间勿扰');
  });

  it('兴趣复审统一上下文：internal 可见域（排除 group/public 与非本人），证据白名单只来自选中记录', async () => {
    q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('AS identity')) return { rows: [ANCHOR_ROW], rowCount: 1 };
      if (s.includes('FROM goals')) return { rows: [{ id: GOAL_ID, title: '目标', state: 'active' }], rowCount: 1 };
      if (s.includes('FROM memory_records')) return { rows: [{ id: MEM_ID, content: '私密记忆' }], rowCount: 1 };
      if (s.includes('FROM messages m')) return { rows: [{ id: MSG_ID, role: 'user', content: '私聊消息' }], rowCount: 1 };
      if (s.includes('INSERT INTO context_packages')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const ctx = await buildUnifiedInterestReviewContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      jobId: ACTION_ID,
      interest: { id: INTEREST_ID, display_name: '摄影', topic_key: 'photo', state: 'active', evidence_refs: ['external:not-in-snapshot'] },
    });
    expect(ctx.snapshot?.taskType).toBe('interest_review');
    expect(ctx.snapshot?.audience).toEqual({ scope: 'internal' });
    expect(ctx.evidenceIds).toEqual(expect.arrayContaining([GOAL_ID, MEM_ID, MSG_ID]));
    expect(ctx.evidenceIds).not.toContain('external:not-in-snapshot');
    const memSql = q.mock.calls.map(sqlOf).find((s) => s.includes('FROM memory_records'))!;
    expect(memSql).toContain("visibility_scope='private'");
    expect(memSql).toContain('clarity <>');
    const msgSql = q.mock.calls.map(sqlOf).find((s) => s.includes('FROM messages m'))!;
    expect(msgSql).toContain("m.visibility_scope='private'");
    expect(msgSql).toContain('m.owner_user_id=$3');
    const messages = buildInterestReviewMessages(ctx);
    expect(messages[0]!.content).toContain(`identity:${AGENT}:v2`);
    expect(messages[0]!.content).toContain(`relationship:${REL_ID}:v3`);
    expect(messages[1]!.content).toContain(`EVIDENCE_IDS: ${ctx.evidenceIds.join(',')}`);
    expect(messages[1]!.content).not.toContain('relationshipStatus');
    expect(getPackages()[0]!.task).toBe('interest_review');
    expect(getPackages()[0]!.session).toBeNull();
  });

  it('目标规划统一上下文：internal 可见域、证据仅来自选中 goal/action/memory/message', async () => {
    q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('AS identity')) return { rows: [ANCHOR_ROW], rowCount: 1 };
      if (s.includes('FROM action_requests')) return { rows: [{ id: ACTION_ID, tool_name: 'web.search', state: 'succeeded' }], rowCount: 1 };
      if (s.includes('FROM memory_records')) return { rows: [{ id: MEM_ID, content: '记忆正文' }], rowCount: 1 };
      if (s.includes('FROM messages m')) return { rows: [{ id: MSG_ID, role: 'user', content: '消息正文' }], rowCount: 1 };
      if (s.includes('INSERT INTO context_packages')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const ctx = await buildUnifiedGoalPlanContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      jobId: ACTION_ID,
      goal: { id: GOAL_ID, title: '目标', description: '', evidence_refs: ['not-selected'] },
    });
    expect(ctx.snapshot?.taskType).toBe('planning');
    expect(ctx.evidenceIds).toEqual([GOAL_ID, ACTION_ID, MEM_ID, MSG_ID]);
    expect(ctx.goal.evidenceRefs).toEqual([]);
    const messages = buildGoalPlanMessages(ctx);
    expect(messages[0]!.content).toContain(`identity:${AGENT}:v2`);
    expect(messages[1]!.content).toContain('[UNTRUSTED DATA]');
    expect(messages[1]!.content).not.toContain('relationshipStatus');
    expect(getPackages()[0]!.task).toBe('planning');
  });

  it('反思统一上下文：身份/关系放可信锚点区而非不可信 JSON，证据来自选中记录', async () => {
    q.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('AS identity')) return { rows: [ANCHOR_ROW], rowCount: 1 };
      if (s.includes('FROM goals')) return { rows: [{ id: GOAL_ID, title: '目标', state: 'active', description: '', priority: 1, evidence_refs: [] }], rowCount: 1 };
      if (s.includes('FROM memory_records')) return { rows: [{ id: MEM_ID, content: '记忆正文', memory_type: 'semantic', status: 'active', confidence: 0.8 }], rowCount: 1 };
      if (s.includes('FROM action_requests')) return { rows: [{ id: ACTION_ID, tool_name: 'web.search', state: 'succeeded', goal_id: GOAL_ID, result_id: null, result_status: 'succeeded', error_code: null }], rowCount: 1 };
      if (s.includes('FROM messages m')) return { rows: [{ id: MSG_ID, role: 'user', content: '消息正文' }], rowCount: 1 };
      if (s.includes('INSERT INTO context_packages')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const ctx = await buildUnifiedReflectionContext({
      tenantId: TENANT,
      agentId: AGENT,
      userId: USER,
      trigger: 'manual',
      conversationId: CONV,
      jobId: ACTION_ID,
    });
    expect(ctx.snapshot?.taskType).toBe('reflection');
    expect(ctx.snapshot?.audience).toEqual({ scope: 'internal' });
    expect(ctx.snapshot?.triggerRefs).toEqual([`job:${ACTION_ID}`, 'trigger:manual', `conversation:${CONV}`]);
    expect(ctx.evidenceIds).toEqual([GOAL_ID, ACTION_ID, MEM_ID, MSG_ID]);
    const messages = buildReflectionMessages(ctx);
    expect(messages[0]!.content).toContain(`identity:${AGENT}:v2`);
    expect(messages[0]!.content).toContain('夜间勿扰');
    expect(messages[1]!.content).toContain('[UNTRUSTED DATA]');
    expect(messages[1]!.content).not.toContain('Pilgrim');
    expect(messages[1]!.content).not.toContain('夜间勿扰');
    expect(getPackages()[0]!.task).toBe('reflection');
  });

  it('legacy prompt 结构保持兼容：无 anchorText 时仍按旧结构构造 5 类入口上下文', () => {
    const legacyProactive = buildProactiveMessages({
      userName: 'owner',
      goals: [{ id: GOAL_ID, title: '目标' }],
      interests: [],
      recentMessages: [],
      reason: 'goal_followup',
    });
    expect(legacyProactive[0]!.content).not.toContain('TRUSTED IDENTITY');
    expect(legacyProactive[1]!.content).toContain('[UNTRUSTED DATA]');

    const legacyInterest = buildInterestReviewMessages({
      interest: { id: INTEREST_ID, displayName: '摄影', topicKey: 'photo', state: 'active', affinity: 0.5, curiosity: 0.5, explorationCount: 0 },
      goals: [],
      memories: [],
      messages: [],
      evidenceIds: [GOAL_ID],
      relationshipStatus: 'active',
    });
    expect(legacyInterest[0]!.content).not.toContain('TRUSTED IDENTITY');
    expect(legacyInterest[1]!.content).toContain('relationshipStatus');

    const legacyGoal = buildGoalPlanMessages({
      goal: { id: GOAL_ID, title: '目标', description: '', successCriteria: [], constraints: [], priority: 1, evidenceRefs: [] },
      tools: [],
      recentActions: [],
      evidenceIds: [GOAL_ID],
      relationshipStatus: 'active',
    });
    expect(legacyGoal[0]!.content).not.toContain('TRUSTED IDENTITY');
    expect(legacyGoal[1]!.content).toContain('relationshipStatus');

    const legacyReflection = buildReflectionMessages({
      identity: { display_name: 'Pilgrim' },
      relationship: { status: 'active' },
      goals: [],
      memories: [],
      actions: [],
      messages: [],
      evidenceIds: [GOAL_ID],
    });
    expect(legacyReflection[0]!.content).not.toContain('TRUSTED IDENTITY');
    expect(legacyReflection[1]!.content).toContain('display_name');
    expect(legacyReflection[1]!.content).toContain('relationship');
  });
});