/**
 * M14 联系控制服务：
 * - 创建/列出/恢复用户主动联系控制（pause_all / reduce_topic）。
 * - 与最终发送、intake、behavior decide 共用按用户事务级 advisory lock，线性化“暂停/恢复”与发送。
 * - 创建控制/关系暂停结束时取消 pending proactive.message job 并关闭 pending/deferred contact 候选；
 *   不复活已取消 job，不补发历史内容。
 */
import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { AppError } from '../lib/errors.js';
import {
  contactTopicLabel,
  deriveContactTopicDecision,
  contactControlBlockReason,
  isContactTopicKey,
  type ContactControlBlockState,
} from './contact-rules.js';
import type {
  CreateContactControlRequest,
  ContactControlDTO,
  ContactControlKind,
  ContactTopicKey,
} from '@pilgrim/contracts';

type Queryable = Pick<pg.PoolClient, 'query'> | Pick<pg.Pool, 'query'>;

interface ContactControlRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  kind: ContactControlKind;
  topic_key: string | null;
  source_message_id: string | null;
  idempotency_key: string;
  state: 'active' | 'resumed';
  created_at: Date | string;
  updated_at: Date | string;
  resumed_at: Date | string | null;
}

interface ProactiveJobRow {
  id: string;
  payload: Record<string, unknown>;
}

interface ContactCandidateRow {
  id: string;
  contact_topic_key: string | null;
  purpose: string;
  trigger_kind: string;
  trigger_type: string;
  trigger_ref: Record<string, unknown>;
  subject_type: string | null;
  goal_id: string | null;
  state: string;
}

const CONTROL_COLUMNS = `id, tenant_id, agent_id, user_id, kind, topic_key, source_message_id,
  idempotency_key, state, created_at, updated_at, resumed_at`;

function iso(v: Date | string | null): string | null {
  if (v === null) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

export function contactControlLockKey(tenantId: string, agentId: string, userId: string): string {
  return `contact-control:${tenantId}:${agentId}:${userId}`;
}

/** 所有创建/恢复/最终发送/关系清理/事件分享必经的按用户事务级锁。 */
export async function lockContactControl(
  db: Pick<pg.PoolClient, 'query'> | Queryable,
  tenantId: string,
  agentId: string,
  userId: string,
): Promise<void> {
  await (db as Pick<pg.PoolClient, 'query'>).query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    contactControlLockKey(tenantId, agentId, userId),
  ]);
}

export function toContactControlDto(row: ContactControlRow): ContactControlDTO {
  const topicKey = isContactTopicKey(row.topic_key) ? row.topic_key : null;
  return {
    id: row.id,
    kind: row.kind,
    topicKey,
    topicLabel: topicKey ? contactTopicLabel(topicKey) : null,
    state: row.state,
    sourceMessageId: row.source_message_id,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    resumedAt: iso(row.resumed_at),
  };
}


export async function readActiveContactControlState(
  db: Queryable,
  tenantId: string,
  agentId: string,
  userId: string,
): Promise<ContactControlBlockState> {
  const res = await db.query<{ kind: string; topic_key: string | null }>(
    `SELECT kind, topic_key FROM contact_controls
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active'`,
    [tenantId, agentId, userId],
  );
  let pauseAll = false;
  const reducedTopics: string[] = [];
  for (const r of res.rows) {
    if (r.kind === 'pause_all') pauseAll = true;
    else if (r.kind === 'reduce_topic' && r.topic_key) reducedTopics.push(r.topic_key);
  }
  return { pauseAll, reducedTopics };
}

/** 返回 CONTACT_PAUSED（pause_all 优先）或 TOPIC_REDUCED，否则 null。 */
export async function getActiveContactControlBlock(
  db: Queryable,
  tenantId: string,
  agentId: string,
  userId: string,
  topicKey: string | null | undefined,
): Promise<'CONTACT_PAUSED' | 'TOPIC_REDUCED' | null> {
  const state = await readActiveContactControlState(db, tenantId, agentId, userId);
  return contactControlBlockReason(state, topicKey);
}

