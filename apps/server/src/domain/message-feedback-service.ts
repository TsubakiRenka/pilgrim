import type { CreateMessageFeedbackInput } from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { createMemoryCandidate, createProposalInTx } from './proposal-service.js';
import { sanitizeFeedbackText } from './feedback-service.js';

export async function submitMessageFeedback(
  tenantId: string,
  actor: { userId: string; agentId?: string | null; correlationId?: string | null },
  messageId: string,
  input: CreateMessageFeedbackInput,
): Promise<Record<string, unknown>> {
  if (!isUuid(messageId)) throw AppError.validation('消息 ID 非法');
  const msg = await query<{ id: string; agent_id: string; user_id: string; conversation_id: string; role: string }>(
    `SELECT m.id, c.agent_id, c.user_id, m.conversation_id, m.role
     FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     WHERE m.id=$1 AND m.tenant_id=$2 AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
    [messageId, tenantId],
  );
  const row = msg.rows[0];
  if (!row) throw AppError.notFound('消息不存在');
  if (row.user_id !== actor.userId) throw AppError.forbidden('只能对自己会话中的消息反馈');
  if (!['assistant', 'user'].includes(row.role)) throw AppError.validation('该消息不支持反馈');
  const noteRedacted = input.note ? sanitizeFeedbackText(input.note, 300) : null;
  const id = newId();
  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO message_feedback(
         id, tenant_id, agent_id, user_id, conversation_id, message_id, signal, note_redacted, confidence, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0.35,'pending')`,
      [id, tenantId, row.agent_id, actor.userId, row.conversation_id, messageId, input.signal, noteRedacted],
    );
    const job = await enqueueJob(client, {
      tenantId,
      jobType: 'feedback.apply',
      idempotencyKey: `message-feedback-job:${id}`,
      payload: {
        tenantId,
        feedbackId: id,
        agentId: row.agent_id,
        userId: row.user_id,
        correlationId: isUuid(actor.correlationId) ? actor.correlationId : null,
      },
      aggregateId: id,
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'message_feedback.submit',
      targetType: 'message_feedback',
      targetId: id,
      outcome: 'success',
      correlationId: isUuid(actor.correlationId) ? actor.correlationId : null,
      // 审计最小化：不记录反馈原文
      metadata: { messageId, signal: input.signal, hasNote: !!input.note },
    });
    return {
      id,
      messageId,
      signal: input.signal,
      status: 'pending',
      jobId: job === true,
    };
  });
}

/** feedback.apply 消息级反馈分支：映射到 memory 候选（confidence=0.35）与兴趣提案，不写入知识/不直接改身份。 */
/**
 * A4：按原始 signal 生成反馈记忆摘要；备注只作为“补充”，绝不覆盖或反转信号语义。
 * 导出为纯函数便于单测覆盖 positive/negative/correction/preference 有/无备注。
 */
export function buildFeedbackMemory(
  signal: string,
  messageId: string,
  noteRaw?: string | null,
): { content: string; memoryType: string } {
  const shortId = messageId.slice(-8);
  const note = (noteRaw ?? '').trim();
  const signalSummary: Record<string, string> = {
    positive: `认可助手消息 ${shortId} 的回复`,
    negative: `对助手消息 ${shortId} 的回复表达不满`,
    correction: `纠正助手消息 ${shortId} 中的说法`,
    preference: `针对助手消息 ${shortId} 说明了自己的偏好`,
  };
  const summary = signalSummary[signal] ?? `对助手消息 ${shortId} 提供了反馈（${signal}）`;
  const memoryType = signal === 'negative' || signal === 'correction' ? 'procedural' : 'preference';
  const content = sanitizeFeedbackText(`用户${summary}${note ? `；补充：${note}` : '。'}`, 600);
  return { content, memoryType };
}

