import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { randomUUID } from 'node:crypto';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { sha256Hex } from '../lib/crypto.js';
import { pageParams, slicePage } from '../lib/pagination.js';

export const MEMORY_COLUMNS = `id, tenant_id, agent_id, user_id, memory_type, status, content,
  normalized_claims, provenance_type, source_refs, evidence_refs, derived_from,
  relation_refs, confidence, importance, valid_from, valid_until, retention_class,
  privacy_scope, version, created_at, updated_at, embedding_status, embedding_error, embedding_updated_at`;

/**
 * 归属策略（FIX-05）：
 * - 本 API 返回/修改的记忆均为用户私有记忆：必须同时匹配 tenant_id + agent_id + user_id；
 * - `user_id IS NULL` 的记忆是 Agent 内部共享记忆（如 diary/内部推断），不通过用户接口暴露，
 *   也不允许用户按 ID 墓碑；删除用户数据时不会被误删，也不计入他人查询。
 */
export interface MemoryListFilter {
  query?: string;
  type?: string;
  status?: string;
  limit?: number;
  cursor?: string;
  /** 本地日期过滤（YYYY-MM-DD），配合 timeZone 按用户本地时区计算日界，避免 UTC 日期偏移。 */
  dateFrom?: string;
  dateTo?: string;
  timeZone?: string;
}

function safeMemoryTimeZone(raw?: string): string {
  const tz = raw?.trim() || 'UTC';
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(tz)) throw AppError.validation('时区格式无效');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    throw AppError.validation('时区无效');
  }
}

function escapeIlike(input: string): string {
  return input.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export async function listMemories(
  tenantId: string,
  agentId: string,
  userId: string,
  filter: MemoryListFilter,
) {
  const page = pageParams(filter.limit, filter.cursor, 50);
  const conditions = [
    'tenant_id=$1',
    'agent_id=$2',
    'user_id=$3',
    'deleted_at IS NULL',
    // FIX-12：所有列表永远排除 tombstoned（含显式 status 查询）。
    `status <> 'tombstoned'`,
  ];
  const params: unknown[] = [tenantId, agentId, userId];
  let idx = 4;

  if (filter.type) {
    conditions.push(`memory_type=$${idx++}`);
    params.push(filter.type);
  }
  if (filter.status) {
    conditions.push(`status=$${idx++}`);
    params.push(filter.status);
  }
  if (filter.query) {
    conditions.push(`content ILIKE $${idx++} ESCAPE '\\'`);
    params.push(`%${escapeIlike(filter.query)}%`);
  }
  if (filter.dateFrom || filter.dateTo) {
    const tz = safeMemoryTimeZone(filter.timeZone);
    const tzIdx = idx++;
    params.push(tz);
    if (filter.dateFrom) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(filter.dateFrom)) throw AppError.validation('起始日期格式应为 YYYY-MM-DD');
      conditions.push(`(updated_at AT TIME ZONE $${tzIdx})::date >= $${idx++}::date`);
      params.push(filter.dateFrom);
    }
    if (filter.dateTo) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(filter.dateTo)) throw AppError.validation('结束日期格式应为 YYYY-MM-DD');
      conditions.push(`(updated_at AT TIME ZONE $${tzIdx})::date <= $${idx++}::date`);
      params.push(filter.dateTo);
    }
  }

  const { rows } = await query(
    `SELECT ${MEMORY_COLUMNS} FROM memory_records
     WHERE ${conditions.join(' AND ')}
     ORDER BY importance DESC, updated_at DESC, id
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    params,
  );
  const sliced = slicePage(camelRows(rows), page.limit, page.offset, rows.length);
  return { items: sliced.items, nextCursor: sliced.nextCursor };
}

export async function requestMemoryEmbedding(
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
  correlationId?: string,
): Promise<{ status: string; embeddingStatus: string; embeddingError: string | null }> {
  const cur = await query<{ id: string; status: string; content: string; version: number }>(
    `SELECT id, status, content, version FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'`,
    [memoryId, tenantId, agentId, userId],
  );
  const row = cur.rows[0];
  if (!row) throw AppError.notFound('记忆不存在或已删除');
  if (!row.content?.trim()) throw AppError.validation('空记忆无法生成嵌入');
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE memory_records SET embedding_status='pending', embedding_error=NULL, embedding_updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'`,
      [memoryId, tenantId],
    );
    await appendEvent(client, {
      tenantId, userId, correlationId: correlationId ?? null, eventType: 'memory.validated',
      aggregateType: 'memory', aggregateId: memoryId, aggregateVersion: Number(row.version ?? 1),
      payload: { memoryId, agentId, userId, replay: true },
      idempotencyKey: `memory.embed.request:${memoryId}:${randomUUID()}`,
    });
  });
  return { status: 'queued', embeddingStatus: 'pending', embeddingError: null };
}

