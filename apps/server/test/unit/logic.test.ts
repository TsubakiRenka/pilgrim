import { describe, it, expect, beforeAll } from 'vitest';
import { z } from 'zod';
import { loadConfig, isStrongMasterKey } from '../../src/config.js';
import { encodeCursor, decodeCursor, parseLimit, slicePage } from '../../src/lib/pagination.js';
import { isUuid } from '../../src/lib/ids.js';
import { evaluatePolicy, type ToolDefinition } from '../../src/policy/engine.js';
import { stateForDecision, parseActionProposals } from '../../src/actions/gateway.js';
import {
  normalizeMemoryContent,
  dedupeKeyOf,
  detectConflict,
} from '../../src/domain/memory-service.js';
import { normalizeExportTypes, selectExportSections } from '../../src/privacy/export-service.js';
import { normalizeDeletionScope } from '../../src/privacy/deletion-service.js';
import { validateProviderBaseUrl } from '../../src/settings/provider-service.js';
import { parseMemories } from '../../src/jobs/handlers.js';
import {
  classifyHttpError,
  classifyNetworkError,
  estimateTokens,
} from '../../src/llm/gateway.js';
import {
  GOAL_TRANSITIONS,
  INTEREST_TRANSITIONS,
  REL_TRANSITIONS,
} from '../../src/domain/goal-relationship-service.js';

beforeAll(() => {
  loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test',
    APP_MASTER_KEY: 'test-master-key-please-change-32b',
  } as NodeJS.ProcessEnv);
});

describe('配置校验（FIX-28）', () => {
  it('生产环境要求 32 字节 base64 主密钥', () => {
    expect(isStrongMasterKey(Buffer.alloc(32, 7).toString('base64'))).toBe(true);
    expect(isStrongMasterKey('short')).toBe(false);
    expect(isStrongMasterKey(Buffer.alloc(16, 1).toString('base64'))).toBe(false);
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://x',
        APP_MASTER_KEY: 'not-32-bytes',
      } as NodeJS.ProcessEnv),
    ).toThrow(/APP_MASTER_KEY/);
  });
});

describe('correlation id UUID 校验（A5）', () => {
  it('接受 v4/v7 等 UUID，拒绝任意字符串与空值', () => {
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUuid('0190f5e2-7b1a-7c3d-8e4f-123456789abc')).toBe(true); // UUIDv7
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid('')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716-44665544000g')).toBe(false);
  });
});

describe('分页工具（FIX-25）', () => {
  it('cursor 编解码可往返，非法 cursor 归零', () => {
    expect(decodeCursor(encodeCursor(50))).toBe(50);
    expect(decodeCursor(undefined)).toBe(0);
    expect(decodeCursor('!!!bad')).toBe(0);
  });
  it('parseLimit 夹取且有界', () => {
    expect(parseLimit('20')).toBe(20);
    expect(parseLimit('0')).toBe(50); // 非法值回退默认
    expect(parseLimit('9999')).toBe(200);
    expect(parseLimit('abc', 30)).toBe(30);
  });
  it('slicePage 多取一条用于判断 nextCursor', () => {
    const page = slicePage([1, 2, 3], 2, 0);
    expect(page.items).toEqual([1, 2]);
    expect(decodeCursor(page.nextCursor ?? undefined)).toBe(2);
    const last = slicePage([1, 2], 2, 0);
    expect(last.items).toEqual([1, 2]);
    expect(last.nextCursor).toBeNull();
  });
});

