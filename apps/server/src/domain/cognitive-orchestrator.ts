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
const SUBJECTIVE_PATTERN = /(你(?:怎么看|怎么想|觉得|同意|喜欢|感受|判断|意见|会怎么|希望)|你的(?:看法|感受|判断|意见|想法)|陪我|安慰|想你了|抱抱|喜欢我)/;
const L0_PATTERN = /^(?:现在|当前)?(?:状态|进度)(?:怎么样|如何|呢)?[？?]?$|^(?:查看|查一下)(?:当前)?(?:状态|进度)$/;
// F009：否定/引述/转述他人要求/倾诉语气保护——避免把"别给我总结一下""今天老板让我写一段代码好累"误分到 L1/L3。
const NEGATED_TASK_RE = /(?:不要|别|不用|不必|不想|没想|不是要|无须|无需|停止).{0,10}(?:深度研究|系统性梳理|长期规划|人生规划|反思一下|复盘|翻译成|格式转换|列个清单|计算一下|查一下|写一段代码|改个错|调试|摘要|总结一下|提取要点)/;
const REPORTED_NARRATION_RE = /(?:刚才|刚刚|今天|昨天|之前|老板|同事|老师|朋友|他|她).{0,12}(?:让我|叫我|要我|跟我说|说要).{0,14}(?:写一段代码|调试|总结一下|翻译成|长期规划|复盘|格式转换|摘要)/;

