#!/usr/bin/env node
/**
 * M15.3 社交流量离线回放（无 DB/无外网/不调用模型）。
 * 验证生产代码 parseOneBotSegments + evaluateSocialSelect 对 1 万条群事件及
 * 点名/引用/手打号码/@全体/跨群引用/重复/安静模式的处理；输出 JSON 结果供文档引用。
 */
import { parseOneBotSegments, evaluateSocialSelect } from '../apps/server/dist/domain/social-service.js';

function* socialFixture() {
  const text = (t) => ({ type: 'text', data: { text: t } });
  for (let w = 0; w < 100; w++) {
    for (let j = 0; j < 100; j++) {
      const id = 100 * w + j + 1;
      let message = j % 3 === 0
        ? [{ type: 'image', data: { file: 'fixture-image' } }]
        : [text('普通闲聊 ' + id)];
      if (j === 40 && w % 2 === 0) message = [text('讨论胶片摄影')];
      if (j === 65 && w % 5 === 0) message = [{ type: 'at', data: { qq: '70001' } }, text('在吗')];
      if (j === 80 && w % 10 === 0) message = [{ type: 'reply', data: { id: '601' } }, text('再说说')];
      yield {
        window: w,
        event: {
          post_type: 'message', message_type: 'group', self_id: '70001',
          group_id: '88001', user_id: '79001', message_id: String(j === 99 ? id - 1 : id),
          message,
        },
      };
    }
  }
}

const assert = (cond, msg) => { if (!cond) throw new Error(`断言失败：${msg}`); };

function runMainFixture() {
  const seen = new Set();
  const sentBySelfIdsByConversation = { 'group:88001': ['601'] };
  const counters = {
    total: 0, duplicate: 0, skipped: 0, interest: 0, direct: 0,
    interestWindows: 0, directWindows: 0, candidateWindows: 0, directWindowsInCandidate: 0,
  };
  let windowHasCandidate = false;
  let windowHasDirect = false;
  let windowInterest = false;
  let windowDirect = false;
  const flushWindow = () => {
    if (windowHasCandidate) counters.candidateWindows += 1;
    if (windowInterest) counters.interestWindows += 1;
    if (windowDirect) {
      counters.directWindows += 1;
      if (windowHasCandidate) counters.directWindowsInCandidate += 1;
    }
    windowHasCandidate = false;
    windowInterest = false;
    windowDirect = false;
  };
  let lastWindow = 0;
  for (const { window: w, event } of socialFixture()) {
    if (w !== lastWindow) { flushWindow(); lastWindow = w; }
    const { segments } = parseOneBotSegments(event);
    const result = evaluateSocialSelect({
      platform: 'qq', accountRef: '70001', selfId: '70001', mode: 'natural', trialRun: true,
      allowedGroups: ['88001'], actorRef: event.user_id, conversationRef: `group:${event.group_id}`,
      externalMessageId: event.message_id, segments, seenMessageIds: seen,
      sentBySelfIdsByConversation, interestTerms: ['胶片摄影'],
    });
    seen.add(event.message_id);
    counters.total += 1;
    if (result.duplicate) counters.duplicate += 1;
    else if (!result.interestSignal && !result.directSignal) counters.skipped += 1;
    if (!result.duplicate && result.interestSignal) { counters.interest += 1; windowInterest = true; }
    if (!result.duplicate && result.directSignal) { counters.direct += 1; windowDirect = true; }
    if (result.decision !== 'drop' && result.decision !== 'observe') windowHasCandidate = true;
    if (result.directSignal || result.interestSignal || result.mediaSelected.length > 0) windowHasCandidate = true;
    assert(result.mediaSelected.length === 0, 'trialRun 不应下载/选择任何媒体句柄');
  }
  flushWindow();
  assert(counters.total === 10000, `总数应为10000，实际 ${counters.total}`);
  assert(counters.duplicate === 100, `重复应为100，实际 ${counters.duplicate}`);
  assert(counters.interest === 50, `兴趣命中应为50，实际 ${counters.interest}`);
  assert(counters.direct === 30, `直接信号应为30，实际 ${counters.direct}`);
  assert(counters.skipped === 9820, `跳过应为9820，实际 ${counters.skipped}`);
  assert(counters.interestWindows === 50, `兴趣窗应为50，实际 ${counters.interestWindows}`);
  assert(counters.directWindows === 20, `直接信号窗应为20，实际 ${counters.directWindows}`);
  assert(counters.candidateWindows === 60, `候选窗应为60，实际 ${counters.candidateWindows}`);
  assert(counters.directWindowsInCandidate === 20, `候选窗中含直接信号应为20，实际 ${counters.directWindowsInCandidate}`);
  return counters;
}

