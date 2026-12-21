import { z } from 'zod';
import { registerJobHandler, registerEventConsumer, NonRetryableError, type EventRow } from './worker.js';
import { query, withTransaction } from '../db/pool.js';
import { completeChat, embedText } from '../capabilities/gateway.js';
import { createMemoryCandidate } from '../domain/proposal-service.js';
import { propagateDeletion } from '../privacy/deletion-service.js';
import { runExport, cleanupExpiredExports } from '../privacy/export-service.js';
import { applyActionFeedback } from '../domain/feedback-service.js';
import { applyMessageFeedback } from '../domain/message-feedback-service.js';
import { handleChannelReplyJob, handleChannelDeliverJob } from '../channels/channel-service.js';
import { evaluateObservationAttention } from '../perception/attention-service.js';
import { runScheduledReadonlyExploration } from '../autonomy/exploration-service.js';
import {
  evaluateAttention,
  attentionJobPayloadFromEvent,
  runWorldExtractJob,
} from '../autonomy/autonomy-service.js';
import { generateReflection } from '../domain/reflection-service.js';
import { runInterestReview, runGoalPlan } from '../domain/planning-service.js';
import { runProactiveMessage } from '../domain/proactive-service.js';
import { runMemoryDecayIfDue } from '../domain/memory-decay-service.js';
import { enqueueJob } from './queue.js';
import { writeAudit } from '../lib/audit.js';
import { AppError } from '../lib/errors.js';
import { newId, isUuid } from '../lib/ids.js';
import { now as clockNow } from '../lib/clock.js';
import { logger } from '../lib/logger.js';
import {
  applyInternalStateEvent,
  INTERNAL_STATE_EVENT_TYPE_SET,
  INTERNAL_STATE_REVIEW_JOB,
  reviewInternalStateById,
} from '../domain/internal-state-service.js';
import { collectSourceForJob } from '../knowledge/source-service.js';
import {
  embedKnowledgeForJob,
  extractKnowledgeForJob,
  validateKnowledgeForJob,
} from '../knowledge/knowledge-service.js';
import {
  MOTIVATION_EVENT_TYPE_SET,
  MOTIVATION_EVALUATE_JOB,
  MOTIVATION_LINK_JOB,
  MOTIVATION_REVIEW_JOB,
  applyMotivationEvent,
  reviewMotivationCandidateById,
  runMotivationEvaluateJob,
  runMotivationLinkJob,
} from '../domain/motivation-service.js';
import {
  BEHAVIOR_DECIDE_JOB,
  applyBehaviorActionEvent,
  behaviorActionEventMatches,
  runBehaviorDecideJob,
} from '../domain/behavior-service.js';
import { RESEARCH_RUN_JOB, runResearchJob } from '../knowledge/research-service.js';
import { handleResearchQuestionCompletedInTx } from '../domain/proactive-share-service.js';
import { isValidResearchJobPayload } from '../domain/research-rules.js';

interface ExtractPayload {
  conversationId?: string;
  assistantMessageId?: string;
}

/** FIX-13：模型输出的记忆候选必须通过 zod 严格校验（长度、类型枚举、条数上限）。 */
const extractedMemorySchema = z.object({
  content: z.string().trim().min(1).max(2000),
  memoryType: z
    .enum(['episodic', 'semantic', 'procedural', 'preference', 'relationship'])
    .catch('semantic'),
});
const extractedMemoriesSchema = z.object({
  memories: z.array(z.unknown()).max(20).default([]),
});

/** 从模型文本中提取首个 JSON 对象（容忍 ```json 包裹）；畸形输出返回空数组。 */
export function parseMemories(text: string): { content: string; memoryType: string }[] {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return [];
  try {
    const raw = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    const outer = extractedMemoriesSchema.safeParse(raw);
    if (!outer.success) return [];
    const out: { content: string; memoryType: string }[] = [];
    for (const item of outer.data.memories) {
      const parsed = extractedMemorySchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
      if (out.length >= 5) break;
    }
    return out;
  } catch {
    return [];
  }
}

