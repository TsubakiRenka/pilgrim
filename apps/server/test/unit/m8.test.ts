import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  contextPackageMetaSchema,
  contextPackageSchema,
  createAgentSchema,
  updateAgentSchema,
  updatePersonaCardSchema,
  createMemoryCardEntrySchema,
  updateMemoryCardEntrySchema,
  memoryCardSections,
  memoryClarities,
  setupRequestSchema,
  deleteAgentBodySchema,
} from '@companion/contracts';
import {
  MEMORY_DECAY,
  computeNextClarity,
  recoverClarityOnRecall,
} from '../../src/domain/memory-decay-service.js';

import {
  MEMORY_DECAY,
  computeNextClarity,
  recoverClarityOnRecall,
  localDateHourInTz,
  localDateInTz,
  memoryDecaySchedule,
} from '../../src/domain/memory-decay-service.js';
import { isActiveDedupeStatus, ACTIVE_DEDUPE_STATUSES } from '../../src/domain/memory-card-service.js';
import { ensureCanonicalConversationInTx } from '../../src/domain/chat-service.js';
import { parseRateLimit } from '../../src/auth/rate-limit.js';

const serverSrc = (rel: string) => readFileSync(new URL(`../../src/${rel}`, import.meta.url), 'utf8');
const webSrc = (rel: string) => readFileSync(new URL(`../../../web/src/${rel}`, import.meta.url), 'utf8');

