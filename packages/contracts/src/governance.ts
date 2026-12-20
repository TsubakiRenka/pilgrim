import { z } from 'zod';

export const consentScopes = [
  'cloud.llm',
  'cloud.vision',
  'cloud.audio',
  'cloud.vision',
  'media.image',
  'media.audio',
  'web.fetch',
  'memory.processing',
  'data.export',
] as const;
export const processingLocations = ['local_only', 'approved_cloud', 'either'] as const;

/** 与后端 action_requests.state 完全一致的共享状态枚举（FIX-18）。 */
export const actionStates = [
  'proposed',
  'authorized',
  'executing',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'denied',
  'unknown_external_outcome',
] as const;
export type ActionState = (typeof actionStates)[number];

export const terminalActionStates: ActionState[] = [
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'denied',
  'unknown_external_outcome',
];

export const policyDecisions = ['allow', 'deny', 'require_confirmation', 'allow_with_constraints'] as const;
export type PolicyDecision = (typeof policyDecisions)[number];

export const impactLevels = [
  'read_only',
  'local_reversible',
  'external_reversible',
  'external_irreversible',
  'physical',
] as const;
export type ImpactLevel = (typeof impactLevels)[number];

export const createConsentSchema = z.object({
  scopes: z.array(z.enum(consentScopes)).min(1),
  purpose: z.string().trim().min(1).max(1000),
  dataCategories: z.array(z.string()).default([]),
  processingLocation: z.enum(processingLocations),
  retentionClass: z.string().min(1).default('standard'),
  /** 绑定到特定 Provider 的云端处理；留空表示不限定。 */
  providerId: z.string().max(120).optional(),
  expiresAt: z.string().datetime().optional(),
});

export const providerKindSchema = z.enum(['fake', 'openai_compatible']);

export const upsertProviderSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  kind: providerKindSchema,
  baseUrl: z.string().url().or(z.literal('')).optional(),
  chatModel: z.string().max(120).optional(),
  embeddingModel: z.string().max(120).optional(),
  apiKey: z.string().max(400).optional(),
  enabled: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const activeProviderSchema = z.object({
  providerId: z.string().min(1),
});

export const actionProposalSchema = z.object({
  toolName: z.string().min(1).max(120),
  arguments: z.record(z.string(), z.unknown()),
  impactLevel: z
    .enum(['read_only', 'local_reversible', 'external_reversible', 'external_irreversible', 'physical'])
    .optional(),
  rationale: z.string().max(2000).default(''),
  evidenceRefs: z.array(z.string()).default([]),
  /** M5.6：可选关联目标；反馈任务会把 ActionResult 追加到该 Goal 的 evidence_refs。 */
  goalId: z.string().uuid().optional(),
});

export const actionConfirmSchema = z.object({
  argsHash: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
});

export const exportTypes = [
  'profile',
  'identity',
  'memories',
  'conversations',
  'consents',
  'goals',
  'observations',
  'knowledge',
  'external_sources',
  'research',
  'feedback',
  'preferences',
  'contact_controls',
  'media',
] as const;
export type ExportType = (typeof exportTypes)[number];

export const createExportSchema = z.object({
  types: z.array(z.enum(exportTypes)).min(1).default(['profile', 'memories', 'conversations']),
});

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

export type CreateConsentRequest = z.infer<typeof createConsentSchema>;
export type UpsertProviderRequest = z.infer<typeof upsertProviderSchema>;
export type ActionProposalRequest = z.infer<typeof actionProposalSchema>;
export type ActionConfirmRequest = z.infer<typeof actionConfirmSchema>;
export type CreateExportRequest = z.infer<typeof createExportSchema>;
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** 前后端共享 DTO（FIX-19：Web 导入这些类型，字段漂移会被 tsc 捕获）。 */
export interface PolicyDecisionDTO {
  id: string;
  decision: PolicyDecision;
  policyVersion: string;
  reasons: { code: string; message: string }[];
  constraints: Record<string, unknown>;
  requiredConfirmations: { type: string; reason: string; ttlSeconds?: number }[];
  decidedAt: string;
  expiresAt: string | null;
}

export interface ActionResultDTO {
  id: string;
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'unknown_external_outcome';
  externalReceiptRef: string | null;
  outputSummary: Record<string, unknown>;
  errorCode: string | null;
  retryable: boolean;
  startedAt: string | null;
  completedAt: string | null;
}

export interface ActionRequestDTO {
  id: string;
  toolName: string;
  arguments: Record<string, unknown>;
  argsHash: string;
  impactLevel: ImpactLevel;
  rationale: string;
  evidenceRefs: string[];
  state: ActionState;
  expiresAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  decision?: PolicyDecisionDTO | null;
  results?: ActionResultDTO[];
  latestResult?: ActionResultDTO | null;
}

export interface ProviderDTO {
  id: string;
  providerId: string;
  displayName: string;
  kind: 'fake' | 'openai_compatible';
  baseUrl: string | null;
  chatModel: string | null;
  embeddingModel: string | null;
  enabled: boolean;
  hasApiKey: boolean;
  keyHint: string | null;
  config: Record<string, unknown>;
  updatedAt: string;
}

export interface ConsentDTO {
  id: string;
  scopes: string[];
  purpose: string;
  dataCategories: string[];
  processingLocation: string;
  providerId: string | null;
  retentionClass: string;
  version: number;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  active: boolean;
}