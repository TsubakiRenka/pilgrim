import { describe, it, expect } from 'vitest';
import {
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