export async function getMemory(
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
) {
  const { rows } = await query(
    `SELECT ${MEMORY_COLUMNS} FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'`,
    [memoryId, tenantId, agentId, userId],
  );
  if (!rows[0]) throw AppError.notFound('记忆不存在');
  const corrections = await query<{
    id: string;
    memory_version_before: number;
    memory_version_after: number;
    status: string;
    created_at: Date | string;
    rolled_back_at: Date | string | null;
  }>(
    `SELECT id, memory_version_before, memory_version_after, status, created_at, rolled_back_at
     FROM memory_corrections
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND memory_id=$4
     ORDER BY created_at DESC, id DESC`,
    [tenantId, agentId, userId, memoryId],
  );
  return {
    ...camelRow(rows[0]),
    corrections: corrections.rows.map((c) => ({
      id: c.id,
      versionBefore: Number(c.memory_version_before),
      versionAfter: Number(c.memory_version_after),
      status: c.status,
      createdAt: c.created_at instanceof Date ? c.created_at.toISOString() : new Date(c.created_at).toISOString(),
      rolledBackAt: c.rolled_back_at
        ? c.rolled_back_at instanceof Date
          ? c.rolled_back_at.toISOString()
          : new Date(c.rolled_back_at).toISOString()
        : null,
    })),
  };
}

/** 归一化记忆文本用于去重/冲突判定。 */
export function normalizeMemoryContent(content: string): string {
  return content
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:"'“”‘’()（）\[\]【】]/g, '')
    .trim();
}

export function dedupeKeyOf(content: string): string {
  return sha256Hex(normalizeMemoryContent(content)).slice(0, 48);
}

function bigrams(text: string): Set<string> {
  const s = normalizeMemoryContent(text).replace(/\s+/g, '');
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}

const NEGATION_RE = /(不|没|别|讨厌|厌恶|不再|拒绝|停止)/;

/**
 * 纯函数冲突/重复判定（FIX-13）：
 * - 归一化后完全相同 → duplicate；
 * - 字面相似度（bigram Jaccard）≥ 0.5 且一方含否定、另一方不含 → contradicts；
 *   冲突不会自动覆盖任何一方，而是把双方标记为 conflicted 保留来源。
 */
export function detectConflict(a: string, b: string): 'duplicate' | 'contradicts' | 'none' {
  const na = normalizeMemoryContent(a);
  const nb = normalizeMemoryContent(b);
  if (!na || !nb) return 'none';
  if (na === nb) return 'duplicate';
  const A = bigrams(na);
  const B = bigrams(nb);
  if (A.size === 0 || B.size === 0) return 'none';
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  const jaccard = inter / (A.size + B.size - inter);
  if (jaccard >= 0.5) {
    const negA = NEGATION_RE.test(na);
    const negB = NEGATION_RE.test(nb);
    if (negA !== negB) return 'contradicts';
  }
  return 'none';
}

/** 用户手动添加：来源固定为 user_assertion，直接 active；重复内容不重复创建。 */
export async function createUserMemory(
  tenantId: string,
  agentId: string,
  userId: string,
  input: { content: string; memoryType: string; confidence: number; importance: number },
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const dedupeKey = dedupeKeyOf(input.content);
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `memory-card:${tenantId}:${agentId}:${userId}:${dedupeKey}`,
    ]);
    const existing = await client.query(
      `SELECT ${MEMORY_COLUMNS} FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4
         AND deleted_at IS NULL
         AND status IN ('candidate','validated','active','conflicted')
       LIMIT 1`,
      [tenantId, agentId, userId, dedupeKey],
    );
    if (existing.rows[0]) return camelRow(existing.rows[0]);

    const id = newId();
    const { rows } = await client.query(
      `INSERT INTO memory_records(
         id, tenant_id, agent_id, user_id, memory_type, status, content,
         provenance_type, confidence, importance, dedupe_key
       ) VALUES ($1,$2,$3,$4,$5,'active',$6,'user_assertion',$7,$8,$9)
       RETURNING ${MEMORY_COLUMNS}`,
      [id, tenantId, agentId, userId, input.memoryType, input.content, input.confidence, input.importance, dedupeKey],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { source: 'user_manual' },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'memory.create',
      targetType: 'memory',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
    return camelRow(rows[0] as Record<string, unknown>);
  });
}

