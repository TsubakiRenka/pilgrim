import { describe, expect, it } from 'vitest';
import { isBlockedIp } from '../../src/policy/ssrf.js';
import { classifyCognitiveTask, planCognitiveExecution, type CognitiveExecutionPolicy } from '../../src/domain/cognitive-orchestrator.js';
import { buildIntegrationMessages } from '../../src/domain/cognitive-runtime.js';
import { assessMemoryDraft, classifyMemoryOverlap } from '../../src/domain/memory-quality-service.js';
import { evaluatePathDependency, planAutonomousNextStep } from '../../src/domain/growth-autonomy-service.js';

const defaultPolicy: CognitiveExecutionPolicy = {
  allowL3: true,
  allowL1Consultation: true,
  maxModelCallsPerTurn: 3,
  maxDurationMs: 20_000,
  maxOutputTokens: 1024,
  l1ContextBudget: 1024,
  maxCognitiveDepth: 2,
};

describe('S2 · NEW-12 IPv6 ::1 SSRF 环回封锁', () => {
  it('::1 与 0:0:0:0:0:0:0:1 必须被识别为封锁地址', () => {
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('0:0:0:0:0:0:0:1')).toBe(true);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
  });
});

describe('S2 · F008/F009/F011/F012 认知编排与整合预算', () => {
  it('F009：否定/引述/转述他人要求不误分 L1/L3，保持 L2 陪伴主体', () => {
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '别给我总结一下，陪我聊聊就好' }).tier).toBe('L2');
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '刚才老板让我写一段代码，今天真的累死了' }).tier).toBe('L2');
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '我不想做什么长期规划，先歇会儿' }).tier).toBe('L2');
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '他说“帮我翻译成英文”，听得我好无语' }).tier).toBe('L2');
  });

  it('F008：翻译/代码任务不再强行路由到 summarization，摘要才路由到 summarization', () => {
    const codeDec = classifyCognitiveTask({ taskType: 'conversation', text: '帮我写一段代码实现防抖' });
    const codePlan = planCognitiveExecution({ decision: codeDec, policy: defaultPolicy, text: '帮我写一段代码实现防抖' });
    expect(codePlan.steps[0]!.taskType).toBe('conversation');

    const sumDec = classifyCognitiveTask({ taskType: 'conversation', text: '帮我总结一下这段会议记录' });
    const sumPlan = planCognitiveExecution({ decision: sumDec, policy: defaultPolicy, text: '帮我总结一下这段会议记录' });
    expect(sumPlan.steps[0]!.taskType).toBe('summarization');
  });

  it('F012：maxCognitiveDepth=0 时禁止多步 L3->L2 或 L2+L1 嵌套，默认 depth=1 允许 1 层协作者调用', () => {
    const l3Dec = classifyCognitiveTask({ taskType: 'conversation', text: '帮我做个长期规划，认真想想未来几个月' });
    const zeroDepth = planCognitiveExecution({
      decision: l3Dec,
      policy: { ...defaultPolicy, maxCognitiveDepth: 0 },
      text: '帮我做个长期规划，认真想想未来几个月',
    });
    expect(zeroDepth.mode).toBe('l2_direct');
    expect(zeroDepth.degraded).toBe(true);
    expect(zeroDepth.degradedReason).toBe('MAX_COGNITIVE_DEPTH');

    const defaultDepth = planCognitiveExecution({
      decision: l3Dec,
      policy: { ...defaultPolicy, maxCognitiveDepth: 1 },
      text: '帮我做个长期规划，认真想想未来几个月',
    });
    expect(defaultDepth.mode).toBe('l3_then_l2');
    expect(defaultDepth.degraded).toBe(false);
  });

  it('F011：L3/L1 协作者参考块在 maxContextTokens 紧张时严格裁剪，绝不撑爆 L2 上下文预算', () => {
    const base = [
      { role: 'system' as const, content: 'S'.repeat(400) },
      { role: 'user' as const, content: 'U'.repeat(200) },
    ];
    const integrated = buildIntegrationMessages(base, [{ tier: 'L3', text: 'X'.repeat(5000) }], { maxContextTokens: 300 });
    const totalEst = integrated.reduce((s, m) => s + Math.max(1, Math.ceil(m.content.length / 4)) + 4, 0);
    expect(totalEst).toBeLessThanOrEqual(320);
  });
});