registerJobHandler('memory.extract', async (job) => {
  const payload = job.payload as ExtractPayload;
  if (!payload.conversationId || !payload.assistantMessageId) {
    throw new NonRetryableError('memory.extract 缺少 conversationId/assistantMessageId');
  }

  // 幂等：同一助手消息只提取一次（at-least-once 重投时跳过）。
  const existing = await query(
    `SELECT 1 FROM memory_records
     WHERE tenant_id=$1 AND evidence_refs @> $2::jsonb LIMIT 1`,
    [job.tenant_id, JSON.stringify([payload.assistantMessageId])],
  );
  if (existing.rowCount && existing.rowCount > 0) return;

  const ctx = await query<{
    agent_id: string;
    user_id: string;
    visibility_scope: string;
    group_id: string | null;
    owner_user_id: string | null;
    created_at: Date;
  }>(
    `SELECT c.agent_id, c.user_id, m.visibility_scope, m.group_id, m.owner_user_id, m.created_at
     FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     WHERE m.id=$1 AND m.conversation_id=$2 AND m.tenant_id=$3
       AND m.role='assistant' AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
    [payload.assistantMessageId, payload.conversationId, job.tenant_id],
  );
  const conv = ctx.rows[0];
  if (!conv) throw new NonRetryableError('会话不存在或已删除');
  const derivedVis = conv.visibility_scope === 'group' ? 'group' : 'private';

  // A5：派生记忆的转写窗口只读取与触发回复同一可见域、且不晚于该轮的消息。
  const visSql =
    derivedVis === 'group'
      ? ` AND m.visibility_scope='group' AND m.group_id=$3`
      : ` AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)`;
  const visParam = derivedVis === 'group' ? (conv.group_id ?? '') : (conv.owner_user_id ?? conv.user_id);
  const messages = await query<{ role: string; content: string; meta: Record<string, unknown> | null }>(
    `SELECT m.role, m.content, m.meta FROM messages m
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND m.deleted_at IS NULL${visSql}
       AND m.role IN ('user', 'assistant')
       AND COALESCE((m.meta->>'synthetic')::boolean, false) = false
       AND COALESCE((m.meta->>'skipMemoryExtract')::boolean, false) = false
       AND COALESCE(m.meta->>'inputProvenance', '') NOT IN ('system_context', 'agent_inference')
       AND (m.created_at, m.id) <= ($4::timestamptz, $5::uuid)
     ORDER BY m.created_at DESC, m.id DESC LIMIT 12`,
    [payload.conversationId, job.tenant_id, visParam, conv.created_at, payload.assistantMessageId],
  );
  const transcript = messages.rows
    .reverse()
    .map((m) => {
      const meta = (m.meta ?? {}) as Record<string, unknown>;
      const provenance = String(meta.inputProvenance ?? '');
      const isInferred =
        m.role === 'user' &&
        (provenance === 'agent_inference' || Boolean(meta.transcriptionOf) || meta.mediaDerived === true);
      const label = isInferred ? 'user(语音转写/推断，非用户明确陈述)' : m.role;
      return `${label}: ${m.content.slice(0, 1000)}`;
    })
    .join('\n');

  let result;
  try {
    result = await completeChat(
      job.tenant_id,
      {
        agentId: conv.agent_id,
        userId: conv.user_id,
        taskType: 'memory_extraction',
        usageTaskType: 'memory_extraction',
        source: 'memory.extract',
        correlationId: job.correlation_id ?? job.id,
      },
      {
        taskType: 'memory_extraction',
        messages: [
          {
            role: 'system',
            content:
              '你是记忆提取器。从对话中提取值得长期保存的用户事实、偏好、关系信息。' +
              '只输出 JSON：{"memories":[{"content":"...","memoryType":"preference|semantic|episodic|procedural|relationship"}]}，' +
              '没有值得保存的内容时输出 {"memories":[]}。不要输出其他文字。' +
              '标注为“语音转写/推断”的内容不是用户明确陈述，只能作为低置信参考，不得写成确定性用户事实；纯画面系统占位不参与记忆提取。',
          },
          { role: 'user', content: transcript },
        ],
      },
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      logger.info('跳过记忆提取：缺少模型同意', { conversationId: payload.conversationId });
      return;
    }
    throw err;
  }

  const candidates = parseMemories(result.text);
  if (candidates.length === 0) return;

  let conflicted = 0;
  await withTransaction(async (client) => {
    for (const c of candidates) {
      const res = await createMemoryCandidate(client, {
        tenantId: job.tenant_id,
        agentId: conv.agent_id,
        userId: conv.user_id,
        content: c.content,
        memoryType: c.memoryType,
        evidenceRefs: [payload.assistantMessageId!],
        visibilityScope: derivedVis,
        groupId: derivedVis === 'group' ? conv.group_id : null,
      });
      if (res?.conflicted) conflicted++;
    }
  });
  logger.info('记忆候选已生成', { count: candidates.length, conflicted, jobId: job.id });
});

/** FIX-13：向量嵌入任务（pgvector）。缺少嵌入模型/维度不符时跳过或进死信。 */
registerJobHandler('memory.embed', async (job) => {
  const memoryId = String(job.payload.memoryId ?? '');
  if (!memoryId) throw new NonRetryableError('memory.embed 缺少 memoryId');
  const mem = await query<{ id: string; content: string; status: string; agent_id: string | null; user_id: string | null }>(
    `SELECT id, content, status, agent_id, user_id FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'`,
    [memoryId, job.tenant_id],
  );
  const row = mem.rows[0];
  if (!row) return; // 已被删除/墓碑：幂等跳过

  let embedding: number[];
  let model: string;
  let connectionKey: string;
  try {
    const res = await embedText(
      job.tenant_id,
      {
        agentId: row.agent_id,
        userId: row.user_id,
        taskType: 'embedding',
        usageTaskType: 'embedding',
        source: 'memory.embed',
        correlationId: job.correlation_id ?? job.id,
      },
      row.content,
    );
    embedding = res.embedding;
    model = res.model;
    connectionKey = res.meta.connectionKey;
  } catch (err) {
    if (
      err instanceof AppError &&
      (err.code === 'EXPIRED' ||
        err.code === 'CONSENT_REQUIRED' ||
        err.code === 'ROUTE_NOT_CONFIGURED' ||
        err.code === 'CONNECTION_DISABLED' ||
        err.code === 'CONNECTION_NOT_FOUND')
    ) {
      logger.info('缺少可用嵌入路由/同意，跳过嵌入', { memoryId, code: err.code });
      return;
    }
    throw err;
  }
  if (embedding.length !== 1536) {
    throw new NonRetryableError(`嵌入维度 ${embedding.length} 与向量列 1536 不一致`);
  }
  await withTransaction(async (client) => {
    // 再次确认记忆未被并发删除（FIX-05：墓碑记忆不得再写入/保留 embedding）。
    const alive = await client.query(
      `SELECT 1 FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'`,
      [memoryId, job.tenant_id],
    );
    if (!alive.rows[0]) return;
    const vec = `[${embedding.map((n) => Number(n.toFixed(6))).join(',')}]`;
    await client.query(
      `INSERT INTO memory_embeddings(id, tenant_id, memory_id, provider_id, model, dim, embedding)
       VALUES ($1,$2,$3,$4,$5,1536,$6::vector)
       ON CONFLICT (memory_id, model) DO UPDATE SET
         embedding=EXCLUDED.embedding, provider_id=EXCLUDED.provider_id`,
      [newId(), job.tenant_id, memoryId, connectionKey, model, vec],
    );
    await writeAudit(client, {
      tenantId: job.tenant_id,
      actorType: 'system',
      actorId: 'worker',
      action: 'memory.embed',
      targetType: 'memory',
      targetId: memoryId,
      outcome: 'success',
      metadata: { model },
    });
  });
});

