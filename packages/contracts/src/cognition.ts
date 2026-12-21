import { z } from 'zod';
import { provenanceTypes } from './common.js';

export const memoryTypes = [
  'episodic',
  'semantic',
  'procedural',
  'preference',
  'relationship',
  'diary',
] as const;
export const memoryStatuses = [
  'candidate',
  'validated',
  'active',
  'superseded',
  'retracted',
  'conflicted',
  'tombstoned',
] as const;

export const goalOrigins = ['curiosity', 'identity', 'user_request', 'relationship', 'maintenance'] as const;
export const goalStates = [
  'proposed',
  'evaluating',
  'active',
  'paused',
  'blocked',
  'completed',
  'abandoned',
  'expired',
  'cancelled',
  'rejected',
] as const;

export const interestStates = ['discovered', 'exploring', 'established', 'dormant', 'archived'] as const;

export const relationshipStates = [
  'active',
  'repair_pending',
  'paused_by_user',
  'ended_by_user',
  'archived',
] as const;

export const proposalTargetTypes = [
  'identity',
  'interest',
  'relationship',
  'memory',
  'goal_strategy',
  'world_state',
] as const;
export const proposalOperations = ['add', 'modify', 'retract', 'supersede', 'recompute'] as const;
export const proposalStates = [
  'proposed',
  'validating',
  'approved',
  'rejected',
  'applied',
  'superseded',
  'rolled_back',
] as const;

const confidence = z.number().min(0).max(1);

export const createMemorySchema = z.object({
  content: z.string().trim().min(1).max(8000),
  memoryType: z.enum(memoryTypes).default('semantic'),
  confidence: confidence.default(0.8),
  importance: confidence.default(0.5),
});

export const memoryTransitionSchema = z.object({
  version: z.number().int().nonnegative(),
});

/** M6：Goal 资源预算（缺键时套用 budget_defaults）。 */
export const resourceBudgetSchema = z.object({
  maxModelCalls: z.number().int().min(0).optional(),
  maxTokens: z.number().int().min(0).optional(),
  maxCost: z.number().min(0).optional(),
  maxDurationSeconds: z.number().int().min(0).optional(),
});
export type ResourceBudget = z.infer<typeof resourceBudgetSchema>;

export const goalPlanningModes = ['record', 'now', 'scheduled'] as const;
export type GoalPlanningMode = (typeof goalPlanningModes)[number];

export const createGoalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional().default(''),
  priority: z.number().int().min(0).max(100).default(0),
  dueAt: z.string().datetime().optional(),
  // M15.2 A2：可选规划时机；旧客户端缺省保持原行为（有 dueAt 仍按截止时间触发）。
  planningMode: z.enum(goalPlanningModes).optional(),
  firstPlanAt: z.string().datetime().optional(),
  timezone: z.string().max(80).optional(),
  resourceBudget: resourceBudgetSchema.optional(),
});

export const updateGoalScheduleSchema = z.object({
  planningMode: z.enum(goalPlanningModes),
  firstPlanAt: z.string().datetime().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  expectedVersion: z.number().int().nonnegative(),
});

// ---------------- M6：主动行为与预算设置 ----------------

const hhmmSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间必须为 HH:MM（00:00–23:59）');
export function isValidIanaTimeZone(tz: string): boolean {
  if (!tz || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
const timezoneSchema = z.string().min(1).max(80).refine(isValidIanaTimeZone, '无效的 IANA 时区');

export const proactiveSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  quietHours: z
    .object({
      start: hhmmSchema,
      end: hhmmSchema,
      timezone: timezoneSchema,
    })
    .default({ start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' }),
  dailyLimit: z.number().int().min(0).max(100).default(3),
  minIntervalMinutes: z.number().int().min(0).max(10080).default(120),
});
export type ProactiveSettings = z.infer<typeof proactiveSettingsSchema>;

/** PUT 支持部分字段更新；服务层与当前值合并后校验。 */
export const updateProactiveSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  quietHours: z
    .object({
      start: hhmmSchema.optional(),
      end: hhmmSchema.optional(),
      timezone: timezoneSchema.optional(),
    })
    .optional(),
  dailyLimit: z.number().int().min(0).max(100).optional(),
  minIntervalMinutes: z.number().int().min(0).max(10080).optional(),
});
export type UpdateProactiveSettingsRequest = z.infer<typeof updateProactiveSettingsSchema>;