describe('策略与动作状态机（FIX-03 / FIX-18 / FIX-21）', () => {
  it('stateForDecision：deny 直接进入 denied 终态', () => {
    expect(stateForDecision('deny')).toBe('denied');
    expect(stateForDecision('require_confirmation')).toBe('proposed');
    expect(stateForDecision('allow')).toBe('authorized');
    expect(stateForDecision('allow_with_constraints')).toBe('authorized');
  });

  it('evaluatePolicy：白名单外工具/非法参数 deny；受控 deny/require_confirmation 决策可构造', () => {
    const unknown = evaluatePolicy({ toolName: 'shell.exec', arguments: {} });
    expect(unknown.decision).toBe('deny');

    const badArgs = evaluatePolicy({ toolName: 'web.fetch_readonly', arguments: { url: 'not-a-url' } });
    expect(badArgs.decision).toBe('deny');

    const r0 = evaluatePolicy({
      toolName: 'web.fetch_readonly',
      arguments: { url: 'https://example.com' },
      // 模型自称 impact 不影响真实策略
      requestedImpactLevel: 'external_irreversible',
    });
    expect(r0.decision).toBe('allow');

    const registry: Record<string, ToolDefinition> = {
      'test.deny_tool': {
        name: 'test.deny_tool',
        impactLevel: 'physical',
        description: 'test deny',
        parameters: z.object({}),
        execute: async () => null,
      },
      'test.r2_tool': {
        name: 'test.r2_tool',
        impactLevel: 'external_reversible',
        description: 'test r2',
        parameters: z.object({}),
        execute: async () => null,
      },
    };
    const denyRes = evaluatePolicy({ toolName: 'test.deny_tool', arguments: {} }, registry);
    expect(denyRes.decision).toBe('deny');

    const confirmRes = evaluatePolicy({ toolName: 'test.r2_tool', arguments: {} }, registry);
    expect(confirmRes.decision).toBe('require_confirmation');
    expect(confirmRes.requiredConfirmations.length).toBeGreaterThan(0);
  });

  it('parseActionProposals 仅接受围栏/标签内的严格 schema，忽略模型自报 impactLevel', () => {
    const clean = [
      '这是解释文字',
      '```action-proposal',
      JSON.stringify({
        toolName: 'web.fetch_readonly',
        arguments: { url: 'https://example.com' },
        rationale: '查资料',
        evidenceRefs: ['ref-1'],
        impactLevel: 'read_only',
      }),
      '```',
    ].join('\n');
    const parsed = parseActionProposals(clean);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.toolName).toBe('web.fetch_readonly');
    expect((parsed[0] as Record<string, unknown>).impactLevel).toBeUndefined();

    const tagForm = '<action_proposal>{"toolName":"web.fetch_readonly","arguments":{"url":"https://a.com"}}</action_proposal>';
    expect(parseActionProposals(tagForm)).toHaveLength(1);

    // 非围栏的裸 JSON 不算提案（防止网页内容直接变成指令）
    expect(parseActionProposals('{"toolName":"web.fetch_readonly","arguments":{"url":"https://a.com"}}')).toHaveLength(0);
    // 非法 JSON 被忽略
    expect(parseActionProposals('```action-proposal\n{bad json}\n```')).toHaveLength(0);
    // 非法 impactLevel 不通过 schema
    expect(
      parseActionProposals(
        '```action-proposal\n{"toolName":"x","arguments":{},"impactLevel":"root"}\n```',
      ),
    ).toHaveLength(0);
  });
});

describe('记忆去重与冲突检测（FIX-13）', () => {
  it('归一化与去重键稳定', () => {
    expect(normalizeMemoryContent(' 用户 喜欢 咖啡！ ')).toBe(normalizeMemoryContent('用户喜欢咖啡'));
    expect(dedupeKeyOf('用户喜欢咖啡')).toBe(dedupeKeyOf('用户 喜欢 咖啡。'));
    expect(dedupeKeyOf('用户喜欢咖啡')).not.toBe(dedupeKeyOf('用户喜欢茶'));
  });

  it('冲突检测：重复/矛盾/无关', () => {
    expect(detectConflict('用户喜欢咖啡', '用户喜欢咖啡。')).toBe('duplicate');
    expect(detectConflict('用户喜欢喝咖啡', '用户不喜欢喝咖啡')).toBe('contradicts');
    expect(detectConflict('用户喜欢咖啡', '明天要去上海出差')).toBe('none');
  });
});

