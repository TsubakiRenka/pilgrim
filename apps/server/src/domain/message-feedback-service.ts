import type pg from 'pg';
import type { CreateMessageFeedbackInput, PreferenceInput } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { createMemoryCandidate, createProposalInTx } from './proposal-service.js';
import { sanitizeFeedbackText } from './feedback-service.js';
import {
  normalizePreferenceInput,
  preferencePreview,
  type PreferenceCategory,
} from './preference-rules.js';
import { resolvePreferenceSubmissionInTx } from './preference-service.js';

type TxClient = pg.PoolClient;

interface MessageFeedbackRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  conversation_id: string;
  message_id: string;
  signal: string;
  note_redacted: string | null;
  confidence: number | string;
  status: string;
  applied_refs: unknown;
  created_at: Date | string;
  applied_at: Date | string | null;
  category: string | null;
  scope_kind: string | null;
  scope_key: string | null;
  explicit_request: boolean;
  target_kind: string | null;
  proposal_id: string | null;
  target_memory_id: string | null;
  client_request_id: string | null;
}

const FEEDBACK_COLUMNS = `id, tenant_id, agent_id, user_id, conversation_id, message_id, signal,
  note_redacted, confidence, status, applied_refs, created_at, applied_at, category, scope_kind,
  scope_key, explicit_request, target_kind, proposal_id, target_memory_id, client_request_id`;

const STATUS_LABELS: Record<string, string> = {
  applied: '已生效',
  awaiting_confirmation: '待确认',
  pending: '待处理',
  rejected: '已拒绝',
  skipped: '已跳过',
  failed: '失败',
};

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function mapFeedbackRow(r: MessageFeedbackRow) {
  return {
    id: r.id,
    messageId: r.message_id,
    conversationId: r.conversation_id,
    signal: r.signal,
    noteRedacted: r.note_redacted,
    confidence: Number(r.confidence),
    status: r.status,
    statusLabel: STATUS_LABELS[r.status] ?? r.status,
    appliedRefs: Array.isArray(r.applied_refs) ? r.applied_refs : [],
    createdAt: iso(r.created_at),
    appliedAt: iso(r.applied_at),
    category: r.category,
    scopeKind: r.scope_kind,
    scopeKey: r.scope_key,
    explicitRequest: r.explicit_request === true,
    targetKind: r.target_kind,
    proposalId: r.proposal_id,
    targetMemoryId: r.target_memory_id,
    clientRequestId: r.client_request_id,
  };
}

async function loadExistingFeedbackResponse(
  client: TxClient,
  row: MessageFeedbackRow,
  messageId: string,
): Promise<Record<string, unknown>> {
  const feedback = mapFeedbackRow(row);
  if (!row.proposal_id) {
    return { feedback };
  }
  const pRes = await client.query<{ id: string; proposed_patch: Record<string, unknown>; state: string }>(
    `SELECT id, proposed_patch, state FROM reflection_proposals
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [row.proposal_id, row.tenant_id, row.agent_id, row.user_id],
  );
  const proposal = pRes.rows[0];
  if (!proposal) return { feedback };
  const patch = proposal.proposed_patch ?? {};
  let preview: { before: string | null; after: string } | undefined;
  if (row.target_kind === 'preference' || row.signal === 'preference') {
    preview = preferencePreview(
      typeof patch.previousStatement === 'string' ? patch.previousStatement : null,
      typeof patch.statement === 'string' ? patch.statement : '',
    );
  } else if (row.target_kind === 'memory' && row.target_memory_id) {
    const corr = await client.query<{ old_content: string }>(
      `SELECT old_content FROM memory_corrections
       WHERE tenant_id=$1 AND proposal_id=$2 AND memory_id=$3
       ORDER BY created_at DESC LIMIT 1`,
      [row.tenant_id, row.proposal_id, row.target_memory_id],
    );
    if (corr.rows[0]) {
      preview = preferencePreview(
        corr.rows[0].old_content,
        typeof patch.correctedContent === 'string' ? patch.correctedContent : '',
      );
    } else {
      const mem = await client.query<{ content: string }>(
        `SELECT content FROM memory_records WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
        [row.target_memory_id, row.tenant_id],
      );
      preview = preferencePreview(
        mem.rows[0]?.content ?? null,
        typeof patch.correctedContent === 'string' ? patch.correctedContent : '',
      );
    }
  }
  return {
    feedback,
    proposal: {
      id: proposal.id,
      state: proposal.state,
      proposedPatch: proposal.proposed_patch,
    },
    ...(preview ? { preview } : {}),
  };
}

