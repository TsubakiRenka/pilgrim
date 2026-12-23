import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AssistantOutputNormalizer, createConversationSchema, sendMessageSchema } from '@pilgrim/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import {
  createConversation,
  listConversations,
  getConversation,
  listMessages,
  listMessagesLatest,
  searchConversationMessages,
  locateConversationMessage,
  ensureCanonicalConversation,
  addUserMessage,
  recordAssistantMessage,
  findAssistantReply,
  findUserMessageByClientId,
} from '../domain/chat-service.js';
import { processChatMedia } from '../media/multimodal-service.js';
import { buildConversationContext } from '../context/builder.js';
import { recordMemoryRecall } from '../domain/memory-decay-service.js';
import { preflightCapability, streamChatCapability, type CapabilityCallMeta } from '../capabilities/gateway.js';
import type { Usage } from '../llm/gateway.js';
import { requestDeletion } from '../privacy/deletion-service.js';
import { proposeAction, parseActionProposals } from '../actions/gateway.js';
import { maybeEnqueueSessionReflection } from '../domain/reflection-service.js';
import { getLatestProactiveMessage } from '../domain/proactive-service.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { loadMessageCitations } from '../knowledge/research-service.js';
import {
  registerConversationTurn,
  waitForTurnTerminal,
  isConversationTurnActive,
  completeConversationTurn,
  cancelConversationTurns,
  type TurnRegistration,
} from '../domain/conversation-turn-service.js';
import { classifyCognitiveTask, expressionIntentForTurn, attachDecisionToContextPackage } from '../domain/cognitive-orchestrator.js';

/** 正在生成的流式响应 AbortController 注册表（供 POST /conversations/:id/stop 主动取消）。 */
const activeGenerations = new Map<string, Set<AbortController>>();

function registerController(conversationId: string, controller: AbortController): void {
  const set = activeGenerations.get(conversationId) ?? new Set<AbortController>();
  set.add(controller);
  activeGenerations.set(conversationId, set);
}
function unregisterController(conversationId: string, controller: AbortController): void {
  const set = activeGenerations.get(conversationId);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) activeGenerations.delete(conversationId);
}

/** A2：该会话当前是否有正在生成的流式请求（单进程内存表；多实例时由数据库唯一索引兜底）。 */
export function isConversationGenerating(conversationId: string): boolean {
  return (activeGenerations.get(conversationId)?.size ?? 0) > 0;
}

async function stopConversationGeneration(tenantId: string, id: string): Promise<{ ok: true; stopped: number; cancelledTurns: number }> {
  const set = activeGenerations.get(id);
  let stopped = 0;
  if (set) {
    for (const controller of [...set]) {
      if (!controller.signal.aborted) {
        controller.abort('client_stop');
        stopped++;
      }
    }
  }
  // M15.5：跨进程停止以数据库 turn 状态为准；即使生成本进程不是当前 API 进程也能在流检查点中止。
  const cancelled = await cancelConversationTurns(tenantId, id, 'user_stopped').catch(() => ({ turnIds: [] as string[], assistantMessageIds: [] as string[] }));
  return { ok: true, stopped, cancelledTurns: cancelled.turnIds.length };
}