describe('S2 · F013/F014/F016 记忆质量门禁（否定极性、单方问句、不确定性与主语隔离）', () => {
  it('F013：引文含否定而草稿为肯定时禁止晋升正式记忆', () => {
    const d = assessMemoryDraft({
      content: '用户喜欢喝咖啡',
      memoryType: 'preference',
      semanticKind: 'user_preference',
      evidenceQuote: '其实我一点都不喜欢喝咖啡',
      quoteVerified: true,
    });
    expect(d.formal).toBe(false);
    expect(d.reason).toBe('quote_polarity_mismatch_candidate');
  });

  it('F014：单方问句即使模型误标 explicitAgreement=true 也不得成为正式双方约定', () => {
    const d = assessMemoryDraft({
      content: '我们约定以后每天一起打卡',
      memoryType: 'relationship',
      semanticKind: 'mutual_agreement',
      explicitAgreement: true,
      evidenceQuote: '以后每天一起打卡好不好？',
      quoteVerified: true,
    });
    expect(d.formal).toBe(false);
    expect(d.reason).toBe('agreement_needs_both_parties_candidate');
  });

  it('F016：不确定猜测与确定事实不合并，不同主语（他 vs 用户）不合并', () => {
    expect(classifyMemoryOverlap('用户可能喜欢猫', '用户喜欢猫', { sameSemanticKind: true }).overlap).toBe('distinct');
    expect(classifyMemoryOverlap('他喜欢喝手冲咖啡', '用户喜欢喝手冲咖啡', { sameSemanticKind: true }).overlap).toBe('distinct');
  });
});

describe('S2 · F033/F034/F060 自主路径依赖、屏蔽主题全分支与最新活动顺序', () => {
  it('F060：DESC 排序活动数组取最新活动（索引 0 / 最大 updatedAt），不再误取最旧历史', () => {
    const res = planAutonomousNextStep({
      nowMs: 10_000,
      activities: [
        { id: 'new-1', state: 'completed', updatedAt: '2026-12-25T10:00:00Z', progress: { topicKey: 'music' } },
        { id: 'old-1', state: 'completed', updatedAt: '2026-12-01T10:00:00Z', progress: { topicKey: 'cooking' } },
      ],
    });
    expect(res.action).toBe('continue_existing');
    expect(res.topicKey).toBe('music');
  });

  it('F033：reduce_topic 在 continue_existing 分支同样生效，不继续被用户要求减少的主题', () => {
    const res = planAutonomousNextStep({
      nowMs: 10_000,
      activities: [
        { id: 'a1', state: 'completed', updatedAt: '2026-12-25T10:00:00Z', progress: { topicKey: 'gaming' } },
      ],
      alternatives: [{ topicKey: 'astronomy', displayName: '天文' }],
      contactControls: [{ kind: 'reduce_topic', topicKey: 'gaming' }],
    });
    expect(res.topicKey).not.toBe('gaming');
    expect(res.action).toBe('explore_alternate');
    expect(res.topicKey).toBe('astronomy');
  });

  it('F034：失败尝试与有效探索分开统计，重复失败不虚高主题集中度', () => {
    const dep = evaluatePathDependency({
      activities: [
        { id: 'f1', state: 'failed', progress: { topicKey: 'video_a' } },
        { id: 'f2', state: 'failed', progress: { topicKey: 'video_a' } },
        { id: 'f3', state: 'failed', progress: { topicKey: 'video_a' } },
        { id: 'ok1', state: 'completed', progress: { topicKey: 'video_a' } },
      ],
    });
    expect(dep.attemptCount).toBe(4);
    expect(dep.failedAttemptCount).toBe(3);
    expect(dep.sampleCount).toBe(1);
    expect(dep.concentrated).toBe(false);
  });
});