function candidateTopicKey(c: ContactCandidateRow): ContactTopicKey {
  if (isContactTopicKey(c.contact_topic_key)) return c.contact_topic_key;
  const ref = (c.trigger_ref && typeof c.trigger_ref === 'object' ? c.trigger_ref : {}) as Record<string, unknown>;
  const decision = deriveContactTopicDecision({
    triggerKind: c.trigger_kind,
    triggerType: c.trigger_type,
    subjectType: c.subject_type,
    goalId: c.goal_id,
    interestId: typeof ref.interest_id === 'string' ? ref.interest_id : null,
    observationId: typeof ref.observation_id === 'string' ? ref.observation_id : null,
    researchQuestionId: typeof ref.researchQuestionId === 'string' ? ref.researchQuestionId : null,
    shareKind: typeof ref.shareKind === 'string' ? ref.shareKind : null,
  });
  return decision.topicKey;
}

async function resolveJobContext(
  db: Queryable,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<{ agentId: string | null; userId: string | null; topicKey: string | null }> {
  let agentId = typeof payload.agentId === 'string' && isUuid(payload.agentId) ? payload.agentId : null;
  let userId = typeof payload.userId === 'string' && isUuid(payload.userId) ? payload.userId : null;
  let topicKey = isContactTopicKey(payload.topicKey) ? payload.topicKey : null;
  const decisionId =
    typeof payload.behaviorDecisionId === 'string' && isUuid(payload.behaviorDecisionId)
      ? payload.behaviorDecisionId
      : null;
  if (decisionId && (!agentId || !userId || !topicKey)) {
    const res = await db.query<ContactCandidateRow & { candidate_agent_id: string; candidate_user_id: string }>(
      `SELECT c.id, c.agent_id AS candidate_agent_id, c.user_id AS candidate_user_id,
              c.contact_topic_key, c.purpose, c.trigger_kind, c.trigger_type,
              c.trigger_ref, c.subject_type, c.goal_id, c.state
       FROM behavior_decisions d
       JOIN behavior_candidates c ON c.id=d.candidate_id AND c.tenant_id=d.tenant_id
       WHERE d.tenant_id=$1 AND d.id=$2
       LIMIT 1`,
      [tenantId, decisionId],
    );
    const row = res.rows[0];
    if (row) {
      if (!agentId) agentId = row.candidate_agent_id;
      if (!userId) userId = row.candidate_user_id;
      if (!topicKey) topicKey = candidateTopicKey(row);
    }
  }
  return { agentId, userId, topicKey };
}

async function cancelProactiveJobsForPairInTx(
  client: pg.PoolClient,
  input: { tenantId: string; agentId: string; userId: string; pauseAll: boolean; topicKey?: string | null },
): Promise<{ count: number; cancelledIds: string[] }> {
  const jobs = await client.query<ProactiveJobRow>(
    `SELECT id, payload FROM jobs
     WHERE tenant_id=$1 AND job_type='proactive.message' AND status='pending'
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [input.tenantId],
  );
  const cancelledIds: string[] = [];
  for (const job of jobs.rows) {
    const p = (job.payload && typeof job.payload === 'object' ? job.payload : {}) as Record<string, unknown>;
    const pAgent = typeof p.agentId === 'string' && isUuid(p.agentId) ? p.agentId : null;
    const pUser = typeof p.userId === 'string' && isUuid(p.userId) ? p.userId : null;
    if (pAgent && pAgent !== input.agentId) continue;
    if (pUser && pUser !== input.userId) continue;
    const resolved = await resolveJobContext(client, input.tenantId, p);
    if (!resolved.agentId && !resolved.userId) continue; // 无法确认归属，不误取消
    if (resolved.agentId !== input.agentId || resolved.userId !== input.userId) continue;
    if (!input.pauseAll) {
      if (!input.topicKey) continue;
      if (!resolved.topicKey || resolved.topicKey !== input.topicKey) continue;
    }
    const upd = await client.query(
      `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND status='pending'`,
      [job.id, input.tenantId],
    );
    if ((upd.rowCount ?? 0) > 0) cancelledIds.push(job.id);
  }
  return { count: cancelledIds.length, cancelledIds };
}

async function closeContactCandidatesInTx(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    pauseAll: boolean;
    topicKey?: string | null;
    reasonCode: string;
    sourceControlId?: string | null;
  },
): Promise<{ count: number; closedIds: string[] }> {
  const rows = await client.query<ContactCandidateRow>(
    `SELECT id, contact_topic_key, purpose, trigger_kind, trigger_type, trigger_ref,
            subject_type, goal_id, state
     FROM behavior_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact'
       AND state IN ('pending','deferred')
     ORDER BY created_at ASC, id ASC
     FOR UPDATE`,
    [input.tenantId, input.agentId, input.userId],
  );
  const closedIds: string[] = [];
  for (const c of rows.rows) {
    const derived = candidateTopicKey(c);
    if (!input.pauseAll && input.topicKey && derived !== input.topicKey) continue;
    const upd = await client.query(
      `UPDATE behavior_candidates
       SET state='closed', reason_code=$4, next_review_at=NULL, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND state IN ('pending','deferred')`,
      [c.id, input.tenantId, input.userId, input.reasonCode],
    );
    if ((upd.rowCount ?? 0) === 0) continue;
    closedIds.push(c.id);
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: 'contact_control',
      action: 'behavior.candidate_closed',
      targetType: 'behavior_candidate',
      targetId: c.id,
      outcome: 'success',
      reasonCode: input.reasonCode,
      metadata: {
        candidateId: c.id,
        reasonCode: input.reasonCode,
        topicKey: derived,
        sourceControlId: input.sourceControlId ?? null,
      },
    });
  }
  return { count: closedIds.length, closedIds };
}

async function findOwnMessageInTx(
  client: pg.PoolClient,
  input: { tenantId: string; agentId: string; userId: string; messageId: string },
): Promise<{ id: string; role: string; meta: Record<string, unknown> } | null> {
  const res = await client.query<{ id: string; role: string; meta: Record<string, unknown> }>(
    `SELECT m.id, m.role, m.meta
     FROM messages m
     JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     WHERE m.id=$1 AND m.tenant_id=$2 AND c.agent_id=$3 AND c.user_id=$4
       AND m.deleted_at IS NULL AND c.deleted_at IS NULL
     LIMIT 1`,
    [input.messageId, input.tenantId, input.agentId, input.userId],
  );
  return res.rows[0] ?? null;
}

export async function createContactControl(
  tenantId: string,
  agentId: string,
  userId: string,
  body: CreateContactControlRequest,
  correlationId?: string | null,
): Promise<{
  control: ContactControlDTO;
  cancelledJobCount: number;
  closedCandidateCount: number;
  created: boolean;
}> {
  if (!isUuid(tenantId) || !isUuid(agentId) || !isUuid(userId)) {
    throw new AppError('CONTACT_CONTROL_INVALID', '联系控制参数无效');
  }
  if (body.kind === 'reduce_topic' && !isContactTopicKey(body.topicKey)) {
    throw new AppError('CONTACT_CONTROL_INVALID', '不支持的话题类别');
  }
  return withTransaction(async (client) => {
    await lockContactControl(client, tenantId, agentId, userId);

    const existingIdem = await client.query<ContactControlRow>(
      `SELECT ${CONTROL_COLUMNS} FROM contact_controls
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND idempotency_key=$4
       LIMIT 1 FOR UPDATE`,
      [tenantId, agentId, userId, body.clientRequestId],
    );
    if (existingIdem.rows[0]) {
      return {
        control: toContactControlDto(existingIdem.rows[0]),
        cancelledJobCount: 0,
        closedCandidateCount: 0,
        created: false,
      };
    }

    let sourceTopicKey: string | null = null;
    if (body.sourceMessageId) {
      const source = await findOwnMessageInTx(client, {
        tenantId,
        agentId,
        userId,
        messageId: body.sourceMessageId,
      });
      if (!source) throw new AppError('CONTACT_CONTROL_NOT_FOUND', '源消息不存在');
      const meta = source.meta && typeof source.meta === 'object' ? source.meta : {};
      if (source.role !== 'assistant' || meta.proactive !== true) {
        throw new AppError('CONTACT_CONTROL_SOURCE_INVALID', '源消息必须是一条主动消息');
      }
      const context = deriveContactTopicDecision({
        triggerType: typeof meta.reason === 'string' ? meta.reason : null,
        reason: typeof meta.reason === 'string' ? meta.reason : null,
        goalId: typeof meta.goalId === 'string' ? meta.goalId : null,
        interestId: typeof meta.interestId === 'string' ? meta.interestId : null,
        researchQuestionId: typeof meta.researchQuestionId === 'string' ? meta.researchQuestionId : null,
        shareKind: typeof meta.shareKind === 'string' ? meta.shareKind : null,
      }).topicKey;
      const stored = meta.proactiveContext as Record<string, unknown> | undefined;
      const storedTopic =
        stored && typeof stored === 'object' && isContactTopicKey(stored.topicKey)
          ? stored.topicKey
          : context;
      // 服务端确认值：优先新消息写入的 proactiveContext.topicKey，旧消息按 meta 纯函数派生。
      const confirmed = storedTopic;
      if (body.kind === 'reduce_topic' && body.topicKey !== confirmed) {
        throw new AppError('CONTACT_CONTROL_TOPIC_MISMATCH', '话题类别与源主动消息不一致');
      }
      sourceTopicKey = confirmed;
    } else if (body.kind === 'reduce_topic') {
      throw new AppError('CONTACT_CONTROL_SOURCE_INVALID', '减少某类提醒必须提供源主动消息');
    }

    const topicKey = body.kind === 'reduce_topic' ? body.topicKey : null;
    const existingActive = await client.query<ContactControlRow>(
      `SELECT ${CONTROL_COLUMNS} FROM contact_controls
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active'
         AND kind=$4 AND COALESCE(topic_key,'')=COALESCE($5,'')
       LIMIT 1 FOR UPDATE`,
      [tenantId, agentId, userId, body.kind, topicKey],
    );
    if (existingActive.rows[0]) {
      return {
        control: toContactControlDto(existingActive.rows[0]),
        cancelledJobCount: 0,
        closedCandidateCount: 0,
        created: false,
      };
    }

    const id = newId();
    const inserted = await client.query<ContactControlRow>(
      `INSERT INTO contact_controls(
         id, tenant_id, agent_id, user_id, kind, topic_key, source_message_id, idempotency_key, state
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active')
       RETURNING ${CONTROL_COLUMNS}`,
      [id, tenantId, agentId, userId, body.kind, topicKey, body.sourceMessageId ?? null, body.clientRequestId],
    );
    const row = inserted.rows[0]!;
    const pauseAll = body.kind === 'pause_all';
    const reasonCode = pauseAll ? 'CONTACT_PAUSED' : 'TOPIC_REDUCED';
    const cancelled = await cancelProactiveJobsForPairInTx(client, {
      tenantId,
      agentId,
      userId,
      pauseAll,
      topicKey,
    });
    const closed = await closeContactCandidatesInTx(client, {
      tenantId,
      agentId,
      userId,
      pauseAll,
      topicKey,
      reasonCode,
      sourceControlId: id,
    });
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'contact_control.created',
      aggregateType: 'contact_control',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `contact-control:created:${id}`,
      payload: {
        controlId: id,
        kind: body.kind,
        topicKey,
        cancelledJobCount: cancelled.count,
        closedCandidateCount: closed.count,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'contact_control.created',
      targetType: 'contact_control',
      targetId: id,
      outcome: 'success',
      reasonCode,
      correlationId: correlationId ?? null,
      metadata: {
        kind: body.kind,
        topicKey,
        sourceMessageId: body.sourceMessageId ?? null,
        sourceTopicKey,
        cancelledJobCount: cancelled.count,
        closedCandidateCount: closed.count,
      },
    });
    return {
      control: toContactControlDto(row),
      cancelledJobCount: cancelled.count,
      closedCandidateCount: closed.count,
      created: true,
    };
  });
}

function encodeListCursor(row: { created_at: Date | string; id: string }): string {
  return Buffer.from(JSON.stringify({ c: iso(row.created_at), id: row.id }), 'utf8').toString('base64url');
}

function decodeListCursor(cursor: string | undefined): { createdAt: string; id: string } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; id?: unknown };
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string' || !isUuid(parsed.id)) {
      throw new Error('bad cursor');
    }
    if (Number.isNaN(new Date(parsed.c).getTime())) throw new Error('bad cursor time');
    return { createdAt: parsed.c, id: parsed.id };
  } catch {
    throw new AppError('CONTACT_CONTROL_INVALID', '分页游标无效');
  }
}

export async function listContactControls(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { state?: 'active' | 'all'; limit?: number; cursor?: string } = {},
): Promise<{ items: ContactControlDTO[]; nextCursor: string | null }> {
  const state = opts.state ?? 'active';
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
  const after = decodeListCursor(opts.cursor);
  const params: unknown[] = [tenantId, agentId, userId, limit + 1];
  let where = `tenant_id=$1 AND agent_id=$2 AND user_id=$3`;
  if (state === 'active') where += ` AND state='active'`;
  if (after) {
    params.push(after.createdAt, after.id);
    where += ` AND (created_at, id) < ($5::timestamptz, $6::uuid)`;
  }
  const res = await withTransaction(async (client) => {
    await lockContactControl(client, tenantId, agentId, userId);
    return client.query<ContactControlRow>(
      `SELECT ${CONTROL_COLUMNS} FROM contact_controls
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      params,
    );
  });
  const hasMore = res.rows.length > limit;
  const page = res.rows.slice(0, limit);
  return {
    items: page.map(toContactControlDto),
    nextCursor: hasMore && page.length > 0 ? encodeListCursor(page[page.length - 1]!) : null,
  };
}

