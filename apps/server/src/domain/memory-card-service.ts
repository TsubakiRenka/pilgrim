import type pg from 'pg';
import {
  memoryCardSections,
  type MemoryCardItemDTO,
  type MemoryCardResponseDTO,
  type MemoryCardSection,
  type MemoryClarity,
  type CreateMemoryCardEntryRequest,
  type UpdateMemoryCardEntryRequest,
} from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { dedupeKeyOf, normalizeMemoryContent } from './memory-service.js';
import { recoverClarityOnRecall } from './memory-decay-service.js';
import type { ContextAudience } from '../context/types.js';
import { buildRecordVisibilitySql, validateAudience } from '../context/visibility.js';
import {
  detectSubjectRole,
  encodeAttributionTags,
  inferSemanticKind,
  renderFirstPersonMemory,
  semanticKindLabel,
  memoryUncertainty,
  memoryStatusLabel,
} from './memory-quality-service.js';

/** 参与“内容已存在”判定的活跃类状态；superseded/retracted/tombstoned 不参与。 */
export const ACTIVE_DEDUPE_STATUSES = ['candidate', 'validated', 'active', 'conflicted'] as const;

export function isActiveDedupeStatus(status: string | null | undefined): boolean {
  return (ACTIVE_DEDUPE_STATUSES as readonly string[]).includes(String(status ?? ''));
}

export const MEMORY_CARD_BUDGET_TOKENS = 800;

const PROVENANCE_LABELS: Record<string, string> = {
  user_assertion: '用户明确陈述',
  user_confirmed: '用户已确认',
  direct_observation: '直接观察',
  external_source: '外部资料',
  inference: 'AI 推断',
  agent_inference: 'AI 推断',
  model_generated: '模型生成',
  tool_result: '工具结果',
};

const CARD_COLUMNS = `id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
  provenance_type, provenance_source, epistemic_status, semantic_kind, evidence_count,
  source_refs, evidence_refs, relation_refs, confidence, importance,
  valid_from, valid_until, version, created_at, updated_at, visibility_scope, group_id,
  pinned, clarity, clarity_changed_at, last_seen_at, recall_count, card_section, forgotten_at`;

export function deriveCardSection(memoryType: string | null | undefined): MemoryCardSection {
  switch (memoryType) {
    case 'relationship':
      return 'about_us';
    case 'preference':
    case 'semantic':
    case 'procedural':
      return 'about_user';
    case 'episodic':
      return 'recent';
    default:
      return 'other';
  }
}

function defaultMemoryType(section: MemoryCardSection): string {
  switch (section) {
    case 'about_us':
      return 'relationship';
    case 'commitments':
      return 'procedural';
    case 'recent':
      return 'episodic';
    case 'about_user':
      return 'preference';
    default:
      return 'semantic';
  }
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? String((v as Record<string, unknown>).id ?? '') : ''))
    .filter(Boolean);
}

function conflictsOf(relationRefs: unknown): string[] {
  if (!Array.isArray(relationRefs)) return [];
  const out: string[] = [];
  for (const ref of relationRefs) {
    if (ref && typeof ref === 'object') {
      const r = ref as Record<string, unknown>;
      if (String(r.type ?? '').includes('conflict') && typeof r.id === 'string') out.push(r.id);
    }
  }
  return out;
}

