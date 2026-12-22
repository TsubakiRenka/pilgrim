// Q2：群策略先筛后取。close/mention/natural/quiet 与试运行开关。
export const GROUP_MODES = ['close', 'mention', 'natural', 'quiet'];

export function decideGroupFilter(input) {
  const {
    mode = 'mention',
    selfId,
    allowedGroups = [],
    groupId,
    segments = [],
    text = '',
    interestTerms = [],
    sentBySelfIds = new Set(),
    trialRun = false,
  } = input;
  if (mode === 'close') return { action: 'drop', reason: 'group_closed', fetchMedia: false };
  if (allowedGroups.length && !allowedGroups.includes(String(groupId))) {
    return { action: 'drop', reason: 'group_not_allowed', fetchMedia: false };
  }
  const realAt = segments.some((s) => s.kind === 'at' && selfId && s.target === String(selfId));
  const realReply = segments.some((s) => s.kind === 'reply' && sentBySelfIds.has(s.messageId));
  const direct = realAt || realReply;
  const interest = interestTerms.some((t) => t && text.includes(t));
  if (mode === 'quiet') return { action: 'observe', reason: 'quiet_observe', fetchMedia: false, direct, interest };
  if (mode === 'mention' && !direct) return { action: 'drop', reason: 'not_mentioned', fetchMedia: false, interest };
  if (mode === 'natural' && !direct && !interest) return { action: 'drop', reason: 'no_signal', fetchMedia: false };
  // 未选中时绝不下载媒体；试运行也不下载。
  return {
    action: trialRun ? 'observe' : 'reply',
    reason: trialRun ? 'trial_run' : direct ? 'direct_signal' : 'interest_signal',
    fetchMedia: !trialRun,
    direct,
    interest,
  };
}

/** 点名与引用优先，不能被复读过滤吞掉；纯文本复读与无信号媒体刷屏跳过。 */
export function dedupeBatch(items) {
  const seen = new Set();
  const direct = [];
  const rest = [];
  for (const item of items) {
    const key = item.messageId;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (item.direct) direct.push(item);
    else rest.push(item);
  }
  return [...direct, ...rest].slice(0, 8);
}