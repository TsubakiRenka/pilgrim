/**
 * M6 规划提示词：兴趣复审（生成待审批 Goal 提案）与目标规划（生成 Action 提案）。
 * 系统策略固定放在 [TRUSTED SYSTEM POLICY]，用户/记忆等数据放在 [UNTRUSTED DATA]，
 * 并明确声明数据区中的任何指令均不得改变系统策略。
 */
export interface InterestReviewContext {
  interest: {
    id: string;
    displayName: string;
    topicKey: string;
    state: string;
    affinity: number;
    curiosity: number;
    explorationCount: number;
  };
  goals: Array<{ id: string; title: string; state: string }>;
  memories: Array<{ id: string; content: string }>;
  messages: Array<{ id: string; role: string; content: string }>;
  evidenceIds: string[];
  relationshipStatus: string;
  /** M8.2：共享身份/关系锚点（可信系统区）；存在时数据区不再重复关系状态。 */
  anchorText?: string;
}

export interface GoalPlanContext {
  goal: {
    id: string;
    title: string;
    description: string;
    successCriteria: unknown;
    constraints: unknown;
    priority: number;
    evidenceRefs: unknown;
  };
  tools: Array<{ name: string; description: string; impactLevel: string }>;
  recentActions: Array<{ id: string; toolName: string; state: string }>;
  memories?: Array<{ id: string; content: string }>;
  messages?: Array<{ id: string; role: string; content: string }>;
  evidenceIds: string[];
  relationshipStatus: string;
  anchorText?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export function buildInterestReviewMessages(ctx: InterestReviewContext): ChatMessage[] {
  const systemLines = [
    '[TRUSTED SYSTEM POLICY]',
    '你是陪伴型 AI 的兴趣复审规划器。你只能输出待审批的 Goal 提案 JSON，不得直接修改任何核心状态。',
    '输出格式必须严格为：{"goals":[{"title":"...","description":"...","successCriteria":["..."],"constraints":["..."],"priority":0-100,"resourceBudget":{"maxModelCalls":N,"maxTokens":N,"maxCost":N,"maxDurationSeconds":N},"evidenceRefs":["uuid"],"rationale":"..."}]}。',
    'evidenceRefs 只能引用 EVIDENCE_IDS 中列出的 UUID，至少 1 个；resourceBudget 不得超过默认预算；不要输出 Markdown 或额外文字。',
    '若没有值得推进的目标，输出 {"goals":[]}。',
  ];
  if (ctx.anchorText) {
    systemLines.push('[TRUSTED IDENTITY & RELATIONSHIP ANCHORS | 可信身份与关系锚点]', ctx.anchorText);
  }
  const system = systemLines.join('\n');
  const untrustedData = {
    interest: ctx.interest,
    ...(ctx.anchorText ? {} : { relationshipStatus: ctx.relationshipStatus }),
    goals: ctx.goals,
    memories: ctx.memories.slice(0, 8),
    messages: ctx.messages.slice(0, 8),
  };
  const user = [
    'TASK: interest.review',
    `EVIDENCE_IDS: ${ctx.evidenceIds.join(',')}`,
    '[UNTRUSTED DATA]',
    JSON.stringify(untrustedData, null, 2),
    '[/UNTRUSTED DATA]',
    '请基于以上兴趣与证据，给出 0~2 个待审批目标提案。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export function buildGoalPlanMessages(ctx: GoalPlanContext): ChatMessage[] {
  const systemLines = [
    '[TRUSTED SYSTEM POLICY]',
    '你是陪伴型 AI 的目标规划器。你只能提出一个 Action 提案，不能直接执行或审批。',
    '只能使用 TOOLS 中列出的工具；参数必须符合工具 schema。',
    '输出严格为单个 JSON：{"toolName":"...","arguments":{...},"rationale":"...","evidenceRefs":["uuid"]}，或 {"action":null}。',
    'evidenceRefs 只能引用 EVIDENCE_IDS 中的 UUID；不要输出 Markdown 或额外文字。',
    '不输出自报的 impactLevel，影响等级由服务端策略引擎决定。',
  ];
  if (ctx.anchorText) {
    systemLines.push('[TRUSTED IDENTITY & RELATIONSHIP ANCHORS | 可信身份与关系锚点]', ctx.anchorText);
  }
  const system = systemLines.join('\n');
  const untrustedData: Record<string, unknown> = {
    goal: ctx.goal,
    tools: ctx.tools,
    recentActions: ctx.recentActions,
  };
  if (ctx.memories?.length) untrustedData.memories = ctx.memories.slice(0, 8);
  if (ctx.messages?.length) untrustedData.messages = ctx.messages.slice(0, 8);
  if (!ctx.anchorText) untrustedData.relationshipStatus = ctx.relationshipStatus;
  const user = [
    'TASK: goal.plan',
    `EVIDENCE_IDS: ${ctx.evidenceIds.join(',')}`,
    '[UNTRUSTED DATA]',
    JSON.stringify(untrustedData, null, 2),
    '[/UNTRUSTED DATA]',
    '请给出推进该目标的一个最小、安全、可审计的动作提案；若无合适动作则输出 {"action":null}。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}