export async function applyMessageFeedback(
  tenantId: string,
  feedbackId: string,
  agentId: string,
  userId: string,
  correlationId?: string | null,
): Promise<Record<string, unknown>> {
  if (!isUuid(feedbackId)) throw AppError.validation('feedbackId 非法');
  const base = await query<{
    id: string;
    message_id: string;
    conversation_id: string;
    signal: string;
    note_redacted: string | null;
    status: string;
  }>(
    `SELECT id, message_id, conversation_id, signal, note_redacted, status
     FROM message_feedback WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [feedbackId, tenantId, agentId, userId],
  );
  const fb = base.rows[0];
  if (!fb) return { applied: false, skipped: 'not_found' };
  if (fb.status === 'applied') return { applied: false, duplicate: true };

  const applied = await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `message-feedback:${tenantId}:${feedbackId}`,
    ]);
    const prior = await client.query(
      `SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, `message-feedback-applied:${feedbackId}`],
    );
    if (prior.rows[0]) return { applied: false, duplicate: true };
    const cur = await client.query<{ status: string }>(
      `SELECT status FROM message_feedback WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [feedbackId, tenantId],
    );
    if (cur.rows[0]?.status === 'applied') return { applied: false, duplicate: true };

    const note = (fb.note_redacted ?? '').trim();
    const { content, memoryType } = buildFeedbackMemory(fb.signal, fb.message_id, fb.note_redacted);
    const mem = await createMemoryCandidate(client, {
      tenantId,
      agentId,
      userId,
      content,
      memoryType,
      evidenceRefs: [fb.message_id],
      provenanceType: 'user_assertion',
      sourceRefs: [`message_feedback:${feedbackId}`],
      confidence: 0.35,
    });
    if (mem?.id) {
      // 反馈形成的记忆默认仅本人私有可见域（如列存在）。
      await client.query(
        `UPDATE memory_records SET visibility_scope='private', owner_user_id=$4
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3`,
        [mem.id, tenantId, agentId, userId],
      );
    }
    let proposalId: string | null = null;
    if (['preference', 'positive'].includes(fb.signal) && fb.note_redacted) {
      // 与记忆候选/反馈应用同事务：提案失败整体回滚并由 Worker 重试，不能静默丢失。
      const topicKey = `feedback-${feedbackId.replace(/-/g, '').slice(0, 16)}`;
      const proposal = await createProposalInTx(
        client,
        tenantId,
        agentId,
        userId,
        {
          targetType: 'interest',
          operation: 'add',
          proposedPatch: { topicKey, displayName: `用户偏好：${fb.note_redacted.slice(0, 80)}`, state: 'discovered' },
          evidenceRefs: [fb.message_id, `message_feedback:${feedbackId}`],
          confidence: 0.35,
          rationale: '来自消息级反馈的候选兴趣提案（待审批）',
          idempotencyKey: `message-feedback-interest:${feedbackId}`,
          actorType: 'agent_runtime',
          actorId: 'feedback.apply',
        },
        isUuid(correlationId) ? String(correlationId) : undefined,
      );
      proposalId = String((proposal as Record<string, unknown>).id ?? '') || null;
    }
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: isUuid(correlationId) ? correlationId : null,
      eventType: 'feedback.applied',
      aggregateType: 'message_feedback',
      aggregateId: feedbackId,
      aggregateVersion: 1,
      idempotencyKey: `message-feedback-applied:${feedbackId}`,
      payload: { messageId: fb.message_id, signal: fb.signal, memoryId: mem?.id ?? null, proposalId },
    });
    await client.query(
      `UPDATE message_feedback SET status='applied', applied_at=now(), applied_refs=$3::jsonb
       WHERE id=$1 AND tenant_id=$2`,
      [feedbackId, tenantId, JSON.stringify([mem?.id, proposalId].filter(Boolean))],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'worker',
      action: 'feedback.apply_message',
      targetType: 'message_feedback',
      targetId: feedbackId,
      outcome: 'success',
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { messageId: fb.message_id, signal: fb.signal, memoryId: mem?.id ?? null, hasNote: !!note },
    });
    return { applied: true, memoryId: mem?.id ?? null, proposalId };
  });

  // 反馈应用与兴趣提案已在同一事务提交；这里不再吞掉任何提案异常。
  return applied as { applied?: boolean; memoryId?: string | null; proposalId?: string | null; duplicate?: boolean };
}