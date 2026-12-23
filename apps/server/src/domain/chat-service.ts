import type pg from 'pg';
import { createHash } from 'node:crypto';
import { normalizeAssistantOutput } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { decodeLatestCursor, encodeLatestCursor, pageParams, parseLimit, slicePage } from '../lib/pagination.js';
import { loadMessageCitations, writeMessageCitationsInTx } from '../knowledge/research-service.js';
import { deriveProactiveContextFromMeta } from './contact-rules.js';
import { writeAudit } from '../lib/audit.js';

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

async function decorateMessages(
  tenantId: string,
  agentId: string,
  userId: string,
  rows: Record<string, unknown>[],
): Promise<Array<Record<string, unknown>>> {
  const items = camelRows(rows) as Array<Record<string, unknown>>;
  const assistantIds = items
    .filter((m) => m.role === 'assistant' && !(m.meta as Record<string, unknown> | undefined)?.citationInvalidatedAt)
    .map((m) => String(m.id));
  const citationMap = await loadMessageCitations(tenantId, agentId, userId, assistantIds);
  return items.map((m) => {
    const meta = (m.meta && typeof m.meta === 'object' ? m.meta : {}) as Record<string, unknown>;
    const invalidated = m.role === 'assistant' && !!meta.citationInvalidatedAt;
    const deletedMedia = meta.mediaDeleted === true;
    return {
      ...m,
      proactiveContext: deriveProactiveContextFromMeta(meta),
      citations: m.role === 'assistant' && !invalidated ? (citationMap.get(String(m.id)) ?? []) : [],
      ...(invalidated ? { citationInvalidated: true } : {}),
      ...(deletedMedia ? { mediaUnavailable: true } : {}),
    };
  });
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
  const { rows } = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND m.deleted_at IS NULL
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')
       AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    [conversationId, tenantId, userId],
  );
  const sliced = slicePage(rows, page.limit, page.offset, rows.length);
  return { items: await decorateMessages(tenantId, agentId, userId, sliced.items), nextCursor: sliced.nextCursor };
}

/**
 * M15.1：最新优先读取（倒序取一页后按时间正序返回），游标指向更旧一页。
 * 235 条、limit=100 时依次得到 136–235、36–135、1–35，涵盖同一时间戳与跨页插入/删除。
 */