registerJobHandler('deletion.propagate', async (job) => {
  const deletionJobId = String(job.payload.deletionJobId ?? '');
  if (!deletionJobId) throw new NonRetryableError('deletion.propagate 缺少 deletionJobId');
  await propagateDeletion(deletionJobId);
});

registerJobHandler('data.export', async (job) => {
  const exportId = String(job.payload.exportId ?? '');
  if (!exportId) throw new NonRetryableError('data.export 缺少 exportId');
  await runExport(exportId);
});

/** FIX-22：过期导出清理（schedulerTick 每日按租户入队）。 */
registerJobHandler('media.cleanup', async (job) => {
  const { cleanupExpiredMedia, purgeMediaObject } = await import('../media/media-service.js');
  const mediaId = typeof job.payload.mediaId === 'string' ? job.payload.mediaId : null;
  if (mediaId) {
    const result = await purgeMediaObject(job.tenant_id, mediaId);
    if (result.found && !result.purged) {
      throw new Error(`媒体物理清理失败：${result.error ?? 'unknown'}`);
    }
    return;
  }
  const result = await cleanupExpiredMedia(200);
  if (result.failed > 0) {
    throw new Error(`媒体批量清理有 ${result.failed} 项失败（已清理 ${result.cleaned} 项）`);
  }
});

registerJobHandler('media.session_chunk', async (job) => {
  const chunkId = typeof job.payload.chunkId === 'string' ? job.payload.chunkId : '';
  if (!chunkId) throw new NonRetryableError('media.session_chunk 缺少 chunkId');
  const { processMediaSessionChunk } = await import('../media/media-session-worker.js');
  const result = await processMediaSessionChunk(chunkId);
  if (result.outcome === 'discarded' && result.reason === 'already_processing') {
    throw new Error('分片正在被其他 worker 处理');
  }
});
registerJobHandler('ops.retention.dry_run', async (job) => {
  const { runRetention } = await import('../ops/retention-service.js');
  // 调度器只做 dry-run 统计（合法 SQL/规则回归检查）；真实删除仅 owner 通过 /ops/retention/run 显式触发。
  await runRetention(job.tenant_id, { dryRun: true, actorId: 'scheduler' });
});

