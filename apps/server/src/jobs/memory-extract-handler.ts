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

const extractedMemorySchema = z.object({
  content: z.string().trim().min(1).max(2000),
  memoryType: z.enum(['episodic', 'semantic', 'procedural', 'preference', 'relationship']).catch('semantic'),
});
const extractedMemoriesSchema = z.object({ memories: z.array(z.unknown()).max(20).default([]) });

function parseMemories(text: string): { content: string; memoryType: string }[] {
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
    }
    return out;
  } catch {
    return [];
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

  const transcript = ordered
    .map((m) => {
      const meta = (m.meta ?? {}) as Record<string, unknown>;
      const provenance = String(meta.inputProvenance ?? '');
      const isInferred =
        m.role === 'user' &&
        (provenance === 'agent_inference' || Boolean(meta.transcriptionOf) || meta.mediaDerived === true);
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
              '你是记忆提取器。只从标为“[新增]”的对话中提取值得长期保存的用户事实、偏好、关系信息；标为“[已处理前文，仅用于消歧]”的内容不得重复提取或写成新事实。' +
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

  const candidates = parseMemories(result.text);
  let conflicted = 0;
  if (candidates.length > 0) {
    await withTransaction(async (client) => {
      const evidenceRefs = Array.from(new Set([assistantMessageId, ...newMessages.map((m) => m.id)]));
      for (const c of candidates) {
        const res = await createMemoryCandidate(client, {
          tenantId: job.tenant_id,
          agentId: conv.agent_id,
          userId: conv.user_id,
          content: c.content,
          memoryType: c.memoryType,
          evidenceRefs,
          visibilityScope: derivedVis,
          groupId: derivedVis === 'group' ? conv.group_id : null,
        });
        if (res?.conflicted) conflicted++;
      }
    });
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
    outcome: candidates.length > 0 ? 'extracted' : 'no_candidates',
    reason: decision.reason,
  });
  await writeRunReceipt({
    tenantId: job.tenant_id,
    jobId: job.id,
    conversationId,
    assistantMessageId,
    outcome: candidates.length > 0 ? 'extracted' : 'no_candidates',
    reason: decision.reason,
    fromMessageId: firstNew.id,
    toMessageId: lastNew.id,
    extractedCount: candidates.length,
  });
  logger.info('记忆候选已生成', { count: candidates.length, conflicted, jobId: job.id });
}