export async function listMessagesLatest(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  opts: { limit?: number; cursor?: string } = {},
) {
  await getConversation(tenantId, agentId, userId, conversationId);
  const limit = parseLimit(opts.limit, 50, 200);
  const cursor = decodeLatestCursor(opts.cursor);
  if (opts.cursor && !cursor) throw AppError.validation('分页游标无效');
  const params: unknown[] = [conversationId, tenantId, userId, agentId, limit + 1];
  let cursorSql = '';
  if (cursor) {
    params.push(cursor.createdAt, cursor.id);
    cursorSql = ` AND (m.created_at, m.id) < ($6::timestamptz, $7::uuid)`;
  }
  const { rows } = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND c.agent_id=$4
       AND m.deleted_at IS NULL
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')
       AND m.visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)${cursorSql}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $5`,
    params,
  );
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const oldest = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && oldest
      ? encodeLatestCursor({ createdAt: new Date(oldest.created_at as Date | string).toISOString(), id: String(oldest.id) })
      : null;
  const ordered = [...pageRows].reverse();
  return {
    items: await decorateMessages(tenantId, agentId, userId, ordered),
    nextCursor,
    hasMoreOlder: hasMore,
    mode: 'latest' as const,
  };
}

/**
 * M15.1：全文搜索未加载历史；支持日期（用户时区）、图片/语音/文件筛选。
 * 已删除对象不返回正文，只返回中性提示项。
 */
export async function searchConversationMessages(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  opts: {
    query?: string;
    dateFrom?: string;
    dateTo?: string;
    timeZone?: string;
    kinds?: string[];
    limit?: number;
    cursor?: string;
    messageId?: string;
  } = {},
) {
  await getConversation(tenantId, agentId, userId, conversationId);
  const limit = parseLimit(opts.limit, 30, 100);
  const page = pageParams(opts.limit, opts.cursor, 30);
  const tz = opts.timeZone?.trim() || 'UTC';
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) throw AppError.validation('时区格式无效');
  const params: unknown[] = [conversationId, tenantId, userId, agentId];
  const where: string[] = [
    `m.conversation_id=$1`, `m.tenant_id=$2`, `c.user_id=$3`, `c.agent_id=$4`,
    `c.deleted_at IS NULL`, `m.deleted_at IS NULL`,
    `NOT (m.role='system' AND m.meta->>'synthetic'='true')`,
    `m.visibility_scope='private'`, `(m.owner_user_id=$3 OR m.owner_user_id IS NULL)`,
  ];
  if (opts.query?.trim()) {
    params.push(`%${opts.query.trim().slice(0, 120).replace(/[%_]/g, '\\$&')}%`);
    where.push(`m.content ILIKE $${params.length} ESCAPE '\\'`);
  }
  if (opts.dateFrom) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.dateFrom)) throw AppError.validation('起始日期格式应为 YYYY-MM-DD');
    params.push(opts.dateFrom, tz);
    where.push(`(m.created_at AT TIME ZONE $${params.length})::date >= $${params.length - 1}::date`);
  }
  if (opts.dateTo) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.dateTo)) throw AppError.validation('结束日期格式应为 YYYY-MM-DD');
    params.push(opts.dateTo, tz);
    where.push(`(m.created_at AT TIME ZONE $${params.length})::date <= $${params.length - 1}::date`);
  }
  const kinds = (opts.kinds ?? []).filter((k) => ['image', 'audio', 'file', 'video'].includes(k));
  if (kinds.length > 0) {
    params.push(kinds);
    where.push(
      `EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.meta->'attachments','[]'::jsonb)) a WHERE a->>'kind' = ANY($${params.length}::text[]))`,
    );
  }
  if (opts.messageId) {
    params.push(opts.messageId);
    where.push(`m.id = $${params.length}::uuid`);
  }
  const { rows } = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE ${where.join(' AND ')}
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT ${limit + 1} OFFSET ${page.offset}`,
    params,
  );
  const sliced = slicePage(rows, limit, page.offset, rows.length);
  const items = await decorateMessages(tenantId, agentId, userId, sliced.items);
  const needle = opts.query?.trim();
  return {
    items: items.map((m) => {
      const meta = (m.meta && typeof m.meta === 'object' ? m.meta : {}) as Record<string, unknown>;
      const unavailable = meta.mediaDeleted === true;
      const text = String(m.content ?? '');
      const displayText = m.role === 'assistant' ? normalizeAssistantOutput(text).content : text;
      const lower = displayText.toLowerCase();
      const idx = needle ? lower.indexOf(needle.toLowerCase()) : -1;
      const snippet = unavailable
        ? '该内容已不可见或已删除'
        : idx >= 0
          ? displayText.slice(Math.max(0, idx - 24), Math.min(displayText.length, idx + needle!.length + 48))
          : displayText.slice(0, 80);
      if (unavailable) {
        // 不向客户端返回已删除媒体派生消息的正文或原始 meta（仅保留中性定位字段与不可见提示）。
        return {
          id: m.id,
          tenantId: m.tenantId,
          conversationId: m.conversationId,
          role: m.role,
          createdAt: m.createdAt,
          clientMessageId: m.clientMessageId,
          meta: { mediaDeleted: true },
          snippet,
          unavailable: true,
        };
      }
      return { ...m, snippet, unavailable };
    }),
    nextCursor: sliced.nextCursor,
  };
}

