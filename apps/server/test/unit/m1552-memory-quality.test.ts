import { describe, expect, it } from 'vitest';
import {
  analyzeMemoryQuality,
  assessMemoryDraft,
  classifyLongTermValue,
  classifyMemoryOverlap,
  inferSemanticKind,
  isEvidenceQuoteInTranscript,
  memorySimilarity,
  renderFirstPersonMemory,
  splitFactAndInference,
} from '../../src/domain/memory-quality-service.js';

describe('M15.5.2 FIX-050~055 记忆质量治理纯函数', () => {
  it('FIX-050：玩笑/假设/临时情绪不固化；明确长期偏好在有引文时可直接成为正式记忆', () => {
    const joke = assessMemoryDraft({
      content: '用户开玩笑说周五假装当我女朋友约会',
      memoryType: 'relationship',
      evidenceQuote: '周五假装当你女朋友吧，哈哈',
      quoteVerified: true,
    });
    expect(joke.accept).toBe(false);
    expect(joke.reason).toMatch(/joke_or_hypothetical/);
    expect(joke.formal).toBe(false);

    const mood = assessMemoryDraft({ content: '用户今天好累不想说话', memoryType: 'episodic' });
    expect(mood.accept).toBe(false);

    const pref = assessMemoryDraft({
      content: '用户喜欢喝手冲咖啡',
      memoryType: 'preference',
      semanticKind: 'user_preference',
      longTermValue: 'stable_preference',
      evidenceQuote: '我平时最喜欢喝手冲咖啡',
      quoteVerified: true,
    });
    expect(pref.accept).toBe(true);
    expect(pref.formal).toBe(true);
    expect(pref.semanticKind).toBe('user_preference');
    expect(pref.provenanceType).toBe('user_assertion');
    expect(pref.epistemicStatus).toBe('asserted');

    const noQuote = assessMemoryDraft({
      content: '用户喜欢喝手冲咖啡',
      memoryType: 'preference',
      semanticKind: 'user_preference',
      longTermValue: 'stable_preference',
      quoteVerified: false,
    });
    expect(noQuote.accept).toBe(true);
    expect(noQuote.formal).toBe(false);
    expect(noQuote.reason).toMatch(/quote_missing_or_unverified/);
  });

  it('FIX-050：引文必须逐字出现在本轮新增用户原文中', () => {
    expect(isEvidenceQuoteInTranscript('我平时喜欢喝手冲咖啡', '新增 user: 其实我平时喜欢喝手冲咖啡，谢谢')).toBe(true);
    expect(isEvidenceQuoteInTranscript('我住在上海', '新增 user: 我喜欢喝手冲咖啡')).toBe(false);
    expect(isEvidenceQuoteInTranscript('喜欢', '我喜欢喝咖啡')).toBe(false);
  });

  it('FIX-050：单次重要身份事实可正式保存，转写推断只能候选', () => {
    const fact = assessMemoryDraft({
      content: '用户的生日是3月14日',
      memoryType: 'semantic',
      semanticKind: 'objective_fact',
      evidenceQuote: '我的生日是3月14日',
      quoteVerified: true,
    });
    expect(fact.formal).toBe(true);
    expect(fact.longTermValue).toBe('identity_fact');
    const transcribed = assessMemoryDraft({
      content: '用户住在武汉',
      memoryType: 'semantic',
      semanticKind: 'objective_fact',
      evidenceQuote: '我住在武汉',
      quoteVerified: true,
      fromTranscriptionOrInference: true,
    });
    expect(transcribed.accept).toBe(true);
    expect(transcribed.formal).toBe(false);
    expect(transcribed.semanticKind).toBe('agent_inference');
  });

  it('FIX-050/052：玩笑式约会邀请与单方面关系表达不会成为正式约定', () => {
    const invite = assessMemoryDraft({
      content: '用户邀请我周五约会',
      memoryType: 'relationship',
      semanticKind: 'user_statement',
      evidenceQuote: '周五我们约会吧',
      quoteVerified: true,
    });
    expect(invite.accept).toBe(true);
    expect(invite.formal).toBe(false);
    expect(invite.reason).toMatch(/one_sided_relationship/);

    const agreement = assessMemoryDraft({
      content: '我们约定每周日一起复盘',
      memoryType: 'relationship',
      semanticKind: 'mutual_agreement',
      explicitAgreement: true,
      evidenceQuote: '那我们说好每周日一起复盘',
      quoteVerified: true,
    });
    expect(agreement.formal).toBe(true);
    expect(agreement.semanticKind).toBe('mutual_agreement');
    expect(agreement.longTermValue).toBe('relationship_agreement');

    const oneSided = assessMemoryDraft({
      content: '我们约定以后每天视频',
      memoryType: 'relationship',
      semanticKind: 'mutual_agreement',
      explicitAgreement: false,
      evidenceQuote: '以后每天视频好不好',
      quoteVerified: true,
    });
    expect(oneSided.formal).toBe(false);
    expect(oneSided.reason).toMatch(/agreement_needs_both_parties/);
  });

  it('FIX-052：混合推断与客观事实按分句拆开，推断单独标记 agent_inference', () => {
    const mixed = splitFactAndInference('用户周五邀请我约会，说明用户喜欢我');
    expect(mixed.facts).toEqual(['用户周五邀请我约会']);
    expect(mixed.inferences).toEqual(['说明用户喜欢我']);
    expect(inferSemanticKind({ content: mixed.inferences[0], memoryType: 'relationship' })).toBe('agent_inference');
    expect(inferSemanticKind({ content: '用户说：“我喜欢你”', memoryType: 'relationship' })).not.toBe('agent_inference');
    expect(inferSemanticKind({ content: '用户喜欢喝咖啡', memoryType: 'preference' })).toBe('user_preference');
    expect(inferSemanticKind({ content: '我们的约定：每周日一起复盘', memoryType: 'relationship' })).toBe('mutual_agreement');
    const inferDraft = assessMemoryDraft({ content: '说明用户喜欢我', memoryType: 'relationship', quoteVerified: true });
    expect(inferDraft.semanticKind).toBe('agent_inference');
    expect(inferDraft.formal).toBe(false);
    expect(inferDraft.provenanceType).toBe('agent_inference');
    expect(inferDraft.epistemicStatus).toBe('inferred');
  });

  it('FIX-050：长期价值分类区分临时闲聊、短期情境、稳定偏好与身份事实', () => {
    expect(classifyLongTermValue({ content: '用户说今晚有点饿', memoryType: 'episodic' })).toBe('short_term_context');
    expect(classifyLongTermValue({ content: '用户喜欢喝咖啡', memoryType: 'preference', semanticKind: 'user_preference' })).toBe('stable_preference');
    expect(classifyLongTermValue({ content: '用户的生日是3月14日', memoryType: 'semantic', semanticKind: 'objective_fact' })).toBe('identity_fact');
    expect(classifyLongTermValue({ content: '开个玩笑，明天当宇航员', memoryType: 'semantic' })).toBe('temporary_chitchat');
  });

  it('FIX-051：去重/近似合并/冲突/真实差异的确定性阈值', () => {
    expect(memorySimilarity('用户喜欢喝咖啡', '用户喜欢喝咖啡。')).toBe(1);
    expect(memorySimilarity('用户喜欢喝咖啡', '用户喜欢喝手冲咖啡')).toBeGreaterThanOrEqual(0.7);
    expect(classifyMemoryOverlap('用户喜欢喝咖啡', '用户喜欢喝咖啡。', { sameSemanticKind: true }).overlap).toBe('duplicate');
    expect(classifyMemoryOverlap('用户喜欢喝咖啡', '用户喜欢喝手冲咖啡', { sameSemanticKind: true }).overlap).toBe('near_duplicate');
    expect(classifyMemoryOverlap('用户喜欢喝咖啡', '用户不喜欢喝咖啡', { sameSemanticKind: true }).overlap).toBe('conflict');
    expect(classifyMemoryOverlap('用户喜欢喝咖啡', '用户周末去了北京故宫', { sameSemanticKind: true }).overlap).toBe('distinct');
    expect(classifyMemoryOverlap('用户的生日是3月14日', '用户的生日是3月15日', { sameSemanticKind: true }).overlap).toBe('distinct');
    expect(classifyMemoryOverlap('用户喜欢喝咖啡', '用户喜欢喝手冲咖啡', { sameSemanticKind: false }).overlap).toBe('distinct');
    // 真实不同经历（相似度低于阈值）不得为了减少数量而合并
    expect(classifyMemoryOverlap('我们去了江边散步看晚霞', '我们去了东湖骑行看樱花', { sameSemanticKind: true }).overlap).toBe('distinct');
  });

  it('FIX-055：第一人称表达仅做确定性主语转换/标注，不引入原文没有经历或判断', () => {
    const p = renderFirstPersonMemory({ content: '用户喜欢在深夜写代码', semanticKind: 'user_preference', status: 'active' });
    expect(p).toContain('我记得');
    expect(p).toContain('你喜欢在深夜写代码');
    expect(p).not.toMatch(/用户/);
    expect(p).not.toMatch(/每天|总是|因为|感觉|曾经/);

    const inf = renderFirstPersonMemory({ content: '说明用户喜欢我', semanticKind: 'agent_inference', status: 'candidate' });
    expect(inf).toContain('我推测');
    expect(inf).toContain('尚未确认');
    expect(inf).toContain('待确认');

    const agree = renderFirstPersonMemory({ content: '用户和助手约定每周日一起复盘', semanticKind: 'mutual_agreement', status: 'active' });
    expect(agree).toContain('我们约定：');
    expect(agree).toContain('你和我约定每周日一起复盘');

    const conflict = renderFirstPersonMemory({ content: '用户喜欢喝咖啡', semanticKind: 'user_preference', status: 'conflicted' });
    expect(conflict).toContain('冲突');
    const retracted = renderFirstPersonMemory({ content: '用户喜欢喝咖啡', semanticKind: 'user_preference', status: 'retracted' });
    expect(retracted).toContain('已撤回');
  });

  it('FIX-050~054：历史审计只读并分类识别技术日志/玩笑/单方面关系/推断混合/近似重复/观察者视角', () => {
    const rows = [
      { id: 'a', content: '用户周五邀请我约会，说明用户喜欢我', memory_type: 'relationship', status: 'active', provenance_type: 'user_assertion', semantic_kind: 'user_statement', visibility_scope: 'private' },
      { id: 'b', content: '用户喜欢喝咖啡', memory_type: 'preference', status: 'active', provenance_type: 'user_assertion', semantic_kind: 'user_preference', visibility_scope: 'private' },
      { id: 'c', content: '用户喜欢喝咖啡', memory_type: 'preference', status: 'candidate', provenance_type: 'agent_inference', semantic_kind: 'user_preference', visibility_scope: 'private' },
      { id: 'd', content: 'POLICY_DENIED expression.play 调用失败', memory_type: 'semantic', status: 'active', provenance_type: 'agent_inference', semantic_kind: 'unknown', visibility_scope: 'private' },
      { id: 'e', content: '用户开玩笑说假装女朋友', memory_type: 'relationship', status: 'active', provenance_type: 'user_assertion', semantic_kind: 'user_statement', visibility_scope: 'private' },
    ];
    const out = analyzeMemoryQuality(rows);
    expect(out.ok).toBe(true);
    expect(out.dryRun).toBe(true);
    expect(out.mutations).toBe(0);
    expect(out.summary.technical_or_error_log).toBe(1);
    expect(out.summary.joke_or_temporary_as_memory).toBe(1);
    expect(out.summary.one_sided_or_inferred_relationship).toBeGreaterThanOrEqual(1);
    expect(out.summary.inference_mixed_with_fact).toBeGreaterThanOrEqual(1);
    expect(out.summary.possible_near_duplicate).toBe(1);
    expect(out.summary.observer_perspective_only).toBeGreaterThanOrEqual(4);
    expect(out.summary.candidate_pending_confirmation).toBe(1);
    expect(out.governancePlan.some((x) => x.includes('不修改') || x.includes('只读'))).toBe(true);
  });
});