export function toMemoryCardItem(row: Record<string, unknown>): MemoryCardItemDTO {
  const provenanceType = String(row.provenance_type ?? 'user_assertion');
  const clarity = (typeof row.clarity === 'string' ? row.clarity : 'vivid') as MemoryClarity;
  const section = (typeof row.card_section === 'string' ? row.card_section : deriveCardSection(String(row.memory_type ?? ''))) as MemoryCardSection;
  const sourceRefs = stringArray(row.source_refs);
  const status = String(row.status ?? 'active');
  const content = String(row.content ?? '');
  const semanticKind = inferSemanticKind({
    content,
    memoryType: String(row.memory_type ?? 'semantic'),
    provenanceType,
    explicit: row.semantic_kind,
  });
  return {
    id: String(row.id),
    section,
    content,
    firstPersonText: renderFirstPersonMemory({ content, semanticKind, status, provenanceType }),
    semanticKind,
    semanticKindLabel: semanticKindLabel(semanticKind),
    statusLabel: memoryStatusLabel(status),
    uncertainty: memoryUncertainty(status),
    isCandidate: status === 'candidate',
    evidenceCount: Number(row.evidence_count ?? 0),
    visibilityScope: String(row.visibility_scope ?? 'private'),
    provenanceSource: row.provenance_source ? String(row.provenance_source) : null,
    epistemicStatus: row.epistemic_status ? String(row.epistemic_status) : null,
    memoryType: String(row.memory_type ?? 'semantic'),
    source: provenanceType === 'user_assertion' || sourceRefs.some((s) => s.startsWith('memory_card:manual'))
      ? 'manual'
      : 'auto',
    provenanceType,
    provenanceLabel: PROVENANCE_LABELS[provenanceType] ?? 'AI 推断',
    pinned: Boolean(row.pinned),
    clarity,
    clarityChangedAt: row.clarity_changed_at ? new Date(row.clarity_changed_at as string | Date).toISOString() : null,
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 0.5),
    lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at as string | Date).toISOString() : null,
    recallCount: Number(row.recall_count ?? 0),
    status,
    conflicts: conflictsOf(row.relation_refs),
    version: Number(row.version ?? 1),
    createdAt: row.created_at ? new Date(row.created_at as string | Date).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : new Date().toISOString(),
    canEdit: !['tombstoned', 'retracted'].includes(String(row.status ?? '')),
  };
}

type SimpleDb = { query<T = any>(text: string, params?: unknown[]): Promise<{ rows: T[] }> };

