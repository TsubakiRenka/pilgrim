import { z } from 'zod';
import { messageFeedbackSignals } from './channels.js';

export const preferenceCategories = [
  'tone',
  'format',
  'timing',
  'topic',
  'boundary',
  'interaction',
  'other',
] as const;
export type PreferenceCategory = (typeof preferenceCategories)[number];

export const preferenceScopeKinds = ['global', 'conversation', 'occasion'] as const;
export type PreferenceScopeKind = (typeof preferenceScopeKinds)[number];

export const preferenceStates = ['active', 'retracted'] as const;
export type PreferenceState = (typeof preferenceStates)[number];

export const preferenceVersionStatuses = ['active', 'superseded', 'retracted'] as const;
export type PreferenceVersionStatus = (typeof preferenceVersionStatuses)[number];

export const preferenceSourceKinds = ['feedback', 'explicit_request', 'manual', 'rollback'] as const;
export type PreferenceSourceKind = (typeof preferenceSourceKinds)[number];

export const preferenceInputSchema = z
  .object({
    statement: z.string().trim().min(1).max(600),
    category: z.enum(preferenceCategories),
    scopeKind: z.enum(preferenceScopeKinds),
    scopeKey: z.string().trim().max(100).optional().nullable(),
    explicitRequest: z.boolean().optional().default(false),
    /** 可选：纠正已有偏好时指定本人可见的 profile，服务端仍会校验归属与 profile_key。 */
    profileId: z.string().uuid().optional(),
    previousStatement: z.string().trim().max(600).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scopeKind === 'global') {
      if (value.scopeKey && value.scopeKey.length > 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'global 范围不能指定 scopeKey' });
      }
      return;
    }
    if (!value.scopeKey || value.scopeKey.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'conversation/occasion 范围必须提供 scopeKey' });
    }
  });
export type PreferenceInput = z.infer<typeof preferenceInputSchema>;

export const correctionInputSchema = z
  .object({
    target: z.enum(['preference', 'memory']),
    memoryId: z.string().uuid().optional(),
    correctedContent: z.string().trim().min(1).max(4000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.target === 'memory') {
      if (!value.memoryId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '记忆纠正必须提供 memoryId' });
      }
      if (!value.correctedContent) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '记忆纠正必须提供 correctedContent' });
      }
    }
  });
export type CorrectionInput = z.infer<typeof correctionInputSchema>;

export const createMessageFeedbackSchema = z
  .object({
    signal: z.enum(messageFeedbackSignals),
    note: z.string().trim().max(300).optional(),
    preference: preferenceInputSchema.optional(),
    correction: correctionInputSchema.optional(),
    clientRequestId: z.string().trim().min(1).max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.signal === 'positive' || value.signal === 'negative') {
      if (value.preference || value.correction) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '普通赞/踩不支持偏好或纠正字段，请使用对应的 signal',
        });
      }
      return;
    }
    if (value.signal === 'preference') {
      if (!value.preference) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '偏好反馈必须提供 preference 对象' });
      }
      if (value.correction) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '偏好信号不支持 correction 字段' });
      }
      return;
    }
    if (value.signal === 'correction') {
      if (!value.correction) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '纠正反馈必须提供 correction 对象' });
        return;
      }
      if (value.correction.target === 'preference' && !value.preference) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '偏好纠正必须同时提供 preference 对象' });
      }
      if (value.correction.target === 'memory' && value.preference) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '记忆纠正不能提供 preference 对象' });
      }
    }
  });
export type CreateMessageFeedbackInput = z.infer<typeof createMessageFeedbackSchema>;

export const rollbackPreferenceSchema = z.object({
  versionNo: z.number().int().min(1),
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type RollbackPreferenceRequest = z.infer<typeof rollbackPreferenceSchema>;

export const retractPreferenceSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type RetractPreferenceRequest = z.infer<typeof retractPreferenceSchema>;

export const memoryCorrectionRollbackSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type MemoryCorrectionRollbackRequest = z.infer<typeof memoryCorrectionRollbackSchema>;

export const timelineKinds = [
  'feedback',
  'preference',
  'memory',
  'knowledge',
  'research',
  'behavior',
  'action',
  'proactive',
  'contact_control',
  'relationship',
  'motivation',
] as const;
export type TimelineKind = (typeof timelineKinds)[number];

export const timelinePhases = [
  'planned',
  'queued',
  'attempted',
  'failed',
  'skipped',
  'completed',
] as const;
export type TimelinePhase = (typeof timelinePhases)[number];

export const timelineItemSchema = z.object({
  id: z.string(),
  kind: z.enum(timelineKinds),
  phase: z.enum(timelinePhases),
  resultCode: z.string().optional(),
  title: z.string(),
  summary: z.string().optional(),
  occurredAt: z.string(),
  refs: z.array(z.object({ type: z.string(), id: z.string() })),
});
export type TimelineItem = z.infer<typeof timelineItemSchema>;

export const preferenceVersionDTOSchema = z.object({
  id: z.string().uuid(),
  versionNo: z.number().int().min(1),
  statement: z.string(),
  normalizedClaims: z.array(z.string()),
  category: z.enum(preferenceCategories),
  scopeKind: z.enum(preferenceScopeKinds),
  scopeKey: z.string().nullable(),
  explicitRequest: z.boolean(),
  sourceKind: z.enum(preferenceSourceKinds),
  sourceFeedbackId: z.string().uuid().nullable(),
  sourceProposalId: z.string().uuid().nullable(),
  confidence: z.number(),
  status: z.enum(preferenceVersionStatuses),
  createdAt: z.string(),
  supersededAt: z.string().nullable(),
});
export type PreferenceVersionDTO = z.infer<typeof preferenceVersionDTOSchema>;

export const preferenceProfileDTOSchema = z.object({
  id: z.string().uuid(),
  profileKey: z.string(),
  category: z.enum(preferenceCategories),
  state: z.enum(preferenceStates),
  currentVersionNo: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  currentVersion: preferenceVersionDTOSchema.nullable(),
  versions: z.array(preferenceVersionDTOSchema),
});
export type PreferenceProfileDTO = z.infer<typeof preferenceProfileDTOSchema>;