function stripQuotedSegments(text: string): string {
  return text
    .replace(/[“「『"][^”」』"]{1,120}[”」』"]/g, '')
    .replace(/‘[^’]{1,120}’/g, '');
}

function hasEffectivePattern(text: string, pattern: RegExp): boolean {
  if (!pattern.test(text)) return false;
  if (NEGATED_TASK_RE.test(text)) return false;
  if (REPORTED_NARRATION_RE.test(text)) return false;
  const unquoted = stripQuotedSegments(text).trim();
  if (!unquoted || !pattern.test(unquoted)) return false;
  return true;
}

/** F008：依据具体专业子任务意图分配合适的 L1 路由任务类型与标签，不把翻译/代码/计算全部糊成 summarization。 */
function resolveL1StepSpec(text: string): { taskType: CognitiveStepTaskType; label: string } {
  if (/(写一段代码|改个错|调试)/.test(text)) {
    return { taskType: 'conversation', label: 'L1 专业认知（代码/调试子任务）' };
  }
  if (/(翻译成|格式转换|计算一下|列个清单|查一下)/.test(text)) {
    return { taskType: 'conversation', label: 'L1 专业认知（翻译/格式化/计算子任务）' };
  }
  return { taskType: 'summarization', label: 'L1 专业认知（摘要/要点提取）' };
}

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
  if (hasEffectivePattern(text, L3_PATTERN)) {
    return { ...base, tier: 'L3', purpose: taskType === 'research' ? 'research' : 'planning', reasonCode: 'explicit_deep_analysis', modelConsultation: 'required' };
  }
  // 专业子任务 + 主观/关系表达：由 L2 主体承担最终表达，L2 按需调用 L1 专业能力后整合，不把整轮交给 L1 人格替代。
  if (hasEffectivePattern(text, L1_PATTERN) && SUBJECTIVE_PATTERN.test(text)) {
    return { ...base, tier: 'L2', purpose: 'companionship', reasonCode: 'companion_with_professional_subtask', modelConsultation: 'required' };
  }
  if (hasEffectivePattern(text, L1_PATTERN)) {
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


/* ============================================================================
 * M15.5 收尾：混合认知实际执行计划与追踪
 * - 规则层先分级；L2 主体默认负责日常陪伴/人格表达/主观判断。
 * - L3 复杂推理结果必须返回 L2 主体整合，不直接以独立人格对外输出。
 * - L1 简单专业任务可独立完成；L2 可在需要时调用 L1 专业能力。
 * - 模型调用次数、深度与时长受租户策略约束，单模型配置由路由层自然回退默认连接。
 * ========================================================================== */

export interface CognitiveExecutionPolicy {
  allowL3: boolean;
  allowL1Consultation: boolean;
  maxModelCallsPerTurn: number;
  maxDurationMs: number;
  maxOutputTokens: number;
  l1ContextBudget: number;
  maxCognitiveDepth: number;
}

export type CognitiveStepTaskType = 'conversation' | 'summarization' | 'planning' | 'research_answer';
export interface PlannedCognitiveStep {
  tier: CognitiveTier;
  role: 'standalone' | 'consult' | 'integrate' | 'primary';
  taskType: CognitiveStepTaskType;
  purpose: TaskPurpose;
  label: string;
}

export interface CognitiveExecutionPlan {
  decision: CognitiveDecision;
  mode: 'l0_local' | 'l1_standalone' | 'l2_direct' | 'l2_with_l1' | 'l3_then_l2';
  steps: PlannedCognitiveStep[];
  degraded: boolean;
  degradedReason?: string;
  policy: CognitiveExecutionPolicy;
}

export function planCognitiveExecution(input: {
  decision: CognitiveDecision;
  policy: CognitiveExecutionPolicy;
  text?: string | null;
}): CognitiveExecutionPlan {
  const { decision, policy } = input;
  const text = String(input.text ?? '');
  if (decision.tier === 'L0') {
    return { decision, mode: 'l0_local', steps: [], degraded: false, policy };
  }
  if (decision.tier === 'L1') {
    const spec = resolveL1StepSpec(text);
    const step: PlannedCognitiveStep = {
      tier: 'L1',
      role: 'standalone',
      taskType: spec.taskType,
      purpose: 'professional_task',
      label: spec.label,
    };
    return { decision, mode: 'l1_standalone', steps: [step], degraded: false, policy };
  }
  // F012：严格落实 maxCognitiveDepth 协作者嵌套深度预算（默认 1 = 允许 1 层 L3->L2 或 L1->L2；0 = 禁止多步协作者调用，强制降级 l2_direct）。
  const depthLimit = Number.isFinite(policy.maxCognitiveDepth) ? Math.max(0, Math.floor(policy.maxCognitiveDepth)) : 1;
  if (decision.tier === 'L3') {
    if (!policy.allowL3 || policy.maxModelCallsPerTurn < 2 || depthLimit < 1) {
      const reason = !policy.allowL3 || policy.maxModelCallsPerTurn < 2 ? 'L3_DISABLED_BY_POLICY' : 'MAX_COGNITIVE_DEPTH';
      const degradedDecision: CognitiveDecision = { ...decision, tier: 'L2', purpose: 'companionship', reasonCode: reason };
      return {
        decision: degradedDecision,
        mode: 'l2_direct',
        steps: [{ tier: 'L2', role: 'primary', taskType: 'conversation', purpose: 'companionship', label: 'L2 主体认知（L3 被策略/深度预算限制，降级由主体处理）' }],
        degraded: true,
        degradedReason: reason,
        policy,
      };
    }
    return {
      decision,
      mode: 'l3_then_l2',
      degraded: false,
      policy,
      steps: [
        {
          tier: 'L3',
          role: 'consult',
          taskType: decision.purpose === 'research' ? 'research_answer' : 'planning',
          purpose: decision.purpose === 'research' ? 'research' : 'planning',
          label: 'L3 深度认知分析/规划（内部）',
        },
        {
          tier: 'L2',
          role: 'integrate',
          taskType: 'conversation',
          purpose: 'companionship',
          label: 'L2 主体认知整合后对外表达',
        },
      ],
    };
  }
  // L2：识别需要调用 L1 的子任务；若调用预算或认知深度不足则记录降级并以 L2 独立完成。
  const needsL1 = hasEffectivePattern(text, L1_PATTERN) && policy.allowL1Consultation;
  if (needsL1) {
    if (policy.maxModelCallsPerTurn < 2 || depthLimit < 1) {
      const reason = depthLimit < 1 ? 'MAX_COGNITIVE_DEPTH' : 'MODEL_CALL_BUDGET';
      return {
        decision: { ...decision, reasonCode: depthLimit < 1 ? 'L1_CONSULT_SKIPPED_DEPTH_BUDGET' : 'L1_CONSULT_SKIPPED_MODEL_BUDGET' },
        mode: 'l2_direct',
        steps: [{ tier: 'L2', role: 'primary', taskType: 'conversation', purpose: 'companionship', label: 'L2 主体认知（调用/深度预算不足，未调用 L1）' }],
        degraded: true,
        degradedReason: reason,
        policy,
      };
    }
    const spec = resolveL1StepSpec(text);
    return {
      decision,
      mode: 'l2_with_l1',
      steps: [
        { tier: 'L1', role: 'consult', taskType: spec.taskType, purpose: 'professional_task', label: spec.label },
        { tier: 'L2', role: 'integrate', taskType: 'conversation', purpose: 'companionship', label: 'L2 主体认知整合并对外表达' },
      ],
      degraded: false,
      policy,
    };
  }
  return {
    decision,
    mode: 'l2_direct',
    steps: [{ tier: 'L2', role: 'primary', taskType: 'conversation', purpose: 'companionship', label: 'L2 主体认知' }],
    degraded: false,
    policy,
  };
}

export interface CognitiveTraceStep {
  index: number;
  tier: CognitiveTier;
  role: PlannedCognitiveStep['role'];
  taskType: string;
  purpose: string;
  status: 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  reasonCode?: string;
  provider?: string | null;
  connectionId?: string | null;
  model?: string | null;
  routeId?: string | null;
  fallbackUsed?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  costKnown?: boolean;
  durationMs?: number;
  /** 仅保存长度与哈希，不保存提示词或正文。 */
  outputChars?: number;
  outputHash?: string;
}

export async function createCognitiveTraceRecord(input: {
  tenantId: string;
  agentId: string;
  userId?: string | null;
  conversationId?: string | null;
  turnId?: string | null;
  triggerMessageId?: string | null;
  decision: CognitiveDecision;
  mode: string;
  status?: 'completed' | 'degraded' | 'cancelled' | 'failed' | 'budget_stopped';
}): Promise<string> {
  const id = newId();
  try {
    await query(
      `INSERT INTO cognitive_traces(id, tenant_id, agent_id, user_id, conversation_id, turn_id, trigger_message_id,
         trace_id, task_id, mode, decision, steps, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,'[]'::jsonb,$12)`,
      [
        id, input.tenantId, input.agentId, input.userId ?? null, input.conversationId ?? null, input.turnId ?? null,
        input.triggerMessageId ?? null, input.decision.traceId, input.decision.taskId, input.mode,
        JSON.stringify(decisionMeta(input.decision)), input.status ?? 'completed',
      ],
    );
  } catch {
    // 追踪写入失败不阻断对话主链。
  }
  return id;
}

export async function updateCognitiveTraceRecord(input: {
  tenantId: string;
  id: string;
  steps: CognitiveTraceStep[];
  finalTier?: string | null;
  status?: 'completed' | 'degraded' | 'cancelled' | 'failed' | 'budget_stopped';
  durationMs?: number;
  resultMessageId?: string | null;
}): Promise<void> {
  try {
    await query(
      `UPDATE cognitive_traces SET steps=$3::jsonb, final_tier=COALESCE($4, final_tier),
         status=COALESCE($5, status), duration_ms=COALESCE($6, duration_ms),
         result_message_id=COALESCE($7, result_message_id), updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [
        input.id, input.tenantId, JSON.stringify(input.steps), input.finalTier ?? null,
        input.status ?? null, input.durationMs ?? null, input.resultMessageId ?? null,
      ],
    );
  } catch {
    // 忽略追踪更新失败
  }
}
