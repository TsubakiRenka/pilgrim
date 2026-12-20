import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { pageParams, slicePage } from '../lib/pagination.js';
import { loadMessageCitations, writeMessageCitationsInTx } from '../knowledge/research-service.js';
import { deriveProactiveContextFromMeta } from './contact-rules.js';

const CONV_COLUMNS = 'id, tenant_id, agent_id, user_id, title, created_at, updated_at';
const MSG_COLUMNS = 'id, tenant_id, conversation_id, role, content, meta, client_message_id, created_at';

export async function listConversations(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  const page = pageParams(opts.limit, opts.cursor, 30);
  // 单伙伴单对话：仅返回未删除的规范会话（每 (tenant, agent, user) 最多一条）。
  const { rows } = await query(
    `SELECT ${CONV_COLUMNS} FROM conversations
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
       AND merged_into_id IS NULL
     ORDER BY updated_at DESC, id
     LIMIT 1`,
    [tenantId, agentId, userId],
  );
  return { items: camelRows(rows), nextCursor: null as string | null };
}

function isUniqueViolation(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === '23505';
}

const CANONICAL_WHERE = `tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
  AND merged_into_id IS NULL`;

/**
 * 事务内版本：主动消息与聊天共用同一入口与 advisory lock。
 * 唯一冲突兜底使用 SAVEPOINT，避免在已中止事务里继续查询。
 */
export async function ensureCanonicalConversationInTx(
  client: pg.PoolClient,
  tenantId: string,
  agentId: string,
  userId: string,
  title = '我们的对话',
) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `single-conversation:${tenantId}:${agentId}:${userId}`,
  ]);
  const findCanonical = async () => {
    const r = await client.query(
      `SELECT ${CONV_COLUMNS} FROM conversations
       WHERE ${CANONICAL_WHERE}
       ORDER BY created_at ASC, id ASC LIMIT 1`,
      [tenantId, agentId, userId],
    );
    return r.rows[0] ? camelRow(r.rows[0]) : null;
  };
  const existing = await findCanonical();
  if (existing) return existing;

  for (let attempt = 0; attempt < 2; attempt++) {
    const id = newId();
    await client.query('SAVEPOINT canonical_conv_insert');
    try {
      const inserted = await client.query(
        `INSERT INTO conversations(id, tenant_id, agent_id, user_id, title)
         VALUES ($1,$2,$3,$4,$5) RETURNING ${CONV_COLUMNS}`,
        [id, tenantId, agentId, userId, title],
      );
      await client.query('RELEASE SAVEPOINT canonical_conv_insert');
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'conversation.created',
        aggregateType: 'conversation',
        aggregateId: id,
        aggregateVersion: 1,
        idempotencyKey: `conversation-created:${id}`,
        payload: { title },
      });
      return camelRow(inserted.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT canonical_conv_insert');
      await client.query('RELEASE SAVEPOINT canonical_conv_insert');
      if (!isUniqueViolation(err)) throw err;
      const again = await findCanonical();
      if (again) return again;
    }
  }
  throw AppError.conflict('VERSION_CONFLICT', '单对话创建冲突，请重试');
}

/** 单对话：按需创建并返回该 (tenant, agent, user) 的唯一规范会话。 */
export async function ensureCanonicalConversation(
  tenantId: string,
  agentId: string,
  userId: string,
  title = '我们的对话',
) {
  return withTransaction((client) =>
    ensureCanonicalConversationInTx(client, tenantId, agentId, userId, title),
  );
}

export async function createConversation(
  tenantId: string,
  agentId: string,
  userId: string,
  title = '我们的对话',
) {
  return ensureCanonicalConversation(tenantId, agentId, userId, title);
}