registerJobHandler('privacy.export_cleanup', async (job) => {
  const tenantId = String(job.payload.tenantId ?? job.tenant_id);
  const count = await cleanupExpiredExports(tenantId);
  if (count > 0) logger.info('已清理过期导出', { tenantId, count });
});

/** M5.6：动作终态反馈（记忆候选 + Goal evidence / transition_proposed），全程幂等单事务。 */
registerJobHandler('feedback.apply', async (job) => {
  const p = job.payload as unknown as {
    actionId?: string;
    feedbackId?: string;
    goalId?: string | null;
    agentId?: string;
    userId?: string;
    correlationId?: string | null;
  };
  const correlationId =
    typeof p.correlationId === 'string' && isUuid(p.correlationId) ? p.correlationId : null;
  // Phase 5c：消息级反馈与动作终态反馈共用 feedback.apply，按 payload 分支处理。
  if (p.feedbackId) {
    if (!p.agentId || !p.userId) throw new NonRetryableError('feedback.apply 缺少 agentId/userId');
    const res = await applyMessageFeedback(job.tenant_id, p.feedbackId, p.agentId, p.userId, correlationId);
    logger.info('消息反馈已映射', {
      feedbackId: p.feedbackId,
      applied: res.applied === true,
      memoryId: res.memoryId ?? null,
    });
    return;
  }
  if (!p.actionId || !p.agentId || !p.userId) {
    throw new NonRetryableError('feedback.apply 缺少 actionId/agentId/userId');
  }
  // 保留触发 execute 请求的 correlationId，保证反馈链路的审计/事件可按请求串联。
  const res = await applyActionFeedback(
    job.tenant_id,
    p.agentId,
    p.userId,
    p.actionId,
    correlationId,
    p.goalId ?? null,
  );
  if (res.applied) {
    logger.info('动作反馈已应用', {
      actionId: p.actionId,
      memoryId: res.memoryId ?? null,
      goalId: res.goalId ?? null,
      goalEvidenceAdded: res.goalEvidenceAdded ?? false,
    });
  }
});

/** M5.6：反思生成。输出不合法/证据缺失/违反策略 → NonRetryableError（进死信并已有失败审计），不落提案。 */
registerJobHandler('reflection.generate', async (job) => {
  const p = job.payload as unknown as {
    agentId?: string;
    userId?: string;
    trigger?: string;
    conversationId?: string | null;
    correlationId?: string | null;
  };
  if (!p.agentId || !p.userId) {
    throw new NonRetryableError('reflection.generate 缺少 agentId/userId');
  }
  const trigger = p.trigger === 'session' ? 'session' : 'manual';
  const res = await generateReflection(
    job.tenant_id,
    p.agentId,
    p.userId,
    trigger,
    p.conversationId ?? null,
    p.correlationId ?? null,
    job.id,
  );
  if (res.status === 'invalid') {
    throw new NonRetryableError(`反思输出被拒绝：${res.error ?? 'unknown'}`);
  }
  if (res.status === 'skipped_consent') {
    logger.info('跳过反思生成：缺少模型同意', { jobId: job.id });
  }
});

/** M6-4：兴趣复审 → 待审批 Goal 提案（无效输出失败审计、不落库，推进退避）。 */
registerJobHandler('interest.review', async (job) => {
  const p = job.payload as unknown as { interestId?: string; correlationId?: string | null };
  if (!p.interestId) throw new NonRetryableError('interest.review 缺少 interestId');
  const correlationId = typeof p.correlationId === 'string' && isUuid(p.correlationId) ? p.correlationId : null;
  const res = await runInterestReview(job.tenant_id, p.interestId, { jobId: job.id, correlationId });
  logger.info('兴趣复审完成', {
    jobId: job.id,
    interestId: p.interestId,
    status: res.status,
    reasonCode: res.reasonCode ?? null,
    goalIds: res.goalIds ?? [],
  });
});

/** M6-3/M6-4：目标规划 → 预算检查 + Provider → proposeAction（不自动确认/执行）。 */
registerJobHandler('goal.plan', async (job) => {
  const p = job.payload as unknown as {
    goalId?: string;
    correlationId?: string | null;
    planVersion?: number;
    triggerAt?: string;
    attempt?: number;
    manualRetry?: boolean;
  };
  if (!p.goalId) throw new NonRetryableError('goal.plan 缺少 goalId');
  const correlationId = typeof p.correlationId === 'string' && isUuid(p.correlationId) ? p.correlationId : null;
  const res = await runGoalPlan(job.tenant_id, p.goalId, {
    jobId: job.id,
    correlationId,
    ...(typeof p.planVersion === 'number' ? { planVersion: p.planVersion } : {}),
    ...(typeof p.triggerAt === 'string' ? { triggerAt: p.triggerAt } : {}),
    ...(typeof p.attempt === 'number' ? { attempt: p.attempt } : {}),
    ...(p.manualRetry === true ? { manualRetry: true } : {}),
  });
  logger.info('目标规划完成', {
    jobId: job.id,
    goalId: p.goalId,
    status: res.status,
    reasonCode: res.reasonCode ?? null,
    actionRequestId: res.actionRequestId ?? null,
  });
});