const ALLOWED_TRANSITIONS: Record<string, { from: string[]; to: string; event: string }> = {
  validate: { from: ['candidate'], to: 'validated', event: 'memory.validated' },
  activate: { from: ['validated', 'conflicted'], to: 'active', event: 'memory.validated' },
  retract: {
    from: ['candidate', 'validated', 'active', 'superseded', 'conflicted'],
    to: 'retracted',
    event: 'memory.retracted',
  },
  supersede: { from: ['active', 'validated'], to: 'superseded', event: 'memory.superseded' },
};

/** 记忆状态迁移（乐观锁 + 状态机 + 归属过滤 + 事件 + 审计）。 */
export async function transitionMemory(
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
  action: 'validate' | 'activate' | 'retract' | 'supersede',
  expectedVersion: number,
  correlationId?: string,
  client?: pg.PoolClient,
) {
  const rule = ALLOWED_TRANSITIONS[action];
  if (!rule) throw AppError.validation('不支持的记忆操作');

  const exec = async (c: pg.PoolClient) => {
    const current = await c.query<{ status: string; version: number }>(
      `SELECT status, version FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND deleted_at IS NULL AND status <> 'tombstoned'
       FOR UPDATE`,
      [memoryId, tenantId, agentId, userId],
    );
    if (!current.rows[0]) throw AppError.notFound('记忆不存在');
    if (current.rows[0].version !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '记忆版本冲突，请刷新后重试', {
        currentVersion: current.rows[0].version,
      });
    }
    if (!rule.from.includes(current.rows[0].status)) {
      throw AppError.validation(`当前状态 ${current.rows[0].status} 不允许执行 ${action}`);
    }

    const updated = await c.query(
      `UPDATE memory_records SET status=$5, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND version=$6 AND deleted_at IS NULL AND status <> 'tombstoned'
       RETURNING ${MEMORY_COLUMNS}`,
      [memoryId, tenantId, agentId, userId, rule.to, expectedVersion],
    );
    if ((updated.rowCount ?? 0) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '记忆版本冲突，请刷新后重试');
    }

    await appendEvent(c, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: rule.event,
      aggregateType: 'memory',
      aggregateId: memoryId,
      aggregateVersion: expectedVersion + 1,
      payload: { status: rule.to, action },
    });
    await writeAudit(c, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: `memory.${action}`,
      targetType: 'memory',
      targetId: memoryId,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
    return camelRow(updated.rows[0] as Record<string, unknown>);
  };

  return client ? exec(client) : withTransaction(exec);
}

/**
 * 供删除/撤回在事务内把单条记忆置为 tombstoned（FIX-05/12）：
 * 必须带 user_id 归属条件，同时写 deleted_at 并删除其 embedding；返回是否真实命中。
 */
export async function tombstoneMemoryInTx(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  memoryId: string,
): Promise<boolean> {
  const res = await client.query<{ id: string }>(
    `UPDATE memory_records
     SET status='tombstoned', content='', normalized_claims='[]',
         version=version+1, updated_at=now(), deleted_at=now()
     WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND status <> 'tombstoned'
     RETURNING id`,
    [memoryId, tenantId, userId],
  );
  const hit = (res.rowCount ?? 0) > 0;
  if (hit) {
    await client.query(
      `DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`,
      [tenantId, memoryId],
    );
    await client.query(
      `DELETE FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2 AND memory_id=$3`,
      [tenantId, userId, memoryId],
    );
  }
  return hit;
}

