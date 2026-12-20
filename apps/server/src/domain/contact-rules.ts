/**
 * M14 纯规则：类别级 topicKey 映射、whyNow/source 模板、proactiveContext 构造与旧 meta 派生、
 * 联系控制优先级匹配。无 IO、无模型、无随机。
 */
import {
  contactTopicKeys,
  contactTopicLabels,
  proactiveContextSchema,
  proactiveShareKinds,
  proactiveSourceTypes,
  type ContactTopicKey,
  type ProactiveContextDTO,
  type ProactiveShareKind,
  type ProactiveSourceType,
} from '@pilgrim/contracts';
import { isUuid } from '../lib/ids.js';

export interface ContactTopicInput {
  triggerKind?: string | null;
  triggerType?: string | null;
  subjectType?: string | null;
  goalId?: string | null;
  interestId?: string | null;
  observationId?: string | null;
  researchQuestionId?: string | null;
  shareKind?: string | null;
  reason?: string | null;
  reasonCode?: string | null;
}

export interface ContactTopicDecision {
  topicKey: ContactTopicKey;
  source: { type: ProactiveSourceType; id: string | null; label: string };
  shareKind?: ProactiveShareKind;
}

export function isContactTopicKey(value: unknown): value is ContactTopicKey {
  return typeof value === 'string' && (contactTopicKeys as readonly string[]).includes(value);
}

export function contactTopicLabel(topicKey: ContactTopicKey): string {
  return contactTopicLabels[topicKey];
}

export function asResearchShareKind(value: unknown): ProactiveShareKind | undefined {
  return typeof value === 'string' && (proactiveShareKinds as readonly string[]).includes(value)
    ? (value as ProactiveShareKind)
    : undefined;
}

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && isUuid(value) ? value : null;
}

/**
 * topicKey 优先级（固定，不允许从用户正文/关键词抽取）：
 * 1) 明确 research_share（研究完成事件/trigger_ref 含 researchQuestionId/shareKind）；
 * 2) goal（goal_id/subject_type=goal/triggerType 含 goal）；
 * 3) interest（interest_id/subject_type=interest/triggerType 含 interest）；
 * 4) relationship（relationship/checkin 触发或 reason）；
 * 5) world_state（observation/world_state 触发或 reason）；
 * 6) 兜底 proactive_contact。
 */
export function deriveContactTopicDecision(input: ContactTopicInput): ContactTopicDecision {
  const triggerType = String(input.triggerType ?? '').toLowerCase();
  const triggerKind = String(input.triggerKind ?? '').toLowerCase();
  const reason = `${String(input.reason ?? '')} ${String(input.reasonCode ?? '')}`.toLowerCase();
  const subjectType = String(input.subjectType ?? '').toLowerCase();
  const explicitShareKind = asResearchShareKind(input.shareKind);
  const researchQuestionId = uuidOrNull(input.researchQuestionId);

  const isResearch =
    explicitShareKind !== undefined ||
    researchQuestionId !== null ||
    triggerType.includes('research_question') ||
    triggerType.includes('research_share') ||
    reason.includes('research_answer') ||
    reason.includes('research_conflict') ||
    reason.includes('research_share');
  if (isResearch) {
    return {
      topicKey: 'research_share',
      source: { type: 'research_question', id: researchQuestionId, label: contactTopicLabels.research_share },
      ...(explicitShareKind ? { shareKind: explicitShareKind } : {}),
    };
  }

  const goalId = uuidOrNull(input.goalId);
  if (goalId || subjectType === 'goal' || triggerType.includes('goal') || reason.includes('goal')) {
    return {
      topicKey: 'goal_follow_up',
      source: { type: 'goal', id: goalId, label: contactTopicLabels.goal_follow_up },
    };
  }

  const interestId = uuidOrNull(input.interestId);
  if (
    interestId ||
    subjectType === 'interest' ||
    triggerType.includes('interest') ||
    reason.includes('interest')
  ) {
    return {
      topicKey: 'interest_exploration',
      source: { type: 'interest', id: interestId, label: contactTopicLabels.interest_exploration },
    };
  }

  if (
    subjectType === 'relationship' ||
    triggerType.includes('relationship') ||
    reason.includes('relationship') ||
    reason.includes('repair')
  ) {
    return {
      topicKey: 'relationship_checkin',
      source: { type: 'state_change', id: null, label: contactTopicLabels.relationship_checkin },
    };
  }

  const observationId = uuidOrNull(input.observationId);
  if (
    observationId ||
    subjectType === 'observation' ||
    triggerType.includes('observation') ||
    triggerType.includes('world_state') ||
    reason.includes('world') ||
    reason.includes('observation') ||
    // schedule 且由环境/注意力触发时归外界变化；单纯 schedule 仍走兜底主动关心。
    (triggerKind === 'attention' && subjectType === 'none')
  ) {
    return {
      topicKey: 'world_state_update',
      source: observationId
        ? { type: 'observation', id: observationId, label: contactTopicLabels.world_state_update }
        : { type: 'state_change', id: null, label: contactTopicLabels.world_state_update },
    };
  }

  return {
    topicKey: 'proactive_contact',
    source: { type: 'behavior', id: null, label: contactTopicLabels.proactive_contact },
  };
}