/** M15.1：记忆来源定位到原消息所在窗口（目标消息之前在目标之后的上下文），找不到给中性不存在。 */
export async function locateConversationMessage(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  messageId: string,
  opts: { before?: number; after?: number } = {},
) {
  await getConversation(tenantId, agentId, userId, conversationId);
  const target = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE m.id=$1 AND m.conversation_id=$2 AND m.tenant_id=$3 AND c.user_id=$4 AND c.agent_id=$5
       AND m.deleted_at IS NULL AND m.visibility_scope='private'
       AND (m.owner_user_id=$4 OR m.owner_user_id IS NULL)
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')`,
    [messageId, conversationId, tenantId, userId, agentId],
  );
  if (!target.rows[0]) {
    return { items: [], targetMessageId: messageId, unavailable: true, message: '原消息已不可见或无权访问' };
  }
  const targetMeta = (target.rows[0].meta ?? {}) as Record<string, unknown>;
  if (targetMeta.mediaDeleted === true) {
    return { items: [], targetMessageId: messageId, unavailable: true, message: '原消息已不可见或无权访问' };
  }
  const before = Math.min(60, Math.max(0, opts.before ?? 20));
  const after = Math.min(60, Math.max(0, opts.after ?? 20));
  const t = target.rows[0];
  const older = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND m.deleted_at IS NULL AND m.visibility_scope='private'
       AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')
       AND (m.created_at, m.id) < ($4::timestamptz, $5::uuid)
     ORDER BY m.created_at DESC, m.id DESC LIMIT ${before}`,
    [conversationId, tenantId, userId, t.created_at, t.id],
  );
  const newer = await query<Record<string, unknown>>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.role, m.content, m.meta,
            m.client_message_id, m.created_at
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE m.conversation_id=$1 AND m.tenant_id=$2 AND c.user_id=$3
       AND m.deleted_at IS NULL AND m.visibility_scope='private'
       AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')
       AND (m.created_at, m.id) > ($4::timestamptz, $5::uuid)
     ORDER BY m.created_at ASC, m.id ASC LIMIT ${after}`,
    [conversationId, tenantId, userId, t.created_at, t.id],
  );
  const rows = [...older.rows.reverse(), t, ...newer.rows];
  return {
    items: await decorateMessages(tenantId, agentId, userId, rows),
    targetMessageId: messageId,
    unavailable: false,
  };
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
       AND c.agent_id=$4 AND m.deleted_at IS NULL
       AND NOT (m.role='system' AND m.meta->>'synthetic'='true')${visibilitySql}${beforeSql}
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
    /** M15.1：推断转写仍属于用户输入角色但不得生成 user_assertion；纯画面占位用 system 且跳过观察。 */
    role?: 'user' | 'system';
    inputProvenance?: 'user_assertion' | 'agent_inference' | 'system_context';
    skipObservation?: boolean;
    /** 纯画面/合成占位不参与记忆提取（仅参与任务组装）。 */
    skipMemoryExtract?: boolean;
    observationProvenance?: 'user_assertion' | 'agent_inference';
    observationType?: string;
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
    const role = input.role ?? 'user';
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
      eventType: role === 'system' ? 'chat.system_context' : 'chat.user_message',
      aggregateType: 'message',
      aggregateId: messageId,
      aggregateVersion: 1,
      idempotencyKey: cmid ? `msg:${conversationId}:${cmid}` : null,
      payload: {
        conversationId,
        messageId,
        contentLength: input.content.length,
        ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
      },
    });

    const messageMeta: Record<string, unknown> = {
      ...(input.meta ?? {}),
      sourceChannel: input.sourceChannel ?? 'web',
      ...(input.inputProvenance ? { inputProvenance: input.inputProvenance } : {}),
      ...(input.skipMemoryExtract ? { skipMemoryExtract: true } : {}),
      ...(role === 'system' ? { synthetic: true } : {}),
      ...(input.mediaIds?.length ? { mediaIds: input.mediaIds } : {}),
    };
    const inserted = await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id, visibility_scope, owner_user_id, source_channel)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,'private',$8,'web')
       ON CONFLICT (conversation_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING
       RETURNING ${MSG_COLUMNS}`,
      [messageId, tenantId, conversationId, role, input.content, JSON.stringify(messageMeta), cmid, userId],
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

    // M15.1：推断转写/画面占位不写入“用户明确陈述”观察；由媒体观察/声明承载来源与可信度。
    if (!input.skipObservation && role !== 'system' && input.inputProvenance !== 'system_context') {
      const observationId = newId();
      const observedProvenance =
        input.observationProvenance ??
        (input.inputProvenance === 'agent_inference' ? 'agent_inference' : 'user_assertion');
      const epistemicStatus = observedProvenance === 'user_assertion' ? 'asserted' : 'inferred';
      await client.query(
        `INSERT INTO observations(
           id, tenant_id, agent_id, user_id, session_id, modality, observation_type,
           content, provenance_type, source_ref, observed_at, event_id, privacy_scope,
           provenance_source, provenance_processing, epistemic_status, visibility_scope, owner_user_id
         ) VALUES ($1,$2,$3,$4,$5,'text',$6,$7,$8,$9,now(),$10,'agent_local',
                   $11,'["normalized"]'::jsonb,$12,'private',$4)`,
        [
          observationId,
          tenantId,
          agentId,
          userId,
          conversationId,
          input.observationType ?? 'chat.user_message',
          JSON.stringify({ conversationId, messageId, text: input.content }),
          observedProvenance,
          messageId,
          eventId,
          observedProvenance === 'user_assertion' ? 'user_input' : 'system_generated',
          epistemicStatus,
        ],
      );
      await appendObservationCreatedEvent(client, {
        tenantId,
        agentId,
        userId,
        sessionId: conversationId,
        correlationId: correlationId ?? null,
        observationId,
        source: input.observationType ?? 'chat.user_message',
      });
    }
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
    const normalized = normalizeAssistantOutput(input.content);
    if (!normalized.content) throw AppError.validation('模型未生成可展示内容');
    const id = newId();
    const meta = {
      ...(input.meta ?? {}),
      outputProvenance: {
        version: normalized.provenance.version,
        origin: normalized.provenance.origin,
        strippedHeaderCount: normalized.provenance.strippedHeaderCount,
        strippedHeaderKinds: normalized.provenance.headers.map((h) => h.kind),
        rawLength: normalized.provenance.rawLength,
        canonicalLength: normalized.provenance.canonicalLength,
        rawStored: false,
      },
    };
    const { rows } = await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id)
       VALUES ($1,$2,$3,'assistant',$4,$5,$6)
       RETURNING ${MSG_COLUMNS}`,
      [id, tenantId, conversationId, normalized.content, JSON.stringify(meta), input.clientMessageId ?? null],
    );
    if (normalized.provenance.strippedHeaderCount > 0) {
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'chat-service',
        action: 'message.output_normalized',
        targetType: 'message',
        targetId: id,
        outcome: 'success',
        correlationId: input.correlationId ?? null,
        metadata: {
          messageId: id,
          conversationId,
          strippedHeaderCount: normalized.provenance.strippedHeaderCount,
          strippedHeaderKinds: normalized.provenance.headers.map((h) => h.kind),
          rawLength: normalized.raw.length,
          canonicalLength: normalized.content.length,
          rawSha256: createHash('sha256').update(normalized.raw).digest('hex'),
          rawStored: false,
        },
      });
    }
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
export interface RecordAssistantMessageInput {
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
  /** M15.1：额外来源/媒体绑定元数据（不存正文）。 */
  extraMeta?: Record<string, unknown>;
  /** M15.1：纯画面占位等无用户明确陈述场景不触发记忆提取。 */
  skipMemoryExtract?: boolean;
  /** M15.4.2：调用方已做规范化展示时，可单独传入模型原始输出用于来源摘要审计（不落正文）。 */
  rawContent?: string;
}