function validatePreferenceConversationVisible(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  input: PreferenceInput,
  normalized: ReturnType<typeof normalizePreferenceInput>,
): void {
  if (normalized.scopeKind !== 'conversation') return;
  if (!normalized.scopeKey) throw AppError.validation('conversation 范围缺少 scopeKey');
  void input;
  void client;
  void tenantId;
  void agentId;
  void userId;
}

export async function submitMessageFeedback(
  tenantId: string,
  actor: { userId: string; agentId?: string | null; correlationId?: string | null },
  messageId: string,
  input: CreateMessageFeedbackInput,
): Promise<Record<string, unknown>> {
  if (!isUuid(messageId)) throw AppError.validation('消息 ID 非法');
  const msgRes = await query<{
    id: string;
    agent_id: string;
    user_id: string;
    conversation_id: string;
    role: string;
  }>(
    `SELECT m.id, c.agent_id, c.user_id, m.conversation_id, m.role
     FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     WHERE m.id=$1 AND m.tenant_id=$2 AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
    [messageId, tenantId],
  );
  const row = msgRes.rows[0];
  if (!row) throw AppError.notFound('消息不存在');
  if (row.user_id !== actor.userId) throw AppError.notFound('消息不存在');
  if (actor.agentId && row.agent_id !== actor.agentId) throw AppError.notFound('消息不存在');
  if (!['assistant', 'user'].includes(row.role)) throw AppError.validation('该消息不支持反馈');

  const noteRaw = typeof input.note === 'string' ? input.note.trim() : '';
  const noteRedacted = noteRaw.length > 0 ? sanitizeFeedbackText(noteRaw, 300) : null;
  const hasNote = !!noteRedacted && noteRedacted.length > 0;
  const correlationId = isUuid(actor.correlationId) ? actor.correlationId : null;
  const signal = input.signal;

  if (signal === 'positive' || signal === 'negative') {
    if (input.preference || input.correction) {
      throw AppError.validation('普通赞/踩不支持偏好或纠正字段');
    }
    return withTransaction(async (client) => {
      if (input.clientRequestId) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `message-feedback-req:${tenantId}:${row.agent_id}:${actor.userId}:${input.clientRequestId}`,
        ]);
        const existing = await client.query<MessageFeedbackRow>(
          `SELECT ${FEEDBACK_COLUMNS} FROM message_feedback
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND client_request_id=$4`,
          [tenantId, row.agent_id, actor.userId, input.clientRequestId],
        );
        if (existing.rows[0]) {
          return loadExistingFeedbackResponse(client, existing.rows[0], messageId);
        }
      }
      const id = newId();
      const inserted = await client.query<MessageFeedbackRow>(
        `INSERT INTO message_feedback(
           id, tenant_id, agent_id, user_id, conversation_id, message_id, signal, note_redacted,
           confidence, status, applied_refs, applied_at, client_request_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0.35,$9,'[]'::jsonb,$10,$11)
         RETURNING ${FEEDBACK_COLUMNS}`,
        [
          id,
          tenantId,
          row.agent_id,
          actor.userId,
          row.conversation_id,
          messageId,
          signal,
          noteRedacted,
          hasNote ? 'pending' : 'applied',
          hasNote ? null : new Date(),
          input.clientRequestId ?? null,
        ],
      );
      let jobEnqueued = false;
      if (hasNote) {
        const job = await enqueueJob(client, {
          tenantId,
          jobType: 'feedback.apply',
          idempotencyKey: `message-feedback-job:${id}`,
          payload: {
            tenantId,
            feedbackId: id,
            agentId: row.agent_id,
            userId: row.user_id,
            correlationId,
          },
          aggregateId: id,
        });
        jobEnqueued = job === true;
      }
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'message_feedback.submit',
        targetType: 'message_feedback',
        targetId: id,
        outcome: 'success',
        correlationId,
        // 审计最小化：只记录 id/signal/状态，不记录反馈原文/说明。
        metadata: {
          messageId,
          signal,
          hasNote,
          status: hasNote ? 'pending' : 'applied',
        },
      });
      return {
        feedback: { ...mapFeedbackRow(inserted.rows[0]!), jobEnqueued },
      };
    });
  }

  if (signal === 'preference') {
    if (!input.preference) throw AppError.validation('偏好反馈必须提供 preference 对象');
    if (input.correction) throw AppError.validation('偏好信号不支持 correction 字段');
    return submitStructuredFeedback({
      tenantId,
      actor,
      msg: row,
      messageId,
      signal,
      noteRedacted,
      clientRequestId: input.clientRequestId,
      correlationId,
      preference: input.preference,
      correctionTarget: 'preference',
    });
  }

  if (signal === 'correction') {
    if (!input.correction) throw AppError.validation('纠正反馈必须提供 correction 对象');
    if (input.correction.target === 'preference') {
      if (!input.preference) throw AppError.validation('偏好纠正必须同时提供 preference 对象');
      return submitStructuredFeedback({
        tenantId,
        actor,
        msg: row,
        messageId,
        signal,
        noteRedacted,
        clientRequestId: input.clientRequestId,
        correlationId,
        preference: input.preference,
        correctionTarget: 'preference',
      });
    }
    if (input.preference) throw AppError.validation('记忆纠正不能提供 preference 对象');
    const memoryId = input.correction.memoryId;
    const correctedContent = (input.correction.correctedContent ?? '').trim();
    if (!memoryId || !isUuid(memoryId)) throw AppError.validation('记忆纠正必须提供合法 memoryId');
    if (correctedContent.length < 1 || correctedContent.length > 4000) {
      throw AppError.validation('记忆纠正内容长度必须在 1–4000 字之间');
    }
    return submitMemoryCorrectionFeedback({
      tenantId,
      actor,
      msg: row,
      messageId,
      noteRedacted,
      hasNote,
      clientRequestId: input.clientRequestId,
      correlationId,
      memoryId,
      correctedContent,
    });
  }

  throw AppError.validation('不支持的反馈信号');
}

interface BaseStructuredArgs {
  tenantId: string;
  actor: { userId: string; agentId?: string | null; correlationId?: string | null };
  msg: { id: string; agent_id: string; user_id: string; conversation_id: string; role: string };
  messageId: string;
  noteRedacted: string | null;
  clientRequestId?: string;
  correlationId: string | null;
}

async function submitStructuredFeedback(
  args: BaseStructuredArgs & {
    signal: 'preference' | 'correction';
    preference: PreferenceInput;
    correctionTarget: 'preference';
  },
): Promise<Record<string, unknown>> {
  const { tenantId, actor, msg, messageId, noteRedacted, clientRequestId, correlationId } = args;
  return withTransaction(async (client) => {
    if (clientRequestId) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `message-feedback-req:${tenantId}:${msg.agent_id}:${actor.userId}:${clientRequestId}`,
      ]);
      const existing = await client.query<MessageFeedbackRow>(
        `SELECT ${FEEDBACK_COLUMNS} FROM message_feedback
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND client_request_id=$4`,
        [tenantId, msg.agent_id, actor.userId, clientRequestId],
      );
      if (existing.rows[0]) {
        return loadExistingFeedbackResponse(client, existing.rows[0], messageId);
      }
    }
    const normalized = normalizePreferenceInput({
      statement: args.preference.statement,
      category: args.preference.category,
      scopeKind: args.preference.scopeKind,
      scopeKey: args.preference.scopeKey ?? null,
    });
    if (normalized.scopeKind === 'conversation') {
      const visible = await client.query(
        `SELECT 1 FROM conversations
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
        [normalized.scopeKey, tenantId, msg.agent_id, actor.userId],
      );
      if (!visible.rows[0]) {
        throw AppError.validation('conversation 范围必须指向当前用户可见的会话');
      }
    }
    const draft = await resolvePreferenceSubmissionInTx(
      client,
      tenantId,
      msg.agent_id,
      actor.userId,
      args.preference,
    );
    const explicitRequest = args.preference.explicitRequest === true;
    const feedbackId = newId();
    const proposedPatch: Record<string, unknown> = {
      statement: draft.normalized.statement,
      category: draft.normalized.category,
      scopeKind: draft.normalized.scopeKind,
      scopeKey: draft.normalized.scopeKey,
      explicitRequest,
      baseVersionNo: draft.baseVersionNo,
      profileId: draft.profileId,
      profileKey: draft.profileKey,
      previousStatement: draft.previousStatement,
      feedbackId,
    };
    const proposal = await createProposalInTx(
      client,
      tenantId,
      msg.agent_id,
      actor.userId,
      {
        targetType: 'preference',
        operation: 'modify',
        proposedPatch,
        evidenceRefs: [messageId, `message_feedback:${feedbackId}`],
        confidence: 0.7,
        rationale: '来自消息级纠正/偏好反馈的待确认偏好版本提案',
        idempotencyKey:
          args.signal === 'correction'
            ? `message-feedback-pref-correction:${feedbackId}`
            : `message-feedback-preference:${feedbackId}`,
        actorType: 'user',
        actorId: actor.userId,
      },
      correlationId ?? undefined,
    );
    const proposalId = String((proposal as Record<string, unknown>).id);
    const inserted = await client.query<MessageFeedbackRow>(
      `INSERT INTO message_feedback(
         id, tenant_id, agent_id, user_id, conversation_id, message_id, signal, note_redacted,
         confidence, status, category, scope_kind, scope_key, explicit_request, target_kind,
         proposal_id, client_request_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0.35,'awaiting_confirmation',$9,$10,$11,$12,'preference',$13,$14)
       RETURNING ${FEEDBACK_COLUMNS}`,
      [
        feedbackId,
        tenantId,
        msg.agent_id,
        actor.userId,
        msg.conversation_id,
        messageId,
        args.signal,
        noteRedacted,
        draft.normalized.category,
        draft.normalized.scopeKind,
        draft.normalized.scopeKey,
        explicitRequest,
        proposalId,
        clientRequestId ?? null,
      ],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'message_feedback.submit',
      targetType: 'message_feedback',
      targetId: feedbackId,
      outcome: 'success',
      correlationId,
      metadata: {
        messageId,
        signal: args.signal,
        category: draft.normalized.category,
        scopeKind: draft.normalized.scopeKind,
        explicitRequest,
        targetKind: 'preference',
        status: 'awaiting_confirmation',
        proposalId,
        hasNote: !!noteRedacted,
      },
    });
    return {
      feedback: mapFeedbackRow(inserted.rows[0]!),
      proposal,
      preview: preferencePreview(draft.previousStatement, draft.normalized.statement),
    };
  });
}