export function deriveContactTopicKey(input: ContactTopicInput): ContactTopicKey {
  return deriveContactTopicDecision(input).topicKey;
}

/** 服务端 whyNow 模板：只使用固定安全文案，不拼用户正文/问题原文。 */
export function whyNowFor(topicKey: ContactTopicKey, shareKind?: ProactiveShareKind): string {
  switch (topicKey) {
    case 'research_share':
      if (shareKind === 'research_conflict') return '关于你之前的研究问题出现了不一致的证据';
      if (shareKind === 'research_answer') return '你之前提出的研究问题刚刚有了结果';
      return '你之前提出的研究问题有了新进展';
    case 'goal_follow_up':
      return '到了与你目标相关的跟进时间';
    case 'interest_exploration':
      return '你在关注的兴趣有了合适的进展可以聊聊';
    case 'relationship_checkin':
      return '想关心一下你最近的状态，确认我们的相处节奏是否合适';
    case 'world_state_update':
      return '有一项与你相关的外界变化值得告诉你';
    case 'proactive_contact':
    default:
      return '有一项与你相关的关注事项到了适合表达的时间';
  }
}

export function buildProactiveContext(input: ContactTopicInput & { topicKey?: ContactTopicKey | null }): ProactiveContextDTO {
  const explicit = isContactTopicKey(input.topicKey) ? input.topicKey : null;
  const decision = deriveContactTopicDecision(input);
  const topicKey = explicit ?? decision.topicKey;
  const shareKind = topicKey === 'research_share' ? decision.shareKind ?? asResearchShareKind(input.shareKind) : undefined;
  const source =
    explicit && explicit !== decision.topicKey
      ? fallbackSourceFor(explicit, input)
      : decision.source;
  return {
    version: 1,
    whyNow: whyNowFor(topicKey, shareKind),
    source,
    topicKey,
    topicLabel: contactTopicLabels[topicKey],
    ...(shareKind ? { shareKind } : {}),
  };
}

function fallbackSourceFor(
  topicKey: ContactTopicKey,
  input: ContactTopicInput,
): { type: ProactiveSourceType; id: string | null; label: string } {
  switch (topicKey) {
    case 'research_share':
      return { type: 'research_question', id: uuidOrNull(input.researchQuestionId), label: contactTopicLabels[topicKey] };
    case 'goal_follow_up':
      return { type: 'goal', id: uuidOrNull(input.goalId), label: contactTopicLabels[topicKey] };
    case 'interest_exploration':
      return { type: 'interest', id: uuidOrNull(input.interestId), label: contactTopicLabels[topicKey] };
    case 'relationship_checkin':
      return { type: 'state_change', id: null, label: contactTopicLabels[topicKey] };
    case 'world_state_update':
      return uuidOrNull(input.observationId)
        ? { type: 'observation', id: uuidOrNull(input.observationId), label: contactTopicLabels[topicKey] }
        : { type: 'state_change', id: null, label: contactTopicLabels[topicKey] };
    case 'proactive_contact':
    default:
      return { type: 'behavior', id: null, label: contactTopicLabels.proactive_contact };
  }
}

