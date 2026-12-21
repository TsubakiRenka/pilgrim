/**
 * M15.2 B3/B4：本地规则驱动的上下文按需分区与增量提取判定。
 * 不调用模型；仅根据本轮文本、任务类型和配置给出确定性决策。
 */
export type ContextTaskClass =
  | 'greeting'
  | 'relationship'
  | 'memory_recall'
  | 'professional'
  | 'planning'
  | 'daily';

const PUNCT = /[\s，。！？!?、；;：:~～…\.,'"“”‘’（）()\-_/\\]+/g;
const GREETING_PART =
  /^(?:你好|您好|嗨|哈喽|hello|hi|hey|早上好|早安|上午好|中午好|下午好|晚上好|晚安|好梦|在吗|在不在|嗯+|哦+|喔+|好的?|行|收到|谢谢|多谢|感谢|辛苦(?:了)?|拜拜|再见|回见|明天见|我回来了|回来了|睡吧|早点睡|吃饭了吗)$/i;

/** 纯问候/重复应答：不含事实、纠正、回忆请求或明确指令，可跳过付费记忆提取。 */
export function isPureGreeting(text: string | null | undefined): boolean {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 24) return false;
  const parts = raw.replace(PUNCT, ' ').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((p) => GREETING_PART.test(p));
}

/** 纠正、撤回、明确记忆请求或约定变化：必须优先提取，不得被批处理跳过。 */
export function hasPriorityMemorySignal(text: string | null | undefined): boolean {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  return /(记住|记一下|别忘了|不要忘|别再叫|不要再叫|别这么叫|以后(?:都|就)?叫|纠正|说错|不是这样|撤回|收回|忘掉|删掉|删除|约定|说好了|从现在起|从现在开始|我改主意)/.test(raw);
}

/** 明确用户事实/偏好陈述：值得立即进入提取，不等闲聊批处理阈值。 */
export function hasExplicitUserFact(text: string | null | undefined): boolean {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  return /(我喜欢|我不喜欢|我爱|我偏爱|我偏好|我习惯|我讨厌|我是|我叫|我的名字|我住|我在.{1,20}(?:工作|生活|上学)|我养了?|我有一(?:个|只|台|套|份)|我今年|我生日|我家人|我朋友|我同事|我最喜欢|先说.{0,12}再)/.test(raw);
}

/** 指代/纠正/约定/隐私意图：即使很短也必须保留近期前文，不得当成纯问候。 */
export function needsConversationCarryover(text: string | null | undefined): boolean {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  if (hasPriorityMemorySignal(raw)) return true;
  return /(她后来|他后来|然后呢|后来呢|不要这样|别再|删掉|忘掉|那件事|上面那个|刚才|前面说|隐私|只是我们之间)/.test(raw);
}

export function classifyContextTask(input: {
  text: string | null | undefined;
  taskType?: string | null;
}): { taskClass: ContextTaskClass; reason: string; greeting: boolean; preserveCarryover: boolean } {
  const text = String(input.text ?? '').trim();
  const preserveCarryover = needsConversationCarryover(text);
  const taskType = String(input.taskType ?? 'conversation');
  if (['research', 'planning', 'reflection'].includes(taskType)) {
    return { taskClass: 'planning', reason: `task:${taskType}`, greeting: false, preserveCarryover: true };
  }
  if (isPureGreeting(text) && !preserveCarryover) {
    return { taskClass: 'greeting', reason: 'pure_greeting_local_rule', greeting: true, preserveCarryover: false };
  }
  if (preserveCarryover) {
    return { taskClass: 'memory_recall', reason: 'correction_or_reference_carryover', greeting: false, preserveCarryover: true };
  }
  if (/(还记得|上次说|之前说|那次|蓝调|回忆|记得.*吗|是什么时候)/.test(text)) {
    return { taskClass: 'memory_recall', reason: 'recall_keyword', greeting: false, preserveCarryover: true };
  }
  if (/(想你|难过|害怕|孤独|焦虑|委屈|开心|生气|谢谢.*陪|抱抱|关系|边界|约定)/.test(text)) {
    return { taskClass: 'relationship', reason: 'relationship_keyword', greeting: false, preserveCarryover: true };
  }
  if (/(原理|为什么|怎么写|代码|研究|分析|对比|方案|证据|反例|论文|专业)/.test(text)) {
    return { taskClass: 'professional', reason: 'professional_keyword', greeting: false, preserveCarryover: true };
  }
  return { taskClass: 'daily', reason: 'default_daily', greeting: false, preserveCarryover: true };
}

export interface ContextPartitionBudget {
  inputTokensTarget: [number, number];
  weights: {
    identity: number;
    relationship: number;
    preferences: number;
    worldState: number;
    goals: number;
    interests: number;
    knowledge: number;
    memories: number;
    recentMessages: number;
  };
  allowMemory: boolean;
  allowKnowledge: boolean;
  allowWorldState: boolean;
  allowGoals: boolean;
  allowInterests: boolean;
}

const TARGET_RANGES: Record<ContextTaskClass, [number, number]> = {
  greeting: [500, 1000],
  daily: [1000, 2000],
  relationship: [2000, 4000],
  memory_recall: [3000, 5000],
  professional: [3000, 6000],
  planning: [5000, 12000],
};