async function assertAgentRow(
  db: SimpleDb,
  tenantId: string,
  agentId: string,
): Promise<{ id: string; name: string; archived_at: Date | null; deleted_at: Date | null }> {
  const { rows } = await db.query<{ id: string; name: string; archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT id, name, archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2`,
    [agentId, tenantId],
  );
  const row = rows[0];
  if (!row || row.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
  return row;
}

async function assertAgentLiving(
  db: SimpleDb,
  tenantId: string,
  agentId: string,
): Promise<{ id: string; name: string; archived_at: Date | null; deleted_at: Date | null }> {
  const row = await assertAgentRow(db, tenantId, agentId);
  if (row.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再修改记忆卡');
  return row;
}

function escapeIlike(input: string): string {
  return input.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface MemoryCardListOptions {
  section?: string;
  clarity?: string;
  q?: string;
  includeForgotten?: boolean;
  includePending?: boolean;
  runDecay?: boolean;
}

export async function listMemoryCard(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: MemoryCardListOptions = {},
): Promise<MemoryCardResponseDTO> {
  // 归档伙伴仍可只读查看；写入接口会由 assertAgentLiving 拒绝。GET 不再触发衰减副作用（改由每日维护 Job / 手动入口）。
  const agent = await assertAgentRow(getPool() as unknown as SimpleDb, tenantId, agentId);
  void opts.runDecay;

  const cond = [
    'tenant_id=$1',
    'agent_id=$2',
    'user_id=$3',
    'deleted_at IS NULL',
    `status <> 'tombstoned'`,
    `status <> 'retracted'`,
    `status <> 'superseded'`,
  ];
  const params: unknown[] = [tenantId, agentId, userId];
  let idx = 4;
  if (!opts.includePending) {
    cond.push(`status IN ('active','validated','conflicted')`);
  }
  if (!opts.includeForgotten) {
    cond.push(`clarity <> 'forgotten'`);
    cond.push(`(valid_until IS NULL OR valid_until > now())`);
  }
  if (opts.section) {
    cond.push(`card_section = $${idx++}`);
    params.push(opts.section);
  }
  if (opts.clarity) {
    cond.push(`clarity = $${idx++}`);
    params.push(opts.clarity);
  }
  if (opts.q && opts.q.trim()) {
    cond.push(`content ILIKE $${idx++} ESCAPE '\\'`);
    params.push(`%${escapeIlike(opts.q.trim())}%`);
  }

  const { rows } = await query<Record<string, unknown>>(
    `SELECT ${CARD_COLUMNS} FROM memory_records
     WHERE ${cond.join(' AND ')}
     ORDER BY pinned DESC, importance DESC, last_seen_at DESC, updated_at DESC, id
     LIMIT 300`,
    params,
  );
  const items = rows.map((row) => {
    const item = toMemoryCardItem(row);
    return agent.archived_at ? { ...item, canEdit: false } : item;
  });

  // 统计（不受 section/clarity/q 过滤影响，只受 includeForgotten/includePending 显示语义影响）
  const stats = await query<{ total: string; pinned: string; pending: string; forgotten: string }>(
    `SELECT
       count(*) FILTER (WHERE status IN ('active','validated','conflicted') AND clarity <> 'forgotten') AS total,
       count(*) FILTER (WHERE status IN ('active','validated','conflicted') AND clarity <> 'forgotten' AND pinned) AS pinned,
       count(*) FILTER (WHERE status = 'candidate') AS pending,
       count(*) FILTER (WHERE status IN ('active','validated','conflicted') AND clarity = 'forgotten') AS forgotten
     FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND status <> 'tombstoned'`,
    [tenantId, agentId, userId],
  );
  const s = stats.rows[0];

  const groups: MemoryCardResponseDTO['groups'] = {
    about_user: [],
    about_us: [],
    commitments: [],
    recent: [],
    other: [],
  };
  for (const item of items) {
    if (!memoryCardSections.includes(item.section)) continue;
    groups[item.section].push(item);
  }
  const totalTokenEstimate = items.reduce(
    (acc, item) => acc + Math.ceil(item.content.length / 2),
    0,
  );

  const confirmedItems = items.filter((i) => ['active', 'validated', 'conflicted'].includes(i.status));
  const pendingItems = items.filter((i) => i.status === 'candidate');
  const historicalItems = items.filter((i) => ['retracted', 'superseded'].includes(i.status));
  return {
    agentId,
    items,
    confirmedItems,
    pendingItems,
    historicalItems,
    groups,
    counts: {
      total: Number(s?.total ?? 0),
      pinned: Number(s?.pinned ?? 0),
      pending: Number(s?.pending ?? 0),
      forgotten: Number(s?.forgotten ?? 0),
    },
    totalTokenEstimate,
    lastDecayAt: await loadLastDecayAt(tenantId, userId, agentId),
  };
}

async function loadLastDecayAt(
  tenantId: string,
  userId: string,
  agentId: string,
): Promise<string | null> {
  try {
    const r = await getPool().query<{ at: string | null }>(
      `SELECT settings->>$3 AS at FROM user_agent_preferences WHERE tenant_id=$1 AND user_id=$2 LIMIT 1`,
      [tenantId, userId, `memoryDecayAt:${agentId}`],
    );
    return r.rows[0]?.at ?? null;
  } catch {
    return null;
  }
}

export async function getMemoryCardEntry(
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
): Promise<MemoryCardItemDTO> {
  const agent = await assertAgentRow(getPool() as unknown as SimpleDb, tenantId, agentId);
  const { rows } = await query<Record<string, unknown>>(
    `SELECT ${CARD_COLUMNS} FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'`,
    [memoryId, tenantId, agentId, userId],
  );
  if (!rows[0]) throw AppError.notFound('记忆卡条目不存在');
  const item = toMemoryCardItem(rows[0]);
  return agent.archived_at ? { ...item, canEdit: false } : item;
}

