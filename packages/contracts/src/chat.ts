import { z } from 'zod';
import { proactiveContextSchema } from './proactive.js';

export const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
});

export const sendMessageSchema = z
  .object({
    content: z.string().trim().max(20000).optional().default(''),
    clientMessageId: z.string().min(1).max(128),
    /** 先通过 POST /api/media 上传，再随消息发送（最多 4 个）。 */
    mediaIds: z.array(z.string().uuid()).max(4, '最多携带 4 个附件').optional(),
    /** R11：媒体入口显式指定输入处理器实例；不可用时明确失败，不回退默认处理器。 */
    processorInstanceId: z.string().uuid().optional(),
  })
  .superRefine((v, ctx) => {
    const hasMedia = Array.isArray(v.mediaIds) && v.mediaIds.length > 0;
    if (!v.content && !hasMedia) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['content'], message: '消息不能为空' });
    }
    if (v.mediaIds && new Set(v.mediaIds).size !== v.mediaIds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mediaIds'], message: '附件不能重复' });
    }
  });

export const conversationDTO = z.object({
  id: z.string().uuid(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** M12：消息引用只含可追溯元数据，旧消息无 citations 时按空数组兼容。 */
export const citationDTO = z.object({
  citationIndex: z.number().int().min(1).max(20),
  knowledgeId: z.string().uuid(),
  evidenceId: z.string().uuid(),
  sourceId: z.string().uuid(),
  sourceTitle: z.string().nullable(),
  sourceType: z.string(),
  locator: z.string().nullable(),
  role: z.enum(['support', 'refute']),
  knowledgeStatus: z.enum(['supported', 'validated', 'conflicted']),
  statement: z.string(),
  sourceUrl: z.string().nullable(),
});
export const researchCitation = citationDTO;
export type CitationDTO = z.infer<typeof citationDTO>;

export const messageDTO = z.object({
  id: z.string().uuid(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  meta: z.record(z.string(), z.unknown()).default({}),
  citations: z.array(citationDTO).default([]),
  citationInvalidated: z.boolean().optional(),
  proactiveContext: proactiveContextSchema.nullable().optional(),
  createdAt: z.string(),
});
export const assistantDonePayloadSchema = z.object({
  messageId: z.string().uuid(),
  citations: z.array(citationDTO).default([]),
}).passthrough();

export type CreateConversationRequest = z.infer<typeof createConversationSchema>;
export type SendMessageRequest = z.infer<typeof sendMessageSchema>;
export type ConversationDTO = z.infer<typeof conversationDTO>;
export type MessageDTO = z.infer<typeof messageDTO>;

/** ContextPackage 结构化元信息（F-07：记录当时注入的人格快照 id 与版本，旧包字段可选兼容）。 */
export const contextPackageMetaSchema = z
  .object({
    conversationId: z.string().uuid().optional(),
    taskType: z.string().optional(),
    tokenBudget: z.number().int().positive().optional(),
    totalTokenEstimate: z.number().int().nonnegative().optional(),
    identitySnapshotRef: z.string().optional(),
    identityVersion: z.number().int().positive().optional(),
    selectedMemoryRefs: z.array(z.string()).default([]),
    selectedGoalRefs: z.array(z.string()).default([]),
    selectedKnowledgeRefs: z.array(z.string()).default([]),
    provenanceRefs: z.array(z.string()).default([]),
  })
  .passthrough();

export const contextPackageSchema = z.object({
  meta: contextPackageMetaSchema,
  sections: z.array(
    z.object({
      name: z.string(),
      tokenEstimate: z.number().int().nonnegative(),
      budget: z.number().int().nonnegative(),
    }),
  ),
  totalTokenEstimate: z.number().int().nonnegative(),
  selectedMemoryRefs: z.array(z.string()),
  selectedGoalRefs: z.array(z.string()),
  selectedKnowledgeRefs: z.array(z.string()).optional(),
  identitySnapshotRef: z.string().optional(),
  identityVersion: z.number().int().positive().optional(),
  policyVersion: z.string(),
});

export type ContextPackageMetaDTO = z.infer<typeof contextPackageMetaSchema>;
export type ContextPackageDTO = z.infer<typeof contextPackageSchema>;

/** SSE 事件名（文档 11.3）。 */
export const CHAT_SSE_EVENTS = [
  'message.created',
  'delta',
  'done',
  'error',
  'cancelled',
  'action_proposal',
  'media_observation',
] as const;
export type ChatSseEvent = (typeof CHAT_SSE_EVENTS)[number];