describe('导出与删除范围（FIX-05/19/22）', () => {
  const sections = {
    user: { username: 'owner' },
    agents: [{ id: 'a' }],
    identity: [{ version: 1 }],
    memories: [{ id: 'm' }],
    conversations: [{ id: 'c' }],
    messages: [{ id: 'msg' }],
    consents: [{ id: 'k' }],
    goals: [{ id: 'g' }],
    observations: [{ id: 'o' }],
  };

  it('导出仅包含请求的类型', () => {
    expect(normalizeExportTypes(['memories'])).toEqual(['memories']);
    expect(normalizeExportTypes(undefined)).toEqual(['profile', 'memories', 'conversations']);
    expect(() => normalizeExportTypes(['secret'])).toThrow();

    const onlyMemories = selectExportSections(sections, ['memories']);
    expect(onlyMemories).toEqual({ memories: sections.memories });
    const conv = selectExportSections(sections, ['conversations']);
    // conversations 类型同时包含会话与消息，排除已删除会话在 SQL 层完成
    expect(conv).toEqual({ conversations: sections.conversations, messages: sections.messages, messageFeedback: [] });
  });

  it('删除范围：无 ids 时必须显式 all=true 或 types 含 all', () => {
    expect(() => normalizeDeletionScope({ types: ['memory'] })).toThrow();
    const bulk = normalizeDeletionScope({ types: ['memory'], all: true });
    expect(bulk).toEqual({ types: ['memory'], ids: [], bulk: true });
    const allTypes = normalizeDeletionScope({ types: ['all'] });
    expect(allTypes.types).toEqual(['memory', 'conversation', 'observation', 'goal', 'knowledge', 'external_source']);
    expect(allTypes.bulk).toBe(true);
    const targeted = normalizeDeletionScope({ types: ['conversation'], ids: ['00000000-0000-0000-0000-000000000001'] });
    expect(targeted.bulk).toBe(false);
  });

  it('A6：空 types 不再静默成功；all=true 只作用于指定类别', () => {
    expect(() => normalizeDeletionScope({ all: true, types: [] })).toThrow();
    expect(() => normalizeDeletionScope({ types: [] })).toThrow();
    expect(() => normalizeDeletionScope({})).toThrow();
    // 前端「全部记忆」发送 {types:['memory'], all:true}：只删该类别，不能扩散到所有类别
    expect(normalizeDeletionScope({ types: ['memory'], all: true })).toEqual({
      types: ['memory'],
      ids: [],
      bulk: true,
    });
    // 显式 types:['all'] 才是全部类别
    expect(normalizeDeletionScope({ all: true, types: ['all'] }).types).toEqual([
      'memory',
      'conversation',
      'observation',
      'goal',
      'knowledge',
      'external_source',
    ]);
  });
});

describe('Provider Base URL 白名单（FIX-16）', () => {
  it('仅允许 https 公网地址', () => {
    expect(validateProviderBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');
    const rejected = [
      'http://api.openai.com/v1',
      'https://localhost/v1',
      'https://127.0.0.1/v1',
      'https://[::1]/v1',
      'https://[::ffff:7f00:1]/v1',
      'https://169.254.169.254/latest',
      'https://10.0.0.5/v1',
      'https://192.168.1.2/v1',
      'https://foo.internal/v1',
      'https://user:pass@api.openai.com/v1',
      'not a url',
    ];
    for (const u of rejected) {
      expect(() => validateProviderBaseUrl(u), u).toThrow();
    }
  });
});

describe('LLM 输出解析与错误分类（FIX-13 / FIX-29）', () => {
  it('parseMemories 严格校验并容忍 ```json 包裹', () => {
    const ok = parseMemories(
      '```json\n{"memories":[{"content":"用户喜欢胶片相机","memoryType":"preference"},{"content":"","memoryType":"semantic"},{"content":"用户在上海工作","memoryType":"unknown"}]}\n```',
    );
    // 空 content 被丢弃；未知 memoryType 回退 semantic
    expect(ok).toEqual([
      { content: '用户喜欢胶片相机', memoryType: 'preference' },
      { content: '用户在上海工作', memoryType: 'semantic' },
    ]);
    expect(parseMemories('not json')).toEqual([]);
    expect(parseMemories('{"memories":"bad"}')).toEqual([]);
    expect(parseMemories('{"memories":[]}')).toEqual([]);
  });

  it('classifyHttpError 不回显上游响应体，区分 429/5xx/鉴权', () => {
    expect(classifyHttpError(429).retryable).toBe(true);
    expect(classifyHttpError(503).retryable).toBe(true);
    const auth = classifyHttpError(401);
    expect(auth.code).toBe('PROVIDER_UNAVAILABLE');
    expect(auth.retryable).toBe(false);
    expect(classifyHttpError(418).message).toContain('418');
  });

  it('classifyNetworkError 区分取消/超时/连接失败', () => {
    expect(classifyNetworkError(new Error('x'), true).code).toBe('EXPIRED');
    const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    expect(classifyNetworkError(timeout, false).code).toBe('PROVIDER_TIMEOUT');
    const reset = Object.assign(new Error('boom'), { code: 'ECONNRESET' });
    expect(classifyNetworkError(reset, false).code).toBe('PROVIDER_UNAVAILABLE');
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens('')).toBe(1);
  });
});

describe('目标/兴趣/关系状态机定义（FIX-11 / FIX-17 / FIX-27）', () => {
  it('关键迁移与终态约束存在', () => {
    expect(GOAL_TRANSITIONS.active).toContain('paused');
    expect(GOAL_TRANSITIONS.completed).toBeUndefined();
    expect(GOAL_TRANSITIONS.abandoned).toBeUndefined();
    expect(INTEREST_TRANSITIONS.discovered).toContain('exploring');
    expect(REL_TRANSITIONS.ended_by_user).toContain('archived');
    expect(REL_TRANSITIONS.archived).toEqual([]);
  });
});