describe('M8 复核修复（F-01 ~ F-13）静态与纯函数覆盖', () => {
  it('F-01：只有活跃类状态参与记忆去重，superseded/retracted 不参与', () => {
    expect(ACTIVE_DEDUPE_STATUSES).toEqual(['candidate', 'validated', 'active', 'conflicted']);
    expect(isActiveDedupeStatus('active')).toBe(true);
    expect(isActiveDedupeStatus('superseded')).toBe(false);
    expect(isActiveDedupeStatus('retracted')).toBe(false);
    const src = serverSrc('domain/memory-card-service.ts');
    expect(src).toContain('MEMORY_DUPLICATE');
    expect(src).toContain('23505');
  });

  it('F-02：统一 canonical 会话入口且全服务端仅一处 INSERT INTO conversations', () => {
    expect(typeof ensureCanonicalConversationInTx).toBe('function');
    const chat = serverSrc('domain/chat-service.ts');
    expect(chat).toContain('ensureCanonicalConversationInTx');
    expect(chat).toContain('SAVEPOINT');
    expect(chat).toContain('single-conversation:');
    const proactive = serverSrc('domain/proactive-service.ts');
    expect(proactive).not.toContain('INSERT INTO conversations');
    expect(proactive).toContain('ensureCanonicalConversation');
  });

  it('F-03：伙伴页去聊天先激活再跳转，并与全局切换器共用激活逻辑', () => {
    const partners = webSrc('pages/Partners.tsx');
    expect(partners).toContain("await activateAndRefresh(detailData.id, qc, refresh);");
    expect(partners).toContain('activatePartnerAndRefresh');
    const actions = webSrc('partners/partner-actions.ts');
    expect(actions).toContain('/agents/${id}/activate');
    expect(actions).toContain('setActiveAgentId(id)');
    expect(actions).toContain('await refresh()');
  });

  it('F-04：衰减更新使用行锁 + version 条件 RETURNING，并在未更新时不写事件', () => {
    const src = serverSrc('domain/memory-decay-service.ts');
    expect(src).toContain('FOR UPDATE');
    expect(src).toContain('RETURNING id, version');
    expect(src).toContain('WHERE id=$1 AND tenant_id=$2 AND version=$3');
    expect(src).toContain('if (!updatedRow) continue');
    expect(src).toContain('aggregateVersion: newVersion');
  });

  it('F-05：人设快照/回滚包含头像字段并校验重名', () => {
    const src = serverSrc('domain/persona-service.ts');
    expect(src).toContain('avatar_url');
    expect(src).toContain('AGENT_NAME_CONFLICT');
    expect(src).toContain('rollbackPersonaCard');
    const agent = serverSrc('domain/agent-service.ts');
    expect(agent).toContain('prevSnapshotAvatar');
  });

  it('F-06：伙伴删除同事务立即软删并调用事务内删除请求', () => {
    const agent = serverSrc('domain/agent-service.ts');
    expect(agent).toContain('requestDeletionInTx');
    expect(agent).toMatch(/archived_at\s*=\s*COALESCE\(archived_at,\s*now\(\)\)/);
    const del = serverSrc('privacy/deletion-service.ts');
    expect(del).toContain('export async function requestDeletionInTx');
    expect(del).toContain('agent_events');
    expect(del).toContain('usage_records');
  });

  it('F-07：ContextPackage 结构化记录人格快照引用与版本，旧包缺字段兼容', () => {
    const parsed = contextPackageSchema.parse({
      meta: { identitySnapshotRef: '11111111-1111-4111-8111-111111111111', identityVersion: 2 },
      sections: [],
      totalTokenEstimate: 0,
      selectedMemoryRefs: [],
      selectedGoalRefs: [],
      identitySnapshotRef: '11111111-1111-4111-8111-111111111111',
      identityVersion: 2,
      policyVersion: 'p',
    });
    expect(parsed.meta.identityVersion).toBe(2);
    expect(parsed.identitySnapshotRef).toBeTruthy();
    // 旧包没有新字段也能通过解析（向后兼容）
    expect(contextPackageMetaSchema.safeParse({ conversationId: '11111111-1111-4111-8111-111111111111' }).success).toBe(true);
    expect(contextPackageMetaSchema.safeParse({}).success).toBe(true);
    const builder = serverSrc('context/builder.ts');
    expect(builder).toContain('identitySnapshotRef');
    expect(builder).toContain('identityVersion');
  });

  it('F-08：每日衰减按用户时区与设置小时调度，GET 记忆卡不再触发衰减写副作用', () => {
    expect(localDateInTz(new Date('2026-12-19T18:30:00Z'), 'Asia/Shanghai')).toBe('2026-12-20');
    expect(localDateHourInTz(new Date('2026-12-19T18:30:00Z'), 'Asia/Shanghai').hour).toBe(2);
    // 上海时间 02:30 未到默认 03:00
    expect(memoryDecaySchedule({}, new Date('2026-12-19T18:30:00Z')).due).toBe(false);
    // 上海时间 03:30 到期
    expect(memoryDecaySchedule({}, new Date('2026-12-19T19:30:00Z')).due).toBe(true);
    expect(memoryDecaySchedule({ memoryDecayHour: 1 }, new Date('2026-12-19T18:30:00Z')).due).toBe(true);
    // UTC 02:30 未到 UTC 03:00（同一时刻上海是 10:30 已过 03:00）
    expect(memoryDecaySchedule({ timezone: 'UTC', memoryDecayHour: 3 }, new Date('2026-12-19T02:30:00Z')).due).toBe(false);
    expect(memoryDecaySchedule({ timezone: 'Asia/Shanghai', memoryDecayHour: 3 }, new Date('2026-12-19T02:30:00Z')).due).toBe(true);
    const card = serverSrc('domain/memory-card-service.ts');
    expect(card).not.toContain('runMemoryDecayIfDue(');
    expect(card).toContain('lastDecayAt');
    const scheduler = serverSrc('domain/scheduler-service.ts');
    expect(scheduler).toContain("jobType: 'memory.decay.daily'");
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler('memory.decay.daily'");
  });

  it('F-09/F-13：全局切换器、只读归档、失败保留编辑态与退出清缓存', () => {
    const layout = webSrc('components/Layout.tsx');
    expect(layout).toContain('activatePartnerAndRefresh');
    expect(layout).toContain('管理 / 新建伙伴');
    expect(layout).toContain('role="listbox"');
    const partners = webSrc('pages/Partners.tsx');
    expect(partners).toContain('readOnly={detailData.isArchived}');
    expect(partners).toContain('if (ok) setEditing(false)');
    expect(partners).toContain('window.setTimeout(() => setNotice(null), 4000)');
    const auth = webSrc('auth/auth.tsx');
    expect(auth).toContain('qc.clear()');
    expect(auth).toContain("qc.setQueryData(['me'], null)");
  });

  it('F-10/F-11/F-12：记忆卡 owner 口径、写限流配置与嵌套会话路由', () => {
    const routes = serverSrc('http/routes-partners.ts');
    expect(routes).toContain('enforceRateLimit');
    expect(routes).toContain('PARTNER_CREATE_RATE_LIMIT');
    expect(routes).toContain('MEMORY_CARD_RATE_LIMIT');
    expect(routes).toContain("'/agents/:id/memory-card/decay'");
    expect(parseRateLimit('10/1m')).toEqual({ maxFailures: 10, windowMs: 60_000 });
    const chatRoutes = serverSrc('http/routes-chat.ts');
    expect(chatRoutes).toContain('/agents/:agentId/conversation');
    expect(chatRoutes).toContain('/agents/:agentId/conversation/messages');
    const mw = serverSrc('auth/middleware.ts');
    expect(mw).toContain("source: 'path' | 'header' | 'query'");
    const chatPage = webSrc('pages/Chat.tsx');
    expect(chatPage).toContain('/agents/${agentId}/conversation');
  });
});

describe('M8 伙伴系统契约', () => {
  it('setup 不再要求 agentName', () => {
    expect(setupRequestSchema.safeParse({ username: 'owner', password: '1234567890' }).success).toBe(true);
  });

  it('createAgentSchema 校验名称并去重列表', () => {
    expect(createAgentSchema.safeParse({ name: '' }).success).toBe(false);
    const ok = createAgentSchema.parse({
      name: '  小伴  ',
      coreValues: ['真诚', '真诚', '尊重边界'],
      personalityTraits: ['温和'],
      initialMemories: [{ section: 'about_user', content: '我喜欢安静', pinned: true }],
      speakingStyle: { tone: '温柔', pace: '舒缓' },
      sceneTones: { web: '自然' },
    });
    expect(ok.name).toBe('小伴');
    expect(ok.coreValues).toEqual(['真诚', '尊重边界']);
    expect(ok.initialMemories?.[0]?.pinned).toBe(true);
    expect(createAgentSchema.safeParse({ name: 'x', initialMemories: new Array(11).fill({ content: 'a' }) }).success).toBe(false);
  });

  it('人设卡更新必须带 expectedVersion；回滚字段校验', () => {
    expect(updatePersonaCardSchema.safeParse({ name: 'a' }).success).toBe(false);
    expect(updatePersonaCardSchema.safeParse({ expectedVersion: 1, boundaries: ['不越界'] }).success).toBe(true);
    expect(updateAgentSchema.safeParse({ tagline: '新签名', expectedVersion: 2 }).success).toBe(true);
    expect(deleteAgentBodySchema.safeParse({ confirmName: '' }).success).toBe(false);
  });

  it('记忆卡契约：分区、清晰度、新增与修订', () => {
    expect(memoryCardSections).toEqual(['about_user', 'about_us', 'commitments', 'recent', 'other']);
    expect(memoryClarities).toContain('vivid');
    expect(createMemoryCardEntrySchema.safeParse({ section: 'about_user', content: '' }).success).toBe(false);
    expect(
      createMemoryCardEntrySchema.safeParse({ section: 'about_us', content: '一起看过海', pinned: true }).success,
    ).toBe(true);
    expect(updateMemoryCardEntrySchema.safeParse({ content: '修订后的内容', expectedVersion: 1 }).success).toBe(true);
    expect(updateMemoryCardEntrySchema.safeParse({ reset: true }).success).toBe(true);
  });
});

describe('M8 记忆清晰度衰减纯函数', () => {
  it('每日最多下降一级且按阈值触发', () => {
    expect(computeNextClarity('vivid', MEMORY_DECAY.vividToClear, 0.3)).toBe('vivid');
    expect(computeNextClarity('vivid', MEMORY_DECAY.vividToClear + 1, 0.3)).toBe('clear');
    expect(computeNextClarity('clear', MEMORY_DECAY.clearToFuzzy + 1, 0.3)).toBe('fuzzy');
    expect(computeNextClarity('fuzzy', MEMORY_DECAY.fuzzyToTrace + 1, 0.3)).toBe('trace');
    expect(computeNextClarity('trace', MEMORY_DECAY.traceToForgotten + 1, 0.3)).toBe('forgotten');
  });

  it('置顶或高重要度最低保持 clear，永不遗忘', () => {
    expect(computeNextClarity('vivid', 999, 0.3, true)).toBe('clear');
    expect(computeNextClarity('trace', 999, 0.65, false)).toBe('clear');
    expect(computeNextClarity('forgotten', 999, 0.9, false)).toBe('clear');
    expect(computeNextClarity('trace', 10, 0.64, false)).toBe('trace');
  });

  it('召回/编辑/置顶恢复一级且最多 clear', () => {
    expect(recoverClarityOnRecall('forgotten')).toBe('forgotten');
    expect(recoverClarityOnRecall('trace')).toBe('fuzzy');
    expect(recoverClarityOnRecall('fuzzy')).toBe('clear');
    expect(recoverClarityOnRecall('clear')).toBe('clear');
    expect(recoverClarityOnRecall('vivid')).toBe('vivid');
  });
});