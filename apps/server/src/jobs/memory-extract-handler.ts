import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { completeChat } from '../capabilities/gateway.js';
import { createMemoryCandidate } from '../domain/proposal-service.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { writeAudit } from '../lib/audit.js';
import { decideMemoryExtraction } from '../context/partition.js';
import { messageContentForPromptSlice } from '../context/message-content.js';
import { isTechnicalContaminationText } from '../domain/memory-contamination-service.js';
import {
  assessMemoryDraft,
  inferSemanticKind,
  isEvidenceQuoteInTranscript,
  splitFactAndInference,
  type SemanticKind,
} from '../domain/memory-quality-service.js';

interface ExtractPayload {
  conversationId?: string;
  assistantMessageId?: string;
}

interface JobLike {
  id: string;
  tenant_id: string;
  payload: unknown;
  correlation_id?: string | null;
}

class NonRetryable extends Error {}

const semanticKindSchema = z.enum([
  'objective_fact', 'user_statement', 'behavior_observation', 'agent_inference',
  'user_preference', 'agent_preference', 'mutual_agreement', 'shared_experience', 'unknown',
]);
const longTermValueSchema = z.enum([
  'temporary_chitchat', 'short_term_context', 'important_experience', 'stable_preference',
  'identity_fact', 'relationship_agreement', 'long_term_cognition',
]);
const extractedMemorySchema = z.object({
  content: z.string().trim().min(1).max(2000),
  memoryType: z.enum(['episodic', 'semantic', 'procedural', 'preference', 'relationship']).catch('semantic'),
  semanticKind: semanticKindSchema.optional().catch(undefined),
  longTermValue: longTermValueSchema.optional().catch(undefined),
  evidenceQuote: z.string().trim().max(160).nullable().optional(),
  explicitAgreement: z.boolean().optional(),
  tentative: z.boolean().optional(),
});
type ParsedMemoryDraft = z.infer<typeof extractedMemorySchema>;
const extractedMemoriesSchema = z.object({ memories: z.array(z.unknown()).max(20).default([]) });

/** F019：区分合法空数组 `{ "memories": [] }` 与非 JSON/截断/格式错误，避免解析失败时误推进游标导致漏提。 */
function parseMemoriesStrict(text: string): { ok: true; items: ParsedMemoryDraft[] } | { ok: false; reason: string } {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return { ok: false, reason: 'missing_json_object' };
  }
  try {
    const raw = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    const outer = extractedMemoriesSchema.safeParse(raw);
    if (!outer.success) return { ok: false, reason: 'invalid_memories_schema' };
    const out: ParsedMemoryDraft[] = [];
    for (const item of outer.data.memories) {
      const parsed = extractedMemorySchema.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return { ok: true, items: out };
  } catch {
    return { ok: false, reason: 'json_parse_error' };
  }
}

async function writeRunReceipt(input: {
  tenantId: string;
  jobId: string;
  conversationId: string;
  assistantMessageId: string;
  outcome: 'extracted' | 'skipped' | 'no_candidates' | 'duplicate' | 'failed';
  reason: string;
  fromMessageId?: string | null;
  toMessageId?: string | null;
  extractedCount?: number;
}): Promise<void> {
  await query(
    `INSERT INTO memory_extraction_runs(
       id, tenant_id, job_id, conversation_id, assistant_message_id, outcome, reason,
       from_message_id, to_message_id, extracted_count
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (job_id) WHERE job_id IS NOT NULL DO NOTHING`,
    [
      newId(),
      input.tenantId,
      input.jobId,
      input.conversationId,
      input.assistantMessageId,
      input.outcome,
      input.reason,
      input.fromMessageId ?? null,
      input.toMessageId ?? null,
      input.extractedCount ?? 0,
    ],
  );
}

async function advanceProgress(input: {
  tenantId: string;
  conversationId: string;
  visibilityScope: string;
  groupKey: string;
  agentId: string;
  userId: string;
  lastMessageId: string;
  lastCreatedAt: Date;
  processedDelta: number;
  outcome: string;
  reason: string;
}): Promise<void> {
  await query(
    `INSERT INTO memory_extraction_progress(
       tenant_id, conversation_id, visibility_scope, group_key, agent_id, user_id,
       last_message_id, last_created_at, processed_count, last_outcome, last_reason, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())
     ON CONFLICT (tenant_id, conversation_id, visibility_scope, group_key) DO UPDATE SET
       last_message_id=EXCLUDED.last_message_id,
       last_created_at=EXCLUDED.last_created_at,
       processed_count=memory_extraction_progress.processed_count + EXCLUDED.processed_count,
       last_outcome=EXCLUDED.last_outcome,
       last_reason=EXCLUDED.last_reason,
       updated_at=now()`,
    [
      input.tenantId,
      input.conversationId,
      input.visibilityScope,
      input.groupKey,
      input.agentId,
      input.userId,
      input.lastMessageId,
      input.lastCreatedAt,
      Math.max(0, input.processedDelta),
      input.outcome,
      input.reason,
    ],
  );
}

