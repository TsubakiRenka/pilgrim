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

export const createGoalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).optional().default(''),
  priority: z.number().int().min(0).max(100).default(0),
  dueAt: z.string().datetime().optional(),
});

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
  types: z.array(z.enum(['memory', 'conversation', 'observation', 'goal', 'all'])).min(1),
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