export async function resumeContactControl(
  tenantId: string,
  agentId: string,
  userId: string,
  controlId: string,
  correlationId?: string | null,
): Promise<{ control: ContactControlDTO; changed: boolean }> {
  if (!isUuid(controlId)) throw new AppError('CONTACT_CONTROL_NOT_FOUND', '联系控制不存在');
  return withTransaction(async (client) => {
    await lockContactControl(client, tenantId, agentId, userId);
    const cur = await client.query<ContactControlRow>(
      `SELECT ${CONTROL_COLUMNS} FROM contact_controls
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       FOR UPDATE`,
      [controlId, tenantId, agentId, userId],
    );
    const row = cur.rows[0];
    if (!row) throw new AppError('CONTACT_CONTROL_NOT_FOUND', '联系控制不存在');
    if (row.state === 'resumed') return { control: toContactControlDto(row), changed: false };
    const upd = await client.query<ContactControlRow>(
      `UPDATE contact_controls
       SET state='resumed', resumed_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND state='active'
       RETURNING ${CONTROL_COLUMNS}`,
      [controlId, tenantId, agentId, userId],
    );
    const updated = upd.rows[0]!;
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'contact_control.resumed',
      aggregateType: 'contact_control',
      aggregateId: controlId,
      aggregateVersion: 2,
      idempotencyKey: `contact-control:resumed:${controlId}`,
      payload: { controlId, kind: updated.kind, topicKey: updated.topic_key },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'contact_control.resumed',
      targetType: 'contact_control',
      targetId: controlId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { kind: updated.kind, topicKey: updated.topic_key },
    });
    return { control: toContactControlDto(updated), changed: true };
  });
}