/**
 * 返回各分区权重与是否加载可选来源；调用方按与服务总预算相乘得到各分区上限。
 * 问候不加载知识、世界状态、目标、兴趣；记忆/知识零注入由上层硬门禁保证。
 */
export function planContextPartition(input: {
  text: string | null | undefined;
  taskType?: string | null;
  totalBudget?: number;
}): { taskClass: ContextTaskClass; reason: string; budget: ContextPartitionBudget } {
  const classified = classifyContextTask({ text: input.text, taskType: input.taskType });
  const taskClass = classified.taskClass;
  const common = {
    identity: 0.1,
    relationship: 0.05,
    preferences: 0.05,
    worldState: 0.07,
    goals: 0.08,
    interests: 0.05,
    knowledge: 0.12,
    memories: 0.16,
    recentMessages: 0.13,
  };
  if (taskClass === 'greeting') {
    return {
      taskClass,
      reason: classified.reason,
      budget: {
        inputTokensTarget: TARGET_RANGES.greeting,
        weights: { ...common, identity: 0.16, preferences: 0, worldState: 0, goals: 0, interests: 0, knowledge: 0, memories: 0, recentMessages: 0.24 },
        allowMemory: false,
        allowKnowledge: false,
        allowWorldState: false,
        allowGoals: false,
        allowInterests: false,
      },
    };
  }
  if (taskClass === 'memory_recall') {
    return {
      taskClass,
      reason: classified.reason,
      budget: {
        inputTokensTarget: TARGET_RANGES.memory_recall,
        weights: { ...common, memories: 0.24, recentMessages: 0.18, knowledge: 0.08 },
        allowMemory: true,
        allowKnowledge: true,
        allowWorldState: true,
        allowGoals: true,
        allowInterests: true,
      },
    };
  }
  if (taskClass === 'professional' || taskClass === 'planning') {
    return {
      taskClass,
      reason: classified.reason,
      budget: {
        inputTokensTarget: TARGET_RANGES[taskClass],
        weights: { ...common, knowledge: taskClass === 'planning' ? 0.24 : 0.2, recentMessages: 0.15 },
        allowMemory: true,
        allowKnowledge: true,
        allowWorldState: true,
        allowGoals: true,
        allowInterests: true,
      },
    };
  }
  if (taskClass === 'relationship') {
    return {
      taskClass,
      reason: classified.reason,
      budget: {
        inputTokensTarget: TARGET_RANGES.relationship,
        weights: { ...common, memories: 0.2, recentMessages: 0.18, knowledge: 0.04 },
        allowMemory: true,
        allowKnowledge: true,
        allowWorldState: true,
        allowGoals: true,
        allowInterests: true,
      },
    };
  }
  return {
    taskClass,
    reason: classified.reason,
    budget: {
      inputTokensTarget: TARGET_RANGES.daily,
      weights: { ...common, memories: 0.18, knowledge: 0.06 },
      allowMemory: true,
      allowKnowledge: true,
      allowWorldState: true,
      allowGoals: true,
      allowInterests: true,
    },
  };
}

export interface ExtractionDecisionInput {
  userTexts: string[];
  batchCountThreshold?: number;
  batchWaitMs?: number;
  now?: Date;
  oldestPendingAt?: Date | null;
}

export interface ExtractionDecision {
  shouldExtract: boolean;
  reason: string;
  priority: boolean;
  greetingOnly: boolean;
  batchReady: boolean;
}

/**
 * 增量提取本地门禁：
 * - 明确记忆请求/纠正/撤回/约定变化立即处理；
 * - 纯问候且无新增事实的应答本地跳过（保留回执，不删除任务）；
 * - 普通闲聊达到条数或等待时间阈值后合批，否则等待下一条增量。
 */
export function decideMemoryExtraction(input: ExtractionDecisionInput): ExtractionDecision {
  const texts = input.userTexts.map((t) => String(t ?? '').trim()).filter(Boolean);
  const batchCountThreshold = Math.max(1, input.batchCountThreshold ?? 6);
  const batchWaitMs = Math.max(0, input.batchWaitMs ?? 30 * 60 * 1000);
  const priority = texts.some(
    (t) => hasPriorityMemorySignal(t) || needsConversationCarryover(t) || hasExplicitUserFact(t) || t.includes('？') || t.includes('?'),
  );
  if (priority) {
    return { shouldExtract: true, reason: 'priority_memory_or_correction', priority: true, greetingOnly: false, batchReady: true };
  }
  const nonGreeting = texts.filter((t) => !isPureGreeting(t));
  if (nonGreeting.length === 0) {
    return { shouldExtract: false, reason: 'pure_greeting_no_new_fact', priority: false, greetingOnly: true, batchReady: false };
  }
  const batchReady =
    nonGreeting.length >= batchCountThreshold ||
    Boolean(input.oldestPendingAt && input.now && input.now.getTime() - input.oldestPendingAt.getTime() >= batchWaitMs);
  if (!batchReady) {
    return {
      shouldExtract: false,
      reason: 'batch_below_threshold_waiting',
      priority: false,
      greetingOnly: false,
      batchReady: false,
    };
  }
  return { shouldExtract: true, reason: 'batch_threshold_or_timeout', priority: false, greetingOnly: false, batchReady: true };
}