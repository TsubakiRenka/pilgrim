import { newId } from '../lib/ids.js';
import { query } from '../db/pool.js';

export type CognitiveTier = 'L0' | 'L1' | 'L2' | 'L3';
export type TaskPurpose =
  | 'companionship'
  | 'professional_task'
  | 'structured_perception'
  | 'reflection'
  | 'planning'
  | 'research'
  | 'routine';

export interface CognitiveDecision {
  traceId: string;
  taskId: string;
  tier: CognitiveTier;
  purpose: TaskPurpose;
  reasonCode: string;
  /** 认知等级不等于后台执行、模型数量、故障回退或路由类型；外部副作用必须另行授权。 */
  externalSideEffectAllowed: boolean;
  modelConsultation: 'forbidden' | 'optional' | 'required';
  rulesVersion: 'm15.5-v1';
}

const L3_PATTERN = /(深度研究|系统性梳理|长期规划|人生规划|认真想想|反复权衡|多角度|反思一下|复盘|未来几个月|长期目标)/;
const L1_PATTERN = /(只要.{0,12}(?:文字|字幕|转写)|转写即可|翻译成|格式转换|列个清单|计算一下|查一下|写一段代码|改个错|调试|摘要|总结一下|提取要点)/;
const L0_PATTERN = /^(?:现在|当前)?(?:状态|进度)(?:怎么样|如何|呢)?[？?]?$|^(?:查看|查一下)(?:当前)?(?:状态|进度)$/;

/** 确定性任务分级：仅依据入口与文本特征，不调用模型，不把“消息短”当作降级理由。 */
export function classifyCognitiveTask(input: {
  taskType?: string | null;
  source?: string | null;
  text?: string | null;
  hasTranscription?: boolean;
}): CognitiveDecision {
  const taskType = String(input.taskType ?? 'conversation');
  const text = String(input.text ?? '').trim();
  const base = { traceId: newId(), taskId: newId(), externalSideEffectAllowed: false, rulesVersion: 'm15.5-v1' as const };
  // 所有日常陪伴、闲聊、情绪/关系/记忆请求默认由 L2 主体模型承担，不能因消息短而交给轻量模型代替人格表达。
  if (['reflection', 'goal_plan', 'goal_review', 'planning', 'research'].includes(taskType)) {
    if (['reflection', 'planning'].includes(taskType)) {
      return { ...base, tier: 'L3', purpose: 'reflection', reasonCode: `task:${taskType}`, modelConsultation: 'required' };
    }
    if (taskType === 'research') {
      return { ...base, tier: 'L3', purpose: 'research', reasonCode: 'task:research', modelConsultation: 'required' };
    }
  }
  if (taskType === 'memory_extract' || taskType === 'structured_extract' || taskType === 'interest_review') {
    return { ...base, tier: 'L1', purpose: 'professional_task', reasonCode: `task:${taskType}`, modelConsultation: 'optional' };
  }
  if (taskType === 'transcription' || taskType === 'structured_perception') {
    return { ...base, tier: 'L1', purpose: 'structured_perception', reasonCode: `task:${taskType}`, modelConsultation: 'optional' };
  }
  if (taskType === 'routine_status' || L0_PATTERN.test(text)) {
    return { ...base, tier: 'L0', purpose: 'routine', reasonCode: 'local_routine_rule', modelConsultation: 'forbidden' };
  }
  // 只要媒体转写文字：转写已经产生时无需再调用主体模型。
  if (input.hasTranscription && /(只要|只需要|直接给|发我).{0,14}(?:文字|转写|字幕)/.test(text) && !/(怎么看|怎么想|建议|感受|陪我说)/.test(text)) {
    return { ...base, tier: 'L0', purpose: 'structured_perception', reasonCode: 'transcription_only_ready', modelConsultation: 'forbidden' };
  }
  if (L3_PATTERN.test(text)) {
    return { ...base, tier: 'L3', purpose: taskType === 'research' ? 'research' : 'planning', reasonCode: 'explicit_deep_analysis', modelConsultation: 'required' };
  }
  if (L1_PATTERN.test(text)) {
    return { ...base, tier: 'L1', purpose: 'professional_task', reasonCode: 'explicit_professional_task', modelConsultation: 'optional' };
  }
  return { ...base, tier: 'L2', purpose: 'companionship', reasonCode: 'default_companion_subject', modelConsultation: 'required' };
}

/** 仅明确要求且通过行动策略评估的提案才可进入副作用流程；提到“发动态”绝不自动等于发帖授权。 */
export function expressionIntentForTurn(input: { text?: string | null; hasActionProposal?: boolean }): {
  intent: 'reply' | 'backchannel' | 'silent_hint' | 'action_request';
  proactiveExpression: 'none' | 'optional_share';
  autoPublishAllowed: false;
} {
  const text = String(input.text ?? '').trim();
  if (input.hasActionProposal) {
    return { intent: 'action_request', proactiveExpression: 'none', autoPublishAllowed: false };
  }
  if (/^(?:嗯+|哦+|好的?|行|知道了|收到)[。！!~～]*$/.test(text)) {
    return { intent: 'backchannel', proactiveExpression: 'none', autoPublishAllowed: false };
  }
  if (/(不用回|别回复|先去忙|回头再说|安静一会)/.test(text)) {
    return { intent: 'silent_hint', proactiveExpression: 'none', autoPublishAllowed: false };
  }
  if (/(刚看到|想到.*(?:分享|告诉)|回头想跟你说|有空.*聊聊这个)/.test(text)) {
    return { intent: 'reply', proactiveExpression: 'optional_share', autoPublishAllowed: false };
  }
  return { intent: 'reply', proactiveExpression: 'none', autoPublishAllowed: false };
}

/** 生成可直接写入 context_packages.meta / usage_records 的决策摘要（不包含敏感正文）。 */
export function decisionMeta(decision: CognitiveDecision, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cognitive: {
      tier: decision.tier,
      taskPurpose: decision.purpose,
      reasonCode: decision.reasonCode,
      traceId: decision.traceId,
      taskId: decision.taskId,
      externalSideEffectAllowed: decision.externalSideEffectAllowed,
      rulesVersion: decision.rulesVersion,
    },
    ...extra,
  };
}

/** 将本轮认知决策摘要写入 context_packages 的结构化列，不保存原始正文。 */
export async function attachDecisionToContextPackage(
  tenantId: string,
  contextPackageId: string | null | undefined,
  decision: CognitiveDecision,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!contextPackageId) return;
  await query(
    `UPDATE context_packages SET meta = meta || $3::jsonb, cognitive_tier=$4, trace_id=$5 WHERE id=$1 AND tenant_id=$2`,
    [contextPackageId, tenantId, JSON.stringify(decisionMeta(decision, extra)), decision.tier, decision.traceId],
  ).catch(() => undefined);
}