export const budgetDefaultsSchema = z.object({
  maxModelCalls: z.number().int().min(0).default(20),
  maxTokens: z.number().int().min(0).default(20000),
  maxCost: z.number().min(0).default(1.0),
  maxDurationSeconds: z.number().int().min(0).default(300),
});
export type BudgetDefaults = z.infer<typeof budgetDefaultsSchema>;

export const updateBudgetDefaultsSchema = z.object({
  maxModelCalls: z.number().int().min(0).optional(),
  maxTokens: z.number().int().min(0).optional(),
  maxCost: z.number().min(0).optional(),
  maxDurationSeconds: z.number().int().min(0).optional(),
});
export type UpdateBudgetDefaultsRequest = z.infer<typeof updateBudgetDefaultsSchema>;

export interface GoalUsageView {
  goalId: string;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  durationMs: number;
}

/** M6：兴趣复审生成的待审批目标提案（只落 proposed）。 */
export const goalProposalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).default(''),
  successCriteria: z.array(z.string().max(500)).max(20).default([]),
  constraints: z.array(z.string().max(500)).max(20).default([]),
  priority: z.number().int().min(0).max(100).default(0),
  resourceBudget: resourceBudgetSchema.optional(),
  evidenceRefs: z.array(z.string().uuid()).min(1).max(10),
  rationale: z.string().max(2000).default(''),
});
export type GoalProposal = z.infer<typeof goalProposalSchema>;

export const goalTransitionSchema = z.object({
  toState: z.enum(goalStates),
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().max(1000).optional(),
});

export const relationshipTransitionSchema = z.object({
  toState: z.enum(relationshipStates),
  expectedVersion: z.number().int().nonnegative(),
});

export const interestTransitionSchema = z.object({
  toState: z.enum(interestStates),
  expectedVersion: z.number().int().nonnegative(),
});

export const createReflectionSchema = z.object({
  targetType: z.enum(proposalTargetTypes),
  operation: z.enum(proposalOperations),
  proposedPatch: z.record(z.string(), z.unknown()),
  evidenceRefs: z.array(z.string()).default([]),
  confidence: confidence.default(0.5),
  rationale: z.string().max(4000).default(''),
  expectedTargetVersion: z.number().int().nonnegative().optional(),
});

/** M5.6：手动/会话触发反思生成（异步 Job，结果仅落 proposed 提案）。 */
export const generateReflectionSchema = z.object({
  trigger: z.enum(['manual', 'session']).default('manual'),
  conversationId: z.string().uuid().optional(),
});
export type GenerateReflectionRequest = z.infer<typeof generateReflectionSchema>;

export const proposalReviewSchema = z.object({
  expectedVersion: z.number().int().nonnegative().optional(),
  reason: z.string().max(1000).optional(),
});

export const deletionScopeSchema = z.object({
  types: z.array(z.enum(['memory', 'conversation', 'observation', 'goal', 'knowledge', 'external_source', 'all'])).min(1),
  ids: z.array(z.string().uuid()).optional(),
  /** 显式按所选类型全量删除该用户自己的数据（无 ids 时必须为 true 或 types 含 'all'）。 */
  all: z.boolean().optional(),
});

export type CreateMemoryRequest = z.infer<typeof createMemorySchema>;
export type CreateGoalRequest = z.infer<typeof createGoalSchema>;
export type GoalTransitionRequest = z.infer<typeof goalTransitionSchema>;
export type InterestTransitionRequest = z.infer<typeof interestTransitionSchema>;
export type RelationshipTransitionRequest = z.infer<typeof relationshipTransitionSchema>;
export type CreateReflectionRequest = z.infer<typeof createReflectionSchema>;
export type DeletionScope = z.infer<typeof deletionScopeSchema>;
export { provenanceTypes };