/**
 * 关系暂停/结束/归档时同事务清理：取消 pending proactive job、关闭 pending/deferred contact 候选。
 * 不创建 contact_controls（关系状态不是用户联系控制）；恢复关系不会复活已取消任务。
 */
export async function cleanupProactiveQueueForRelationshipInTx(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    toState: string;
    correlationId?: string | null;
  },
): Promise<{ cancelledJobCount: number; closedCandidateCount: number }> {
  let reasonCode = 'RELATIONSHIP_PAUSED';
  if (input.toState === 'archived') reasonCode = 'RELATIONSHIP_ARCHIVED';
  else if (input.toState === 'ended_by_user' || input.toState === 'ended_by_system') reasonCode = 'RELATIONSHIP_ENDED';
  else if (input.toState === 'paused_by_user' || input.toState === 'paused') reasonCode = 'RELATIONSHIP_PAUSED';
  await lockContactControl(client, input.tenantId, input.agentId, input.userId);
  const cancelled = await cancelProactiveJobsForPairInTx(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    pauseAll: true,
  });
  const closed = await closeContactCandidatesInTx(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    pauseAll: true,
    reasonCode,
  });
  await writeAudit(client, {
    tenantId: input.tenantId,
    actorType: 'system',
    actorId: 'contact_control',
    action: 'proactive.queue_cleaned',
    targetType: 'user',
    targetId: input.userId,
    outcome: 'success',
    reasonCode,
    correlationId: input.correlationId ?? null,
    metadata: {
      agentId: input.agentId,
      toState: input.toState,
      reasonCode,
      cancelledJobCount: cancelled.count,
      closedCandidateCount: closed.count,
    },
  });
  return { cancelledJobCount: cancelled.count, closedCandidateCount: closed.count };
}