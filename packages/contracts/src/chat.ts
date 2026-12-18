import { z } from 'zod';

export const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
});

export const sendMessageSchema = z.object({
  content: z.string().trim().min(1, '消息不能为空').max(20000),
  clientMessageId: z.string().min(1).max(128),
});

export const conversationDTO = z.object({
  id: z.string().uuid(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const messageDTO = z.object({
  id: z.string().uuid(),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  meta: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.string(),
});

export type CreateConversationRequest = z.infer<typeof createConversationSchema>;
export type SendMessageRequest = z.infer<typeof sendMessageSchema>;
export type ConversationDTO = z.infer<typeof conversationDTO>;
export type MessageDTO = z.infer<typeof messageDTO>;

/** SSE 事件名（文档 11.3）。 */
export const CHAT_SSE_EVENTS = [
  'message.created',
  'delta',
  'done',
  'error',
  'cancelled',
  'action_proposal',
] as const;
export type ChatSseEvent = (typeof CHAT_SSE_EVENTS)[number];