async function submitMemoryCorrectionFeedback(
  args: BaseStructuredArgs & {
    memoryId: string;
    correctedContent: string;
    hasNote: boolean;
  },
): Promise<Record<string, unknown>> {
  const { tenantId, actor, msg, messageId, noteRedacted, clientRequestId, correlationId } = args;
  return withTransaction(async (client) => {
    if (clientRequestId) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `message-feedback-req:${tenantId}:${msg.agent_id}:${actor.userId}:${clientRequestId}`,
      ]);
      const existing = await client.query<MessageFeedbackRow>(
        `SELECT ${FEEDBACK_COLUMNS} FROM message_feedback
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND client_request_id=$4`,
        [tenantId, msg.agent_id, actor.userId, clientRequestId],
      );
      if (existing.rows[0]) {
        return loadExistingFeedbackResponse(client, existing.rows[0], messageId);
      }
    }
    const memRes = await client.query<{ id: string; content: string; version: number; status: string }>(
      `SELECT id, content, version, status FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND deleted_at IS NULL AND status <> 'tombstoned'`,
      [args.memoryId, tenantId, msg.agent_id, actor.userId],
    );
    const memory = memRes.rows[0];
    if (!memory) throw AppError.notFound('记忆不存在或不属于当前用户');
    const feedbackId = newId();
    const proposedPatch: Record<string, unknown> = {
      correction: true,
      memoryId: memory.id,
      correctedContent: args.correctedContent,
      ...(noteRedacted ? { reason: noteRedacted } : {}),
      baseMemoryVersion: Number(memory.version),
      feedbackId,
    };
    const proposal = await createProposalInTx(
      client,
      tenantId,
      msg.agent_id,
      actor.userId,
      {
        targetType: 'memory',
        operation: 'modify',
        proposedPatch,
        evidenceRefs: [messageId, `memory:${memory.id}`, `message_feedback:${feedbackId}`],
        confidence: 0.7,
        rationale: '来自消息级纠正反馈的记忆纠正提案（待确认）',
        idempotencyKey: `message-feedback-memory-correction:${feedbackId}`,
        actorType: 'user',
        actorId: actor.userId,
      },
      correlationId ?? undefined,
    );
    const proposalId = String((proposal as Record<string, unknown>).id);
    const inserted = await client.query<MessageFeedbackRow>(
      `INSERT INTO message_feedback(
         id, tenant_id, agent_id, user_id, conversation_id, message_id, signal, note_redacted,
         confidence, status, target_kind, proposal_id, target_memory_id, client_request_id
       ) VALUES ($1,$2,$3,$4,$5,$6,'correction',$7,0.35,'awaiting_confirmation','memory',$8,$9,$10)
       RETURNING ${FEEDBACK_COLUMNS}`,
      [
        feedbackId,
        tenantId,
        msg.agent_id,
        actor.userId,
        msg.conversation_id,
        messageId,
        noteRedacted,
        proposalId,
        memory.id,
        clientRequestId ?? null,
      ],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'message_feedback.submit',
      targetType: 'message_feedback',
      targetId: feedbackId,
      outcome: 'success',
      correlationId,
      metadata: {
        messageId,
        signal: 'correction',
        targetKind: 'memory',
        targetMemoryId: memory.id,
        status: 'awaiting_confirmation',
        proposalId,
        hasNote: !!noteRedacted,
      },
    });
    return {
      feedback: mapFeedbackRow(inserted.rows[0]!),
      proposal,
      preview: preferencePreview(memory.content, args.correctedContent),
    };
  });
}