export async function getConversation(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
) {
  const { rows } = await query(
    `SELECT ${CONV_COLUMNS} FROM conversations
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
    [conversationId, tenantId, agentId, userId],
  );
  if (!rows[0]) throw AppError.notFound('对话不存在');
  return camelRow(rows[0]);
}

export async function listMessages(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  await getConversation(tenantId, agentId, userId, conversationId);
  const page = pageParams(opts.limit, opts.cursor, 50);
  // FIX-25：统一 limit + cursor（默认 50、最大 200，超限夹取并返回 nextCursor）。
  const { rows } = await query(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND m.deleted_at IS NULL
       AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    [conversationId, tenantId, userId],
  );
  const sliced = slicePage(camelRows(rows), page.limit, page.offset, rows.length);
  const assistantIds = sliced.items
    .filter((m) => m.role === 'assistant' && !(m.meta as Record<string, unknown> | undefined)?.citationInvalidatedAt)
    .map((m) => String(m.id));
  const citationMap = await loadMessageCitations(tenantId, agentId, userId, assistantIds);
  const items = sliced.items.map((m) => {
    const meta = (m.meta && typeof m.meta === 'object' ? m.meta : {}) as Record<string, unknown>;
    const invalidated = m.role === 'assistant' && !!meta.citationInvalidatedAt;
    return {
      ...m,
      proactiveContext: deriveProactiveContextFromMeta(meta),
      citations: m.role === 'assistant' && !invalidated ? (citationMap.get(String(m.id)) ?? []) : [],
      ...(invalidated ? { citationInvalidated: true } : {}),
    };
  });
  return { items, nextCursor: sliced.nextCursor };
}

export interface ContextMessage {
  id: string;
  role: string;
  content: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

/**
 * A5：按触发消息 ID 读取本轮“当前输入”（含附件/观察元数据），并严格校验会话归属与场合可见性。
 * 不接受“从最近消息猜当前输入”，群聊/私聊切换时也只读取与本轮同一可见域的消息。
 */
export async function getMessageForContext(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  messageId: string,
  visibility?: { scope: 'group'; groupId: string } | null,
): Promise<(ContextMessage & { visibilityScope: string; groupId: string | null }) | null> {
  const params: unknown[] = [messageId, conversationId, tenantId, userId, agentId];
  let visSql: string;
  if (visibility?.scope === 'group') {
    params.push(visibility.groupId);
    visSql = ` AND (m.visibility_scope='public' OR (m.visibility_scope='group' AND m.group_id=$6))`;
  } else {
    visSql = ` AND m.visibility_scope='private' AND (m.owner_user_id=$4 OR m.owner_user_id IS NULL)`;
  }
  const { rows } = await query(
    `SELECT m.id, m.role, m.content, m.meta, m.created_at, m.visibility_scope, m.group_id
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
     WHERE m.id=$1 AND m.conversation_id=$2 AND m.tenant_id=$3
       AND c.user_id=$4 AND c.agent_id=$5 AND c.deleted_at IS NULL AND m.deleted_at IS NULL${visSql}
     LIMIT 1`,
    params,
  );
  const r = rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    ...(camelRow(r) as unknown as ContextMessage),
    visibilityScope: String(r.visibility_scope ?? 'private'),
    groupId: (r.group_id as string | null) ?? null,
  };
}

/**
 * 读取最近 N 条消息（上下文构建用，倒序取再按 created_at,id 正序返回），过滤软删。
 * A5：可传 before 游标，历史窗口严格止于触发轮之前（同一 (created_at,id) 稳定排序）。
 */
export async function getRecentMessages(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  limit: number,
  visibility?: { scope: 'group'; groupId: string } | null,
  before?: { createdAt: string | Date; id: string } | null,
) {
  const params: unknown[] = [conversationId, tenantId, userId, agentId, Math.min(200, Math.max(1, limit))];
  let visibilitySql = '';
  if (visibility?.scope === 'group') {
    visibilitySql = ` AND (m.visibility_scope='public' OR (m.visibility_scope='group' AND m.group_id=$6))`;
    params.push(visibility.groupId);
  } else {
    visibilitySql = ` AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)`;
  }
  let beforeSql = '';
  if (before?.id) {
    const n = params.length + 1;
    params.push(before.createdAt, before.id);
    beforeSql = ` AND (m.created_at, m.id) < ($${n}::timestamptz, $${n + 1}::uuid)`;
  }
  const { rows } = await query(
    `SELECT m.id, m.role, m.content, m.meta, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND c.agent_id=$4 AND m.deleted_at IS NULL${visibilitySql}${beforeSql}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $5`,
    params,
  );
  return camelRows(rows).reverse() as unknown as ContextMessage[];
}

/** 按 clientMessageId 查询已存在的用户消息（多模态前处理前用于幂等跳过）。 */
export async function findUserMessageByClientId(
  tenantId: string,
  conversationId: string,
  clientMessageId: string,
) {
  const { rows } = await query(
    `SELECT ${MSG_COLUMNS} FROM messages
     WHERE tenant_id=$1 AND conversation_id=$2 AND client_message_id=$3 AND deleted_at IS NULL
     LIMIT 1`,
    [tenantId, conversationId, clientMessageId],
  );
  return rows[0] ? (camelRow(rows[0]) as Record<string, unknown>) : null;
}

export interface AddUserMessageResult {
  message: Record<string, unknown>;
  duplicate: boolean;
  eventId: string | null;
}

/**
 * 写入用户消息（FIX-20）：
 * - 同一会话内 (conversation_id, client_message_id) 幂等：并发/重试直接返回既有消息，不抛 500；
 * - 先 appendEvent 拿到真实 eventId，再把 eventId 写入 observation.event_id（不再写 messageId）。
 */
export async function addUserMessage(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  input: {
    content: string;
    clientMessageId?: string | null;
    mediaIds?: string[];
    meta?: Record<string, unknown>;
    sourceChannel?: string;
  },
  correlationId?: string,
): Promise<AddUserMessageResult> {
  return withTransaction(async (client) => {
    const conv = await client.query(
      `SELECT id FROM conversations
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL
       FOR UPDATE`,
      [conversationId, tenantId, agentId, userId],
    );
    if (!conv.rows[0]) throw AppError.notFound('对话不存在');

    const cmid = input.clientMessageId ?? null;
    if (cmid) {
      const existing = await client.query(
        `SELECT ${MSG_COLUMNS} FROM messages
         WHERE conversation_id=$1 AND client_message_id=$2 AND tenant_id=$3 AND deleted_at IS NULL`,
        [conversationId, cmid, tenantId],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].content !== input.content) {
          throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 clientMessageId 的内容不一致');
        }
        return { message: camelRow(existing.rows[0]), duplicate: true, eventId: null };
      }
    }

    const messageId = newId();
    // 先落事件拿到真实 eventId（幂等键同时兜底并发重复请求）。
    const eventId = await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      sessionId: conversationId,
      correlationId: correlationId ?? null,
      eventType: 'chat.user_message',
      aggregateType: 'message',
      aggregateId: messageId,
      aggregateVersion: 1,
      idempotencyKey: cmid ? `msg:${conversationId}:${cmid}` : null,
      payload: { conversationId, messageId, contentLength: input.content.length },
    });

    const messageMeta: Record<string, unknown> = {
      ...(input.meta ?? {}),
      sourceChannel: input.sourceChannel ?? 'web',
      ...(input.mediaIds?.length ? { mediaIds: input.mediaIds } : {}),
    };
    const inserted = await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id, visibility_scope, owner_user_id, source_channel)
       VALUES ($1,$2,$3,'user',$4,$5::jsonb,$6,'private',$7,'web')
       ON CONFLICT (conversation_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING
       RETURNING ${MSG_COLUMNS}`,
      [messageId, tenantId, conversationId, input.content, JSON.stringify(messageMeta), cmid, userId],
    );
    if (!inserted.rows[0]) {
      // 并发插入命中唯一索引：返回已落库的那一条（不重复写 observation）。
      const existing = await client.query(
        `SELECT ${MSG_COLUMNS} FROM messages
         WHERE conversation_id=$1 AND client_message_id=$2 AND tenant_id=$3`,
        [conversationId, cmid, tenantId],
      );
      const row = existing.rows[0]!;
      if (row.content !== input.content) {
        throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 clientMessageId 的内容不一致');
      }
      return { message: camelRow(row), duplicate: true, eventId: null };
    }

    const observationId = newId();
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, session_id, modality, observation_type,
         content, provenance_type, source_ref, observed_at, event_id, privacy_scope,
         provenance_source, provenance_processing, epistemic_status, visibility_scope, owner_user_id
       ) VALUES ($1,$2,$3,$4,$5,'text','chat.user_message',$6,'user_assertion',$7,now(),$8,'agent_local',
                 'user_input','["normalized"]'::jsonb,'asserted','private',$4)`,
      [
        observationId,
        tenantId,
        agentId,
        userId,
        conversationId,
        JSON.stringify({ conversationId, messageId, text: input.content }),
        messageId,
        eventId,
      ],
    );
    await appendObservationCreatedEvent(client, {
      tenantId,
      agentId,
      userId,
      sessionId: conversationId,
      correlationId: correlationId ?? null,
      observationId,
      source: 'chat.user_message',
    });
    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [conversationId]);
    return { message: camelRow(inserted.rows[0]), duplicate: false, eventId };
  });
}

export async function addAssistantMessage(
  tenantId: string,
  userId: string,
  conversationId: string,
  input: {
    content: string;
    meta?: Record<string, unknown>;
    correlationId?: string;
    agentId?: string;
    clientMessageId?: string | null;
  },
) {
  return withTransaction(async (client) => {
    const conv = await client.query(
      `SELECT id FROM conversations
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND deleted_at IS NULL FOR UPDATE`,
      [conversationId, tenantId, userId],
    );
    if (!conv.rows[0]) throw AppError.notFound('对话不存在');
    const id = newId();
    const { rows } = await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id)
       VALUES ($1,$2,$3,'assistant',$4,$5,$6)
       RETURNING ${MSG_COLUMNS}`,
      [id, tenantId, conversationId, input.content, JSON.stringify(input.meta ?? {}), input.clientMessageId ?? null],
    );
    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [conversationId]);
    return camelRow(rows[0]!);
  });
}

