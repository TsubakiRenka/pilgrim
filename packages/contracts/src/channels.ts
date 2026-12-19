import { z } from 'zod';

export const channelConversationTypes = ['private', 'group'] as const;
export const channelVisibilityScopes = ['private', 'group'] as const;

export const channelMediaRefSchema = z.object({
  mediaId: z.string().uuid(),
  mimeType: z.string().min(1).max(120),
  kind: z.enum(['image', 'audio']),
  filename: z.string().max(160).optional(),
});

/** 第一方受信任 input_channel 插件通过宿主 RPC ingest 提交的标准信封。 */
export const channelInputEnvelopeSchema = z.object({
  channel: z.string().trim().min(1).max(60),
  accountKey: z.string().trim().min(1).max(80).optional(),
  externalEventId: z.string().trim().min(1).max(200),
  externalMessageId: z.string().trim().min(1).max(200),
  externalConversationId: z.string().trim().min(1).max(200),
  conversationType: z.enum(channelConversationTypes).default('private'),
  externalUserId: z.string().trim().min(1).max(160),
  externalThreadId: z.string().trim().max(200).optional(),
  text: z.string().max(20_000).default(''),
  media: z.array(channelMediaRefSchema).max(4).default([]),
  receivedAt: z.string().datetime().optional(),
  rawMeta: z.record(z.string(), z.unknown()).default({}),
});
export type ChannelInputEnvelope = z.infer<typeof channelInputEnvelopeSchema>;

export const upsertChannelAgentBindingSchema = z.object({
  pluginInstanceId: z.string().uuid(),
  agentId: z.string().uuid(),
  channelKey: z.string().trim().min(2).max(80).optional(),
  enabled: z.boolean().default(true),
});

export const upsertChannelIdentityBindingSchema = z.object({
  pluginInstanceId: z.string().uuid(),
  externalUserId: z.string().trim().min(1).max(160),
  userId: z.string().uuid().optional(),
});

export const testChannelSendSchema = z.object({
  pluginInstanceId: z.string().uuid(),
  externalConversationId: z.string().trim().min(1).max(200),
  conversationType: z.enum(channelConversationTypes).default('private'),
  text: z.string().trim().min(1).max(2000),
});

export const channelDeliveryResultSchema = z.object({
  ok: z.boolean(),
  externalMessageId: z.string().max(200).optional(),
  errorCode: z.string().max(120).optional(),
  retryable: z.boolean().optional(),
  unknownOutcome: z.boolean().optional(),
});
export type ChannelDeliveryResult = z.infer<typeof channelDeliveryResultSchema>;

export const channelDeliveryReceiptStatuses = ['pending', 'sent', 'failed', 'unknown'] as const;
export type ChannelDeliveryReceiptStatus = (typeof channelDeliveryReceiptStatuses)[number];

export const messageFeedbackSignals = ['positive', 'negative', 'correction', 'preference'] as const;
export type MessageFeedbackSignal = (typeof messageFeedbackSignals)[number];

export const createMessageFeedbackSchema = z.object({
  signal: z.enum(messageFeedbackSignals),
  note: z.string().trim().max(500).optional(),
});
export type CreateMessageFeedbackInput = z.infer<typeof createMessageFeedbackSchema>;

export const autonomyEventTypes = [
  'external_source.collected',
  'knowledge.supported',
  'knowledge.conflicted',
  'interest.evidence_added',
  'action.succeeded',
  'message.feedback',
] as const;
export type AutonomyEventType = (typeof autonomyEventTypes)[number];

export const evaluateAttentionSchema = z.object({
  eventType: z.enum(autonomyEventTypes),
  dedupeKey: z.string().trim().min(1).max(240),
  causationId: z.string().uuid().nullable().optional(),
  eventDepth: z.number().int().min(0).max(20).default(0),
  payload: z.record(z.string(), z.unknown()).default({}),
  correlationId: z.string().uuid().nullable().optional(),
});
export type EvaluateAttentionInput = z.infer<typeof evaluateAttentionSchema>;

export const attentionEvaluationDTOSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  agentId: z.string().uuid(),
  eventType: z.string(),
  dedupeKey: z.string(),
  causationId: z.string().uuid().nullable(),
  eventDepth: z.number().int(),
  decision: z.enum(['accepted', 'skipped']),
  reason: z.string().nullable(),
  proposalIds: z.array(z.string().uuid()),
  createdAt: z.string(),
});