/** applyMessageFeedback 兼容入口：无说明/结构化反馈均幂等跳过，不生成候选记忆或偏好。 */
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
    category: string | null;
    scope_kind: string | null;
    target_kind: string | null;
    target_memory_id: string | null;
    proposal_id: string | null;
  }>(
    `SELECT id, message_id, conversation_id, signal, note_redacted, status, category, scope_kind,
            target_kind, target_memory_id, proposal_id
     FROM message_feedback WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [feedbackId, tenantId, agentId, userId],
  );
  const fb = base.rows[0];
  if (!fb) return { applied: false, skipped: 'not_found' };
  if (fb.status === 'applied') return { applied: false, duplicate: true, status: 'applied' };
  if (fb.status !== 'pending') {
    return { applied: false, skipped: fb.status, status: fb.status };
  }
  // 结构化反馈只通过提案/确认流程生效；旧队列任务幂等跳过，避免重复处理。
  if (fb.signal === 'preference' || fb.signal === 'correction' || fb.target_kind || fb.proposal_id || fb.target_memory_id) {
    return { applied: false, skipped: 'structured_feedback' };
  }

  const note = (fb.note_redacted ?? '').trim();
  if (!note) {
    return withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `message-feedback:${tenantId}:${feedbackId}`,
      ]);
      const cur = await client.query<{ status: string }>(
        `SELECT status FROM message_feedback WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
        [feedbackId, tenantId],
      );
      if (cur.rows[0]?.status !== 'pending') return { applied: false, duplicate: true, status: cur.rows[0]?.status };
      await client.query(
        `UPDATE message_feedback SET status='applied', applied_at=now(), applied_refs='[]'::jsonb
         WHERE id=$1 AND tenant_id=$2`,
        [feedbackId, tenantId],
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
        metadata: { messageId: fb.message_id, signal: fb.signal, memoryId: null, hasNote: !!note },
      });
      return { applied: true, memoryId: null, proposalId: null, skippedInference: true };
    });
  }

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
    if (cur.rows[0]?.status !== 'pending') return { applied: false, skipped: cur.rows[0]?.status ?? 'not_found' };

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
      payload: { messageId: fb.message_id, signal: fb.signal, memoryId: mem?.id ?? null },
    });
    await client.query(
      `UPDATE message_feedback SET status='applied', applied_at=now(), applied_refs=$3::jsonb
       WHERE id=$1 AND tenant_id=$2`,
      [feedbackId, tenantId, JSON.stringify([mem?.id].filter(Boolean))],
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
      // 不记录反馈原文/说明；只记录关联 id 与状态。
      metadata: { messageId: fb.message_id, signal: fb.signal, memoryId: mem?.id ?? null, hasNote: !!note },
    });
    return { applied: true, memoryId: mem?.id ?? null, proposalId: null };
  });

  return applied as { applied?: boolean; memoryId?: string | null; proposalId?: string | null; duplicate?: boolean };
}

export type { PreferenceCategory };