/** 批量 tombstone 某用户的全部记忆，并按该用户自己的 memory_id 集合清理 embedding。 */
export async function tombstoneAllMemoriesForUserInTx(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
): Promise<number> {
  const res = await client.query<{ id: string }>(
    `UPDATE memory_records
     SET status='tombstoned', content='', normalized_claims='[]',
         version=version+1, updated_at=now(), deleted_at=now()
     WHERE tenant_id=$1 AND user_id=$2 AND status <> 'tombstoned'
     RETURNING id`,
    [tenantId, userId],
  );
  const ids = res.rows.map((r) => r.id);
  if (ids.length > 0) {
    await client.query(
      `DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])`,
      [tenantId, ids],
    );
    await client.query(
      `DELETE FROM memory_corrections
       WHERE tenant_id=$1 AND user_id=$2 AND memory_id = ANY($3::uuid[])`,
      [tenantId, userId, ids],
    );
  }
  return ids.length;
}

/**
 * 供 ContextBuilder 使用的检索（FIX-13/14）：
 * 仅返回该用户的有效记忆（active/validated/conflicted），带来源/时间/置信度；
 * 关键词 ILIKE 转义，向量检索见 searchMemoriesByVector。
 */
export async function searchMemories(params: {
  tenantId: string;
  agentId: string;
  userId: string;
  queryText?: string;
  limit?: number;
}) {
  const limit = Math.min(50, Math.max(1, params.limit ?? 12));
  const cond = [
    'tenant_id=$1',
    'agent_id=$2',
    'user_id=$3',
    'deleted_at IS NULL',
    `status IN ('active','validated','conflicted')`,
    // A6 回退：与记忆卡装载同一口径，排除已遗忘、非私有无权项与归属他人的记录。
    `clarity <> 'forgotten'`,
    `visibility_scope='private'`,
    `(owner_user_id=$3 OR owner_user_id IS NULL OR owner_user_id=user_id)`,
  ];
  const args: unknown[] = [params.tenantId, params.agentId, params.userId];
  if (params.queryText && params.queryText.trim()) {
    // 用最长 40 字的查询片段做模糊匹配；无命中时再回退最近记忆。
    const q = escapeIlike(params.queryText.trim().slice(0, 40));
    cond.push(`content ILIKE $4 ESCAPE '\\'`);
    args.push(`%${q}%`);
  }
  const { rows } = await query<{
    id: string;
    content: string;
    memory_type: string;
    status: string;
    provenance_type: string;
    confidence: number;
    evidence_refs: unknown;
    source_refs: unknown;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, content, memory_type, status, provenance_type, confidence,
            evidence_refs, source_refs, created_at, updated_at
     FROM memory_records
     WHERE ${cond.join(' AND ')}
     ORDER BY CASE status WHEN 'conflicted' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,
              importance DESC, updated_at DESC
     LIMIT ${limit}`,
    args,
  );
  return rows.map((r) => ({
    id: r.id,
    content: r.content,
    memoryType: r.memory_type,
    status: r.status,
    provenanceType: r.provenance_type,
    confidence: Number(r.confidence),
    evidenceRefs: Array.isArray(r.evidence_refs) ? (r.evidence_refs as string[]) : [],
    sourceRefs: Array.isArray(r.source_refs) ? (r.source_refs as string[]) : [],
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));
}

/** pgvector 检索（FIX-13）：仅在存在 embedding 行时生效；扩展/数据缺失时回退空数组。 */
export async function searchMemoriesByVector(params: {
  tenantId: string;
  agentId: string;
  userId: string;
  embedding: number[];
  limit?: number;
}): Promise<{ id: string; content: string; distance: number }[]> {
  if (params.embedding.length !== 1536) return [];
  const vec = `[${params.embedding.map((n) => Number(n.toFixed(6))).join(',')}]`;
  const limit = Math.min(20, Math.max(1, params.limit ?? 6));
  try {
    const { rows } = await query<{ id: string; content: string; distance: number }>(
      `SELECT m.id, m.content, (e.embedding <=> $4::vector) AS distance
       FROM memory_embeddings e
       JOIN memory_records m ON m.id = e.memory_id
       WHERE e.tenant_id=$1 AND m.tenant_id=$1 AND m.agent_id=$2 AND m.user_id=$3
         AND m.deleted_at IS NULL AND m.status IN ('active','validated','conflicted')
         AND m.clarity <> 'forgotten' AND m.visibility_scope='private'
         AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL OR m.owner_user_id=m.user_id)
       ORDER BY e.embedding <=> $4::vector
       LIMIT ${limit}`,
      [params.tenantId, params.agentId, params.userId, vec],
    );
    return rows.map((r) => ({ id: r.id, content: r.content, distance: Number(r.distance) }));
  } catch {
    return [];
  }
}