/**
 * 旧主动消息 meta 派生（不写回历史消息、不信任客户端）：
 * - 如果服务端写入的 meta.proactiveContext 合法则复用；
 * - 否则仅从 meta 的 goalId/interestId/reason/shareKind 能确认的信息派生；
 * - 无法确定时 topicKey=proactive_contact，不伪造具体研究/目标来源。
 */
export function deriveProactiveContextFromMeta(meta: unknown): ProactiveContextDTO | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const m = meta as Record<string, unknown>;
  if (m.proactive !== true) return null;
  if (m.proactiveContext && typeof m.proactiveContext === 'object') {
    const parsed = proactiveContextSchema.safeParse(m.proactiveContext);
    if (parsed.success) return parsed.data;
  }
  const reason = typeof m.reason === 'string' ? m.reason : '';
  const shareKind = asResearchShareKind(m.shareKind);
  const researchQuestionId = typeof m.researchQuestionId === 'string' ? m.researchQuestionId : null;
  const goalId = typeof m.goalId === 'string' ? m.goalId : null;
  const interestId = typeof m.interestId === 'string' ? m.interestId : null;
  const topic = deriveContactTopicDecision({
    triggerType: reason,
    reason,
    shareKind,
    researchQuestionId,
    goalId,
    interestId,
  });
  // 不明原因/兜底不得伪造来源；能确认的 id 才保留。
  if (topic.topicKey === 'proactive_contact') {
    return {
      version: 1,
      whyNow: whyNowFor('proactive_contact'),
      source: { type: 'behavior', id: null, label: contactTopicLabels.proactive_contact },
      topicKey: 'proactive_contact',
      topicLabel: contactTopicLabels.proactive_contact,
    };
  }
  const confirmedId =
    topic.topicKey === 'research_share'
      ? uuidOrNull(researchQuestionId)
      : topic.topicKey === 'goal_follow_up'
        ? uuidOrNull(goalId)
        : topic.topicKey === 'interest_exploration'
          ? uuidOrNull(interestId)
          : null;
  return {
    version: 1,
    whyNow: whyNowFor(topic.topicKey, topic.topicKey === 'research_share' ? shareKind : undefined),
    source: { ...topic.source, id: confirmedId },
    topicKey: topic.topicKey,
    topicLabel: contactTopicLabels[topic.topicKey],
    ...(topic.topicKey === 'research_share' && shareKind ? { shareKind } : {}),
  };
}

/** 主动消息 meta 唯一允许来源；确保 source.type 在契约枚举内。 */
export function isProactiveSourceType(value: unknown): value is ProactiveSourceType {
  return typeof value === 'string' && (proactiveSourceTypes as readonly string[]).includes(value);
}

export interface ContactControlBlockState {
  pauseAll: boolean;
  reducedTopics: readonly string[];
}

/** 控制优先级：pause_all 永远优先于 reduce_topic。 */
export function contactControlBlockReason(
  state: ContactControlBlockState,
  topicKey: ContactTopicKey | string | null | undefined,
): 'CONTACT_PAUSED' | 'TOPIC_REDUCED' | null {
  if (state.pauseAll) return 'CONTACT_PAUSED';
  if (topicKey && state.reducedTopics.includes(topicKey)) return 'TOPIC_REDUCED';
  return null;
}

export function isPauseAllControl(control: { kind: string; state: string }): boolean {
  return control.state === 'active' && control.kind === 'pause_all';
}