export async function handleMemoryExtractJob(job: JobLike): Promise<void> {
  const payload = (job.payload ?? {}) as ExtractPayload;
  if (!payload.conversationId || !payload.assistantMessageId) {
    throw new NonRetryable('memory.extract 缺少 conversationId/assistantMessageId');
  }
  const conversationId = payload.conversationId;
  const assistantMessageId = payload.assistantMessageId;

  // 幂等：成功/已解释跳过/无候选的回执直接返回，重投不重复调用模型。
  const priorReceipt = await query<{ outcome: string }>(
    `SELECT outcome FROM memory_extraction_runs WHERE job_id=$1 AND outcome IN ('extracted','skipped','no_candidates') LIMIT 1`,
    [job.id],
  );
  if (priorReceipt.rows[0]) return;
  const existing = await query(
    `SELECT 1 FROM memory_records
     WHERE tenant_id=$1 AND evidence_refs @> $2::jsonb LIMIT 1`,
    [job.tenant_id, JSON.stringify([assistantMessageId])],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    await writeRunReceipt({
      tenantId: job.tenant_id,
      jobId: job.id,
      conversationId,
      assistantMessageId,
      outcome: 'duplicate',
      reason: 'evidence_already_extracted',
    }).catch(() => undefined);
    return;
  }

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
    [assistantMessageId, conversationId, job.tenant_id],
  );
  const conv = ctx.rows[0];
  if (!conv) throw new NonRetryable('会话不存在或已删除');
  const derivedVis = conv.visibility_scope === 'group' ? 'group' : 'private';
  const groupKey = derivedVis === 'group' ? (conv.group_id ?? '') : '';

  const progressRes = await query<{
    last_message_id: string | null;
    last_created_at: Date | null;
    processed_count: number;
  }>(
    `SELECT last_message_id, last_created_at, processed_count
     FROM memory_extraction_progress
     WHERE tenant_id=$1 AND conversation_id=$2 AND visibility_scope=$3 AND group_key=$4`,
    [job.tenant_id, conversationId, derivedVis, groupKey],
  );
  const progress = progressRes.rows[0];
  const visSql =
    derivedVis === 'group'
      ? ` AND m.visibility_scope='group' AND m.group_id=$3`
      : ` AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)`;
  const visParam = derivedVis === 'group' ? conv.group_id ?? '' : conv.owner_user_id ?? conv.user_id;
  const messageParams: unknown[] = [conversationId, job.tenant_id, visParam, assistantMessageId];
  let cursorSql = '';
  if (progress?.last_created_at) {
    messageParams.push(progress.last_created_at, progress.last_message_id ?? '00000000-0000-0000-0000-000000000000');
    cursorSql = ` AND (m.created_at > $5::timestamptz OR (m.created_at = $5::timestamptz AND m.id > $6::uuid))`;
  }
  // R06：按时间正序读取进度游标之后的最老连续区间，避免只取最后 12 条导致多轮跳过更早消息。
  const messagesRes = await query<{ id: string; role: string; content: string; meta: Record<string, unknown> | null; created_at: Date }>(
    `SELECT m.id, m.role, m.content, m.meta, m.created_at FROM messages m
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND m.deleted_at IS NULL${visSql}
       AND m.role IN ('user', 'assistant')
       AND COALESCE((m.meta->>'synthetic')::boolean, false) = false
       AND COALESCE((m.meta->>'skipMemoryExtract')::boolean, false) = false
       AND COALESCE((m.meta->>'technicalOnly')::boolean, false) = false
       AND COALESCE(m.meta->>'inputProvenance', '') NOT IN ('system_context','agent_inference')
       AND m.created_at <= (SELECT m2.created_at FROM messages m2 WHERE m2.id=$4 AND m2.conversation_id=$1 AND m2.tenant_id=$2)
       ${cursorSql}
     ORDER BY m.created_at ASC, m.id ASC LIMIT 200`,
    messageParams,
  );
  const ordered = messagesRes.rows;
  const progressAt = progress?.last_created_at ? new Date(progress.last_created_at).getTime() : null;
  const isNew = (m: { id: string; created_at: Date }) => {
    if (progressAt === null) return true;
    const t = new Date(m.created_at).getTime();
    if (t > progressAt) return true;
    if (t < progressAt) return false;
    return progress?.last_message_id ? m.id > progress.last_message_id : true;
  };
  const newMessages = ordered.filter(isNew);
  if (newMessages.length === 0) {
    await writeRunReceipt({
      tenantId: job.tenant_id,
      jobId: job.id,
      conversationId,
      assistantMessageId,
      outcome: 'skipped',
      reason: 'no_new_messages',
      toMessageId: progress?.last_message_id ?? null,
    });
    return;
  }

  const firstNew = newMessages[0]!;
  const lastNew = newMessages[newMessages.length - 1]!;
  const decision = decideMemoryExtraction({
    userTexts: newMessages.filter((m) => m.role === 'user').map((m) => m.content),
    now: new Date(),
    oldestPendingAt: new Date(firstNew.created_at),
  });
  if (!decision.shouldExtract) {
    await writeRunReceipt({
      tenantId: job.tenant_id,
      jobId: job.id,
      conversationId,
      assistantMessageId,
      outcome: 'skipped',
      reason: decision.reason,
      fromMessageId: firstNew.id,
      toMessageId: lastNew.id,
    });
    if (decision.greetingOnly) {
      await advanceProgress({
        tenantId: job.tenant_id,
        conversationId,
        visibilityScope: derivedVis,
        groupKey,
        agentId: conv.agent_id,
        userId: conv.user_id,
        lastMessageId: lastNew.id,
        lastCreatedAt: lastNew.created_at,
        processedDelta: newMessages.length,
        outcome: 'skipped',
        reason: decision.reason,
      });
    }
    await writeAudit(
      { query } as unknown as Parameters<typeof writeAudit>[0],
      {
        tenantId: job.tenant_id,
        actorType: 'system',
        actorId: 'worker',
        action: 'memory.extract.skipped',
        targetType: 'conversation',
        targetId: conversationId,
        outcome: 'denied',
        reasonCode: decision.reason,
        metadata: { jobId: job.id, count: newMessages.length },
      },
    ).catch(() => undefined);
    return;
  }

  // M15.5.2 FIX-029：技术失败/工具日志/状态机文本不进入记忆提取 transcript，防止再次污染记忆。
  const transcriptMessages = ordered.filter((m) => !(m.role === 'assistant' && isTechnicalContaminationText(m.content)));
  const isInferredUserMessage = (m: { role: string; meta?: Record<string, unknown> | null }) => {
    const meta = (m.meta ?? {}) as Record<string, unknown>;
    const provenance = String(meta.inputProvenance ?? '');
    return m.role === 'user' && (provenance === 'agent_inference' || Boolean(meta.transcriptionOf) || meta.mediaDerived === true);
  };
  // 正式记忆的引文只能来自本轮新增的用户明确输入（不把语音转写/推断当作用户明确陈述）。
  const newExplicitUserText = newMessages
    .filter((m) => m.role === 'user' && !isInferredUserMessage(m))
    .map((m) => m.content)
    .join('\n');
  const newUserMessages = newMessages.filter((m) => m.role === 'user');
  const allNewUserInferred = newUserMessages.length > 0 && newUserMessages.every(isInferredUserMessage);
  const transcript = transcriptMessages
    .map((m) => {
      const isInferred = isInferredUserMessage(m);
      const label = isInferred ? 'user(语音转写/推断，非用户明确陈述)' : m.role;
      const prefix = isNew(m) ? '[新增]' : '[已处理前文，仅用于消歧]';
      const content = messageContentForPromptSlice(m.role, m.content, 1000);
      return `${prefix} ${label}: ${content}`;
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
        priorityClass: 'background',
        correlationId: job.correlation_id ?? job.id,
      },
      {
        taskType: 'memory_extraction',
        messages: [
          {
            role: 'system',
            content:
              '你是记忆质量治理后的记忆提取器。只从标为“[新增]”的对话中提取具有明确长期价值的可靠信息；标为“[已处理前文，仅用于消歧]”的内容不得重复提取或写成新事实。' +
              '先判断长期价值：普通玩笑、调侃、假设/角色扮演、临时情绪、天气问候、一次性的短期情境不要提取（不要每轮都产生记忆）；' +
              '但具有明确长期价值的可靠信息（身份事实、稳定偏好、明确约定、重要经历、长期认知）在单次清晰表达后即可提取，不设机械的最低出现次数。' +
              '只输出 JSON：{"memories":[{"content":"...","memoryType":"preference|semantic|episodic|procedural|relationship",' +
              '"semanticKind":"objective_fact|user_statement|behavior_observation|agent_inference|user_preference|agent_preference|mutual_agreement|shared_experience",' +
              '"longTermValue":"temporary_chitchat|short_term_context|important_experience|stable_preference|identity_fact|relationship_agreement|long_term_cognition",' +
              '"evidenceQuote":"本轮[新增]用户原文中的逐字引文（不超过80字）","explicitAgreement":false,"tentative":false}]}；' +
              '没有值得保存的内容时输出 {"memories":[]}。不要输出其他文字。' +
              '规则：1) 每条必须是客观事实/用户明确陈述/行为观察/用户偏好/双方明确约定/实际共同经历之一，不得把推断与客观事实混写；心理动机、性格归因、猜测必须单独一条且 semanticKind=agent_inference、tentative=true。' +
              '2) 单方面表达（如开玩笑式约会邀请、称呼、期望）不得写成 mutual_agreement；只有双方在对话中明确约定才可 semanticKind=mutual_agreement 且 explicitAgreement=true。' +
              '3) evidenceQuote 必须逐字来自本轮[新增]用户消息；没有可靠引文时不要以确定性事实输出。' +
              '4) 标注为“语音转写/推断”的内容不是用户明确陈述，只能作为低置信参考并 semanticKind=agent_inference、tentative=true，不得写成确定性用户事实；纯画面系统占位不参与记忆提取。' +
              '5) 工具执行失败、错误码、ActionProposal、状态机迁移、技术日志、插件调用失败等属于技术事件，不是用户个人经历或关系事实，绝不要提取为记忆。' +
              '6) 不要输出对他人的心理诊断或未经支持的因果推断；不要根据亲昵称呼或互动频率推断关系状态。',
          },
          { role: 'user', content: transcript },
        ],
      },
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      await writeRunReceipt({
        tenantId: job.tenant_id,
        jobId: job.id,
        conversationId,
        assistantMessageId,
        outcome: 'skipped',
        reason: 'consent_required',
        fromMessageId: firstNew.id,
        toMessageId: lastNew.id,
      }).catch(() => undefined);
      logger.info('跳过记忆提取：缺少模型同意', { conversationId });
      return;
    }
    throw err;
  }

  const parsedOut = parseMemoriesStrict(result.text);
  if (!parsedOut.ok) {
    // F019：模型返回截断/非 JSON/非法结构不得静默当作空结果并推进游标，写 failed 回执并抛可重试错误。
    await writeRunReceipt({
      tenantId: job.tenant_id,
      jobId: job.id,
      conversationId,
      assistantMessageId,
      outcome: 'failed',
      reason: `parse_failed:${parsedOut.reason}`,
      fromMessageId: firstNew.id,
      toMessageId: lastNew.id,
      extractedCount: 0,
    }).catch(() => undefined);
    throw new AppError('PROVIDER_INVALID_OUTPUT', `记忆抽取输出解析失败（${parsedOut.reason}），未推进游标`, {
      retryable: true,
    });
  }
  const rawCandidates = parsedOut.items.filter((c) => !isTechnicalContaminationText(c.content));
  let conflicted = 0;
  let acceptedCount = 0;
  const qualityRejected: Record<string, number> = {};
  const actions: string[] = [];
  if (rawCandidates.length > 0) {
    await withTransaction(async (client) => {
      // F015：区分批次 provenance（sourceRefs）与单条候选的直接证据（evidenceRefs），不把无关消息一股脑挂为直接证据。
      const batchSourceRefs = Array.from(new Set([assistantMessageId, ...newMessages.map((m) => m.id)]));
      for (const c of rawCandidates) {
        const matchedMsgIds = c.evidenceQuote
          ? newMessages
              .filter((m) => m.role === 'user' && isEvidenceQuoteInTranscript(c.evidenceQuote, String(m.content ?? '')))
              .map((m) => m.id)
          : [];
        const directEvidenceRefs = matchedMsgIds.length > 0
          ? Array.from(new Set(matchedMsgIds))
          : Array.from(new Set([assistantMessageId, ...(newMessages.length > 0 ? [newMessages[newMessages.length - 1]!.id] : [])]));
        // FIX-052：混合的心理动机推断与客观事实拆开保存；推断只作为 agent_inference 候选。
        const explicitKind = c.semanticKind ? inferSemanticKind({ content: c.content, memoryType: c.memoryType, explicit: c.semanticKind }) : undefined;
        const split = explicitKind === 'agent_inference'
          ? { facts: [] as string[], inferences: [c.content] }
          : splitFactAndInference(c.content);
        const drafts: Array<{ content: string; semanticKind?: SemanticKind; inferenceDraft: boolean }> = [];
        for (const fact of split.facts) drafts.push({ content: fact, semanticKind: explicitKind, inferenceDraft: false });
        for (const inf of split.inferences) drafts.push({ content: inf, semanticKind: 'agent_inference', inferenceDraft: true });
        if (drafts.length === 0) drafts.push({ content: c.content, semanticKind: explicitKind, inferenceDraft: false });
        for (const d of drafts) {
          const quoteVerified = d.inferenceDraft
            ? false
            : Boolean(c.evidenceQuote && isEvidenceQuoteInTranscript(c.evidenceQuote, newExplicitUserText));
          const assessment = assessMemoryDraft({
            content: d.content,
            memoryType: c.memoryType,
            semanticKind: d.inferenceDraft ? 'agent_inference' : d.semanticKind,
            longTermValue: c.longTermValue,
            evidenceQuote: c.evidenceQuote ?? null,
            quoteVerified,
            explicitAgreement: c.explicitAgreement === true,
            fromTranscriptionOrInference: c.tentative === true || allNewUserInferred,
          });
          if (!assessment.accept) {
            qualityRejected[assessment.reason] = (qualityRejected[assessment.reason] ?? 0) + 1;
            continue;
          }
          const res = await createMemoryCandidate(client, {
            tenantId: job.tenant_id,
            agentId: conv.agent_id,
            userId: conv.user_id,
            content: d.content,
            memoryType: c.memoryType,
            evidenceRefs: directEvidenceRefs,
            sourceRefs: batchSourceRefs,
            visibilityScope: derivedVis,
            groupId: derivedVis === 'group' ? conv.group_id : null,
            semanticKind: assessment.semanticKind,
            formal: assessment.formal,
            provenanceType: assessment.provenanceType,
            provenanceSource: assessment.provenanceSource,
            epistemicStatus: assessment.epistemicStatus,
            confidence: assessment.confidence,
            subjectRole: assessment.subjectRole,
            speakerRole: assessment.speakerRole,
            actorRole: assessment.actorRole,
          } as Parameters<typeof createMemoryCandidate>[1]);
          if (res) {
            if (res.action !== 'ignored_unverified_duplicate') acceptedCount += 1;
            if (res.conflicted) conflicted += 1;
            actions.push(res.action ?? 'created');
          }
        }
      }
    });
  }
  if (Object.keys(qualityRejected).length > 0) {
    await writeAudit({ query } as unknown as Parameters<typeof writeAudit>[0], {
      tenantId: job.tenant_id,
      actorType: 'system',
      actorId: 'worker',
      action: 'memory.extract.quality_filtered',
      targetType: 'conversation',
      targetId: conversationId,
      outcome: 'denied',
      reasonCode: 'MEMORY_QUALITY_GATE',
      metadata: { jobId: job.id, rejected: qualityRejected, accepted: acceptedCount, actions },
    }).catch(() => undefined);
  }
  await advanceProgress({
    tenantId: job.tenant_id,
    conversationId,
    visibilityScope: derivedVis,
    groupKey,
    agentId: conv.agent_id,
    userId: conv.user_id,
    lastMessageId: lastNew.id,
    lastCreatedAt: lastNew.created_at,
    processedDelta: newMessages.length,
    outcome: acceptedCount > 0 ? 'extracted' : 'no_candidates',
    reason: Object.keys(qualityRejected).length > 0 && acceptedCount === 0 ? 'quality_gate_filtered' : decision.reason,
  });
  await writeRunReceipt({
    tenantId: job.tenant_id,
    jobId: job.id,
    conversationId,
    assistantMessageId,
    outcome: acceptedCount > 0 ? 'extracted' : 'no_candidates',
    reason: Object.keys(qualityRejected).length > 0 && acceptedCount === 0 ? 'quality_gate_filtered' : decision.reason,
    fromMessageId: firstNew.id,
    toMessageId: lastNew.id,
    extractedCount: acceptedCount,
  });
  logger.info('记忆候选已生成', { accepted: acceptedCount, raw: rawCandidates.length, conflicted, qualityRejected, actions, jobId: job.id });
}