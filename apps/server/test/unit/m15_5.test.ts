import { describe, expect, it } from 'vitest';
import { classifyCognitiveTask, expressionIntentForTurn } from '../../src/domain/cognitive-orchestrator.js';
import { TurnCoordinator } from '../../src/domain/turn-coordinator.js';
import { evaluatePathDependency, planAutonomousNextStep } from '../../src/domain/growth-autonomy-service.js';
import { budgetExempt } from '../../src/capabilities/budget-ledger.js';
import { computeUsageCost } from '../../src/capabilities/pricing.js';

describe('M15.5 认知协调与自主成长基础', () => {
  it('A01 日常陪伴（含晚安）默认 L2 主体模型，不因短消息降级；状态/转写就绪才是 L0', () => {
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '晚安' })).toMatchObject({ tier: 'L2', purpose: 'companionship', reasonCode: 'default_companion_subject' });
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '嗯' })).toMatchObject({ tier: 'L2', modelConsultation: 'required' });
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '现在进度怎么样' })).toMatchObject({ tier: 'L0', modelConsultation: 'forbidden' });
    const trans = classifyCognitiveTask({ taskType: 'conversation', text: '只要这段语音的文字', hasTranscription: true });
    expect(trans).toMatchObject({ tier: 'L0', reasonCode: 'transcription_only_ready', modelConsultation: 'forbidden' });
    expect(trans.externalSideEffectAllowed).toBe(false);
  });

  it('A02/A03 L1 专业任务可独立完成；L3 深度任务升级；表达意图提及“动态”不等于自动发布', () => {
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '把这段翻译成英文' })).toMatchObject({ tier: 'L1', purpose: 'professional_task' });
    expect(classifyCognitiveTask({ taskType: 'conversation', text: '帮我认真想想未来几个月的安排' })).toMatchObject({ tier: 'L3' });
    expect(classifyCognitiveTask({ taskType: 'memory_extract', text: '任何文本' })).toMatchObject({ tier: 'L1' });
    const mention = expressionIntentForTurn({ text: '我刚想到一条动态，回头告诉你' });
    expect(mention.autoPublishAllowed).toBe(false);
    expect(expressionIntentForTurn({ text: '帮我发一条动态', hasActionProposal: true })).toMatchObject({ intent: 'action_request', autoPublishAllowed: false });
  });

  it('B03 纠正标记 urgent 时保留待合并输入与数据库引用，不用“清空后仅保留纠正”丢失上下文', () => {
    const c = new TurnCoordinator({ mergeWindowMs: 800, maxWaitMs: 2000 });
    c.enqueue('private:u1', '明天去天台', 1000, { inputRef: 'msg-1' });
    c.enqueue('private:u1', '改成河边', 1200, { urgent: true, inputRef: 'msg-2' });
    const turn = c.flush('private:u1', 1200, 'urgent')!;
    expect(turn.messages).toEqual(['明天去天台', '改成河边']);
    expect(turn.inputRefs).toEqual(['msg-1', 'msg-2']);
    expect(turn.mergedText).toContain('改成河边');
    // 急停仍清空未处理草稿，避免停止后误发旧内容。
    c.enqueue('private:u1', '再补一句', 1300, { inputRef: 'msg-3' });
    c.enqueue('private:u1', '停止', 1400, { urgent: true, inputRef: 'msg-4' });
    const stopped = c.flush('private:u1', 1400, 'urgent')!;
    expect(stopped.messages).toEqual(['停止']);
    expect(stopped.inputRefs).toEqual(['msg-4']);
  });

  it('D03/D04 路径依赖识别集中探索、尊重暂停与联系控制并给出替代方向', () => {
    const activities = [
      { id: '1', kind: 'video_watch', title: '胶片相机', progress: { topicKey: 'film' }, state: 'completed' },
      { id: '2', kind: 'video_watch', title: '胶片冲洗', progress: { topicKey: 'film' }, state: 'completed' },
      { id: '3', kind: 'video_watch', title: '胶片扫描', progress: { topicKey: 'film' }, state: 'active' },
    ];
    const dep = evaluatePathDependency({ activities, alternatives: [{ topicKey: 'astronomy', displayName: '天文' }] });
    expect(dep).toMatchObject({ concentrated: true, dominantTopic: 'film', suggestion: 'explore_alternate', alternate: { topicKey: 'astronomy' } });
    const explore = planAutonomousNextStep({ nowMs: 1000, activities, alternatives: [{ topicKey: 'astronomy', displayName: '天文' }] });
    expect(explore).toMatchObject({ action: 'explore_alternate', topicKey: 'astronomy', externalSideEffectAllowed: false, modelCalls: 0 });
    const pausedActivities = [...activities, { id: '4', kind: 'video_watch', title: '暂停', state: 'paused', resumeAfter: '2099-01-01T00:00:00.000Z' }];
    expect(planAutonomousNextStep({ nowMs: 1000, activities: pausedActivities }).action).toBe('respect_pause');
    expect(planAutonomousNextStep({ nowMs: 1000, activities, alternatives: [{ topicKey: 'astronomy' }], contactControls: [{ kind: 'reduce_topic', topicKey: 'astronomy' }] }).action).toBe('continue_existing');
    expect(planAutonomousNextStep({ nowMs: 1000, activities, contactControls: [{ kind: 'pause_all' }] }).action).toBe('suppress_contact');
  });

  it('F03 本地模型无价格保持兼容免除；显式零价仍免除；显式非零价格纳入预算并计算成本', () => {
    const legacyLocal = { adapter: 'openai-compatible', data_policy: { processingLocation: 'local_only' } };
    expect(budgetExempt({ ...legacyLocal, config: {} }, 'llm.chat')).toBe(true);
    const localBase = { adapter: 'openai-compatible', data_policy: { processingLocation: 'local_only', localBudgetMode: 'priced' } };
    expect(budgetExempt({ ...localBase, config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } } }, 'llm.chat')).toBe(true);
    const pricedConn = { ...localBase, config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0.01, outputPer1k: 0.02 } } };
    expect(budgetExempt(pricedConn, 'llm.chat')).toBe(false);
    expect(computeUsageCost(pricedConn.config.pricing, { capabilityKey: 'llm.chat', inputTokens: 1000, outputTokens: 500 })).toMatchObject({ cost: 0.02, costKnown: true, costCurrency: 'USD' });
  });

  it('M15.5 不依赖个人工作台插件：仓库扫描无 pilgrim 个人专属桥接引用', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const roots = ['plugins', 'apps/server/src/plugins'];
    const hits: string[] = [];
    const walk = (dir: string) => {
      let entries: string[] = [];
      try { entries = readdirSync(dir); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e);
        const st = statSync(p);
        if (st.isDirectory()) walk(p);
        else if (/\.(ts|js|json|md)$/.test(e)) {
          const text = readFileSync(p, 'utf8');
          if (/个人工作台|personal-workbench|my-workbench/i.test(text)) hits.push(p);
        }
      }
    };
    roots.forEach((r) => walk(join(process.cwd(), r)));
    expect(hits).toEqual([]);
  });
});