function runEdgeCases() {
  const cases = [];
  const check = (name, raw, expect, extra = {}) => {
    const { segments } = parseOneBotSegments(raw);
    const r = evaluateSocialSelect({
      platform: 'qq', accountRef: '70001', selfId: '70001', mode: 'natural', trialRun: true,
      allowedGroups: ['88001'], actorRef: '79001', conversationRef: 'group:88001',
      externalMessageId: name, segments, seenMessageIds: new Set(), sentBySelfIdsByConversation: { 'group:88001': ['601'] },
      interestTerms: ['胶片摄影'], ...extra,
    });
    assert(expect(r), `${name} 预期不符：${JSON.stringify(r)}`);
    cases.push({ name, decision: r.decision, reasons: r.reasons, directSignal: r.directSignal, interestSignal: r.interestSignal, mediaSelected: r.mediaSelected.length });
  };
  check('手打号码不算真 @', { message: [{ type: 'text', data: { text: '70001 你好' } }] }, (r) => !r.directSignal && r.decision === 'drop');
  check('@全体不算点名', { message: [{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: '通知' } }] }, (r) => !r.directSignal && r.decision === 'drop');
  check('真 @ 命中', { message: [{ type: 'at', data: { qq: '70001' } }, { type: 'text', data: { text: '在吗' } }] }, (r) => r.directSignal);
  check('同群引用本人消息命中', { message: [{ type: 'reply', data: { id: '601' } }, { type: 'text', data: { text: '再说说' } }] }, (r) => r.directSignal);
  const crossGroup = evaluateSocialSelect({
    platform: 'qq', accountRef: '70001', selfId: '70001', mode: 'natural', trialRun: true,
    allowedGroups: ['88001', '88002'], actorRef: '79001', conversationRef: 'group:88002',
    externalMessageId: 'cross-group', segments: [{ kind: 'reply', messageId: '601' }, { kind: 'text', text: '引用' }],
    seenMessageIds: new Set(), sentBySelfIdsByConversation: { 'group:88001': ['601'] }, interestTerms: ['胶片摄影'],
  });
  assert(!crossGroup.directSignal && crossGroup.decision === 'drop', `跨群引用不应触发：${JSON.stringify(crossGroup)}`);
  cases.push({ name: '跨群引用不误触发', decision: crossGroup.decision, reasons: crossGroup.reasons, directSignal: crossGroup.directSignal, interestSignal: crossGroup.interestSignal, mediaSelected: crossGroup.mediaSelected.length });
  check('未授权群整体丢弃且零媒体', { message: [{ type: 'at', data: { qq: '70001' } }, { type: 'image', data: { file: 'x' } }] }, (r) => r.decision === 'drop' && r.reasons.includes('group_not_allowed') && r.mediaSelected.length === 0, { allowedGroups: ['99999'] });
  check('安静模式只观察、零媒体', { message: [{ type: 'at', data: { qq: '70001' } }, { type: 'image', data: { file: 'x' } }] }, (r) => r.decision === 'observe' && r.mediaSelected.length === 0, { mode: 'quiet' });
  check('仅点名模式兴趣不触发', { message: [{ type: 'text', data: { text: '胶片摄影' } }] }, (r) => r.decision === 'drop' && r.interestSignal, { mode: 'mention' });
  check('仅兴趣模式命中但试运行不外发', { message: [{ type: 'text', data: { text: '讨论胶片摄影' } }] }, (r) => r.decision === 'observe' && r.interestSignal && r.simulatedReply !== null);
  return cases;
}

const mainCounters = runMainFixture();
const edgeCases = runEdgeCases();
console.log(JSON.stringify({
  simulated: true,
  transport: 'disabled',
  modelCalls: 0,
  mediaDownloads: 0,
  mainFixture: mainCounters,
  edgeCases,
  note: '验证生产规则筛选与零附件下载；60 候选窗口不等于 60 次模型回复，真实模型调用量/漏判率未验证。',
}, null, 2));