/** 查询某条用户消息已保存的助手回复（A2：同 clientMessageId 重试时回放，不重复生成）。 */
export async function findAssistantReply(
  tenantId: string,
  conversationId: string,
  userMessageId: string,
) {
  const { rows } = await query(
    `SELECT ${MSG_COLUMNS} FROM messages
     WHERE tenant_id=$1 AND conversation_id=$2 AND reply_to_message_id=$3
       AND role='assistant' AND deleted_at IS NULL
     LIMIT 1`,
    [tenantId, conversationId, userMessageId],
  );
  return rows[0] ? camelRow(rows[0]) : null;
}

/**
 * 保存助手回复（一个事务内完成）：消息落库 + usage_records 记账 + 追加 chat.assistant_message 事件 +
 * 幂等入队 memory.extract 任务（供 M3 记忆提取闭环）。
 * A2：同一用户消息最多一条助手回复（messages_reply_to_uq 兜底并发）；重复落库时不记账/不发事件/不入队。
 */
export async function recordAssistantMessage(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  replyToMessageId: string;
  content: string;
  contextPackageId: string | null;
  provider: string;
  connectionId?: string | null;
  capabilityKey?: string | null;
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimated: boolean;
  };
  finishReason: string;
  correlationId?: string;
  /** M12：本轮实际进入统一上下文的最终知识 id（可选，兼容旧调用）。 */
  selectedKnowledgeRefs?: string[];
  /** M13：本轮实际进入上下文的 active 偏好版本 id（可选，兼容旧调用）。 */
  selectedPreferenceRefs?: string[];
}): Promise<{ id: string; duplicate: boolean; citations: ReturnType<typeof loadMessageCitations> extends Promise<Map<string, infer V>> ? V : never }> {
  const { enqueueJob } = await import('../jobs/queue.js');
  return withTransaction(async (client) => {
    const conv = await client.query(
      `SELECT id FROM conversations
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND agent_id=$4 AND deleted_at IS NULL FOR UPDATE`,
      [input.conversationId, input.tenantId, input.userId, input.agentId],
    );
    if (!conv.rows[0]) throw AppError.notFound('对话不存在');
    const id = newId();
    // A5：派生回复/记忆继承触发消息的可见范围与群标识，避免群聊内容私有化或私聊内容进群。
    const origin = await client.query<{ visibility_scope: string; owner_user_id: string | null; group_id: string | null }>(
      `SELECT visibility_scope, owner_user_id, group_id FROM messages
       WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND deleted_at IS NULL`,
      [input.replyToMessageId, input.tenantId, input.conversationId],
    );
    const originVis = origin.rows[0]?.visibility_scope === 'group' ? 'group' : 'private';
    const originOwner = origin.rows[0]?.owner_user_id ?? input.userId;
    const originGroup = originVis === 'group' ? (origin.rows[0]?.group_id ?? null) : null;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, reply_to_message_id,
         visibility_scope, owner_user_id, group_id)
       VALUES ($1,$2,$3,'assistant',$4,$5,$6,$7,$8,$9)
       ON CONFLICT (reply_to_message_id) WHERE reply_to_message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        id,
        input.tenantId,
        input.conversationId,
        input.content,
        JSON.stringify({
          contextPackageId: input.contextPackageId,
          provider: input.provider,
          model: input.model,
          finishReason: input.finishReason,
          usageEstimated: input.usage.estimated,
          ...(input.selectedPreferenceRefs?.length
            ? { selectedPreferenceRefs: input.selectedPreferenceRefs }
            : {}),
        }),
        input.replyToMessageId,
        originVis,
        originOwner,
        originGroup,
      ],
    );
    if (!inserted.rows[0]) {
      const existing = await client.query<{ id: string; meta: Record<string, unknown> }>(
        `SELECT id, meta FROM messages
         WHERE tenant_id=$1 AND conversation_id=$2 AND reply_to_message_id=$3
           AND role='assistant' AND deleted_at IS NULL
         LIMIT 1`,
        [input.tenantId, input.conversationId, input.replyToMessageId],
      );
      const existingId = existing.rows[0]?.id ?? '';
      const invalidated = !!(existing.rows[0]?.meta ?? {})?.citationInvalidatedAt;
      const map = existingId && !invalidated
        ? await loadMessageCitations(input.tenantId, input.agentId, input.userId, [existingId], client)
        : new Map();
      const citations = map.get(existingId) ?? [];
      return { id: existingId, duplicate: true, citations };
    }
    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [input.conversationId]);
    const citations = await writeMessageCitationsInTx(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      messageId: id,
      knowledgeIds: input.selectedKnowledgeRefs ?? [],
    });

    // R-02：usage_records 统一由能力网关记账（完整与非流式共用同一口径），此处不再重复插入。

    await appendEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      sessionId: input.conversationId,
      correlationId: input.correlationId ?? null,
      eventType: 'chat.assistant_message',
      aggregateType: 'message',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `assistant-message:${id}`,
      payload: {
        conversationId: input.conversationId,
        messageId: id,
        contextPackageId: input.contextPackageId,
      },
    });

    // 幂等入队：同一助手消息只提取一次（M3 记忆候选闭环）。
    await enqueueJob(client, {
      tenantId: input.tenantId,
      jobType: 'memory.extract',
      idempotencyKey: `extract:${id}`,
      payload: { conversationId: input.conversationId, assistantMessageId: id },
      aggregateId: id,
    });
    return { id, duplicate: false, citations };
  });
}