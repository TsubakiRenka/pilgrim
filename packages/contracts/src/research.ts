import { z } from 'zod';

export const RESEARCH_STATES = [
  'open',
  'researching',
  'answered',
  'conflicted',
  'insufficient',
  'stale',
  'expired',
  'cancelled',
] as const;
export const researchStateSchema = z.enum(RESEARCH_STATES);
export type ResearchState = z.infer<typeof researchStateSchema>;

export const RESEARCH_TERMINAL_STATES = ['expired', 'cancelled'] as const;

export const RESEARCH_REASON_CODES = [
  'answered_from_supported_evidence',
  'evidence_conflict',
  'no_evidence',
  'candidate_only',
  'model_budget_exhausted',
  'model_unavailable',
  'llm_consent_required',
  'invalid_model_output',
  'round_budget_exhausted',
  'deadline_exceeded',
  'evidence_invalidated',
  'source_deleted',
] as const;
export const researchReasonCodeSchema = z.enum(RESEARCH_REASON_CODES);

export const citationRoleSchema = z.enum(['support', 'refute']);
export const citableKnowledgeStatusSchema = z.enum(['supported', 'validated', 'conflicted']);

/** 引用只暴露可追溯元数据；不返回 excerpt/raw/正文片段。 */
export const researchCitationSchema = z.object({
  citationIndex: z.number().int().min(1).max(20),
  knowledgeId: z.string().uuid(),
  evidenceId: z.string().uuid(),
  sourceId: z.string().uuid(),
  sourceTitle: z.string().nullable(),
  sourceType: z.string(),
  locator: z.string().nullable(),
  role: citationRoleSchema,
  knowledgeStatus: citableKnowledgeStatusSchema,
  statement: z.string(),
  sourceUrl: z.string().nullable(),
});
export type ResearchCitation = z.infer<typeof researchCitationSchema>;

export const createResearchQuestionSchema = z.object({
  question: z.string().trim().min(1).max(500),
  stopCondition: z.string().trim().min(1).max(500),
  conversationId: z.string().uuid().optional(),
  maxRounds: z.number().int().min(1).max(5).optional(),
  maxModelCalls: z.number().int().min(0).max(3).optional(),
  deadlineAt: z.string().datetime({ offset: true }).optional(),
});
export type CreateResearchQuestionRequest = z.infer<typeof createResearchQuestionSchema>;

export const researchBudgetSchema = z.object({
  maxRounds: z.number().int(),
  roundsUsed: z.number().int(),
  maxModelCalls: z.number().int(),
  modelCallsUsed: z.number().int(),
  deadlineAt: z.string(),
});
export type ResearchBudgetDTO = z.infer<typeof researchBudgetSchema>;

export const researchStepSchema = z.object({
  stepNo: z.number().int(),
  stepKind: z.enum(['search_knowledge', 'search_sources', 'evaluate_evidence', 'generate_answer']),
  outcome: z.enum(['found', 'missing', 'sufficient', 'conflict', 'no_evidence', 'skipped', 'failed']),
  reasonCode: z.string().nullable(),
  evidenceCount: z.number().int(),
  independentSupportCount: z.number().int(),
  independentRefuteCount: z.number().int(),
  createdAt: z.string().optional(),
});
export type ResearchStepDTO = z.infer<typeof researchStepSchema>;

export const researchQuestionDTOSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid(),
  userId: z.string().uuid(),
  conversationId: z.string().uuid().nullable(),
  question: z.string(),
  stopCondition: z.string(),
  state: researchStateSchema,
  reasonCode: z.string().nullable(),
  conclusion: z.string().nullable(),
  missingEvidence: z.string().nullable(),
  remainingQuestions: z.array(z.string()),
  maxRounds: z.number().int(),
  roundsUsed: z.number().int(),
  maxModelCalls: z.number().int(),
  modelCallsUsed: z.number().int(),
  deadlineAt: z.string(),
  answeredAt: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResearchQuestionDTO = z.infer<typeof researchQuestionDTOSchema>;

export const researchQuestionDetailSchema = researchQuestionDTOSchema.extend({
  budget: researchBudgetSchema,
  citations: z.array(researchCitationSchema),
  conflicts: z.object({
    supports: z.array(researchCitationSchema),
    refutes: z.array(researchCitationSchema),
  }),
  steps: z.array(researchStepSchema),
});
export type ResearchQuestionDetailDTO = z.infer<typeof researchQuestionDetailSchema>;