export async function createMemoryCardEntry(
  tenantId: string,
  agentId: string,
  userId: string,
  input: CreateMemoryCardEntryRequest,
  correlationId?: string | null,
): Promise<MemoryCardItemDTO> {
  return withTransaction(async (client) => {
    await assertAgentLiving(client as unknown as SimpleDb, tenantId, agentId);
    const section = input.section;
    const memoryType = input.memoryType ?? defaultMemoryType(section);
    const pinned = input.pinned ?? true;
    const idemRef = input.idempotencyKey ? `memory_card:idem:${input.idempotencyKey}` : null;

    if (idemRef) {
      const replay = await client.query<Record<string, unknown>>(
        `SELECT ${CARD_COLUMNS} FROM memory_records
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
           AND source_refs ? $4 AND deleted_at IS NULL AND status <> 'tombstoned'
         LIMIT 1`,
        [tenantId, agentId, userId, idemRef],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].content !== input.content) {
          throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 idempotencyKey 的内容不一致');
        }
        return toMemoryCardItem(replay.rows[0]);
      }
    }

    const dedupeKey = dedupeKeyOf(input.content);
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `memory-card:${tenantId}:${agentId}:${userId}:${dedupeKey}`,
    ]);
    const existing = await client.query<Record<string, unknown>>(
      `SELECT ${CARD_COLUMNS} FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4
         AND deleted_at IS NULL
         AND status IN ('candidate','validated','active','conflicted')
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, agentId, userId, dedupeKey],
    );
    if (existing.rows[0]) {
      // 不同请求的活跃同内容：明确 409 并携带已有记录 id；不修改也不复活旧记录。
      throw new AppError('MEMORY_DUPLICATE', '记忆卡中已存在相同内容的条目', {
        details: { existingId: String(existing.rows[0].id) },
      });
    }

    const id = newId();
    const sourceRefs = ['memory_card:manual', ...(idemRef ? [idemRef] : [])];
    const semanticKind = inferSemanticKind({ content: input.content, memoryType, provenanceType: 'user_assertion' });
    const detectedSubj = detectSubjectRole(input.content, 'owner');
    const attributionTags = encodeAttributionTags({
      subjectRole: detectedSubj === 'unknown' ? 'owner' : detectedSubj,
      speakerRole: 'owner',
      actorRole: detectedSubj === 'unknown' ? 'owner' : detectedSubj,
    });
    let inserted;
    try {
      inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO memory_records(
           id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
           provenance_type, provenance_source, provenance_processing, epistemic_status, semantic_kind, evidence_count,
           source_refs, confidence, importance, dedupe_key,
           pinned, clarity, clarity_changed_at, last_seen_at, recall_count, card_section,
           visibility_scope, group_id
         ) VALUES ($1,$2,$3,$4,$4,$5,'active',$6,'user_assertion','user_input',$13::jsonb,'asserted',$12,0,
                   $7::jsonb,1,$8,$9,$10,'vivid',now(),now(),0,$11,'private',NULL)
         RETURNING ${CARD_COLUMNS}`,
        [
          id,
          tenantId,
          agentId,
          userId,
          memoryType,
          input.content,
          JSON.stringify(sourceRefs),
          pinned ? 0.9 : 0.8,
          dedupeKey,
          pinned,
          section,
          semanticKind,
          JSON.stringify(attributionTags),
        ],
      );
    } catch (err) {
      if ((err as { code?: string } | null)?.code === '23505') {
        throw new AppError('MEMORY_DUPLICATE', '记忆卡中已存在相同内容的条目');
      }
      throw err;
    }
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.card.entry_created',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { section, pinned },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'memory_card.entry.create',
      targetType: 'memory',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { section, pinned },
    });
    return toMemoryCardItem(inserted.rows[0]!);
  });
}

