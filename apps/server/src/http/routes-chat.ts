import { z } from 'zod';
import { cameraIntent } from '../domain/filmcam-intent.js';
import { cameraChat, cameraStatus, configureCamera, confirmCamera } from '../connections/workbench-filmcam.js';
import { listSpaceWatches, setSpaceWatch } from '../connections/qzone-watch.js';
import { setWorkbench, workbenchCommand, workbenchStatus } from '../connections/workbench.js';
import { connection, configure, recordExpense } from '../connections/workbench-expense.js';
import { expenseIntent } from '../domain/expense-intent.js';
import { invokePrivate,checkArgs } from '../plugins/private-tools.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AssistantOutputNormalizer, createConversationSchema, normalizeAssistantOutput, sendMessageSchema } from '@pilgrim/contracts';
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
import { expressionIntentForTurn, attachDecisionToContextPackage } from '../domain/cognitive-orchestrator.js';
import {
  matchDeterministicSubjectToolIntent,
  invokeSubjectToolForConversation,
  buildSubjectToolPrompt,
  discoverSubjectTools,
  recordSubjectToolMessage,
} from '../domain/subject-tool-service.js';
import {
  planCognitiveRun,
  beginCognitiveTrace,
  finishCognitiveTrace,
  runPlannedInternalSteps,
  runStandaloneCognitiveStep,
  traceStepFromResult,
  type CognitiveTraceSession,
} from '../domain/cognitive-runtime.js';
import {
  coordinateOwnerInteractionStart,
  coordinateOwnerInteractionFinish,
} from '../domain/owner-interaction-coordinator.js';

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
  // M15.5 收尾：停止请求可能先于“注册 turn / 注册 AbortController”到达（用户在发送后的数百毫秒内立即打断）。
  // 短暂轮询等待在途请求完成注册并取消，避免 stop 静默落空后整段生成继续直到超时。
  const deadline = Date.now() + 1000;
  let stopped = 0;
  let cancelledTurns = 0;
  while (true) {
    const set = activeGenerations.get(id);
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
    cancelledTurns = Math.max(cancelledTurns, cancelled.turnIds.length);
    if (stopped > 0 || cancelledTurns > 0 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { ok: true, stopped, cancelledTurns };
}

export default async function chatRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const agentOf = (req: { auth?: { agentId: string | null } }) => {
    const id = req.auth?.agentId;
    if (!id) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return id;
  };

  const privateOwner = (req: FastifyRequest) => {
    const auth = req.auth!;
    if(auth.role !== 'owner') throw AppError.forbidden();
    return {tenantId:auth.tenantId,userId:auth.userId,agentId:agentOf(req)};
  };
  app.get('/qzone/watches/:id', async req => listSpaceWatches(privateOwner(req), (req.params as {id:string}).id));
  app.post('/qzone/watches', async req => setSpaceWatch(privateOwner(req), req.body));
  app.get('/workbench/access', async req => workbenchStatus(privateOwner(req)));
  app.post('/workbench/access', async req => setWorkbench(privateOwner(req), req.body));
  app.post('/workbench/command', async req => workbenchCommand(privateOwner(req), req.body));
  app.get('/workbench/filmcam', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return cameraStatus(privateOwner(req));
  });
  app.post('/workbench/filmcam', async req => configureCamera(privateOwner(req), req.body));
  app.post('/workbench/filmcam/confirm', async req => {
    const owner = privateOwner(req);
    const { conversationId, ticket } = parse(z.object({
      conversationId: z.string().uuid(),
      ticket: z.string().min(32).max(8192).regex(/^[A-Za-z0-9+/]+=*$/),
    }).strict(), req.body);
    await getConversation(owner.tenantId, owner.agentId, owner.userId, conversationId);
    return confirmCamera(owner, conversationId, ticket);
  });
  app.get('/workbench/expense', async req => connection(privateOwner(req)));
  app.post('/workbench/expense', async req => configure(privateOwner(req),req.body));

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

    const owner=auth.role==='owner'?{tenantId:auth.tenantId,userId:auth.userId,agentId}:undefined;
    const camera = cameraIntent(body.content ?? '');
    if (camera) {
      if (!owner || !body.clientMessageId?.trim()) throw AppError.forbidden('仅限主人 Web 私聊');
      await getConversation(owner.tenantId, agentId, auth.userId, conversationId);
      const result = body.mediaIds?.length
        ? { text: '没改台账。请单独发送文字指令，一次只处理一台。' }
        : await cameraChat(owner, conversationId, camera, body.clientMessageId);
      reply.hijack();
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      reply.raw.end('event: filmcam_reply\ndata: ' + JSON.stringify(result) + '\n\nevent: done\ndata: {"privateTool":true}\n\n');
      return;
    }
    const entry = expenseIntent(body.content ?? '');
    if (entry !== undefined) {
      if (!owner || !body.clientMessageId?.trim()) throw AppError.forbidden('仅限主人 Web 私聊');
      await getConversation(auth.tenantId,agentId,auth.userId,conversationId);
      const text = !entry || body.mediaIds?.length
        ? '这笔还没记。请一次只说一笔今天的支出，比如「记账 买菜15元」，不要附带图片。'
        : await recordExpense(owner,entry,body.clientMessageId);
      reply.hijack();
      reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store'});
      reply.raw.end('event: expense_reply\ndata: '+JSON.stringify({text})+'\n\nevent: done\ndata: {"privateTool":true}\n\n');
      return;
    }
    // Private commands never enter the conversation, embeddings, diary, or model context.
    const cmd=matchDeterministicSubjectToolIntent(body.content??'', 'web','private');
    if(cmd && !['web.fetch_readonly','communication.voice','expression.play','device.status'].includes(cmd.toolName)) {
      if(!owner || !body.clientMessageId || cmd.matchedBy!=='explicit_command') throw AppError.validation('请用主人私聊发送完整工具命令和参数');
      const args={...cmd.args};
      if(body.mediaIds?.length) {
        if(!['qzone.post.create','live.qzone.publish'].includes(cmd.toolName)||args.mediaIds) throw AppError.validation('图片请仅通过本次附件选择');
        args.mediaIds=body.mediaIds;
      }
      const response=await invokePrivate(owner,cmd.toolName,args,'chat:'+body.clientMessageId);
      reply.hijack();
      reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store'});
      reply.raw.end('event: private_tool\ndata: '+JSON.stringify(response)+'\n\nevent: done\ndata: {"privateTool":true}\n\n');
      return;
    }
    if(!cmd && /^(?:\/tool|调用工具|执行工具|用工具)\s/i.test((body.content??'').trim())) throw AppError.validation('工具命令格式错误或超长');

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
    const turnText = turn?.mergedContent?.trim() || messageContent;
    // 规则层先分级/规划，L1 专业任务无需加载完整人格、关系与私人记忆。
    const cognitiveRun = existingReply
      ? null
      : await planCognitiveRun({
          tenantId: auth.tenantId,
          taskType: 'conversation',
          source: 'web',
          text: turnText,
          hasTranscription: Boolean(processed?.transcripts.length),
        });
    const decision = cognitiveRun?.decision ?? null;
    const plan = cognitiveRun?.plan ?? null;
    const standaloneProfessional = Boolean(decision && decision.tier === 'L1' && plan?.mode === 'l1_standalone');
    const needsFullContext = Boolean(!existingReply && decision && decision.tier !== 'L0' && !standaloneProfessional);
    const context = needsFullContext
      ? await buildConversationContext({
          tenantId: auth.tenantId,
          agentId,
          userId: auth.userId,
          conversationId,
          triggerMessageId: turn?.triggerMessageId ?? String(userMessage.id),
          currentObservations: processed?.observations ?? [],
          mediaFailures: processed?.failures ?? [],
          cognitiveTier: decision?.tier,
          traceId: decision?.traceId,
        })
      : null;
    // 主人新输入进入：暂停进行中的自主活动、请求中止运行中的后台认知任务（已完成 turn 不重复）。
    if (!existingReply && turn) {
      await coordinateOwnerInteractionStart({
        tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
      }).catch(() => undefined);
    }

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

    // M15.5：默认日常对话由 L2 主体模型承担；L0/L1/L3 由实际执行计划落地。
    const expressionIntent = expressionIntentForTurn({ text: turnText, hasActionProposal: false });
    const triggerForRun = turn?.triggerMessageId ?? String(userMessage.id);
    const traceSession: CognitiveTraceSession | null = cognitiveRun
      ? await beginCognitiveTrace({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
          turnId: turn?.turnId ?? null, triggerMessageId: triggerForRun, run: cognitiveRun,
        })
      : null;
    if (context && decision) {
      await attachDecisionToContextPackage(auth.tenantId, context.contextPackageId, decision, {
        expressionIntent: expressionIntent.intent,
        proactiveExpression: expressionIntent.proactiveExpression,
        mode: plan?.mode,
        degradedReason: plan?.degradedReason ?? null,
      });
    }
    // M15.5.2 FIX-011：确定性主体工具路由（零模型调用、真实执行插件/内置工具、结果回注 role=tool）。
    if (turn && !existingReply) {
      const matched = matchDeterministicSubjectToolIntent(turnText, 'web', 'private');
      if (matched) {
        const inv = await invokeSubjectToolForConversation({
          tenantId: auth.tenantId, agentId, userId: auth.userId,
          conversationId, triggerMessageId: turn.triggerMessageId,
          channel: 'web', visibilityScope: 'private',
          toolName: matched.toolName, args: matched.args,
          source: 'deterministic', correlationId: req.correlationId ?? null,
        });
        const replyText = inv.result.userMessage;
        const zeroUsage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
        const saved = await recordAssistantMessage({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
          replyToMessageId: turn.triggerMessageId,
          content: replyText,
          contextPackageId: context?.contextPackageId ?? null,
          provider: 'local-rule', capabilityKey: 'subject.tool', model: 'local-rule',
          usage: zeroUsage, finishReason: 'stop', correlationId: req.correlationId,
          skipMemoryExtract: true,
          extraMeta: {
            turnId: turn.turnId, turnGeneration: turn.generation,
            cognitiveTier: decision?.tier ?? 'L0', taskPurpose: decision?.purpose,
            traceId: decision?.traceId, taskId: decision?.taskId,
            technicalOnly: true, skipDiary: true,
            toolActivity: {
              toolName: matched.toolName, status: inv.result.status,
              errorCode: inv.result.errorCode, plugin: inv.result.plugin,
              pluginInvocationId: inv.result.pluginInvocationId,
              actionRequestId: inv.result.actionRequestId,
              toolMessageId: inv.toolMessageId,
            },
          },
        });
        await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId: saved.id }).catch(() => undefined);
        if (traceSession && cognitiveRun) {
          await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L0', resultMessageId: saved.id }).catch(() => undefined);
        }
        await coordinateOwnerInteractionFinish({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'completed', userText: turnText,
        }).catch(() => undefined);
        send('tool_result', {
          toolName: matched.toolName, status: inv.result.status,
          errorCode: inv.result.errorCode, plugin: inv.result.plugin,
          pluginInvocationId: inv.result.pluginInvocationId,
          actionRequestId: inv.result.actionRequestId,
          toolMessageId: inv.toolMessageId, source: 'deterministic',
        });
        send('delta', { text: replyText });
        send('done', {
          duplicate: saved.duplicate, cancelled: false, assistantMessageId: saved.id || null, citations: saved.citations ?? [],
          provider: 'local-rule', model: 'local-rule', usage: zeroUsage, finishReason: 'stop',
          contextPackageId: context?.contextPackageId ?? null, turnId: turn.turnId,
          cognitiveTier: decision?.tier ?? 'L0', finalTier: 'L0', cognitiveMode: plan?.mode ?? 'l0_local',
          taskPurpose: decision?.purpose ?? 'tool', traceId: decision?.traceId, taskId: decision?.taskId,
          reasonCode: decision?.reasonCode ?? 'subject_tool_deterministic',
          proposals: [{ toolName: matched.toolName, plugin: inv.result.plugin, status: inv.result.status, errorCode: inv.result.errorCode, rejected: inv.result.status !== 'succeeded' }],
          toolResult: { toolName: matched.toolName, status: inv.result.status, toolMessageId: inv.toolMessageId },
        });
        raw.end();
        return;
      }
    }
    if (turn && decision && decision.tier === 'L0' && decision.reasonCode === 'local_routine_rule') {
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
      if (traceSession && cognitiveRun) {
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L0', resultMessageId: saved.id });
      }
      await coordinateOwnerInteractionFinish({
        tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'completed', userText: turnText,
      }).catch(() => undefined);
      send('delta', { text: routineText });
      send('done', {
        duplicate: saved.duplicate, cancelled: false, assistantMessageId: saved.id || null, citations: saved.citations ?? [],
        provider: 'local-rule', model: 'local-rule', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true }, finishReason: 'stop',
        contextPackageId: context?.contextPackageId ?? null, turnId: turn.turnId, cognitiveTier: decision.tier, finalTier: 'L0',
        cognitiveMode: plan?.mode ?? 'l0_local', taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
      });
      raw.end();
      return;
    }
    if (turn && decision && decision.tier === 'L0' && decision.reasonCode === 'transcription_only_ready' && processed?.transcripts.length) {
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
      if (traceSession && cognitiveRun) {
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L0', resultMessageId: saved.id });
      }
      await coordinateOwnerInteractionFinish({
        tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'completed', userText: turnText,
      }).catch(() => undefined);
      send('delta', { text: transcriptText });
      send('done', {
        duplicate: saved.duplicate, cancelled: false, assistantMessageId: saved.id || null, citations: saved.citations ?? [],
        provider: 'local-transcription', model: 'local-transcription', usage: zeroUsage, finishReason: 'stop',
        contextPackageId: context?.contextPackageId ?? null, turnId: turn.turnId, cognitiveTier: decision.tier, finalTier: 'L0',
        cognitiveMode: plan?.mode ?? 'l0_local', taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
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
    if (decision && plan && standaloneProfessional && traceSession && cognitiveRun) {
      // L1 独立专业任务：最小专业上下文直接完成，不进入 L2 主体模型，也不加载人格/关系/私人记忆。
      const l1Controller = new AbortController();
      registerController(conversationId, l1Controller);
      let l1Checking = false;
      const l1Watcher = turn
        ? setInterval(() => {
            if (l1Checking || l1Controller.signal.aborted) return;
            l1Checking = true;
            void isConversationTurnActive(turn!.turnId, auth.tenantId)
              .then((active) => { if (!active) l1Controller.abort('user_stopped'); })
              .catch(() => undefined)
              .finally(() => { l1Checking = false; });
          }, 250)
        : null;
      const l1OnClose = () => { if (!raw.writableEnded) l1Controller.abort('disconnect'); };
      raw.on('close', l1OnClose);
      let l1Result: Awaited<ReturnType<typeof runStandaloneCognitiveStep>>;
      try {
        l1Result = await runStandaloneCognitiveStep({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
          triggerMessageId: triggerForRun, run: cognitiveRun, session: traceSession,
          inputText: turnText, source: 'chat', signal: l1Controller.signal,
        });
      } finally {
        if (l1Watcher) clearInterval(l1Watcher);
        raw.off('close', l1OnClose);
        unregisterController(conversationId, l1Controller);
      }
      if (l1Controller.signal.aborted || l1Result.cancelled) {
        const reason = String(l1Controller.signal.reason ?? 'cancelled');
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'cancelled', reason: reason || 'user_stopped' }).catch(() => undefined);
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L1' });
        if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'cancelled', userText: turnText }).catch(() => undefined);
        send('cancelled', { cancelled: true, reason: reason || 'cancelled' });
        raw.end();
        return;
      }
      if (!l1Result.ok || !l1Result.text?.trim()) {
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: l1Result.errorCode ?? 'PROVIDER_UNAVAILABLE' }).catch(() => undefined);
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L1' });
        if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
        send('error', { code: l1Result.errorCode ?? 'PROVIDER_UNAVAILABLE', message: '专业任务模型调用失败', retryable: true });
        raw.end();
        return;
      }
      if (turn && !(await isConversationTurnActive(turn.turnId, auth.tenantId).catch(() => false))) {
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L1' });
        await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'cancelled', userText: turnText }).catch(() => undefined);
        send('cancelled', { cancelled: true, reason: 'user_stopped', turnId: turn.turnId });
        raw.end();
        return;
      }
      if (l1Result.contextPackageId && decision) {
        await attachDecisionToContextPackage(auth.tenantId, l1Result.contextPackageId, decision, {
          expressionIntent: expressionIntent.intent,
          mode: plan.mode,
        });
      }
      const normalizedL1 = normalizeAssistantOutput(l1Result.text);
      if (!normalizedL1.content.trim()) {
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: 'CAPABILITY_OUTPUT_INVALID' }).catch(() => undefined);
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L1' });
        if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
        send('error', { code: 'CAPABILITY_OUTPUT_INVALID', message: '模型未生成可展示内容', retryable: false });
        raw.end();
        return;
      }
      const l1Usage: Usage = l1Result.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
      const l1Saved = await recordAssistantMessage({
        tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
        replyToMessageId: turn?.triggerMessageId ?? String(userMessage.id),
        content: normalizedL1.content,
        rawContent: l1Result.text,
        contextPackageId: l1Result.contextPackageId ?? null,
        provider: l1Result.meta?.connectionKey ?? 'unknown',
        connectionId: l1Result.meta?.connectionId,
        capabilityKey: 'llm.chat',
        model: l1Result.meta?.model ?? 'unknown',
        usage: l1Usage,
        finishReason: l1Result.finishReason ?? 'stop',
        correlationId: req.correlationId,
        skipMemoryExtract: true,
        extraMeta: {
          ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation } : {}),
          cognitiveTier: 'L1', taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId,
          reasonCode: decision.reasonCode, cognitiveMode: plan.mode,
        },
      });
      if (turn) {
        await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId: l1Saved.id }).catch(() => undefined);
      }
      await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L1', resultMessageId: l1Saved.id });
      if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'completed', userText: turnText }).catch(() => undefined);
      send('delta', { text: normalizedL1.content });
      send('done', {
        duplicate: l1Saved.duplicate, cancelled: false, assistantMessageId: l1Saved.id || null, citations: l1Saved.citations ?? [],
        provider: l1Result.meta?.connectionKey ?? 'unknown', model: l1Result.meta?.model ?? 'unknown', usage: l1Usage,
        finishReason: l1Result.finishReason ?? 'stop', contextPackageId: l1Result.contextPackageId ?? null,
        ...(turn ? { turnId: turn.turnId, mergedInputCount: turn.inputMessageIds.length } : {}),
        cognitiveTier: 'L1', finalTier: 'L1', cognitiveMode: plan.mode, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId,
        reasonCode: decision.reasonCode, expressionIntent: expressionIntent.intent,
      });
      raw.end();
      return;
    }
    if (!context || !decision || !cognitiveRun || !traceSession) {
      if (traceSession && cognitiveRun) {
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed' });
      }
      if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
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
    let finalMessages = context.messages;
    let consultFailed = false;
    let consultErrorCode: string | undefined;
    let deadlineExceeded = false;

    try {
      // L2→L1 专业咨询 / L3 深度分析→L2 整合：内部步骤先执行，不直接对外发言。
      if (!controller.signal.aborted && (plan!.mode === 'l2_with_l1' || plan!.mode === 'l3_then_l2')) {
        const internal = await runPlannedInternalSteps({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
          triggerMessageId: triggerForRun, currentContext: context, run: cognitiveRun,
          session: traceSession, inputText: turnText, source: 'chat', signal: controller.signal,
        });
        if (internal.cancelled) {
          controller.abort('user_stopped');
        } else {
          finalMessages = internal.messages;
          consultFailed = internal.consultFailed;
          consultErrorCode = internal.errorCode;
        }
      }
      if (!controller.signal.aborted) {
        try {
          const toolPrompt = await buildSubjectToolPrompt(auth.tenantId, 'web', 'private',owner);
          if (toolPrompt) {
            // 保持既有首个 system 提示（人格/认知整合指令）位置不变，避免改变上游模型对主提示的识别。
            const toolMsg = { role: 'system', content: toolPrompt } as (typeof finalMessages)[number];
            const insertAt = finalMessages[0]?.role === 'system' ? 1 : 0;
            finalMessages = [...finalMessages.slice(0, insertAt), toolMsg, ...finalMessages.slice(insertAt)];
          }
        } catch { /* 工具目录读取失败不阻断普通聊天 */ }
      }
      if (!controller.signal.aborted) {
        const remainingMs = traceSession.deadlineAt - Date.now();
        if (remainingMs <= 250) {
          deadlineExceeded = true;
          streamError = { code: 'TURN_DEADLINE', message: '本轮认知处理超过时间预算，已停止等待', retryable: true };
        } else {
          const handle = await streamChatCapability(
            auth.tenantId,
            {
              userId: auth.userId, agentId, taskType: 'conversation', source: 'chat', correlationId: req.correlationId,
              cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
            },
            {
              messages: finalMessages, taskType: 'conversation', signal: controller.signal,
              timeoutMs: Math.min(plan!.policy.maxDurationMs, remainingMs),
              maxOutputTokens: plan!.policy.maxOutputTokens,
            },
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
      await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L2' });
      if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'cancelled', userText: turnText }).catch(() => undefined);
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
      await finishCognitiveTrace({
        tenantId: auth.tenantId, session: traceSession, run: cognitiveRun,
        status: deadlineExceeded ? 'budget_stopped' : 'failed', finalTier: 'L2',
      });
      if (turn) await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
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
      await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L2' });
      await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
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
      await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L2' });
      await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'cancelled', userText: turnText }).catch(() => undefined);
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
    if (!usage) {
      if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: 'CAPABILITY_USAGE_MISSING' }).catch(() => undefined);
      await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L2' });
      await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
      send('error', { code: 'CAPABILITY_OUTPUT_INVALID', message: '模型未返回完整结果，本轮未保存', retryable: true });
      raw.end();
      return;
    }
    {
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
            cognitiveMode: plan!.mode, ...(plan!.degraded ? { degradedReason: plan!.degradedReason ?? null } : {}),
          },
        });
        assistantMessageId = saved.id || null;
        savedDuplicate = saved.duplicate;
        assistantCitations = saved.citations ?? [];
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
        const finalStep = plan!.steps[plan!.steps.length - 1];
        if (finalStep) {
          traceSession.steps.push(traceStepFromResult({
            index: plan!.steps.length - 1, step: finalStep, status: 'succeeded',
            durationMs: Date.now() - traceSession.startedAt, text: full,
            usage: usage ?? undefined, meta: currentMeta,
            reasonCode: consultFailed ? `CONSULT_DEGRADED:${consultErrorCode ?? 'SPECIALIST_FAILED'}` : undefined,
          }));
        }
        await finishCognitiveTrace({
          tenantId: auth.tenantId, session: traceSession, run: cognitiveRun,
          status: consultFailed || plan!.degraded ? 'degraded' : 'completed',
          finalTier: 'L2', resultMessageId: assistantMessageId,
        });
        await coordinateOwnerInteractionFinish({
          tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'completed', userText: turnText,
        }).catch(() => undefined);
      } catch (err) {
        if (turn) await completeConversationTurn({ tenantId: auth.tenantId, turnId: turn.turnId, status: 'failed', reason: 'INTERNAL_ERROR' }).catch(() => undefined);
        await finishCognitiveTrace({ tenantId: auth.tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L2' });
        await coordinateOwnerInteractionFinish({ tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId, outcome: 'failed', userText: turnText }).catch(() => undefined);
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
          // M15.5.2 FIX-011：模型提案中的插件动作走主体工具链；本地可逆动作须主人明确确认，模型不能直接触发。
          const desc = (await discoverSubjectTools(auth.tenantId, 'web', 'private',owner)).find((t) => t.name === p.toolName);
          if(desc?.privateOnly||/^(workspace|qzone|live\.qzone)\./.test(p.toolName)){
            let valid=false;
            try { if(desc){ checkArgs(JSON.parse(desc.inputHint),p.arguments); valid=true; } } catch { /* never execute model suggestions */ }
            const notice={toolName:p.toolName,plugin:true,state:'not_executed',rejected:true,decision:'deny',
              reasons:[valid?'请由主人在私聊中明确调用该工具。':'工具不可用或参数有误。']};
            proposalsOut.push(notice);
            send('tool_result',notice);
            continue;
          }
          if (desc && desc.plugin && desc.pluginInstanceId) {
            let result;
            let toolMessageId: string | null = null;
            if (desc.impactLevel !== 'read_only') {
              result = {
                status: 'pending_confirmation' as const, toolName: p.toolName, channel: 'web' as const, visibilityScope: 'private',
                plugin: true, pluginInvocationId: null, actionRequestId: null, errorCode: 'CONFIRMATION_REQUIRED', outputSummary: null,
                userMessage: `模型请求调用 ${p.toolName}，按策略需要主人明确确认；未执行。请直接发送明确指令（如 /tool ${p.toolName} ${desc.inputHint}）或使用对应动作确认。`,
              };
              try {
                toolMessageId = (await recordSubjectToolMessage({
                  tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
                  triggerMessageId: turn?.triggerMessageId ?? String(userMessage.id),
                  source: 'model_action_proposal', result,
                })).id;
              } catch { toolMessageId = null; }
            } else {
              const inv = await invokeSubjectToolForConversation({
                tenantId: auth.tenantId, agentId, userId: auth.userId, conversationId,
                triggerMessageId: turn?.triggerMessageId ?? String(userMessage.id),
                channel: 'web', visibilityScope: 'private', toolName: p.toolName, args: p.arguments,
                source: 'model_action_proposal', correlationId: req.correlationId ?? null,
              });
              result = inv.result;
              toolMessageId = inv.toolMessageId;
            }
            const item = {
              toolName: p.toolName, plugin: true, state: `tool_${result.status}`,
              decision: result.status === 'succeeded' ? 'allow_with_constraints' : result.status === 'pending_confirmation' ? 'require_confirmation' : 'deny',
              reasons: [result.userMessage], rejected: result.status === 'denied' || result.status === 'invalid_arguments',
              status: result.status, errorCode: result.errorCode, toolMessageId,
            };
            proposalsOut.push(item);
            send('tool_result', { ...item, source: 'model_action_proposal' });
            continue;
          }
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
      cognitiveTier: decision.tier, finalTier: 'L2', cognitiveMode: plan!.mode, taskPurpose: decision.purpose, traceId: decision.traceId,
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