/** M6-5：主动消息（执行时复检开关/静默/频控/关系/同意）。 */
registerJobHandler('proactive.message', async (job) => {
  const p = job.payload as unknown as {
    agentId?: string;
    userId?: string;
    behaviorDecisionId?: string | null;
    correlationId?: string | null;
    observationId?: string | null;
    eventId?: string | null;
    goalId?: string | null;
    interestId?: string | null;
  };
  if (!p.agentId || !p.userId) throw new NonRetryableError('proactive.message 缺少 agentId/userId');
  if (!p.behaviorDecisionId || !isUuid(p.behaviorDecisionId)) {
    await withTransaction(async (client) => {
      await writeAudit(client, {
        tenantId: job.tenant_id,
        actorType: 'system',
        actorId: 'worker',
        action: 'proactive.message.skipped',
        targetType: 'user',
        targetId: isUuid(p.userId) ? p.userId : null,
        outcome: 'denied',
        reasonCode: 'BEHAVIOR_DECISION_REQUIRED',
        metadata: { jobId: job.id, agentId: p.agentId, userId: p.userId },
      });
    }).catch(() => undefined);
    throw new NonRetryableError('proactive.message 缺少有效 behaviorDecisionId');
  }
  const correlationId = typeof p.correlationId === 'string' && isUuid(p.correlationId) ? p.correlationId : null;
  const res = await runProactiveMessage(job.tenant_id, {
    agentId: p.agentId,
    userId: p.userId,
    jobId: job.id,
    behaviorDecisionId: p.behaviorDecisionId,
    correlationId,
    observationId: p.observationId ?? null,
    eventId: p.eventId ?? null,
    goalId: p.goalId ?? null,
    interestId: p.interestId ?? null,
  });
  if (res.status === 'skipped' && res.reasonCode === 'BEHAVIOR_EXECUTION_INVALID') {
    throw new NonRetryableError('proactive.message 行为执行记录无效或归属不匹配');
  }
  logger.info('主动消息任务完成', {
    jobId: job.id,
    status: res.status,
    reasonCode: res.reasonCode ?? null,
    messageId: res.messageId ?? null,
  });
});

/** F-08：每日记忆衰减维护任务（幂等键含本地日期；按传入 now 支持 Fake Clock 测试）。 */
registerJobHandler('memory.decay.daily', async (job) => {
  const p = job.payload as unknown as { agentId?: string; userId?: string; now?: string };
  if (!p.agentId || !p.userId) {
    throw new NonRetryableError('memory.decay.daily 缺少 agentId/userId');
  }
  const parsedNow = typeof p.now === 'string' ? new Date(p.now) : null;
  const now = parsedNow && !Number.isNaN(parsedNow.getTime()) ? parsedNow : undefined;
  const res = await runMemoryDecayIfDue(job.tenant_id, p.agentId, p.userId, {
    now,
    trigger: 'job',
    correlationId: job.correlation_id ?? job.id,
  });
  logger.info('每日记忆衰减任务完成', {
    jobId: job.id,
    agentId: p.agentId,
    userId: p.userId,
    ran: res.ran,
    changed: res.changed,
    date: res.date,
  });
});

// ---------------- Knowledge Engine（v0.3 Phase 4） ----------------

registerJobHandler('source.collect_readonly', async (job) => {
  const payload = job.payload as {
    sourceId?: string;
    url?: string;
    mediaId?: string;
    actorUserId?: string;
    correlationId?: string | null;
  };
  if (!payload.sourceId || !isUuid(payload.sourceId)) {
    throw new NonRetryableError('source.collect_readonly 缺少合法 sourceId');
  }
  await collectSourceForJob(job.tenant_id, payload.sourceId, payload);
});