type RecordAssistantResult = { id: string; duplicate: boolean; citations: Awaited<ReturnType<typeof loadMessageCitations>> extends Map<string, infer V> ? V : never };

/** M15.1：事务内复用同一提交逻辑（不嵌事务、不重复计费/事件/入队）。 */
export async function recordAssistantMessageInTx(
  client: pg.PoolClient,
  input: RecordAssistantMessageInput,
): Promise<RecordAssistantResult> {
  const { enqueueJob } = await import('../jobs/queue.js');
  const conv = await client.query(
    `SELECT id FROM conversations
     WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND agent_id=$4 AND deleted_at IS NULL FOR UPDATE`,
    [input.conversationId, input.tenantId, input.userId, input.agentId],
  );
  if (!conv.rows[0]) throw AppError.notFound('对话不存在');
  const rawOutput = input.rawContent ?? input.content;
  const normalized = normalizeAssistantOutput(rawOutput);
  if (!normalized.content) throw AppError.validation('模型未生成可展示内容');
  const canonicalContent = normalized.content;
  const outputMeta = {
    outputProvenance: {
      version: normalized.provenance.version,
      origin: normalized.provenance.origin,
      strippedHeaderCount: normalized.provenance.strippedHeaderCount,
      strippedHeaderKinds: normalized.provenance.headers.map((h) => h.kind),
      rawLength: normalized.provenance.rawLength,
      canonicalLength: normalized.provenance.canonicalLength,
      rawStored: false,
    },
  };
  const id = newId();
  // A5：派生回复/记忆继承触发消息的可见范围与群标识，避免群聊内容私有化或私聊内容进群。
  const origin = await client.query<{ visibility_scope: string; owner_user_id: string | null; group_id: string | null }>(
    `SELECT visibility_scope, owner_user_id, group_id FROM messages
     WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND deleted_at IS NULL`,
    [input.replyToMessageId, input.tenantId, input.conversationId],
  );
  if (!origin.rows[0]) throw AppError.notFound('触发消息不存在');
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
      canonicalContent,
      JSON.stringify({
        contextPackageId: input.contextPackageId,
        provider: input.provider,
        model: input.model,
        finishReason: input.finishReason,
        usageEstimated: input.usage.estimated,
        ...(input.capabilityKey ? { capabilityKey: input.capabilityKey } : {}),
        ...(input.selectedPreferenceRefs?.length
          ? { selectedPreferenceRefs: input.selectedPreferenceRefs }
          : {}),
        ...(input.skipMemoryExtract ? { skipMemoryExtract: true } : {}),
        ...(input.extraMeta ?? {}),
        ...outputMeta,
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
  if (normalized.provenance.strippedHeaderCount > 0) {
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: 'chat-service',
      action: 'message.output_normalized',
      targetType: 'message',
      targetId: id,
      outcome: 'success',
      correlationId: input.correlationId ?? null,
      metadata: {
        messageId: id,
        conversationId: input.conversationId,
        strippedHeaderCount: normalized.provenance.strippedHeaderCount,
        strippedHeaderKinds: normalized.provenance.headers.map((h) => h.kind),
        rawLength: normalized.raw.length,
        canonicalLength: canonicalContent.length,
        rawSha256: createHash('sha256').update(normalized.raw).digest('hex'),
        rawStored: false,
      },
    });
  }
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

  // 幂等入队：同一助手消息只提取一次（M3 记忆候选闭环）；纯画面/无明确用户陈述时跳过。
  if (!input.skipMemoryExtract) {
    await enqueueJob(client, {
      tenantId: input.tenantId,
      jobType: 'memory.extract',
      idempotencyKey: `extract:${id}`,
      payload: { conversationId: input.conversationId, assistantMessageId: id },
      aggregateId: id,
    });
  }
  return { id, duplicate: false, citations };
}

export async function recordAssistantMessage(input: RecordAssistantMessageInput): Promise<RecordAssistantResult> {
  return withTransaction((client) => recordAssistantMessageInTx(client, input));
}