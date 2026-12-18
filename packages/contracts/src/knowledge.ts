import { z } from 'zod';
import { provenanceSources, provenanceProcessingValues, epistemicStatuses } from './common.js';

export const knowledgeTypes = ['fact', 'concept', 'method', 'procedure', 'opinion', 'hypothesis'] as const;
export const knowledgeStatuses = [
  'candidate',
  'supported',
  'validated',
  'conflicted',
  'superseded',
  'retracted',
  'archived',
] as const;
export const evidenceRoles = ['supports', 'refutes', 'qualifies', 'context'] as const;
export const knowledgeRelationTypes = [
  'supports',
  'contradicts',
  'refines',
  'supersedes',
  'duplicate_of',
  'derived_from',
] as const;
export const knowledgeVisibilityScopes = ['user', 'agent', 'tenant', 'public'] as const;
export const sourceTypes = ['xiaohongshu', 'web', 'document', 'video', 'book', 'api', 'other'] as const;
export const sourceStatuses = ['available', 'unavailable', 'restricted', 'deleted', 'collecting', 'failed'] as const;
export const knowledgeActions = ['archive', 'retract', 'revalidate', 'mark_conflict_resolved'] as const;

export const collectSourceSchema = z
  .object({
    kind: z.enum(['web', 'file']),
    url: z.string().url().max(2048).optional(),
    mediaId: z.string().uuid().optional(),
    title: z.string().trim().max(300).optional(),
    visibilityScope: z.enum(['user', 'agent']).optional().default('user'),
    retentionClass: z.enum(['ephemeral', 'session', 'standard', 'user_managed']).optional().default('standard'),
    consentRef: z.string().uuid().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'web') {
      if (!v.url) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '网页采集必须提供 url' });
        return;
      }
      let u: URL;
      try {
        u = new URL(v.url);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'url 格式不合法' });
        return;
      }
      if (u.protocol !== 'https:') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '网页采集仅允许公网 https URL' });
      }
      const host = u.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
      ) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '不允许采集内网或本地地址' });
      }
    }
    if (v.kind === 'file' && !v.mediaId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mediaId'], message: '文件采集必须提供先上传的 mediaId' });
    }
  });
export type CollectSourceRequest = z.infer<typeof collectSourceSchema>;

export const sourceQuerySchema = z.object({
  status: z.enum(sourceStatuses).optional(),
  sourceType: z.enum(sourceTypes).optional(),
  visibilityScope: z.enum(knowledgeVisibilityScopes).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  cursor: z.string().optional(),
});

export const knowledgeQuerySchema = z.object({
  status: z.enum(knowledgeStatuses).optional(),
  type: z.enum(knowledgeTypes).optional(),
  visibilityScope: z.enum(knowledgeVisibilityScopes).optional(),
  tag: z.string().trim().max(80).optional(),
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  cursor: z.string().optional(),
});

export const knowledgeActionSchema = z.object({
  action: z.enum(knowledgeActions),
  expectedVersion: z.number().int().positive(),
  reason: z.string().max(500).optional(),
});

export const knowledgeEvidenceDTO = z.object({
  id: z.string().uuid(),
  externalSourceId: z.string().uuid(),
  evidenceRole: z.enum(evidenceRoles),
  excerptRef: z.string().nullable().optional(),
  excerptHash: z.string().nullable().optional(),
  locator: z.string().nullable().optional(),
  independenceGroup: z.string().nullable().optional(),
  sourceReliability: z.number().nullable().optional(),
  extractedAt: z.string().optional(),
});

export const knowledgeContradictionSchema = z.object({
  role: z.enum(evidenceRoles),
  excerpt: z.string().nullable().optional(),
  sourceId: z.string().uuid(),
});

export const knowledgeItemDTOSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid().optional(),
  agentId: z.string().uuid(),
  ownerUserId: z.string().uuid().nullable().optional(),
  version: z.number().int().positive(),
  knowledgeType: z.enum(knowledgeTypes),
  subject: z.string().nullable().optional(),
  predicate: z.string().nullable().optional(),
  object: z.unknown().optional(),
  statement: z.string(),
  summary: z.string().nullable().optional(),
  conditions: z.array(z.string()).default([]),
  limitations: z.array(z.string()).default([]),
  domainTags: z.array(z.string()).default([]),
  epistemicStatus: z.enum(knowledgeStatuses),
  confidence: z.number().nullable().optional(),
  visibilityScope: z.enum(knowledgeVisibilityScopes),
  provenance: z.object({
    source: z.enum(provenanceSources).optional(),
    processing: z.array(z.enum(provenanceProcessingValues)).optional(),
    epistemicStatus: z.enum(epistemicStatuses).optional(),
  }),
  dedupeKey: z.string().nullable().optional(),
  lastValidatedAt: z.string().nullable().optional(),
  validationRuleVersion: z.string().nullable().optional(),
  evidenceCount: z.number().int().nonnegative().optional(),
  independentSupportCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type KnowledgeItemDTO = z.infer<typeof knowledgeItemDTOSchema>;

export const knowledgeStatsSchema = z.object({
  total: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  sources: z.number().int().nonnegative(),
});
export type KnowledgeStats = z.infer<typeof knowledgeStatsSchema>;