export default async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const agentOf = (req: { auth?: { agentId: string | null } }) => {
    const id = req.auth?.agentId;
    if (!id) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return id;
  };

  // M6-5：导航红点用——最近一条主动消息（当前租户/Agent/用户）。
  app.get('/proactive/latest', async (req) => {
    const auth = req.auth!;
    return { latest: await getLatestProactiveMessage(auth.tenantId, auth.agentId ?? null, auth.userId) };
  });

  // 单对话：不存在时按需创建，返回最新一页消息与更旧游标。
  app.get('/conversation', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const q = (req.query ?? {}) as { limit?: string; cursor?: string; direction?: string };
    if (q.direction === 'asc') {
      const recent = await listMessages(auth.tenantId, agentId, auth.userId, String(conversation.id), {
        limit: q.limit ? Number(q.limit) : 100,
        cursor: q.cursor,
      });
      return { conversation, messages: recent.items, nextCursor: recent.nextCursor, mode: 'asc' };
    }
    const recent = await listMessagesLatest(auth.tenantId, agentId, auth.userId, String(conversation.id), {
      limit: q.limit ? Number(q.limit) : 100,
      cursor: q.cursor,
    });
    return { conversation, messages: recent.items, nextCursor: recent.nextCursor, hasMoreOlder: recent.hasMoreOlder, mode: recent.mode };
  });

  app.get('/conversations', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const q = (req.query ?? {}) as { limit?: string; cursor?: string };
    return listConversations(auth.tenantId, agentId, auth.userId, {
      limit: q.limit ? Number(q.limit) : 30,
      cursor: q.cursor,
    });
  });

  app.post('/conversations', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const body = parse(createConversationSchema, req.body ?? {});
    return createConversation(auth.tenantId, agentId, auth.userId, body.title);
  });

  app.get('/conversations/:id', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    return getConversation(auth.tenantId, agentOf(req), auth.userId, id);
  });

  app.get('/conversations/:id/messages', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { limit?: string; cursor?: string; direction?: string };
    if (q.direction === 'latest') {
      return listMessagesLatest(auth.tenantId, agentOf(req), auth.userId, id, {
        limit: q.limit ? Number(q.limit) : 50,
        cursor: q.cursor,
      });
    }
    return listMessages(auth.tenantId, agentOf(req), auth.userId, id, {
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
    });
  });

  app.get('/conversations/:id/messages/search', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    const kindsRaw = Array.isArray(q.kinds) ? q.kinds.join(',') : (q.kinds ?? '');
    return searchConversationMessages(auth.tenantId, agentOf(req), auth.userId, id, {
      query: typeof q.q === 'string' ? q.q : undefined,
      dateFrom: typeof q.from === 'string' ? q.from : undefined,
      dateTo: typeof q.to === 'string' ? q.to : undefined,
      timeZone: typeof q.tz === 'string' ? q.tz : undefined,
      kinds: kindsRaw.split(',').map((s) => s.trim()).filter(Boolean),
      limit: q.limit ? Number(q.limit) : 30,
      cursor: typeof q.cursor === 'string' ? q.cursor : undefined,
      messageId: typeof q.messageId === 'string' ? q.messageId : undefined,
    });
  });

  app.get('/conversations/:id/messages/locate', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { messageId?: string; before?: string; after?: string };
    if (!q.messageId) throw AppError.validation('缺少 messageId');
    return locateConversationMessage(auth.tenantId, agentOf(req), auth.userId, id, q.messageId, {
      before: q.before ? Number(q.before) : undefined,
      after: q.after ? Number(q.after) : undefined,
    });
  });

  app.delete('/conversations/:id', async (req, reply) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    await getConversation(auth.tenantId, agentOf(req), auth.userId, id);
    const job = await requestDeletion(
      auth.tenantId,
      auth.userId,
      { types: ['conversation'], ids: [id] },
      req.correlationId,
    );
    reply.status(202);
    return job;
  });

  /**
   * 停止生成（FIX-20）：真正中止该会话下当前用户正在进行的流式生成，
   * 被停止的请求返回 cancelled 事件且不写入助手消息。
   */
  app.post('/conversations/:id/stop', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    await getConversation(auth.tenantId, agentOf(req), auth.userId, id);
    return stopConversationGeneration(auth.tenantId, id);
  });

  // ---- F-12：设计对齐的嵌套路径 /api/agents/:agentId/conversation/*（路径 agentId 优先于 X-Agent-Id）----
  app.get('/agents/:agentId/conversation', async (req) => {
    const auth = req.auth!;
    const pathAgentId = (req.params as { agentId?: string }).agentId;
    if (pathAgentId && auth.agentId && pathAgentId !== auth.agentId) {
      throw new AppError('FORBIDDEN', '路径伙伴与当前伙伴不一致');
    }
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const q = (req.query ?? {}) as { limit?: string; cursor?: string; direction?: string };
    if (q.direction === 'asc') {
      const recent = await listMessages(auth.tenantId, agentId, auth.userId, String(conversation.id), {
        limit: q.limit ? Number(q.limit) : 100,
        cursor: q.cursor,
      });
      return { conversation, messages: recent.items, nextCursor: recent.nextCursor, mode: 'asc' };
    }
    const recent = await listMessagesLatest(auth.tenantId, agentId, auth.userId, String(conversation.id), {
      limit: q.limit ? Number(q.limit) : 100,
      cursor: q.cursor,
    });
    return { conversation, messages: recent.items, nextCursor: recent.nextCursor, hasMoreOlder: recent.hasMoreOlder, mode: recent.mode };
  });

  app.post('/agents/:agentId/conversation', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const body = parse(createConversationSchema, req.body ?? {});
    return createConversation(auth.tenantId, agentId, auth.userId, body.title);
  });

  app.get('/agents/:agentId/conversation/messages', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const q = (req.query ?? {}) as { limit?: string; cursor?: string; direction?: string };
    if (q.direction === 'latest') {
      return listMessagesLatest(auth.tenantId, agentId, auth.userId, String(conversation.id), {
        limit: q.limit ? Number(q.limit) : 50,
        cursor: q.cursor,
      });
    }
    return listMessages(auth.tenantId, agentId, auth.userId, String(conversation.id), {
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
    });
  });

  app.get('/agents/:agentId/conversation/search', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const q = (req.query ?? {}) as Record<string, string | string[] | undefined>;
    const kindsRaw = Array.isArray(q.kinds) ? q.kinds.join(',') : (q.kinds ?? '');
    return searchConversationMessages(auth.tenantId, agentId, auth.userId, String(conversation.id), {
      query: typeof q.q === 'string' ? q.q : undefined,
      dateFrom: typeof q.from === 'string' ? q.from : undefined,
      dateTo: typeof q.to === 'string' ? q.to : undefined,
      timeZone: typeof q.tz === 'string' ? q.tz : undefined,
      kinds: kindsRaw.split(',').map((s) => s.trim()).filter(Boolean),
      limit: q.limit ? Number(q.limit) : 30,
      cursor: typeof q.cursor === 'string' ? q.cursor : undefined,
      messageId: typeof q.messageId === 'string' ? q.messageId : undefined,
    });
  });

  app.get('/agents/:agentId/conversation/locate', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const q = (req.query ?? {}) as { messageId?: string; before?: string; after?: string };
    if (!q.messageId) throw AppError.validation('缺少 messageId');
    return locateConversationMessage(auth.tenantId, agentId, auth.userId, String(conversation.id), q.messageId, {
      before: q.before ? Number(q.before) : undefined,
      after: q.after ? Number(q.after) : undefined,
    });
  });

  app.post('/agents/:agentId/conversation/stop', async (req) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    return stopConversationGeneration(auth.tenantId, String(conversation.id));
  });

  app.post('/agents/:agentId/conversation/delete', async (req, reply) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    const job = await requestDeletion(
      auth.tenantId,
      auth.userId,
      { types: ['conversation'], ids: [String(conversation.id)] },
      req.correlationId,
    );
    reply.status(202);
    return job;
  });

  // SSE 流式消息（文档 11.3）；旧路径保留为过渡期别名。
  const handleSendMessage = async (
    req: FastifyRequest,
    reply: FastifyReply,
    conversationId: string,
  ) => {
    const auth = req.auth!;
    const body = parse(sendMessageSchema, req.body);
    const agentId = agentOf(req);

    // 1) 外部依赖检查在写消息/写出 SSE 响应头之前完成，便于 CONSENT_REQUIRED 等走统一 JSON 错误体，
    //    且未授权失败时不会落库用户消息（前端可用同一 clientMessageId 重试）。
    const routeMeta = await preflightCapability(
      auth.tenantId,
      { userId: auth.userId, agentId, taskType: 'conversation', source: 'chat' },
      'llm.chat',
    );

    // 2) 幂等检查 + 多模态前处理（先上传→consent/能力→Observation，再写消息与上下文）。
    const mediaIds = body.mediaIds ?? [];
    const existingUserMsg = body.clientMessageId
      ? await findUserMessageByClientId(auth.tenantId, conversationId, body.clientMessageId)
      : null;
    let processed: Awaited<ReturnType<typeof processChatMedia>> | null = null;
    let messageContent = body.content;
    if (existingUserMsg) {
      const existingMeta = (existingUserMsg.meta ?? {}) as Record<string, unknown>;
      const existingMedia = Array.isArray(existingMeta.mediaIds) ? existingMeta.mediaIds.map(String) : [];
      if (body.content && body.content !== String(existingUserMsg.content)) {
        throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 clientMessageId 的内容不一致');
      }
      if (mediaIds.length && (existingMedia.length !== mediaIds.length || mediaIds.some((m) => !existingMedia.includes(m)))) {
        throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 clientMessageId 的附件不一致');
      }
      messageContent = String(existingUserMsg.content);
    } else {
      if (mediaIds.length > 0) {
        processed = await processChatMedia(
          auth.tenantId,
          agentId,
          auth.userId,
          conversationId,
          mediaIds,
          req.correlationId ?? null,
          { processorInstanceId: body.processorInstanceId ?? null },
        );
      }
      if (!messageContent) {
        messageContent = processed?.suggestedContent ?? '';
      }
      if (!messageContent.trim()) {
        throw AppError.validation('消息不能为空：请填写文本或上传可识别的附件');
      }
    }

    // M15.1 P1-1：区分用户明确输入、自动转写（模型推断）与纯媒体占位（合成系统上下文）。
    // 自动转写不得生成 user_assertion 文本观察；纯媒体占位不创建用户观察、不进入记忆提取，仅参与本轮任务组装。
    const explicitUserText = body.content.trim();
    let effectiveProvenance: 'user_assertion' | 'agent_inference' | 'system_context' = 'user_assertion';
    let syntheticSystem = false;
    let inputKind: 'text' | 'transcript' | 'placeholder' = 'text';
    let skipObservationForUser = false;
    let skipMemoryExtractForTurn = false;
    if (existingUserMsg) {
      const existingMeta = (existingUserMsg.meta ?? {}) as Record<string, unknown>;
      const p = String(existingMeta.inputProvenance ?? '');
      effectiveProvenance =
        p === 'agent_inference' || p === 'system_context' ? p : 'user_assertion';
      syntheticSystem =
        existingUserMsg.role === 'system' ||
        existingMeta.synthetic === true ||
        effectiveProvenance === 'system_context';
      skipMemoryExtractForTurn = existingMeta.skipMemoryExtract === true || syntheticSystem;
    } else if (!explicitUserText) {
      if (processed?.transcriptionOf) {
        effectiveProvenance = 'agent_inference';
        inputKind = 'transcript';
        // 语音转写是模型推断输入：不再写重复文本观察，既不是用户明确陈述，也不得自动进入记忆提取。
        skipObservationForUser = true;
        skipMemoryExtractForTurn = true;
      } else if (processed) {
        effectiveProvenance = 'system_context';
        inputKind = 'placeholder';
        syntheticSystem = true;
        skipObservationForUser = true;
        skipMemoryExtractForTurn = true;
      }
    }

    // 3) 归属校验 + 幂等写用户消息（事务；同 clientMessageId 重试/并发返回既有消息）。
    const userMeta: Record<string, unknown> = {};
    if (inputKind !== 'text') {
      userMeta.inputKind = inputKind;
      userMeta.mediaDerived = true;
    }
    if (syntheticSystem) userMeta.synthetic = true;
    if (skipMemoryExtractForTurn) userMeta.skipMemoryExtract = true;
    if (processed) {
      if (processed.attachments.length > 0) userMeta.attachments = processed.attachments;
      if (processed.observations.length > 0) {
        userMeta.observationRefs = processed.observations.map((o) => ({
          id: o.id,
          mediaId: o.mediaId,
          modality: o.modality,
          observationType: o.observationType,
        }));
      }
      if (processed.transcriptionOf && inputKind === 'transcript') {
        userMeta.transcriptionOf = processed.transcriptionOf;
      }
      if (processed.failures.length > 0) userMeta.mediaFailures = processed.failures;
    }
    const { message: userMessage, duplicate } = await addUserMessage(
      auth.tenantId,
      agentId,
      auth.userId,
      conversationId,
      {
        content: messageContent,
        clientMessageId: body.clientMessageId ?? null,
        mediaIds,
        meta: userMeta,
        sourceChannel: 'web',
        role: syntheticSystem ? 'system' : 'user',
        inputProvenance: effectiveProvenance,
        skipObservation: skipObservationForUser,
        skipMemoryExtract: skipMemoryExtractForTurn,
      },
      req.correlationId,
    );

    let existingReply: Awaited<ReturnType<typeof findAssistantReply>> = null;
    if (duplicate) {
      existingReply = await findAssistantReply(auth.tenantId, conversationId, String(userMessage.id));
      if (!existingReply && isConversationGenerating(conversationId)) {
        // 首次请求仍在生成中：返回可重试的 JSON 错误，避免同一条消息并发重复生成。
        throw AppError.conflict('VERSION_CONFLICT', '该消息的回复正在生成中，请稍后重试');
      }
    }
    // 重复请求且已有回复时不构建上下文（直接回放）；重复但无回复（中断/停止/失败）时照常补生成。
    // M15.5：窗口内连续输入合并到同一 turn；数据库为跨进程状态，不依赖单进程内存。
    let turn: TurnRegistration | null = null;
    if (!existingReply) {
      turn = await registerConversationTurn({
        tenantId: auth.tenantId,
        conversationId,
        scopeKey: `web:${auth.userId}`,
        messageId: String(userMessage.id),
      });
    }
    if (turn?.role === 'merged') {
      reply.hijack();
      const mraw = reply.raw;
      mraw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'x-correlation-id': req.correlationId ?? '',
      });
      const msend = (event: string, data: unknown) => {
        if (mraw.writableEnded || mraw.destroyed) return;
        try { mraw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* ignore */ }
      };
      msend('message.created', { userMessageId: userMessage.id, content: messageContent, turnId: turn.turnId, merged: true });
      if (processed && (processed.attachments.length > 0 || processed.failures.length > 0)) {
        msend('media_observation', {
          attachments: processed.attachments,
          observations: processed.observations.map((o) => ({ id: o.id, mediaId: o.mediaId, modality: o.modality, observationType: o.observationType, label: o.label })),
          failures: processed.failures,
          transcriptionOf: processed.transcriptionOf,
        });
      }
      const terminal = await waitForTurnTerminal(turn.turnId, auth.tenantId, 120_000);
      if (terminal.status === 'completed' && terminal.assistantMessageId) {
        msend('done', { merged: true, duplicate: false, cancelled: false, assistantMessageId: terminal.assistantMessageId, turnId: turn.turnId });
      } else if (terminal.status === 'cancelled') {
        msend('cancelled', { cancelled: true, reason: terminal.reason ?? 'cancelled', turnId: turn.turnId, merged: true });
      } else {
        msend('error', { code: 'TURN_NOT_COMPLETED', message: '本轮仍在处理中或未能完成，请稍后刷新查看。', retryable: true, turnId: turn.turnId });
      }
      mraw.end();
      return;
    }
    // M15.5 连续输入合并时以 turn 最后一条输入为触发；单条输入保持原契约 triggerMessageId: String(userMessage.id)
    const context = existingReply
      ? null
      : await buildConversationContext({
          tenantId: auth.tenantId,
          agentId,
          userId: auth.userId,
          conversationId,
          triggerMessageId: turn?.triggerMessageId ?? String(userMessage.id),
          currentObservations: processed?.observations ?? [],
          mediaFailures: processed?.failures ?? [],
        });

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'x-correlation-id': req.correlationId ?? '',
    });
    const send = (event: string, data: unknown) => {
      if (raw.writableEnded || raw.destroyed) return;
      try {
        raw.write(`event: ${event}\n`);
        raw.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        // 连接已断开：忽略写入错误。
      }
    };

    send('message.created', { userMessageId: userMessage.id, content: messageContent, ...(turn ? { turnId: turn.turnId, mergedInputCount: turn.inputMessageIds.length } : {}) });
    if (processed && (processed.attachments.length > 0 || processed.failures.length > 0)) {
      // 新增 SSE 事件：旧客户端可忽略未知事件，不影响既有协议。
      send('media_observation', {
        attachments: processed.attachments,
        observations: processed.observations.map((o) => ({
          id: o.id,
          mediaId: o.mediaId,
          modality: o.modality,
          observationType: o.observationType,
          label: o.label,
        })),
        failures: processed.failures,
        transcriptionOf: processed.transcriptionOf,
      });
    }

    // M15.5：入口即记录认知分级；默认日常对话为 L2 主体模型，不能因消息短而交给轻量模型。
    const turnText = turn?.mergedContent?.trim() || messageContent;
    const decision = classifyCognitiveTask({
      taskType: 'conversation',
      source: 'web',
      text: turnText,
      hasTranscription: Boolean(processed?.transcripts.length),
    });
    const expressionIntent = expressionIntentForTurn({ text: turnText, hasActionProposal: false });
    if (context) {
      await attachDecisionToContextPackage(auth.tenantId, context.contextPackageId, decision, {
        expressionIntent: expressionIntent.intent,
        proactiveExpression: expressionIntent.proactiveExpression,
      });
    }
    if (turn && decision.tier === 'L0' && decision.reasonCode === 'local_routine_rule') {
      // L0：只读取已存在的活动进度并做确定性汇总，零模型请求、零外发、不伪造用量记录。
      const active = await query<{ title: string; state: string; step: string | null }>(
        `SELECT title, state, step FROM growth_activities
          WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state IN ('active','paused','watching')
          ORDER BY updated_at DESC LIMIT 3`,
        [auth.tenantId, agentId, auth.userId],
      ).catch(() => ({ rows: [] as { title: string; state: string; step: string | null }[] }));
      const stateLabel: Record<string, string> = { active: '进行中', paused: '已暂停', watching: '进行中' };
      const routineText = active.rows.length
        ? `当前进度：${active.rows.map((r) => `「${r.title}」（${stateLabel[r.state] ?? '进行中'}${r.step ? ` · ${r.step}` : ''}）`).join('；')}。`
        : '目前没有正在进行的活动。';
      const saved = await recordAssistantMessage({
        tenantId: auth.tenantId,
        agentId,
        userId: auth.userId,
        conversationId,
        replyToMessageId: turn.triggerMessageId,
        content: routineText,
        contextPackageId: context?.contextPackageId ?? null,
        provider: 'local-rule',
        capabilityKey: 'local.routine',
        model: 'local-rule',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true },
        finishReason: 'stop',
        correlationId: req.correlationId,
        skipMemoryExtract: true,
        extraMeta: { turnId: turn.turnId, turnGeneration: turn.generation, cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId },
      });
      await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId: saved.id });
      send('delta', { text: routineText });
      send('done', {
        duplicate: saved.duplicate, cancelled: false, assistantMessageId: saved.id || null, citations: saved.citations ?? [],
        provider: 'local-rule', model: 'local-rule', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true }, finishReason: 'stop',
        contextPackageId: context?.contextPackageId ?? null, turnId: turn.turnId, cognitiveTier: decision.tier,
      });
      raw.end();
      return;
    }
    if (turn && decision.tier === 'L0' && decision.reasonCode === 'transcription_only_ready' && processed?.transcripts.length) {
      // L0：转写结果已由受控媒体处理产生，只需返回文字，不再调用主体模型。
      const transcriptText = processed.transcripts.map((t) => t.text).filter(Boolean).join('\n');
      const zeroUsage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
      const saved = await recordAssistantMessage({
        tenantId: auth.tenantId,
        agentId,
        userId: auth.userId,
        conversationId,
        replyToMessageId: turn.triggerMessageId,
        content: transcriptText,
        contextPackageId: context?.contextPackageId ?? null,
        provider: 'local-transcription',
        capabilityKey: 'local.transcription',
        model: 'local-transcription',
        usage: zeroUsage,
        finishReason: 'stop',
        correlationId: req.correlationId,
        skipMemoryExtract: true,
        extraMeta: { turnId: turn.turnId, turnGeneration: turn.generation, cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId },
      });
      await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId: saved.id });
      send('delta', { text: transcriptText });
      send('done', {
        duplicate: saved.duplicate, cancelled: false, assistantMessageId: saved.id || null, citations: saved.citations ?? [],
        provider: 'local-transcription', model: 'local-transcription', usage: zeroUsage, finishReason: 'stop',
        contextPackageId: context?.contextPackageId ?? null, turnId: turn.turnId, cognitiveTier: decision.tier,
      });
      raw.end();
      return;
    }

    if (existingReply) {
      const existingMeta = (existingReply.meta ?? {}) as Record<string, unknown>;
      const invalidated = !!existingMeta.citationInvalidatedAt;
      const map = invalidated
        ? new Map()
        : await loadMessageCitations(auth.tenantId, agentId, auth.userId, [String(existingReply.id)]);
      send('done', {
        duplicate: true,
        assistantMessageId: existingReply.id,
        proactiveContext: null,
        citations: invalidated ? [] : (map.get(String(existingReply.id)) ?? []),
        ...(invalidated ? { citationInvalidated: true } : {}),
        cancelled: false,
      });
      raw.end();
      return;
    }
    if (!context) {
      send('error', { code: 'INTERNAL_ERROR', message: '上下文构建失败', retryable: true });
      raw.end();
      return;
    }

    const controller = new AbortController();
    registerController(conversationId, controller);
    // 跨进程停止观察器：即使模型暂未返回 chunk，也会在 250ms 检查点中止当前流。
    let checkingTurn = false;
    const turnWatcher = turn
      ? setInterval(() => {
          if (checkingTurn || controller.signal.aborted) return;
          checkingTurn = true;
          void isConversationTurnActive(turn!.turnId, auth.tenantId)
            .then((active) => { if (!active) controller.abort('user_stopped'); })
            .catch(() => undefined)
            .finally(() => { checkingTurn = false; });
        }, 250)
      : null;
    // 客户端断开（非正常写完）时中止生成；正常结束时 raw.writableEnded 为 true 不触发取消。
    const onClose = () => {
      if (!raw.writableEnded) controller.abort('disconnect');
    };
    raw.on('close', onClose);

    let full = '';
    let rawFull = '';
    const outputNormalizer = new AssistantOutputNormalizer();
    let usage: Usage | null = null;
    let finishReason = 'stop';
    let model = routeMeta.model;
    let currentMeta: CapabilityCallMeta = routeMeta;
    let streamError: { code: string; message: string; retryable: boolean } | null = null;
    let lastConsentCheck = Date.now();
    let lastTurnCheck = Date.now();

    try {
      const handle = await streamChatCapability(
        auth.tenantId,
        {
          userId: auth.userId, agentId, taskType: 'conversation', source: 'chat', correlationId: req.correlationId,
          cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
        },
        { messages: context.messages, taskType: 'conversation', signal: controller.signal },
      );
      // R08：请求已真实交给供应商后才记录本轮实际装包发送的记忆 ID。
      if (context.selectedMemoryRefs.length > 0) {
        await recordMemoryRecall(auth.tenantId, context.selectedMemoryRefs, { userId: auth.userId, agentId }).catch(
          () => undefined,
        );
      }
      for await (const chunk of handle.stream) {
        if (controller.signal.aborted) break;
        // M15.5：多进程/显式停止以数据库 turn 状态为准；每个检查点发现已取消就立即中止，不再写助手消息。
        if (turn && Date.now() - lastTurnCheck >= 250) {
          lastTurnCheck = Date.now();
          const stillActive = await isConversationTurnActive(turn.turnId, auth.tenantId).catch(() => false);
          if (!stillActive) {
            controller.abort('user_stopped');
            break;
          }
        }
        const mNow = handle.current();
        if (mNow) {
          currentMeta = mNow;
          if (mNow.model) model = mNow.model;
        }
        // FIX-15：流式过程中周期性复查同意；撤销后立即中止且不落库助手消息。
        if (Date.now() - lastConsentCheck >= 1200) {
          lastConsentCheck = Date.now();
          try {
            await handle.assertConsent();
          } catch (err) {
            controller.abort('consent_revoked');
            streamError = {
              code: 'CONSENT_REQUIRED',
              message:
                err instanceof AppError ? err.message : '同意已撤销，生成已中止',
              retryable: false,
            };
            break;
          }
        }
        if (chunk.type === 'delta') {
          rawFull += chunk.text;
          const pieces = outputNormalizer.push(chunk.text);
          for (const piece of pieces) {
            if (!piece) continue;
            full += piece;
            send('delta', { text: piece });
          }
        } else if (chunk.type === 'done') {
          usage = chunk.usage;
          finishReason = chunk.finishReason;
          model = chunk.model;
          const mDone = handle.current();
          if (mDone) currentMeta = mDone;
        } else if (chunk.type === 'error') {
          if (controller.signal.aborted) break;
          streamError = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        streamError =
          err instanceof AppError
            ? { code: err.code, message: err.message, retryable: err.retryable }
            : { code: 'PROVIDER_UNAVAILABLE', message: '模型调用失败', retryable: true };
      }
    } finally {
      if (turnWatcher) clearInterval(turnWatcher);
      raw.off('close', onClose);
      unregisterController(conversationId, controller);
    }

    const stopReason = controller.signal.aborted ? String(controller.signal.reason ?? '') : '';
    if (stopReason) {
      // 用户主动停止 / 同意撤销 / 客户端断开：保留用户消息，不写助手消息。
      if (turn) {
        await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'cancelled', reason: stopReason === 'client_stop' ? 'user_stopped' : stopReason || 'cancelled' }).catch(() => undefined);
      }
      if (streamError?.code === 'CONSENT_REQUIRED') {
        send('error', streamError);
      } else {
        send('cancelled', {
          cancelled: true,
          reason: stopReason === 'client_stop' ? 'user_stopped' : stopReason || 'cancelled',
        });
      }
      raw.end();
      return;
    }
    if (streamError) {
      if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: streamError.code }).catch(() => undefined);
      send('error', streamError);
      raw.end();
      return;
    }

    const trailingPieces = outputNormalizer.finish();
    for (const piece of trailingPieces) {
      if (!piece) continue;
      full += piece;
      send('delta', { text: piece });
    }
    const normalizedOutput = outputNormalizer.result();
    full = normalizedOutput.content;
    if (!full.trim()) {
      if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: 'CAPABILITY_OUTPUT_INVALID' }).catch(() => undefined);
      send('error', {
        code: 'CAPABILITY_OUTPUT_INVALID',
        message: '模型未生成可展示内容',
        retryable: false,
      });
      raw.end();
      return;
    }
    // 保存前最后核对当前 turn；跨进程停止已把 turn 标记 cancelled 时绝不写助手消息。
    if (turn && !(await isConversationTurnActive(turn.turnId, auth.tenantId).catch(() => false))) {
      send('cancelled', { cancelled: true, reason: 'user_stopped', turnId: turn.turnId });
      raw.end();
      return;
    }

    let assistantMessageId: string | null = null;
    let savedDuplicate = false;
    let assistantCitations: unknown[] = [];
    const existingMediaIds = Array.isArray(((existingUserMsg?.meta ?? {}) as Record<string, unknown>).mediaIds)
      ? ((((existingUserMsg?.meta ?? {}) as Record<string, unknown>).mediaIds as unknown[]).map(String))
      : [];
    const replyMediaIds = Array.from(new Set([...mediaIds, ...existingMediaIds]));
    if (usage) {
      try {
        const saved = await recordAssistantMessage({
          tenantId: auth.tenantId,
          agentId,
          userId: auth.userId,
          conversationId,
          replyToMessageId: String(userMessage.id),
          content: full,
          rawContent: rawFull,
          contextPackageId: context.contextPackageId,
          provider: currentMeta.connectionKey,
          connectionId: currentMeta.connectionId,
          capabilityKey: 'llm.chat',
          model,
          usage,
          finishReason,
          correlationId: req.correlationId,
          selectedKnowledgeRefs: context.selectedKnowledgeRefs ?? [],
          selectedPreferenceRefs: context.selectedPreferenceRefs ?? [],
          ...(skipMemoryExtractForTurn ? { skipMemoryExtract: true } : {}),
          extraMeta: {
            ...(replyMediaIds.length > 0 ? { mediaIds: replyMediaIds, mediaDerived: true } : {}),
            ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation, mergedInputIds: turn.inputMessageIds } : {}),
            cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
          },
        });
        assistantMessageId = saved.id || null;
        savedDuplicate = saved.duplicate;
        assistantCitations = saved.citations ?? [];
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
      } catch (err) {
        send('error', { code: 'INTERNAL_ERROR', message: '回复保存失败', retryable: true });
        req.log.error({ err }, '保存助手消息失败');
        raw.end();
        return;
      }
    }

    // FIX-21：解析模型输出中的 ActionProposal（严格 schema/白名单），仅创建待策略评估的 ActionRequest。
    // 并发重复落库（savedDuplicate）时跳过，避免重复生成行动提案。
    const proposalsOut: Record<string, unknown>[] = [];
    if (full.trim() && !savedDuplicate) {
      const proposals = parseActionProposals(full);
      for (const p of proposals) {
        try {
          const res = await proposeAction(
            auth.tenantId,
            agentId,
            { userId: auth.userId, correlationId: req.correlationId },
            p,
          );
          const reqRow = res.request as Record<string, unknown>;
          const item = {
            actionRequestId: String(reqRow.id),
            toolName: p.toolName,
            state: String(reqRow.state),
            decision: res.policy.decision,
            reasons: res.policy.reasons,
            rejected: res.policy.decision === 'deny',
          };
          proposalsOut.push(item);
          send('action_proposal', item);
        } catch (err) {
          const e = err instanceof AppError ? err : null;
          const item = {
            toolName: p.toolName,
            rejected: true,
            code: e?.code ?? 'INTERNAL_ERROR',
            message: (err instanceof Error ? err.message : '提案被拒绝').slice(0, 200),
          };
          proposalsOut.push(item);
          send('action_proposal', item);
        }
      }
    }

    // M5.6：会话自动反思（开关反射默认关闭；每 N 条用户消息幂等入队）。失败不影响回复。
    if (!savedDuplicate) {
      void maybeEnqueueSessionReflection(
        auth.tenantId,
        agentId,
        auth.userId,
        conversationId,
        req.correlationId,
      ).catch((err) => req.log.warn({ err }, '入队会话反思失败'));
    }

    send('done', {
      duplicate: savedDuplicate,
      cancelled: false,
      assistantMessageId,
      proactiveContext: null,
      citations: assistantCitations,
      provider: currentMeta.connectionKey,
      model,
      usage,
      finishReason,
      contextPackageId: context.contextPackageId,
      selectedPreferenceRefs: context.selectedPreferenceRefs ?? [],
      proposals: proposalsOut,
      ...(turn ? { turnId: turn.turnId, mergedInputCount: turn.inputMessageIds.length } : {}),
      cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId,
      expressionIntent: expressionIntent.intent,
    });
    raw.end();
  };

  app.post('/conversations/:id/messages', async (req, reply) => {
    const { id: conversationId } = req.params as { id: string };
    return handleSendMessage(req, reply, conversationId);
  });

  app.post('/agents/:agentId/conversation/messages', async (req, reply) => {
    const auth = req.auth!;
    const agentId = agentOf(req);
    const conversation = await ensureCanonicalConversation(auth.tenantId, agentId, auth.userId);
    return handleSendMessage(req, reply, String(conversation.id));
  });
}