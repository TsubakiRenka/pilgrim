import { z } from 'zod';

/** M14：类别级稳定话题键（禁止用随机数/问题 id/用户自由文本充当 topicKey）。 */
export const contactTopicKeys = [
  'research_share',
  'goal_follow_up',
  'interest_exploration',
  'relationship_checkin',
  'world_state_update',
  'proactive_contact',
] as const;
export type ContactTopicKey = (typeof contactTopicKeys)[number];

export const contactTopicLabels: Record<ContactTopicKey, string> = {
  research_share: '研究结果分享',
  goal_follow_up: '目标跟进',
  interest_exploration: '兴趣探索',
  relationship_checkin: '关系问候',
  world_state_update: '外界变化',
  proactive_contact: '主动关心',
};

export const proactiveSourceTypes = [
  'research_question',
  'goal',
  'interest',
  'observation',
  'state_change',
  'schedule',
  'behavior',
] as const;
export type ProactiveSourceType = (typeof proactiveSourceTypes)[number];

export const proactiveShareKinds = ['research_answer', 'research_conflict'] as const;
export type ProactiveShareKind = (typeof proactiveShareKinds)[number];

export const proactiveContextSchema = z.object({
  version: z.literal(1),
  whyNow: z.string().min(1).max(200),
  source: z.object({
    type: z.enum(proactiveSourceTypes),
    id: z.string().uuid().nullable(),
    label: z.string().min(1).max(80),
  }),
  topicKey: z.enum(contactTopicKeys),
  topicLabel: z.string().min(1).max(80),
  shareKind: z.enum(proactiveShareKinds).optional(),
});
export type ProactiveContextDTO = z.infer<typeof proactiveContextSchema>;

export const contactControlKinds = ['pause_all', 'reduce_topic'] as const;
export type ContactControlKind = (typeof contactControlKinds)[number];
export const contactControlStates = ['active', 'resumed'] as const;
export type ContactControlState = (typeof contactControlStates)[number];

export const contactControlDTOSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(contactControlKinds),
  topicKey: z.enum(contactTopicKeys).nullable(),
  topicLabel: z.string().nullable(),
  state: z.enum(contactControlStates),
  sourceMessageId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  resumedAt: z.string().nullable(),
});
export type ContactControlDTO = z.infer<typeof contactControlDTOSchema>;

export const createContactControlSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('pause_all'),
      sourceMessageId: z.string().uuid().optional(),
      clientRequestId: z.string().trim().min(1).max(200),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reduce_topic'),
      topicKey: z.enum(contactTopicKeys),
      sourceMessageId: z.string().uuid(),
      clientRequestId: z.string().trim().min(1).max(200),
    })
    .strict(),
]);
export type CreateContactControlRequest = z.infer<typeof createContactControlSchema>;

export const contactControlListQuerySchema = z.object({
  state: z.enum(['active', 'all']).optional().default('active'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().max(400).optional(),
});

export const contactControlResumeSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});

/** 研究完成事件 payload（仅非正文元数据）。 */
export const researchQuestionCompletedPayloadSchema = z.object({
  questionId: z.string().uuid(),
  state: z.enum(['answered', 'conflicted']),
  version: z.number().int().positive(),
});