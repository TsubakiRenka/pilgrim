import { describe, it, expect, afterEach } from 'vitest';
import {
  proactiveSettingsSchema,
  updateProactiveSettingsSchema,
  budgetDefaultsSchema,
  updateBudgetDefaultsSchema,
  createGoalSchema,
} from '@companion/contracts';
import { setClock, resetClock, now as clockNow } from '../../src/lib/clock.js';
import {
  isQuietHours,
  localDateKey,
  localDayRangeUtc,
  localMidnightUtc,
  zonedParts,
} from '../../src/lib/time.js';
import {
  normalizeProactiveSettings,
  normalizeBudgetDefaults,
  mergeProactiveSettings,
  mergeBudgetDefaults,
  DEFAULT_PROACTIVE_SETTINGS,
  DEFAULT_BUDGET_DEFAULTS,
} from '../../src/settings/proactive-service.js';
import {
  normalizeResourceBudget,
  checkGoalBudgetLimits,
  checkGoalBudget,
} from '../../src/domain/budget-service.js';
import {
  parseInterestPlanOutput,
  parseGoalPlanOutput,
  validateProposedBudget,
  computeNextInterestReviewAt,
  goalPlanBackoffMs,
  relationshipAllowsAutonomy,
} from '../../src/domain/planning-service.js';
import {
  parseProactiveOutput,
  computeProactiveWindow,
  proactiveDedupeSuffix,
  mapRelationshipSkip,
} from '../../src/domain/proactive-service.js';
import { proactiveEnqueueDecision } from '../../src/domain/scheduler-service.js';

afterEach(() => {
  resetClock();
  delete process.env.FAKE_NOW;
});

describe('M6-1 可注入时钟', () => {
  it('setClock 可推进一天/跨午夜，resetClock 恢复真实时间', () => {
    setClock(() => new Date('2026-03-01T15:59:59.000Z')); // 上海 23:59:59
    expect(clockNow().toISOString()).toBe('2026-03-01T15:59:59.000Z');
    const q = { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };
    expect(isQuietHours(clockNow(), q)).toBe(true);
    setClock(() => new Date('2026-03-01T16:00:01.000Z')); // 上海次日 00:00:01
    expect(localDateKey(clockNow(), 'Asia/Shanghai')).toBe('2026-03-02');
    expect(isQuietHours(clockNow(), q)).toBe(true);
    setClock(() => new Date('2026-03-02T00:30:00.000Z')); // 上海 08:30
    expect(isQuietHours(clockNow(), q)).toBe(false);
    resetClock();
    expect(Math.abs(clockNow().getTime() - Date.now())).toBeLessThan(2000);
  });

  it('FAKE_NOW 环境变量动态生效，非法值回退系统时间', () => {
    process.env.FAKE_NOW = '2026-12-20T04:00:00.000Z';
    expect(clockNow().toISOString()).toBe('2026-12-20T04:00:00.000Z');
    process.env.FAKE_NOW = 'not-a-date';
    expect(Math.abs(clockNow().getTime() - Date.now())).toBeLessThan(2000);
  });
});