export async function updateMemoryCardEntry(
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
  input: UpdateMemoryCardEntryRequest,
  correlationId?: string | null,
): Promise<MemoryCardItemDTO> {
  return withTransaction(async (client) => {
    await assertAgentLiving(client as unknown as SimpleDb, tenantId, agentId);
    const cur = await client.query<Record<string, unknown>>(
      `SELECT ${CARD_COLUMNS} FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND deleted_at IS NULL AND status <> 'tombstoned'
       FOR UPDATE`,
      [memoryId, tenantId, agentId, userId],
    );
    const old = cur.rows[0];
    if (!old) throw AppError.notFound('记忆卡条目不存在');
    if (['retracted', 'superseded'].includes(String(old.status))) {
      throw new AppError('MEMORY_NOT_EDITABLE', '该记忆条目已撤回或被替代，不能编辑');
    }
    if (input.expectedVersion !== undefined && Number(old.version) !== input.expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '记忆版本冲突，请刷新后重试', {
        currentVersion: Number(old.version),
      });
    }

    const oldSection = String(old.card_section ?? 'other') as MemoryCardSection;
    const nextSection = input.section ?? oldSection;
    const oldClarity = String(old.clarity ?? 'vivid') as MemoryClarity;
    const resetClarity = input.reset === true;
    const contentChanged =
      input.content !== undefined && normalizeMemoryContent(input.content) !== normalizeMemoryContent(String(old.content));

    if (contentChanged) {
      // 修订：首先检查活跃类状态是否已有同内容条目（避免撞唯一索引 500）。
      const newDedupeKey = dedupeKeyOf(input.content!);
      const dup = await client.query<{ id: string }>(
        `SELECT id FROM memory_records
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 AND id<>$5
           AND deleted_at IS NULL
           AND status IN ('candidate','validated','active','conflicted')
         LIMIT 1`,
        [tenantId, agentId, userId, newDedupeKey, memoryId],
      );
      if (dup.rows[0]) {
        throw new AppError('MEMORY_DUPLICATE', '已存在相同内容的活跃记忆条目', {
          details: { existingId: dup.rows[0].id },
        });
      }
      // 修订：新建用户断言记录并 supersede 旧记录，保留可回溯链路。
      const newMemoryId = newId();
      const promoted = oldClarity === 'forgotten' ? 'clear' : recoverClarityOnRecall(oldClarity);
      const nextClarity: MemoryClarity = resetClarity ? 'vivid' : input.clarity ?? promoted;
      await client.query(
        `UPDATE memory_records
         SET status='superseded', version=version+1, updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND version=$3`,
        [memoryId, tenantId, old.version],
      );
      const dedupeKey = newDedupeKey;
      const revisedKind = inferSemanticKind({ content: input.content!, memoryType: String(old.memory_type ?? 'semantic'), provenanceType: 'user_assertion' });
      const revisedSubjectRole = detectSubjectRole(input.content!, 'owner');
      const revisedAttribution = JSON.stringify(encodeAttributionTags({
        subjectRole: revisedSubjectRole,
        speakerRole: 'owner',
        actorRole: revisedSubjectRole,
      }));
      let inserted;
      try {
        inserted = await client.query<Record<string, unknown>>(
          `INSERT INTO memory_records(
             id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
             provenance_type, provenance_source, provenance_processing, epistemic_status, semantic_kind, evidence_count,
             source_refs, evidence_refs, relation_refs, confidence, importance,
             dedupe_key, pinned, clarity, clarity_changed_at, last_seen_at, recall_count,
             card_section, forgotten_at, visibility_scope, group_id
           ) VALUES ($1,$2,$3,$4::uuid,COALESCE($14::uuid,$4::uuid),$5,'active',$6,'user_assertion','user_input',$19::jsonb,'asserted',$15::text,
                     COALESCE($16::int,0)+1,'["memory_card:manual"]'::jsonb,
                     $7::jsonb,$8::jsonb,1,$9,$10,$11,$12,now(),now(),0,$13,NULL,$17::text,$18::uuid)
           RETURNING ${CARD_COLUMNS}`,
          [
            newMemoryId,
            tenantId,
            agentId,
            userId,
            String(old.memory_type ?? 'semantic'),
            input.content,
            JSON.stringify(old.evidence_refs ?? []),
            JSON.stringify([{ type: 'supersedes', id: memoryId }]),
            Number(old.importance ?? 0.8),
            dedupeKey,
            input.pinned ?? Boolean(old.pinned),
            nextClarity,
            nextSection,
            old.owner_user_id ?? null,
            revisedKind,
            old.evidence_count ?? 0,
            String(old.visibility_scope ?? 'private'),
            old.group_id ?? null,
            revisedAttribution,
          ],
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === '23505') {
          throw new AppError('MEMORY_DUPLICATE', '已存在相同内容的活跃记忆条目');
        }
        throw err;
      }
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId: correlationId ?? null,
        eventType: 'memory.card.entry_updated',
        aggregateType: 'memory',
        aggregateId: newMemoryId,
        aggregateVersion: 1,
        payload: { revisionOf: memoryId, section: nextSection, clarity: nextClarity },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'memory_card.entry.revise',
        targetType: 'memory',
        targetId: newMemoryId,
        outcome: 'success',
        correlationId: correlationId ?? null,
        metadata: { revisionOf: memoryId, section: nextSection },
      });
      return toMemoryCardItem(inserted.rows[0]!);
    }

    const nextPinned = input.pinned ?? Boolean(old.pinned);
    let nextClarity = oldClarity;
    if (resetClarity) nextClarity = 'vivid';
    else if (input.clarity) nextClarity = input.clarity;
    else if (input.pinned === true) nextClarity = recoverClarityOnRecall(oldClarity);
    const clarityChanged = nextClarity !== oldClarity;
    const nextForgottenAt =
      nextClarity === 'forgotten' ? old.forgotten_at ?? new Date() : null;
    const updated = await client.query<Record<string, unknown>>(
      `UPDATE memory_records
       SET pinned=$5, clarity=$6, clarity_changed_at=CASE WHEN $7 THEN now() ELSE clarity_changed_at END,
           forgotten_at=$8, card_section=$9, last_seen_at=now(), updated_at=now(), version=version+1
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       RETURNING ${CARD_COLUMNS}`,
      [
        memoryId,
        tenantId,
        agentId,
        userId,
        nextPinned,
        nextClarity,
        resetClarity || clarityChanged,
        nextForgottenAt,
        nextSection,
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.card.entry_updated',
      aggregateType: 'memory',
      aggregateId: memoryId,
      aggregateVersion: Number(old.version) + 1,
      payload: {
        pinned: nextPinned,
        clarity: nextClarity,
        section: nextSection,
        clarityChanged,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'memory_card.entry.update',
      targetType: 'memory',
      targetId: memoryId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { pin: input.pinned, clarity: nextClarity, section: nextSection },
    });
    return toMemoryCardItem(updated.rows[0]!);
  });
}