registerJobHandler('knowledge.extract', async (job) => {
  const payload = job.payload as {
    sourceId?: string;
    observationId?: string;
    actorUserId?: string | null;
    correlationId?: string | null;
  };
  let observationId = payload.observationId;
  if (!payload.sourceId) throw new NonRetryableError('knowledge.extract 缺少 sourceId');
  if (!observationId) {
    const found = await query<{ id: string }>(
      `SELECT id FROM observations
       WHERE tenant_id=$1 AND source_ref=$2 AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [job.tenant_id, `external_source:${payload.sourceId}`],
    );
    observationId = found.rows[0]?.id;
  }
  if (!observationId) throw new NonRetryableError('knowledge.extract 缺少 observationId');
  const result = await extractKnowledgeForJob(job.tenant_id, { ...payload, observationId });
  if (result.invalid) {
    throw new NonRetryableError('知识抽取模型输出不是合法 JSON，已放弃该来源抽取');
  }
});

registerJobHandler('knowledge.validate', async (job) => {
  await validateKnowledgeForJob(job.tenant_id, job.payload as {
    sourceId?: string;
    itemIds?: string[];
    actorUserId?: string | null;
    correlationId?: string | null;
  });
});

registerJobHandler('knowledge.embed', async (job) => {
  await embedKnowledgeForJob(job.tenant_id, job.payload as {
    itemIds?: string[];
    actorUserId?: string | null;
    correlationId?: string | null;
  });
});

// ---------------- 事件消费者（FIX-13：memory / identity / goal 相关） ----------------

registerEventConsumer(
  'memory-embedding',
  ['memory.validated', 'memory.candidate_created'],
  async (client, event: EventRow) => {
    if (!event.agent_id) return;
    await enqueueJob(client, {
      tenantId: event.tenant_id,
      jobType: 'memory.embed',
      idempotencyKey: `embed:${event.aggregate_id}:${event.aggregate_version}`,
      payload: { memoryId: event.aggregate_id },
      aggregateId: event.aggregate_id,
      partitionKey: `memory:${event.aggregate_id}`,
    });
  },
);

registerEventConsumer('identity-name-sync', 'identity.updated', async (client, event: EventRow) => {
  const displayName =
    typeof event.payload.displayName === 'string'
      ? event.payload.displayName.trim().slice(0, 120)
      : '';
  if (!event.agent_id || !displayName) return;
  await client.query(`UPDATE agents SET name=$3 WHERE id=$1 AND tenant_id=$2`, [
    event.agent_id,
    event.tenant_id,
    displayName,
  ]);
  await writeAudit(client, {
    tenantId: event.tenant_id,
    actorType: 'system',
    actorId: 'worker',
    action: 'event.identity_name_synced',
    targetType: 'agent',
    targetId: event.agent_id,
    outcome: 'success',
    correlationId: event.correlation_id ?? null,
    metadata: { version: event.aggregate_version },
  });
});

registerEventConsumer('goal-lifecycle-observer', (type) => type.startsWith('goal.'), async (client, event: EventRow) => {
  await writeAudit(client, {
    tenantId: event.tenant_id,
    actorType: 'system',
    actorId: 'worker',
    action: 'event.goal_observed',
    targetType: 'goal',
    targetId: event.aggregate_id,
    outcome: 'success',
    correlationId: event.correlation_id ?? null,
    metadata: { eventType: event.event_type, version: event.aggregate_version },
  });
});

// ---------------- Phase 5：渠道 / 注意力 / 世界模型 / 消息反馈 ----------------

registerJobHandler('channel.reply', async (job) => {
  const rawPayload = (job.payload ?? {}) as Record<string, unknown>;
  const payload: Record<string, unknown> = { ...rawPayload, tenantId: job.tenant_id };
  if (typeof payload.messageId !== 'string' || !payload.messageId) {
    throw new NonRetryableError('channel.reply 缺少 messageId');
  }
  await handleChannelReplyJob(payload);
});

registerJobHandler('channel.deliver', async (job) => {
  const rawPayload = (job.payload ?? {}) as Record<string, unknown>;
  const payload: Record<string, unknown> = { ...rawPayload, tenantId: job.tenant_id };
  const messageId = typeof payload.messageId === 'string' ? payload.messageId : '';
  const pluginInstanceId = typeof payload.pluginInstanceId === 'string' ? payload.pluginInstanceId : '';
  if (!messageId || !pluginInstanceId) {
    throw new NonRetryableError('channel.deliver 缺少 messageId/pluginInstanceId');
  }
  try {
    await handleChannelDeliverJob(payload);
  } catch (err) {
    // 未知外部结果/永久失败绝不自动重试；仅 retryable=true 的临时错误交给 worker 退避重试。
    if (err instanceof AppError && !err.retryable) throw new NonRetryableError(err.message);
    throw err;
  }
});

registerJobHandler('attention.evaluate', async (job) => {
  const p = (job.payload ?? {}) as Record<string, unknown>;
  const agentId = typeof p.agentId === 'string' ? p.agentId : '';
  if (!agentId || typeof p.eventType !== 'string' || typeof p.dedupeKey !== 'string') {
    throw new NonRetryableError('attention.evaluate 载荷不完整');
  }
  const res = await evaluateAttention(
    job.tenant_id,
    agentId,
    typeof p.userId === 'string' ? p.userId : null,
    {
      eventType: p.eventType as never,
      dedupeKey: p.dedupeKey,
      causationId: isUuid(p.causationId) ? String(p.causationId) : null,
      eventDepth: typeof p.eventDepth === 'number' ? Math.trunc(p.eventDepth) : 0,
      payload: (p.payload && typeof p.payload === 'object' ? p.payload : {}) as Record<string, unknown>,
      correlationId: isUuid(p.correlationId) ? String(p.correlationId) : null,
    },
    isUuid(p.correlationId) ? String(p.correlationId) : null,
  );
  logger.info('注意力事件已评估', { decision: res.decision, reason: res.reason, eventType: res.eventType });
});

registerJobHandler('world.extract', async (job) => {
  const p = (job.payload ?? {}) as Record<string, unknown>;
  await runWorldExtractJob({
    ...p,
    tenantId: job.tenant_id,
  });
});

// Phase 6：感知注意力评估（规则基线；按 messageId/observationId 幂等）。
registerJobHandler('attention.observation', async (job) => {
  const p = (job.payload ?? {}) as Record<string, unknown>;
  const agentId = typeof p.agentId === 'string' ? p.agentId : '';
  const targetId =
    typeof p.messageId === 'string'
      ? p.messageId
      : typeof p.observationId === 'string'
        ? p.observationId
        : '';
  if (!agentId || !targetId) throw new NonRetryableError('attention.observation 缺少 agentId/目标 ID');
  await evaluateObservationAttention(
    job.tenant_id,
    agentId,
    targetId,
    isUuid(p.correlationId) ? String(p.correlationId) : null,
    clockNow(),
  );
});

// Phase 6：自主只读探索（R0，经 ActionGateway；门禁不满足直接 skipped）。
registerJobHandler('exploration.readonly', async (job) => {
  const p = (job.payload ?? {}) as Record<string, unknown>;
  const agentId = typeof p.agentId === 'string' ? p.agentId : '';
  const userId = typeof p.userId === 'string' ? p.userId : '';
  const goalId = typeof p.goalId === 'string' ? p.goalId : '';
  const url = typeof p.url === 'string' ? p.url : '';
  if (!agentId || !userId || !goalId || !url) {
    throw new NonRetryableError('exploration.readonly 缺少 agentId/userId/goalId/url');
  }
  if (!isUuid(p.behaviorDecisionId)) {
    await withTransaction(async (client) => {
      await writeAudit(client, {
        tenantId: job.tenant_id,
        actorType: 'system',
        actorId: 'worker',
        action: 'exploration.readonly_skipped',
        targetType: 'goal',
        targetId: goalId,
        outcome: 'denied',
        reasonCode: 'BEHAVIOR_DECISION_REQUIRED',
        metadata: { jobId: job.id, agentId, userId, goalId },
      });
    }).catch(() => undefined);
    throw new NonRetryableError('exploration.readonly 缺少有效 behaviorDecisionId');
  }
  const res = await runScheduledReadonlyExploration(
    job.tenant_id,
    agentId,
    userId,
    goalId,
    url,
    isUuid(p.correlationId) ? String(p.correlationId) : null,
    String(p.behaviorDecisionId),
    clockNow(),
  );
  if (res.skipped && res.reason === 'BEHAVIOR_EXECUTION_INVALID') {
    throw new NonRetryableError('exploration.readonly 行为执行记录无效或归属不匹配');
  }
});

registerEventConsumer(
  'autonomy-attention',
  (type) =>
    [
      'external_source.collected',
      'knowledge.supported',
      'knowledge.conflicted',
      'interest.evidence_added',
      'action.succeeded',
    ].includes(type),
  async (client, event: EventRow) => {
    // K-07：用户主动请求的阅读（source-service）不进入兴趣证据/注意力提案链；仅自主探索触发。
    if (event.event_type === 'external_source.collected' && event.payload?.via !== 'web.fetch_readonly') return;
    const payload = attentionJobPayloadFromEvent({
      ...event,
      id: event.event_id,
    });
    if (!payload) return;
    await enqueueJob(client, {
      tenantId: event.tenant_id,
      jobType: 'attention.evaluate',
      idempotencyKey: `attention-event:${event.event_id}`,
      payload,
      aggregateId: event.aggregate_id,
      partitionKey: `attention:${event.agent_id ?? 'none'}`,
    });
  },
);

registerEventConsumer(
  'world-extract-on-message',
  ['chat.user_message', 'channel.message_ingested'],
  async (client, event: EventRow) => {
    if (!event.agent_id) return;
    await enqueueJob(client, {
      tenantId: event.tenant_id,
      jobType: 'world.extract',
      idempotencyKey: `world-extract:${event.aggregate_id}`,
      payload: {
        agentId: event.agent_id,
        userId: event.user_id,
        messageId: event.aggregate_id,
      },
      aggregateId: event.aggregate_id,
      partitionKey: `world:${event.agent_id}`,
    });
    // Phase 6：同一消息的观察进入感知注意力评估（幂等，不阻塞消息链路）。
    await enqueueJob(client, {
      tenantId: event.tenant_id,
      jobType: 'attention.observation',
      idempotencyKey: `attention-observation:${event.aggregate_id}`,
      payload: {
        agentId: event.agent_id,
        userId: event.user_id,
        messageId: event.aggregate_id,
      },
      aggregateId: event.aggregate_id,
      partitionKey: `attention-observation:${event.agent_id}`,
    });
  },
);

// M9：持续内部状态事件消费者（只作为触发信号，从权威行重算；inbox 已按 event_id 去重）。
registerEventConsumer(
  'internal-state',
  (type) => INTERNAL_STATE_EVENT_TYPE_SET.has(type),
  async (client, event: EventRow) => {
    await applyInternalStateEvent(client, event, { now: clockNow() });
  },
);

// M9：到期复审 Job（只复审已到期行；无变化不涨版本/不发事件）。
registerJobHandler(INTERNAL_STATE_REVIEW_JOB, async (job) => {
  const payload = job.payload as { stateId?: unknown };
  const stateId = typeof payload.stateId === 'string' ? payload.stateId : '';
  if (!isUuid(stateId)) {
    throw new NonRetryableError('internal_state.review 缺少有效的 stateId');
  }
  await reviewInternalStateById(job.tenant_id, stateId, clockNow());
});

// M10：动机引擎事件消费者（只做规则判断与数据库状态转换；不调用模型/Provider）。
registerEventConsumer(
  'motivation-engine',
  (type) => MOTIVATION_EVENT_TYPE_SET.has(type),
  async (client, event: EventRow) => {
    await applyMotivationEvent(client, event, { now: clockNow() });
  },
);

registerJobHandler(MOTIVATION_LINK_JOB, async (job) => {
  const payload = job.payload as { candidateId?: unknown };
  const candidateId = typeof payload.candidateId === 'string' ? payload.candidateId : '';
  if (!isUuid(candidateId)) {
    throw new NonRetryableError('motivation.link 缺少有效的 candidateId');
  }
  await runMotivationLinkJob(job.tenant_id, candidateId, clockNow());
});

registerJobHandler(MOTIVATION_REVIEW_JOB, async (job) => {
  const payload = job.payload as { candidateId?: unknown };
  const candidateId = typeof payload.candidateId === 'string' ? payload.candidateId : '';
  if (!isUuid(candidateId)) {
    throw new NonRetryableError('motivation.review 缺少有效的 candidateId');
  }
  await reviewMotivationCandidateById(job.tenant_id, candidateId, clockNow());
});

registerJobHandler(MOTIVATION_EVALUATE_JOB, async (job) => {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  if (typeof payload.relationshipId !== 'string' || typeof payload.commitmentId !== 'string') {
    throw new NonRetryableError('motivation.evaluate 缺少 relationshipId/commitmentId');
  }
  await runMotivationEvaluateJob(job.tenant_id, payload, clockNow());
});

// M11：行为选择 Job（纯规则决策 + 预算预留 + 入队执行器；固定时钟 clockNow）。
registerJobHandler(BEHAVIOR_DECIDE_JOB, async (job) => {
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const candidateId = typeof payload.candidateId === 'string' ? payload.candidateId : '';
  if (!isUuid(candidateId)) {
    throw new NonRetryableError('behavior.decide 缺少有效 candidateId');
  }
  await runBehaviorDecideJob(job.tenant_id, payload, clockNow());
});

// M12：研究问题 Job（固定四步；payload 仅允许 {questionId}；不注册自动研究调度）。
registerJobHandler(RESEARCH_RUN_JOB, async (job) => {
  const payload = job.payload ?? {};
  if (!isValidResearchJobPayload(payload)) {
    throw new NonRetryableError('research.run payload 仅允许 {questionId}');
  }
  await runResearchJob(job.tenant_id, payload, {
    now: clockNow(),
    correlationId: job.correlation_id ?? job.id,
    jobId: job.id,
  });
});

// M11：behavior-engine 事件消费者（只处理 action 终态/unknown 事件，不消费 behavior.* 自身事件）。
registerEventConsumer(
  'behavior-engine',
  (type) => behaviorActionEventMatches(type),
  async (client, event: EventRow) => {
    await applyBehaviorActionEvent(client, event, { now: clockNow() });
  },
);

// M14：研究完成事件消费者（只走 behavior intake/decide，不直接写消息/不入队 proactive.message）。
registerEventConsumer(
  'proactive-research-share',
  (type) => type === 'research.question_completed',
  async (client, event: EventRow) => {
    await handleResearchQuestionCompletedInTx(client, event);
  },
);