describe('M6-2 设置契约与默认值', () => {
  it('proactive 默认关闭且缺省字段套默认值', () => {
    const parsed = proactiveSettingsSchema.parse({});
    expect(parsed.enabled).toBe(false);
    expect(parsed.quietHours).toEqual({ start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' });
    expect(parsed.dailyLimit).toBe(3);
    expect(parsed.minIntervalMinutes).toBe(120);
    expect(normalizeProactiveSettings(null)).toEqual(DEFAULT_PROACTIVE_SETTINGS);
  });

  it('拒绝非法时区/HH:MM/负上限/非布尔 enabled', () => {
    expect(updateProactiveSettingsSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
    expect(updateProactiveSettingsSchema.safeParse({ quietHours: { timezone: 'Mars/Olympus' } }).success).toBe(false);
    expect(updateProactiveSettingsSchema.safeParse({ quietHours: { start: '25:00' } }).success).toBe(false);
    expect(updateProactiveSettingsSchema.safeParse({ dailyLimit: -1 }).success).toBe(false);
    expect(updateProactiveSettingsSchema.safeParse({ minIntervalMinutes: -5 }).success).toBe(false);
    expect(updateProactiveSettingsSchema.safeParse({ quietHours: { start: '22:30', timezone: 'Asia/Tokyo' } }).success).toBe(true);
  });

  it('合并更新只改传入字段，并校验范围/时区', () => {
    const next = mergeProactiveSettings(DEFAULT_PROACTIVE_SETTINGS, {
      enabled: true,
      quietHours: { start: '22:00' },
    });
    expect(next.enabled).toBe(true);
    expect(next.quietHours.start).toBe('22:00');
    expect(next.quietHours.end).toBe('08:00');
    expect(next.dailyLimit).toBe(3);
    expect(() => mergeProactiveSettings(DEFAULT_PROACTIVE_SETTINGS, { quietHours: { timezone: 'Bad/Zone' } })).toThrow();
    expect(() => mergeProactiveSettings(DEFAULT_PROACTIVE_SETTINGS, { dailyLimit: 101 })).toThrow();
    expect(() => mergeProactiveSettings(DEFAULT_PROACTIVE_SETTINGS, { minIntervalMinutes: -1 })).toThrow();
  });

  it('budget_defaults 默认 20/20000/1.0/300 且拒绝负数/小数次数', () => {
    expect(budgetDefaultsSchema.parse({})).toEqual({ maxModelCalls: 20, maxTokens: 20000, maxCost: 1.0, maxDurationSeconds: 300 });
    expect(normalizeBudgetDefaults(undefined)).toEqual(DEFAULT_BUDGET_DEFAULTS);
    expect(updateBudgetDefaultsSchema.safeParse({ maxModelCalls: -1 }).success).toBe(false);
    expect(updateBudgetDefaultsSchema.safeParse({ maxModelCalls: 1.5 }).success).toBe(false);
    expect(updateBudgetDefaultsSchema.safeParse({ maxCost: -0.1 }).success).toBe(false);
    expect(updateBudgetDefaultsSchema.safeParse({ maxTokens: 100 }).success).toBe(true);
    const merged = mergeBudgetDefaults(DEFAULT_BUDGET_DEFAULTS, { maxModelCalls: 5 });
    expect(merged.maxModelCalls).toBe(5);
    expect(merged.maxTokens).toBe(20000);
    expect(() => mergeBudgetDefaults(DEFAULT_BUDGET_DEFAULTS, { maxDurationSeconds: -1 })).toThrow();
  });

  it('createGoalSchema 支持可选 resourceBudget', () => {
    const parsed = createGoalSchema.parse({ title: '测试目标', resourceBudget: { maxModelCalls: 1, maxTokens: 500 } });
    expect(parsed.resourceBudget?.maxModelCalls).toBe(1);
    expect(createGoalSchema.safeParse({ title: 'x', resourceBudget: { maxModelCalls: -1 } }).success).toBe(false);
  });
});

describe('M6-3 预算纯函数', () => {
  const defaults = { maxModelCalls: 20, maxTokens: 20000, maxCost: 1.0, maxDurationSeconds: 300 };

  it('缺键/空对象套用默认预算；snake_case 兼容', () => {
    expect(normalizeResourceBudget({}, defaults)).toEqual(defaults);
    expect(normalizeResourceBudget({ max_model_calls: 2, max_tokens: 1000 }, defaults)).toEqual({
      maxModelCalls: 2,
      maxTokens: 1000,
      maxCost: 1.0,
      maxDurationSeconds: 300,
    });
    expect(normalizeResourceBudget({ maxModelCalls: 0 }, defaults).maxModelCalls).toBe(0);
    expect(normalizeResourceBudget({ maxModelCalls: -3 }, defaults).maxModelCalls).toBe(20);
  });

  it('边界：等于上限即耗尽（maxModelCalls=1 时第 2 次调用前被阻断）', () => {
    const usage0 = { goalId: 'g', modelCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, durationMs: 0 };
    const budget = { ...defaults, maxModelCalls: 1 };
    expect(checkGoalBudgetLimits(budget, usage0).ok).toBe(true);
    const usage1 = { ...usage0, modelCalls: 1 };
    const res = checkGoalBudgetLimits(budget, usage1);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('MAX_MODEL_CALLS');
    expect(res.exceeded).toBe(true);
  });

  it('tokens / cost / duration 分别判定超限', () => {
    const base = { goalId: 'g', modelCalls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, durationMs: 0 };
    expect(checkGoalBudgetLimits({ ...defaults, maxTokens: 100 }, { ...base, inputTokens: 60, outputTokens: 40 }).code).toBe('MAX_TOKENS');
    expect(checkGoalBudgetLimits({ ...defaults, maxCost: 1 }, { ...base, cost: 1 }).code).toBe('MAX_COST');
    expect(checkGoalBudgetLimits({ ...defaults, maxDurationSeconds: 300 }, { ...base, durationMs: 300000 }).code).toBe('MAX_DURATION');
  });

  it('validateProposedBudget 拒绝超过默认预算的提案', () => {
    expect(validateProposedBudget({ maxModelCalls: 2 }, defaults)).toBeNull();
    expect(validateProposedBudget(undefined, defaults)).toBeNull();
    expect(validateProposedBudget({ maxModelCalls: 21 }, defaults)).toContain('maxModelCalls');
    expect(validateProposedBudget({ maxTokens: 20001 }, defaults)).toContain('maxTokens');
    expect(validateProposedBudget({ maxCost: 1.5 }, defaults)).toContain('maxCost');
    expect(validateProposedBudget({ maxDurationSeconds: 301 }, defaults)).toContain('maxDurationSeconds');
  });

  it('checkGoalBudget 是导出函数（服务层接线存在）', () => {
    expect(typeof checkGoalBudget).toBe('function');
  });
});

describe('M6-4 兴趣复审与目标规划纯函数', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';

  it('兴趣复审输出解析：严格 JSON、最多截断 2 条', () => {
    const one = {
      title: '探索胶片',
      description: '',
      successCriteria: ['a'],
      constraints: ['b'],
      priority: 10,
      resourceBudget: { maxModelCalls: 2 },
      evidenceRefs: [uuid],
      rationale: 'r',
    };
    const ok = parseInterestPlanOutput(JSON.stringify({ goals: [one, one, one] }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.goals).toHaveLength(2);
    expect(parseInterestPlanOutput('不是 JSON').ok).toBe(false);
    expect(parseInterestPlanOutput(JSON.stringify({ goals: [{ ...one, evidenceRefs: [] }] })).ok).toBe(false);
    expect(parseInterestPlanOutput(JSON.stringify({ goals: 'bad' })).ok).toBe(false);
    expect(parseInterestPlanOutput('```json\n{"goals":[]}\n```').ok).toBe(true);
  });

  it('目标规划输出解析：单 Action / action 包装 / null / 非法', () => {
    const action = { toolName: 'web.fetch_readonly', arguments: { url: 'https://example.com' }, rationale: 'r', evidenceRefs: [uuid] };
    const a = parseGoalPlanOutput(JSON.stringify(action));
    expect(a.ok && a.action?.toolName).toBe('web.fetch_readonly');
    const wrapped = parseGoalPlanOutput(JSON.stringify({ action }));
    expect(wrapped.ok && wrapped.action?.toolName).toBe('web.fetch_readonly');
    const none = parseGoalPlanOutput('{"action":null}');
    expect(none.ok && none.action).toBeNull();
    expect(parseGoalPlanOutput('不是 JSON').ok).toBe(false);
    expect(parseGoalPlanOutput('{"goals":[]}').ok).toBe(false);
    expect(parseGoalPlanOutput(JSON.stringify({ toolName: 'x', arguments: {} })).ok).toBe(true); // schema 允许，工具白名单在服务层校验
  });

  it('next_review_at：有产出 +7 天；无产出 14d → 28d → 30d 封顶', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const days = (d: Date) => (d.getTime() - now.getTime()) / 86400000;
    expect(days(computeNextInterestReviewAt(now, 1, true))).toBe(7);
    expect(days(computeNextInterestReviewAt(now, 1, false))).toBe(14);
    expect(days(computeNextInterestReviewAt(now, 2, false))).toBe(28);
    expect(days(computeNextInterestReviewAt(now, 3, false))).toBe(30);
    expect(days(computeNextInterestReviewAt(now, 9, false))).toBe(30);
  });

  it('goal.plan 退避与关系门控', () => {
    expect(goalPlanBackoffMs('produced')).toBe(6 * 3600 * 1000);
    expect(goalPlanBackoffMs('no_action')).toBe(12 * 3600 * 1000);
    expect(goalPlanBackoffMs('failure')).toBe(24 * 3600 * 1000);
    expect(relationshipAllowsAutonomy('active')).toBe(true);
    for (const s of ['paused_by_user', 'repair_pending', 'ended_by_user', 'archived']) {
      expect(relationshipAllowsAutonomy(s)).toBe(false);
    }
  });
});

describe('M6-5 主动消息纯函数', () => {
  const quiet = { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };

  it('静默时段判定：跨午夜、边界与白天', () => {
    const at = (iso: string) => new Date(iso);
    // 上海 = UTC+8
    expect(isQuietHours(at('2026-03-01T14:59:00Z'), quiet)).toBe(false); // 22:59
    expect(isQuietHours(at('2026-03-01T15:00:00Z'), quiet)).toBe(true); // 23:00
    expect(isQuietHours(at('2026-03-01T19:30:00Z'), quiet)).toBe(true); // 03:30
    expect(isQuietHours(at('2026-03-01T23:59:00Z'), quiet)).toBe(true); // 07:59
    expect(isQuietHours(at('2026-03-02T00:00:00Z'), quiet)).toBe(false); // 08:00
    expect(isQuietHours(at('2026-03-02T04:00:00Z'), quiet)).toBe(false); // 12:00
  });

  it('本地自然日 UTC 范围正确（含 Asia/Shanghai 与跨日）', () => {
    const now = new Date('2026-03-01T16:30:00.000Z'); // 上海 3/2 00:30
    expect(localDateKey(now, 'Asia/Shanghai')).toBe('2026-03-02');
    expect(zonedParts(now, 'Asia/Shanghai').hour).toBe(0);
    const range = localDayRangeUtc(now, 'Asia/Shanghai');
    expect(range.dateKey).toBe('2026-03-02');
    expect(range.start.toISOString()).toBe('2026-03-01T16:00:00.000Z');
    expect(range.end.toISOString()).toBe('2026-03-02T16:00:00.000Z');
    expect(localMidnightUtc('2026-03-02', 'UTC').toISOString()).toBe('2026-03-02T00:00:00.000Z');
  });

  it('主动消息输出解析：合法 JSON、围栏、空/超长/非法拒绝', () => {
    expect(parseProactiveOutput('{"message":"你好呀"}')).toBe('你好呀');
    expect(parseProactiveOutput('```json\n{"message":" 你好 "}\n```')).toBe('你好');
    expect(parseProactiveOutput('{"message":""}')).toBeNull();
    expect(parseProactiveOutput('{"message":"   "}')).toBeNull();
    expect(parseProactiveOutput(JSON.stringify({ message: 'a'.repeat(501) }))).toBeNull();
    expect(parseProactiveOutput('不是 JSON')).toBeNull();
    expect(parseProactiveOutput('{"msg":"hi"}')).toBeNull();
  });

  it('关系状态跳过原因映射', () => {
    expect(mapRelationshipSkip('active')).toBeNull();
    expect(mapRelationshipSkip('ended_by_user')).toBe('RELATIONSHIP_ENDED');
    expect(mapRelationshipSkip('archived')).toBe('RELATIONSHIP_ENDED');
    expect(mapRelationshipSkip('paused_by_user')).toBe('RELATIONSHIP_PAUSED');
    expect(mapRelationshipSkip('repair_pending')).toBe('RELATIONSHIP_NOT_ACTIVE');
  });

  it('主动消息入队判定：开关/关系/静默/每日上限/最小间隔', () => {
    const now = new Date('2026-03-02T04:00:00.000Z'); // 上海 12:00
    const s = { ...DEFAULT_PROACTIVE_SETTINGS, enabled: true, dailyLimit: 2, minIntervalMinutes: 120 };
    expect(proactiveEnqueueDecision(now, { ...s, enabled: false }, 'active', 0, null).reason).toBe('DISABLED');
    expect(proactiveEnqueueDecision(now, s, 'ended_by_user', 0, null).reason).toBe('RELATIONSHIP_NOT_ACTIVE');
    expect(proactiveEnqueueDecision(now, s, 'active', 2, null).reason).toBe('DAILY_LIMIT');
    expect(proactiveEnqueueDecision(now, s, 'active', 0, new Date(now.getTime() - 60 * 60000)).reason).toBe('MIN_INTERVAL');
    expect(proactiveEnqueueDecision(now, s, 'active', 0, new Date(now.getTime() - 121 * 60000)).eligible).toBe(true);
    expect(proactiveEnqueueDecision(now, s, 'active', 0, null).eligible).toBe(true);
  });

  it('窗口键：同窗口稳定，不同窗口（最小间隔不同/跨窗口）不同', () => {
    const now = new Date('2026-03-02T04:00:00.000Z');
    const w1 = computeProactiveWindow(now.getTime(), 120);
    const w2 = computeProactiveWindow(now.getTime() + 120 * 60000, 120);
    expect(w2).toBe(w1 + 1);
    expect(proactiveDedupeSuffix('t', 'a', 'u', '2026-03-02', w1)).not.toBe(
      proactiveDedupeSuffix('t', 'a', 'u', '2026-03-02', w2),
    );
    expect(computeProactiveWindow(now.getTime(), 0)).toBe(computeProactiveWindow(now.getTime(), 1));
  });
});