export interface ContextMemoryItem {
  id: string;
  content: string;
  section: MemoryCardSection;
  clarity: MemoryClarity;
  status: string;
  provenanceType: string;
  pinned: boolean;
  importance: number;
  confidence: number;
  updatedAt: string;
}

/** 供 ContextBuilder 使用的记忆卡注入（不含 forgotten）。 */
export function contextQueryTokens(queryText: string | undefined): string[] {
  const q = (queryText ?? '').normalize('NFKC').toLowerCase().trim();
  if (!q) return [];
  const tokens = new Set<string>();
  for (const part of q.split(/[\s,，。.;；:：!！?？/\\|()（）【】\[\]"'“”‘’]+/)) {
    if (!part) continue;
    tokens.add(part);
    if (/[\u4e00-\u9fff]/.test(part) && part.length > 2) {
      for (let i = 0; i < part.length - 1 && tokens.size < 16; i++) tokens.add(part.slice(i, i + 2));
    }
  }
  return [...tokens].slice(0, 12);
}

export function memoryRelevance(content: string, queryText: string | undefined, tokens: string[]): number {
  const q = (queryText ?? '').normalize('NFKC').toLowerCase().trim();
  if (!q) return 0;
  const c = content.normalize('NFKC').toLowerCase();
  if (c.includes(q)) return 1;
  if (tokens.length === 0) return 0;
  let hit = 0;
  for (const t of tokens) if (t && c.includes(t)) hit += 1;
  return hit / tokens.length;
}

export interface ContextMemoryCandidateRow {
  id: string;
  content: string;
  importance: string | number;
  pinned: boolean;
  updated_at: Date | string;
}

/**
 * A6 纯选择逻辑：置顶项优先，其次本轮主题匹配（按相关度而非固定权重），最后用高权重兜底；按 id 去重。
 */
export function selectContextMemoryRows<T extends ContextMemoryCandidateRow>(
  pinnedRows: T[],
  poolRows: T[],
  queryText: string | undefined,
  limit: number,
): T[] {
  const tokens = contextQueryTokens(queryText);
  const selected: T[] = [];
  const used = new Set<string>();
  const add = (r: T) => {
    if (used.has(r.id) || selected.length >= limit) return;
    used.add(r.id);
    selected.push(r);
  };
  for (const r of pinnedRows) add(r);
  const topicRanked = [...poolRows]
    .map((r) => ({ r, rel: memoryRelevance(r.content, queryText, tokens) }))
    .filter((x) => x.rel > 0)
    .sort(
      (a, b) =>
        b.rel - a.rel ||
        Number(b.r.importance) - Number(a.r.importance) ||
        Number(b.r.pinned) - Number(a.r.pinned) ||
        String(b.r.updated_at).localeCompare(String(a.r.updated_at)),
    );
  for (const x of topicRanked) add(x.r);
  // M15.1：普通无关查询允许 0 命中；仅在无查询文本（空闲上下文）时用高权重池兜底，置顶规则始终保留。
  if (tokens.length === 0) {
    for (const r of poolRows) add(r);
  }
  return selected;
}

/**
 * A6：上下文记忆卡装载把“置顶记忆”和“本轮主题匹配项”并行考虑，去重后按预算合并。
 * 先排除已删除、已遗忘、非 active 类与不可见项；不再让固定前 N 条高权重记忆长期占满上下文。
 */
export async function loadMemoryCardForContext(params: {
  tenantId: string;
  agentId: string;
  userId: string;
  limit?: number;
  queryText?: string;
  tokenBudget?: number;
  /** M8.2：受众可见域；缺省 private（兼容旧调用）。group 仅读取 public/同群记忆，绝不回退私聊。 */
  audience?: ContextAudience;
}): Promise<ContextMemoryItem[]> {
  const limit = Math.min(30, Math.max(1, params.limit ?? 12));
  const audience = validateAudience(params.audience ?? { scope: 'private' });
  type Row = {
    id: string;
    content: string;
    memory_type: string;
    status: string;
    provenance_type: string;
    confidence: string | number;
    importance: string | number;
    pinned: boolean;
    clarity: MemoryClarity;
    card_section: MemoryCardSection;
    updated_at: Date;
  };
  // 统一可见域（由 context/visibility.ts 生成参数化 SQL）：private 口径即 visibility_scope='private'
  // 且 (owner_user_id=$userId OR owner_user_id IS NULL)；group 口径禁止读取 private。
  const extraFilter = `deleted_at IS NULL AND status IN ('active','validated','conflicted')
       AND clarity <> 'forgotten'`;
  const baseParams: unknown[] = [params.tenantId, params.agentId];
  let baseWhere: string;
  if (audience.scope === 'group') {
    baseParams.push(audience.groupId);
    baseWhere = `tenant_id=$1 AND agent_id=$2 AND ${extraFilter}
       AND ${buildRecordVisibilitySql('memory_records', audience, { userIdPlaceholder: '$2', groupIdPlaceholder: '$3' })}`;
  } else {
    baseParams.push(params.userId);
    baseWhere = `tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND ${extraFilter}
       AND ${buildRecordVisibilitySql('memory_records', audience, { userIdPlaceholder: '$3' })}`;
  }
  const cols = `id, content, memory_type, status, provenance_type, confidence, importance,
            pinned, clarity, card_section, updated_at`;
  const tokens = contextQueryTokens(params.queryText);
  const topicSqlParts: string[] = [];
  const topicParams: unknown[] = [...baseParams];
  for (const t of tokens) {
    topicParams.push(`%${escapeIlike(t)}%`);
    topicSqlParts.push(`content ILIKE $${topicParams.length} ESCAPE '\\'`);
  }
  const [pinnedRes, poolRes, topicRes] = await Promise.all([
    query<Row>(
      `SELECT ${cols} FROM memory_records
       WHERE ${baseWhere} AND pinned = true
       ORDER BY importance DESC, updated_at DESC, id
       LIMIT ${limit}`,
      baseParams,
    ),
    query<Row>(
      `SELECT ${cols} FROM memory_records
       WHERE ${baseWhere}
       ORDER BY pinned DESC, importance DESC, last_seen_at DESC NULLS LAST, updated_at DESC, id
       LIMIT 200`,
      baseParams,
    ),
    topicSqlParts.length > 0
      ? query<Row>(
          `SELECT ${cols} FROM memory_records
           WHERE ${baseWhere} AND (${topicSqlParts.join(' OR ')})
           ORDER BY importance DESC, updated_at DESC, id
           LIMIT 60`,
          topicParams,
        )
      : Promise.resolve({ rows: [] as Row[] }),
  ]);

  const mergedById = new Map<string, Row>();
  for (const r of poolRes.rows) mergedById.set(r.id, r);
  for (const r of topicRes.rows) if (!mergedById.has(r.id)) mergedById.set(r.id, r);
  const selected = selectContextMemoryRows(pinnedRes.rows, [...mergedById.values()], params.queryText, limit);

  const items = selected.map((r) => ({
    id: r.id,
    content: r.content,
    section: r.card_section,
    clarity: r.clarity,
    status: r.status,
    provenanceType: r.provenance_type,
    pinned: r.pinned,
    importance: Number(r.importance),
    confidence: Number(r.confidence),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
  if (!params.tokenBudget || params.tokenBudget <= 0) return items;
  const out: typeof items = [];
  let usedTokens = 0;
  for (const item of items) {
    const cost = Math.max(1, Math.ceil((item.content.length + 40) / 2.5));
    if (usedTokens + cost > params.tokenBudget && out.length > 0) break;
    out.push(item);
    usedTokens += cost;
  }
  return out;
}
