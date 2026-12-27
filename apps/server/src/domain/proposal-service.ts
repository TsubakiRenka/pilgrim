import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { isUuid, newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import {
  dedupeKeyOf,
  detectConflict,
  transitionMemory,
  tombstoneMemoryInTx,
} from './memory-service.js';
import {
  transitionGoalInTx,
  transitionRelationshipInTx,
  transitionInterest,
  createInterest,
} from './goal-relationship-service.js';
import { applyPreferenceProposalInTx } from './preference-service.js';
import { applyMemoryCorrectionInTx } from './memory-correction-service.js';
import {
  classifyMemoryOverlap,
  detectSubjectRole,
  encodeAttributionTags,
  inferSemanticKind,
  type SubjectRole,
} from './memory-quality-service.js';

const PROPOSAL_COLUMNS = `id, tenant_id, agent_id, user_id, target_type, operation,
  proposed_patch, evidence_refs, confidence, rationale, state, expected_target_version,
  policy_decision_id, result_ref, created_at, reviewed_at, applied_at, updated_at`;

type TxClient = pg.PoolClient;

/**
 * A1：数据库行在事务内部保持明确的 snake_case 类型；
 * 仅在响应边界通过 camelRow 转成 API 字段，避免事务逻辑混用两种命名。
 */
export interface ProposalRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string | null;
  target_type: string;
  operation: string;
  proposed_patch: Record<string, unknown>;
  evidence_refs: string[];
  confidence: number;
  rationale: string;
  state: string;
  expected_target_version: number | null;
  policy_decision_id: string | null;
  result_ref: string | null;
  created_at: Date | string;
  reviewed_at: Date | string | null;
  applied_at: Date | string | null;
  updated_at: Date | string;
}

export async function listProposals(
  tenantId: string,
  agentId: string,
  userId: string,
  filter: { state?: string; targetType?: string } = {},
) {
  const params: unknown[] = [tenantId, agentId, userId];
  const cond: string[] = ['tenant_id=$1', 'agent_id=$2', 'user_id=$3'];
  if (filter.state) {
    params.push(filter.state);
    cond.push(`state=$${params.length}`);
  }
  if (filter.targetType) {
    params.push(filter.targetType);
    cond.push(`target_type=$${params.length}`);
  }
  const { rows } = await query(
    `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
     WHERE ${cond.join(' AND ')}
     ORDER BY created_at DESC LIMIT 200`,
    params,
  );
  return camelRows(rows);
}

export interface CreateProposalInput {
  targetType: string;
  operation: string;
  proposedPatch: Record<string, unknown>;
  evidenceRefs?: string[];
  confidence?: number;
  rationale?: string;
  expectedTargetVersion?: number | null;
  /** M5.6：幂等键（同一键返回既有提案，不重复落库/发事件）。 */
  idempotencyKey?: string;
  /** M5.6：审计主体覆盖（默认 user）。反思任务使用 agent_runtime。 */
  actorType?: 'user' | 'agent_runtime' | 'system' | 'worker';
  actorId?: string;
}

/** 在调用方事务内创建提案（用于与业务写入/注意力评估同事务，失败一起回滚可重试）。 */
export async function createProposalInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  input: CreateProposalInput,
  correlationId?: string,
) {
  if (input.idempotencyKey) {
    // 同一幂等键串行化，避免并发双写提案后事件键冲突留下孤儿行。
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${tenantId}:${input.idempotencyKey}`,
    ]);
    const prior = await client.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM events
       WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, input.idempotencyKey],
    );
    if (prior.rows[0]) {
      const existing = await client.query(
        `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
         WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
        [prior.rows[0].aggregate_id, tenantId],
      );
      if (existing.rows[0]) return camelRow(existing.rows[0] as Record<string, unknown>);
    }
  }
  if (input.targetType === 'relationship' && (input.actorType === 'agent_runtime' || input.actorType === 'worker')) {
    assertRelationshipPatchShape((input.proposedPatch ?? {}) as Record<string, unknown>);
    const relationMemoryIds = (input.evidenceRefs ?? [])
      .map((r) => (r.startsWith('memory:') ? r.slice('memory:'.length) : r))
      .filter((r) => isUuid(r));
    if (relationMemoryIds.length === 0) {
      throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案必须引用已确认记忆证据（候选/推断/单方面表达不得改变关系）');
    }
    const confirmedEvidence = await client.query<{ id: string; memory_type: string; semantic_kind: string | null; content: string }>(
      `SELECT id, memory_type, semantic_kind, content FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[])
         AND deleted_at IS NULL AND status IN ('active','validated')
         AND COALESCE(semantic_kind,'unknown') <> 'agent_inference'
         AND COALESCE(provenance_type,'') NOT IN ('agent_inference','inference','model_generated')`,
      [tenantId, agentId, userId, relationMemoryIds],
    );
    if (confirmedEvidence.rows.length === 0) {
      throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案缺少已确认正式记忆证据，拒绝创建');
    }
    // F020：关系状态提案不仅要求证据为已确认记忆，还必须与关系/边界/沟通偏好/双方约定语义相关，不能用无关生活事实充当关系依据。
    const RELATION_RELEVANT_RE = /(关系|边界|称呼|相处|沟通|交流|风格|陪伴|约定|承诺|朋友|恋人|伙伴|信任|距离|打扰|私聊|语气|节奏|共同)/;
    const hasRelevantEvidence = confirmedEvidence.rows.some((r) =>
      r.memory_type === 'relationship'
      || r.semantic_kind === 'mutual_agreement'
      || r.semantic_kind === 'shared_experience'
      || RELATION_RELEVANT_RE.test(String(r.content ?? '')),
    );
    if (!hasRelevantEvidence) {
      throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案引用的记忆与关系/边界/约定无语义相关性，拒绝创建');
    }
  }
  const id = newId();
  const { rows } = await client.query(
    `INSERT INTO reflection_proposals(
       id, tenant_id, agent_id, user_id, target_type, operation, proposed_patch,
       evidence_refs, confidence, rationale, state, expected_target_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'proposed',$11)
     RETURNING ${PROPOSAL_COLUMNS}`,
    [
      id,
      tenantId,
      agentId,
      userId,
      input.targetType,
      input.operation,
      JSON.stringify(input.proposedPatch ?? {}),
      JSON.stringify(input.evidenceRefs ?? []),
      input.confidence ?? 0.5,
      input.rationale ?? '',
      input.expectedTargetVersion ?? null,
    ],
  );
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'reflection.proposed',
    aggregateType: 'reflection_proposal',
    aggregateId: id,
    aggregateVersion: 1,
    idempotencyKey: input.idempotencyKey ?? `proposal-created:${id}`,
    payload: { targetType: input.targetType, operation: input.operation },
  });
  await writeAudit(client, {
    tenantId,
    actorType: input.actorType ?? 'user',
    actorId: input.actorId ?? userId,
    action: 'proposal.create',
    targetType: 'reflection_proposal',
    targetId: id,
    outcome: 'success',
    correlationId: correlationId ?? null,
    metadata: { targetType: input.targetType, operation: input.operation },
  });
  return camelRow(rows[0] as Record<string, unknown>);
}

export async function createProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  input: CreateProposalInput,
  correlationId?: string,
) {
  return withTransaction((client) => createProposalInTx(client, tenantId, agentId, userId, input, correlationId));
}

/**
 * 记忆候选写入（FIX-13）：
 * - 同一用户/Agent 内归一化内容完全相同的候选去重（不重复入库）；
 * - 与既有 active/validated 记忆判定为矛盾时：新候选与旧记忆均标记 conflicted 并保留各自来源，
 *   写 memory.conflict_detected 事件，不自动覆盖任何一方。
 */
export async function createMemoryCandidate(
  client: TxClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    content: string;
    memoryType: string;
    evidenceRefs?: string[];
    provenanceType?: string;
    /** M5.6：来源引用（如反馈闭环写入 actionId），用于按来源幂等检索。 */
    sourceRefs?: string[];
    /** 候选置信度（0..1，默认 0.5）；反馈闭环传入 0.35。 */
    confidence?: number;
    /** A5：派生记忆继承原始消息的可见范围（默认 private）。 */
    visibilityScope?: 'private' | 'group' | 'public';
    groupId?: string | null;
    /** 0058：语义类型、正式/候选控制、来源与认识状态（由质量闸门或用户确认决定，不依赖模型自报置信度）。 */
    semanticKind?: string;
    formal?: boolean;
    provenanceSource?: string;
    epistemicStatus?: string;
    derivedFrom?: string[];
    /** 供审计：是否来自工具/技术文本或纯推断（默认 false）。 */
    sourceTechnical?: boolean;
  },
): Promise<{ id: string; conflicted: boolean; action?: 'created' | 'evidence_appended' | 'promoted_and_appended' | 'conflict_marked' | 'ignored_unverified_duplicate' } | null> {
  const rawContent = String(input.content ?? '').trim();
  if (!rawContent) return null;
  const memoryType = String(input.memoryType ?? 'semantic');
  const semanticKind = inferSemanticKind({ content: rawContent, memoryType, provenanceType: input.provenanceType, explicit: input.semanticKind });
  const formal = input.formal === true;
  const visScope = input.visibilityScope ?? 'private';
  const groupId = visScope === 'group' ? (input.groupId ?? null) : null;
  const ownerId = input.userId;
  const confidence =
    typeof input.confidence === 'number' && Number.isFinite(input.confidence)
      ? Math.min(1, Math.max(0, input.confidence))
      : formal ? 0.86 : 0.5;
  const evidenceIncoming = Array.from(new Set((input.evidenceRefs ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0)));
  const sourceIncoming = Array.from(new Set((input.sourceRefs ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0)));
  const provenanceType = formal
    ? (input.provenanceType ?? 'user_assertion')
    : (input.provenanceType ?? 'agent_inference');
  const provenanceSource = input.provenanceSource ?? (formal ? 'user_input' : 'system_generated');
  const epistemicStatus = input.epistemicStatus ?? (
    semanticKind === 'agent_inference' ? 'inferred'
      : semanticKind === 'behavior_observation' || semanticKind === 'shared_experience' || semanticKind === 'agent_experience' ? 'observed'
        : formal ? 'asserted' : 'extracted'
  );

  const standardDedupeKey = dedupeKeyOf(rawContent);
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `memory-card:${input.tenantId}:${input.agentId}:${input.userId}:${standardDedupeKey}`,
  ]);
  type ExistingRow = {
    id: string;
    content: string;
    status: string;
    version: number;
    memory_type: string;
    semantic_kind: string | null;
    visibility_scope: string | null;
    group_id: string | null;
    owner_user_id: string | null;
    provenance_type: string | null;
    evidence_refs: unknown;
    source_refs: unknown;
    evidence_count: number | null;
    confidence: string | number | null;
  };
  const selectCols = `id, content, status, version, memory_type, semantic_kind, visibility_scope, group_id,
    owner_user_id, provenance_type, evidence_refs, source_refs, evidence_count, confidence`;
  const sameScope = (r: ExistingRow) =>
    String(r.visibility_scope ?? 'private') === visScope &&
    String(r.group_id ?? '') === String(groupId ?? '') &&
    String(r.owner_user_id ?? '') === String(ownerId);

  const mergeEvidence = async (existing: ExistingRow, action: 'evidence_appended' | 'promoted_and_appended' | 'consolidated') => {
    // 正式记忆只接受“有本轮引文验证的正式输入”追加证据；未经引文验证的候选/推断不得污染正式记忆证据。
    if (['active', 'validated'].includes(existing.status) && !formal) {
      return { id: existing.id, conflicted: false, action: 'ignored_unverified_duplicate' as const };
    }
    const prevEv = Array.isArray(existing.evidence_refs) ? existing.evidence_refs.filter((x): x is string => typeof x === 'string') : [];
    const prevSrc = Array.isArray(existing.source_refs) ? existing.source_refs.filter((x): x is string => typeof x === 'string') : [];
    const mergedEv = Array.from(new Set([...prevEv, ...evidenceIncoming]));
    const mergedSrc = Array.from(new Set([...prevSrc, ...sourceIncoming]));
    const addedEv = mergedEv.filter((x) => !prevEv.includes(x));
    const addedSrc = mergedSrc.filter((x) => !prevSrc.includes(x));
    // F018：evidence_count 幂等增长——仅当确实引入新证据引用（addedEv.length > 0）时才 +1，重试/重复投递不再虚增计数。
    const evidenceDelta = addedEv.length > 0 ? 1 : 0;
    const promote = formal && !['active', 'validated'].includes(existing.status);
    const nextStatus = promote ? 'active' : existing.status;
    await client.query(
      `UPDATE memory_records
       SET evidence_refs=$5::jsonb, source_refs=$6::jsonb,
           evidence_count=COALESCE(evidence_count,0)+$14,
           confidence=GREATEST(COALESCE(confidence,0), $7),
           status=$8,
           provenance_type=CASE WHEN $9 THEN $10 ELSE provenance_type END,
           provenance_source=CASE WHEN $9 THEN $11 ELSE provenance_source END,
           epistemic_status=CASE WHEN $9 THEN $12 ELSE epistemic_status END,
           semantic_kind=CASE WHEN semantic_kind='unknown' OR $9 THEN $13 ELSE semantic_kind END,
           version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
      [
        existing.id, input.tenantId, input.agentId, input.userId,
        JSON.stringify(mergedEv), JSON.stringify(mergedSrc),
        confidence, nextStatus, promote, provenanceType, provenanceSource, epistemicStatus, semanticKind,
        evidenceDelta,
      ],
    );
    await appendEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      eventType: action === 'evidence_appended' ? 'memory.evidence_appended' : 'memory.consolidated',
      aggregateType: 'memory',
      aggregateId: existing.id,
      aggregateVersion: Number(existing.version ?? 1) + 1,
      payload: { action, addedEvidenceRefs: addedEv, addedSourceRefs: addedSrc, promoted: promote, semanticKind },
    });
    return { id: existing.id, conflicted: nextStatus === 'conflicted', action: promote ? 'promoted_and_appended' as const : action === 'evidence_appended' ? 'evidence_appended' as const : 'evidence_appended' as const };
  };

  // 1) 精确去重键：同可见域时追加证据（不得丢弃证据或重复入库）；跨可见域时改用带作用域的去重键，禁止跨隐私边界合并。
  const existingExact = await client.query<ExistingRow>(
    `SELECT ${selectCols} FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4
       AND deleted_at IS NULL
       AND status IN ('candidate','validated','active','conflicted')
     LIMIT 1`,
    [input.tenantId, input.agentId, input.userId, standardDedupeKey],
  );
  let dedupeKey = standardDedupeKey;
  if (existingExact.rows[0]) {
    const existing = existingExact.rows[0];
    if (sameScope(existing)) {
      return mergeEvidence(existing, 'evidence_appended');
    }
    dedupeKey = dedupeKeyOf(`${rawContent}#scope:${visScope}:${groupId ?? ''}:${ownerId}`);
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `memory-card:${input.tenantId}:${input.agentId}:${input.userId}:${dedupeKey}`,
    ]);
    const scopedExisting = await client.query<ExistingRow>(
      `SELECT ${selectCols} FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4
         AND deleted_at IS NULL AND status IN ('candidate','validated','active','conflicted')
       LIMIT 1`,
      [input.tenantId, input.agentId, input.userId, dedupeKey],
    );
    if (scopedExisting.rows[0]) return mergeEvidence(scopedExisting.rows[0], 'evidence_appended');
  }

  // 2) 同可见域内近似去重/合并/冲突检测：除最近 300 条外，补充关键词/锚词检索历史旧记忆（F017），防止长期使用超过 300 条后漏检重复与冲突。
  const actives = await client.query<ExistingRow>(
    `SELECT ${selectCols} FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND status IN ('candidate','validated','active','conflicted')
       AND COALESCE(visibility_scope,'private')=$4
       AND COALESCE(group_id::text,'')=$5
       AND COALESCE(owner_user_id::text,'')=$6
     ORDER BY updated_at DESC LIMIT 300`,
    [input.tenantId, input.agentId, input.userId, visScope, String(groupId ?? ''), String(ownerId)],
  );
  const candidateMap = new Map<string, ExistingRow>(actives.rows.map((r) => [r.id, r]));
  // 抽取有辨识度的核心词（CJK 2-4 字片段或 ASCII 词 >=3 字符），仅在总记录可能超出 300 条时补充历史召回。
  if (actives.rows.length >= 300) {
    const terms = Array.from(
      new Set(
        (rawContent.match(/[\u4e00-\u9fff]{2,4}|[a-zA-Z0-9_]{3,20}/g) ?? [])
          .filter((t) => !['用户', '主人', '喜欢', '不喜欢', '习惯', '每天', '一直'].includes(t)),
      ),
    ).slice(0, 6);
    if (terms.length > 0) {
      const patterns = terms.map((t) => `%${t.replace(/[%_\\]/g, '\\$&')}%`);
      const older = await client.query<ExistingRow>(
        `SELECT ${selectCols} FROM memory_records
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
           AND deleted_at IS NULL AND status IN ('candidate','validated','active','conflicted')
           AND COALESCE(visibility_scope,'private')=$4
           AND COALESCE(group_id::text,'')=$5
           AND COALESCE(owner_user_id::text,'')=$6
           AND content ILIKE ANY($7::text[])
         ORDER BY updated_at DESC LIMIT 100`,
        [input.tenantId, input.agentId, input.userId, visScope, String(groupId ?? ''), String(ownerId), patterns],
      ).catch(() => ({ rows: [] as ExistingRow[] }));
      for (const r of older.rows) {
        if (!candidateMap.has(r.id)) candidateMap.set(r.id, r);
      }
    }
  }
  const allCandidateRows = Array.from(candidateMap.values());
  type Scored = { row: ExistingRow; overlap: 'duplicate' | 'near_duplicate' | 'conflict' | 'distinct'; similarity: number };
  const scored: Scored[] = allCandidateRows.map((row) => {
    const kindRow = inferSemanticKind({ content: row.content, memoryType: row.memory_type, explicit: row.semantic_kind });
    const sameKind = kindRow === semanticKind || kindRow === 'unknown' || semanticKind === 'unknown';
    const c = classifyMemoryOverlap(rawContent, row.content, { sameSemanticKind: sameKind, sameScope: true });
    let overlap = c.overlap;
    if (overlap === 'distinct' && detectConflict(rawContent, row.content) === 'contradicts') overlap = 'conflict';
    return { row, overlap, similarity: c.similarity };
  });
  const bestMerge = scored
    .filter((x) => x.overlap === 'duplicate' || x.overlap === 'near_duplicate')
    .filter((x) => x.overlap !== 'conflict')
    .sort((a, b) => b.similarity - a.similarity)[0];
  // 矛盾优先于近似合并：若存在明确冲突，不把新内容合并到冲突对象上。
  const conflicting = scored.filter((x) => x.overlap === 'conflict').map((x) => x.row);
  if (conflicting.length === 0 && bestMerge) {
    const merged = await mergeEvidence(bestMerge.row, bestMerge.overlap === 'duplicate' ? 'evidence_appended' : 'consolidated');
    if (merged) return merged;
  }

  const status = conflicting.length > 0 ? 'conflicted' : (formal ? 'active' : 'candidate');
  const id = newId();
  const initialEvidenceCount = Math.max(evidenceIncoming.length, evidenceIncoming.length > 0 ? 1 : 0);
  const derivedFrom = Array.isArray(input.derivedFrom) ? input.derivedFrom : [];
  const inAny = input as Record<string, unknown>;
  const spkRole = (inAny.speakerRole as SubjectRole | undefined) ?? (provenanceType === 'agent_experience' ? 'agent' : 'owner');
  const subjRole = (inAny.subjectRole as SubjectRole | undefined) ?? detectSubjectRole(rawContent, spkRole);
  const actRole = (inAny.actorRole as SubjectRole | undefined) ?? subjRole;
  const attributionTags = encodeAttributionTags({ subjectRole: subjRole, speakerRole: spkRole, actorRole: actRole });
  await client.query(
    `INSERT INTO memory_records(
       id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
       provenance_type, provenance_source, provenance_processing, epistemic_status, source_refs, evidence_refs, derived_from,
       confidence, importance, dedupe_key, visibility_scope, group_id, semantic_kind, evidence_count
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$22::jsonb,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,$20,$21)`,
    [
      id,
      input.tenantId,
      input.agentId,
      input.userId,
      ownerId,
      memoryType,
      status,
      rawContent,
      provenanceType,
      provenanceSource,
      epistemicStatus,
      JSON.stringify(sourceIncoming),
      JSON.stringify(evidenceIncoming),
      JSON.stringify(derivedFrom),
      confidence,
      0.5,
      dedupeKey,
      visScope,
      groupId,
      semanticKind,
      initialEvidenceCount,
      JSON.stringify(attributionTags),
    ],
  );

  if (conflicting.length > 0) {
    for (const old of conflicting) {
      if (old.status !== 'conflicted') {
        await client.query(
          `UPDATE memory_records SET status='conflicted', version=version+1, updated_at=now()
           WHERE id=$1 AND tenant_id=$2 AND status IN ('active','validated')`,
          [old.id, input.tenantId],
        );
      }
      await appendEvent(client, {
        tenantId: input.tenantId,
        agentId: input.agentId,
        userId: input.userId,
        eventType: 'memory.conflict_detected',
        aggregateType: 'memory',
        aggregateId: id,
        aggregateVersion: 1,
        payload: { newMemoryId: id, existingMemoryId: old.id },
      });
    }
    await appendEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      eventType: 'memory.candidate_created',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { status, semanticKind },
    });
    return { id, conflicted: true, action: 'conflict_marked' };
  }

  await appendEvent(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    eventType: 'memory.candidate_created',
    aggregateType: 'memory',
    aggregateId: id,
    aggregateVersion: 1,
    payload: { status, semanticKind, formal },
  });
  return { id, conflicted: false, action: 'created' };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function strArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
}

async function applyIdentity(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const operation = String(proposal.operation);
  if (!['add', 'modify'].includes(operation)) {
    throw AppError.validation(`身份提案不支持操作 ${operation}`);
  }
  // 并发 APPLY 串行化，避免两个提案基于同一旧版本生成相同 version 撞唯一键。
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`identity:${agentId}`]);
  const cur = await client.query<{
    version: number;
    display_name: string;
    background: string;
    core_values: unknown;
    personality_traits: unknown;
    self_concept: unknown;
    invariants: unknown;
    tagline: string;
    avatar_url: string | null;
    speaking_style: unknown;
    scene_tones: unknown;
    boundaries: unknown;
  }>(
    `SELECT version, display_name, background, core_values, personality_traits,
            self_concept, invariants, tagline, avatar_url, speaking_style, scene_tones, boundaries
     FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
     ORDER BY version DESC LIMIT 1 FOR UPDATE`,
    [tenantId, agentId],
  );
  const current = cur.rows[0];
  if (!current) throw AppError.notFound('身份快照不存在');
  const expected = proposal.expected_target_version;
  if (expected !== null && expected !== undefined && Number(expected) !== current.version) {
    throw AppError.conflict('VERSION_CONFLICT', '身份快照版本已变化，提案已失效', {
      currentVersion: current.version,
    });
  }

  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  // 只合并 patch 中实际提供的字段；未提供字段保持旧值（不使用默认值覆盖）。
  const displayName = str(patch.displayName) ?? current.display_name;
  const background = typeof patch.background === 'string' ? patch.background : current.background;
  const coreValues = strArray(patch.coreValues) ?? (current.core_values as string[]);
  const personalityTraits = strArray(patch.personalityTraits) ?? (current.personality_traits as string[]);
  const selfConcept = strArray(patch.selfConcept) ?? (current.self_concept as string[]);
  // FIX-10：不变量永不被告警提案覆盖（保持旧值）。
  const invariants = current.invariants as string[];
  if (!displayName || displayName.trim().length === 0) {
    throw AppError.validation('身份显示名不能为空');
  }

  const newVersion = current.version + 1;
  const newId_ = newId();
  const inserted = await client.query(
    `INSERT INTO identity_snapshots(
       id, tenant_id, agent_id, version, display_name, background, core_values,
       personality_traits, self_concept, invariants, source_proposal_id,
       tagline, avatar_url, speaking_style, scene_tones, boundaries
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb)
     RETURNING id`,
    [
      newId_,
      tenantId,
      agentId,
      newVersion,
      displayName,
      background,
      JSON.stringify(coreValues),
      JSON.stringify(personalityTraits),
      JSON.stringify(selfConcept),
      JSON.stringify(invariants),
      String(proposal.id),
      current.tagline ?? '',
      current.avatar_url ?? null,
      JSON.stringify(current.speaking_style ?? {}),
      JSON.stringify(current.scene_tones ?? {}),
      JSON.stringify(current.boundaries ?? []),
    ],
  );
  if (displayName !== current.display_name) {
    await client.query(
      `UPDATE agents SET name=$3 WHERE id=$1 AND tenant_id=$2 AND archived_at IS NULL AND deleted_at IS NULL`,
      [agentId, tenantId, displayName],
    );
  }
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'identity.updated',
    aggregateType: 'identity_snapshot',
    aggregateId: newId_,
    aggregateVersion: newVersion,
    idempotencyKey: `identity-updated:${newVersion}:${agentId}`,
    payload: { version: newVersion, displayName, sourceProposalId: proposal.id },
  });
  return String(inserted.rows[0]!.id);
}

async function applyMemory(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const operation = String(proposal.operation);
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  if (operation === 'modify' && patch.correction === true) {
    return applyMemoryCorrectionInTx(client, tenantId, agentId, userId, proposal, correlationId);
  }
  const expected = proposal.expected_target_version as number | null | undefined;
  const evidenceRefs = [
    ...(Array.isArray(proposal.evidence_refs) ? (proposal.evidence_refs as string[]) : []),
    String(proposal.id),
  ];

  if (operation === 'add') {
    const content = str(patch.content);
    const memoryType = str(patch.memoryType) ?? 'semantic';
    if (!content) throw AppError.validation('记忆提案缺少 content');
    // FIX-051/052：owner 明确批准的记忆提案按“用户已确认”正式入库，并复用去重/合并/冲突逻辑，避免重复记忆。
    const semanticKind = inferSemanticKind({ content, memoryType, provenanceType: 'user_confirmed', explicit: patch.semanticKind });
    const res = await createMemoryCandidate(client, {
      tenantId,
      agentId,
      userId,
      content,
      memoryType,
      evidenceRefs,
      provenanceType: 'user_confirmed',
      provenanceSource: 'user_input',
      epistemicStatus: semanticKind === 'shared_experience' || semanticKind === 'behavior_observation' ? 'observed' : 'asserted',
      confidence: Number(proposal.confidence ?? 0.5),
      semanticKind,
      formal: true,
    });
    if (!res) throw AppError.validation('记忆提案内容为空或无法保存');
    const id = res.id;
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { proposalId: proposal.id, operation: 'add', semanticKind },
    });
    return id;
  }

  const memoryId = str(patch.memoryId) ?? str(proposal.result_ref);
  if (!memoryId) throw AppError.validation('记忆提案缺少 memoryId');
  const cur = await client.query<{ id: string; status: string; version: number; content: string }>(
    `SELECT id, status, version, content FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'
     FOR UPDATE`,
    [memoryId, tenantId, agentId, userId],
  );
  const memory = cur.rows[0];
  if (!memory) throw AppError.notFound('目标记忆不存在或不属于当前用户');
  if (expected !== null && expected !== undefined && Number(expected) !== memory.version) {
    throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本已变化，提案已失效', {
      currentVersion: memory.version,
    });
  }

  if (operation === 'retract') {
    await transitionMemory(tenantId, agentId, userId, memoryId, 'retract', memory.version, correlationId, client);
    return memoryId;
  }
  if (operation === 'modify') {
    const content = str(patch.content);
    if (!content) throw AppError.validation('记忆修改缺少 content');
    const correctedKind = inferSemanticKind({ content, memoryType: str(patch.memoryType) ?? 'semantic', provenanceType: 'user_confirmed' });
    const upd = await client.query(
      `UPDATE memory_records
       SET content=$5, dedupe_key=$6, version=version+1, updated_at=now(),
           evidence_refs = evidence_refs || $7::jsonb,
           provenance_type='user_confirmed', provenance_source='user_input', epistemic_status='asserted',
           semantic_kind=$9
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND version=$8
       RETURNING id`,
      [memoryId, tenantId, agentId, userId, content, dedupeKeyOf(content), JSON.stringify(evidenceRefs), memory.version, correctedKind],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本冲突');
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: memoryId,
      aggregateVersion: memory.version + 1,
      payload: { proposalId: proposal.id, operation: 'modify' },
    });
    return memoryId;
  }
  if (operation === 'supersede') {
    const content = str(patch.content);
    if (!content) throw AppError.validation('记忆替代缺少 content');
    const memoryType = str(patch.memoryType) ?? 'semantic';
    await transitionMemory(tenantId, agentId, userId, memoryId, 'supersede', memory.version, correlationId, client);
    const semanticKind = inferSemanticKind({ content, memoryType, provenanceType: 'user_confirmed', explicit: patch.semanticKind });
    const res = await createMemoryCandidate(client, {
      tenantId,
      agentId,
      userId,
      content,
      memoryType,
      evidenceRefs,
      provenanceType: 'user_confirmed',
      provenanceSource: 'user_input',
      epistemicStatus: 'asserted',
      confidence: Number(proposal.confidence ?? 0.5),
      semanticKind,
      formal: true,
      derivedFrom: [memoryId],
    });
    if (!res) throw AppError.validation('记忆替代内容为空或无法保存');
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: res.id,
      aggregateVersion: 1,
      payload: { proposalId: proposal.id, operation: 'supersede', supersedes: memoryId, semanticKind },
    });
    return res.id;
  }
  throw AppError.validation(`记忆提案不支持操作 ${operation}`);
}

async function applyGoalStrategy(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const goalId = str(patch.goalId) ?? str(proposal.result_ref);
  const toState = str(patch.toState);
  if (!goalId || !toState) throw AppError.validation('goal_strategy 提案需要 goalId 与 toState');
  const cur = await client.query<{ version: number }>(
    `SELECT version FROM goals
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
       AND (user_id=$4 OR user_id IS NULL)
     FOR UPDATE`,
    [goalId, tenantId, agentId, userId],
  );
  if (!cur.rows[0]) throw AppError.notFound('目标不存在');
  const expected = proposal.expected_target_version;
  const expectedVersion =
    expected !== null && expected !== undefined ? Number(expected) : cur.rows[0].version;
  if (expectedVersion !== cur.rows[0].version) {
    throw AppError.conflict('VERSION_CONFLICT', '目标版本已变化，提案已失效', {
      currentVersion: cur.rows[0].version,
    });
  }
  // 只能通过合法迁移写入（transitionGoalInTx 内部校验状态机并写事件/审计）。
  await transitionGoalInTx(client, {
    tenantId,
    agentId,
    userId,
    goalId,
    toState,
    expectedVersion,
    correlationId,
    actorType: 'agent_runtime',
  });
  return goalId;
}

const RELATIONSHIP_METRIC_KEY_RE = /(affection|intimacy|closeness|trust|dependency|love|score|level|familiarity|attachment|好感|亲密|信任度|依赖度|关系数值)/i;
const RELATIONSHIP_RELEVANT_EVIDENCE_RE = /(关系|边界|称呼|相处|沟通|交流|风格|陪伴|约定|承诺|朋友|恋人|伙伴|信任|距离|打扰|私聊|语气|节奏|共同)/;

function assertRelationshipPatchShape(patch: Record<string, unknown>): void {
  for (const key of Object.keys(patch)) {
    if (RELATIONSHIP_METRIC_KEY_RE.test(key)) {
      throw AppError.validation('关系状态提案不得机械修改好感/亲密/信任等数值字段；关系变化只能通过既有状态机与双方明确证据');
    }
  }
  if (typeof patch.toState !== 'string' || !patch.toState.trim()) {
    throw AppError.validation('relationship 提案需要 toState');
  }
}

/**
 * FIX-054 + F020：关系状态提案只能引用已确认证据（active/validated 且非主体推断/非玩笑记忆），
 * 且必须与关系/边界/沟通偏好/双方约定具备语义相关性，不能拿无关生活事实充当关系依据；
 * 通过后仍走 transitionRelationshipInTx 状态机/版本/审计。
 */
async function assertRelationshipProposalEvidence(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: Pick<ProposalRow, 'evidence_refs' | 'proposed_patch'>,
): Promise<void> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  assertRelationshipPatchShape(patch);
  const refs = (Array.isArray(proposal.evidence_refs) ? proposal.evidence_refs : [])
    .filter((x): x is string => typeof x === 'string' && x.length > 0);
  const memoryIds = refs
    .map((r) => (r.startsWith('memory:') ? r.slice('memory:'.length) : r))
    .filter((r) => isUuid(r));
  if (memoryIds.length === 0) {
    throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案必须引用已确认记忆证据（候选记忆、单方面玩笑或纯推断不能驱动关系变化）');
  }
  const confirmed = await client.query<{ id: string; memory_type: string; semantic_kind: string | null; content: string }>(
    `SELECT id, memory_type, semantic_kind, content FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[])
       AND deleted_at IS NULL AND status IN ('active','validated')
       AND COALESCE(semantic_kind,'unknown') <> 'agent_inference'
       AND COALESCE(provenance_type,'') NOT IN ('agent_inference','inference','model_generated')`,
    [tenantId, agentId, userId, memoryIds],
  );
  if (confirmed.rows.length === 0) {
    throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案缺少已确认的正式记忆证据；候选记忆/推断/单方面表达不得直接改变关系状态');
  }
  const hasRelevantEvidence = confirmed.rows.some((r) =>
    r.memory_type === 'relationship'
    || r.semantic_kind === 'mutual_agreement'
    || r.semantic_kind === 'shared_experience'
    || RELATIONSHIP_RELEVANT_EVIDENCE_RE.test(String(r.content ?? '')),
  );
  if (!hasRelevantEvidence) {
    throw new AppError('RELATIONSHIP_EVIDENCE_UNCONFIRMED', '关系状态提案引用的记忆与关系/边界/约定无语义相关性，拒绝应用');
  }
}

async function applyRelationship(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  assertRelationshipPatchShape(patch);
  await assertRelationshipProposalEvidence(client, tenantId, agentId, userId, proposal);
  const toState = str(patch.toState)!;
  const cur = await client.query<{ id: string; version: number }>(
    `SELECT id, version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 FOR UPDATE`,
    [tenantId, agentId, userId],
  );
  if (!cur.rows[0]) throw AppError.notFound('关系状态不存在');
  const expected = proposal.expected_target_version;
  const expectedVersion =
    expected !== null && expected !== undefined ? Number(expected) : cur.rows[0].version;
  if (expectedVersion !== cur.rows[0].version) {
    throw AppError.conflict('VERSION_CONFLICT', '关系状态版本已变化，提案已失效', {
      currentVersion: cur.rows[0].version,
    });
  }
  await transitionRelationshipInTx(client, {
    tenantId,
    agentId,
    userId,
    toState,
    expectedVersion,
    correlationId,
    actorType: 'agent_runtime',
  });
  return cur.rows[0].id;
}

function normalizeFactText(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t.length ? t : null;
  }
  if (v && typeof v === 'object' && typeof (v as { statement?: unknown }).statement === 'string') {
    const t = (v as { statement: string }).statement.trim();
    return t.length ? t : null;
  }
  return null;
}

/**
 * A3：区分两类世界状态提案：
 * - 整组替换：patch.facts 数组（手工维护/旧调用方），严格校验预期版本后整体覆盖；
 * - 单条合并：patch.entryId + statement + sourceRefs + expectedVersion（自动抽取），
 *   在事务内完成条目归属校验、去重、追加合并、版本递增与候选状态回写。
 * 旧格式（只有 statement 没有 entryId）仅在能唯一映射到 world_entries 候选时兼容应用；
 * 无法可靠映射则保持待审，提示重新生成，绝不猜测写入。
 */
async function applyWorldState(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const scopeKey = str(patch.scopeKey) ?? 'default';
  const hadEntryId = str(patch.entryId);
  let entryId = hadEntryId;
  let statement = str(patch.statement)?.trim();
  let sourceRefs = strArray(patch.sourceRefs) ?? [];
  const replacingFacts = Array.isArray(patch.facts);
  if (!entryId && !replacingFacts && statement) {
    // 旧格式提取提案：先查找可唯一映射的候选条目，再转为单条合并。
    const legacy = await client.query<{ id: string; statement: string; source_refs: unknown }>(
      `SELECT id, statement, source_refs FROM world_entries
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND statement=$4
       ORDER BY created_at DESC LIMIT 2`,
      [tenantId, agentId, userId, statement],
    );
    if (legacy.rows.length === 1) {
      entryId = legacy.rows[0]!.id;
      statement = legacy.rows[0]!.statement.trim();
      sourceRefs = Array.isArray(legacy.rows[0]!.source_refs)
        ? (legacy.rows[0]!.source_refs as unknown[]).filter((x): x is string => typeof x === 'string')
        : sourceRefs;
    } else if (legacy.rows.length > 1) {
      throw AppError.validation('旧格式世界状态提案匹配到多个候选条目，无法可靠映射，请重新生成并待审');
    } else {
      throw AppError.validation('旧格式世界状态提案缺少可可靠映射的候选条目，请重新生成并待审');
    }
  }
  const singleEntry = !!entryId;
  if (!singleEntry && !replacingFacts) {
    throw AppError.validation('world_state 提案需要 facts 数组或单条 entryId/statement');
  }

  const cur = await client.query<{ id: string; version: number; facts: unknown }>(
    `SELECT id, version, facts FROM world_states
     WHERE tenant_id=$1 AND agent_id=$2 AND scope_key=$3 AND (user_id=$4 OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC
     LIMIT 1 FOR UPDATE`,
    [tenantId, agentId, scopeKey, userId],
  );
  const expected = proposal.expected_target_version ?? (singleEntry ? patch.expectedVersion : null);
  const hasExpected = expected !== null && expected !== undefined;
  const expectedVersion = hasExpected ? Number(expected) : null;
  let entryRow: { id: string; user_id: string | null; statement: string; status: string; source_refs: unknown } | null = null;

  if (singleEntry) {
    if (!isUuid(entryId)) throw AppError.validation('world_state 单条提案的 entryId 非法');
    if (!statement) {
      const fallback = await client.query<{ id: string; user_id: string | null; statement: string; status: string; source_refs: unknown }>(
        `SELECT id, user_id, statement, status, source_refs FROM world_entries
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
        [entryId, tenantId, agentId],
      );
      entryRow = fallback.rows[0] ?? null;
      statement = entryRow?.statement.trim();
    } else {
      const found = await client.query<{ id: string; user_id: string | null; statement: string; status: string; source_refs: unknown }>(
        `SELECT id, user_id, statement, status, source_refs FROM world_entries
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
        [entryId, tenantId, agentId],
      );
      entryRow = found.rows[0] ?? null;
    }
    if (!entryRow) throw AppError.notFound('世界状态候选条目不存在');
    if (entryRow.user_id && entryRow.user_id !== userId) {
      throw AppError.notFound('世界状态候选条目不存在或不属于当前用户');
    }
    if (!statement) statement = entryRow.statement.trim();
    if (!statement) throw AppError.validation('world_state 单条提案缺少 statement');
    if (sourceRefs.length === 0) {
      sourceRefs = Array.isArray(entryRow.source_refs)
        ? (entryRow.source_refs as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
    }
  }

  const statementText = statement ?? '';
  if (singleEntry && !statementText) throw AppError.validation('world_state 单条提案缺少 statement');
  const facts = replacingFacts
    ? (patch.facts as unknown[])
    : [statementText];

  if (!cur.rows[0]) {
    if (!singleEntry && hasExpected && expectedVersion !== 0) {
      throw AppError.conflict('VERSION_CONFLICT', '世界状态版本已变化，提案已失效');
    }
    const id = newId();
    await client.query(
      `INSERT INTO world_states(id, tenant_id, agent_id, user_id, scope_key, facts, version)
       VALUES ($1,$2,$3,$4,$5,$6,1)`,
      [id, tenantId, agentId, userId, scopeKey, JSON.stringify(facts)],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'world_state.updated',
      aggregateType: 'world_state',
      aggregateId: id,
      aggregateVersion: 1,
      payload: {
        scopeKey,
        proposalId: proposal.id,
        ...(singleEntry ? { mode: 'single_entry', entryId, statement, sourceRefs } : { mode: 'replace_facts' }),
      },
    });
    if (singleEntry) {
      await client.query(
        `UPDATE world_entries SET status='confirmed'
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
        [entryId, tenantId, agentId],
      );
    }
    return id;
  }

  const current = cur.rows[0];
  if (!singleEntry && hasExpected && expectedVersion !== current.version) {
    throw AppError.conflict('VERSION_CONFLICT', '世界状态版本已变化，提案已失效', {
      currentVersion: current.version,
    });
  }

  let nextFacts: unknown[];
  let merged = false;
  if (singleEntry) {
    const existing = Array.isArray(current.facts) ? current.facts : [];
    const normalized = new Set(
      existing.map(normalizeFactText).filter((x): x is string => !!x).map((x) => x.toLowerCase()),
    );
    const key = statementText.toLowerCase();
    // 单条合并是追加式操作：即使其他条目已把版本推进，也不覆盖旧事实；仅在不存在时追加。
    if (normalized.has(key)) {
      nextFacts = existing;
      merged = false;
    } else {
      nextFacts = [...existing, statementText];
      merged = true;
    }
  } else {
    nextFacts = facts;
    merged = true;
  }

  const upd = await client.query(
    `UPDATE world_states SET facts=$4, version=version+1, updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND version=$3
     RETURNING id`,
    [current.id, tenantId, current.version, JSON.stringify(nextFacts)],
  );
  if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '世界状态版本冲突');
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'world_state.updated',
    aggregateType: 'world_state',
    aggregateId: current.id,
    aggregateVersion: current.version + 1,
    payload: {
      scopeKey,
      proposalId: proposal.id,
      ...(singleEntry
        ? { mode: 'single_entry', entryId, statement, sourceRefs, merged, expectedVersion }
        : { mode: 'replace_facts' }),
    },
  });
  if (singleEntry) {
    await client.query(
      `UPDATE world_entries SET status='confirmed'
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
      [entryId, tenantId, agentId],
    );
  }
  return current.id;
}

async function applyInterest(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const topicKey = str(patch.topicKey);
  if (!topicKey) throw AppError.validation('interest 提案需要 topicKey');
  const displayName = str(patch.displayName) ?? topicKey;
  const evidenceRefs = Array.isArray(proposal.evidence_refs) ? (proposal.evidence_refs as string[]) : [];

  const cur = await client.query<{ id: string; version: number; state: string; display_name: string; evidence_refs: unknown }>(
    `SELECT id, version, state, display_name, evidence_refs FROM interest_profiles
     WHERE tenant_id=$1 AND agent_id=$2 AND topic_key=$3 AND (user_id=$4 OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC
     LIMIT 1 FOR UPDATE`,
    [tenantId, agentId, topicKey, userId],
  );
  if (!cur.rows[0]) {
    if (proposal.operation === 'retract' || proposal.operation === 'supersede') {
      throw AppError.notFound('目标兴趣不存在');
    }
    const created = (await createInterest(
      tenantId,
      agentId,
      userId,
      {
        topicKey,
        displayName,
        evidenceRefs,
        ownerType: patch.ownerType === 'user' || patch.ownerType === 'joint' ? patch.ownerType : 'agent',
        sourceKind: typeof patch.sourceKind === 'string' ? (patch.sourceKind as never) : undefined,
        sourceText: `${displayName} ${topicKey} ${typeof patch.summary === 'string' ? patch.summary : ''}`,
      },
      correlationId,
      client,
    )) as Record<string, unknown>;
    const id = String(created.id);
    const state = str(patch.state);
    if (state && state !== 'discovered') {
      await transitionInterest(tenantId, agentId, userId, id, state, 1, correlationId, client);
    }
    return id;
  }
  const interest = cur.rows[0];
  const expected = proposal.expected_target_version;
  if (expected !== null && expected !== undefined && Number(expected) !== interest.version) {
    throw AppError.conflict('VERSION_CONFLICT', '兴趣版本已变化，提案已失效', {
      currentVersion: interest.version,
    });
  }
  const oldEvidence = Array.isArray(interest.evidence_refs) ? (interest.evidence_refs as string[]) : [];
  const mergedEvidence = [...new Set([...oldEvidence, ...evidenceRefs, String(proposal.id)])];
  const affinity = typeof patch.affinity === 'number' && Number.isFinite(patch.affinity)
    ? Math.min(1, Math.max(0, patch.affinity))
    : null;
  const affinityDelta = typeof patch.affinityDelta === 'number' && Number.isFinite(patch.affinityDelta)
    ? Math.max(-0.2, Math.min(0.2, patch.affinityDelta))
    : null;
  const explorationDelta = typeof patch.explorationCountDelta === 'number' && Number.isFinite(patch.explorationCountDelta)
    ? Math.max(0, Math.min(10, Math.trunc(patch.explorationCountDelta)))
    : 0;
  const upd = await client.query(
    `UPDATE interest_profiles
     SET display_name=$4, evidence_refs=$5::jsonb,
         affinity = CASE WHEN $7::double precision IS NOT NULL THEN $7::double precision
                         WHEN $8::double precision IS NOT NULL THEN LEAST(1, GREATEST(0, affinity + $8::double precision))
                         ELSE affinity END,
         exploration_count = COALESCE(exploration_count,0) + $9::int,
         version=version+1, updated_at=now()
     WHERE tenant_id=$1 AND agent_id=$2 AND id=$3 AND version=$6
     RETURNING version`,
    [tenantId, agentId, interest.id, displayName, JSON.stringify(mergedEvidence), interest.version, affinity, affinityDelta, explorationDelta],
  );
  if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '兴趣版本冲突');
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'interest.updated',
    aggregateType: 'interest',
    aggregateId: interest.id,
    aggregateVersion: interest.version + 1,
    payload: { proposalId: proposal.id, operation: proposal.operation },
  });
  const toState = str(patch.state);
  if (toState && toState !== interest.state) {
    await transitionInterest(
      tenantId,
      agentId,
      userId,
      interest.id,
      toState,
      interest.version + 1,
      correlationId,
      client,
    );
  }
  return interest.id;
}

/** 在提案批准事务内应用 patch；任何校验/版本冲突都抛出并回滚整笔事务。 */
async function applyPatch(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  switch (proposal.target_type) {
    case 'identity':
      return applyIdentity(client, tenantId, agentId, userId, proposal, correlationId);
    case 'memory':
      return applyMemory(client, tenantId, agentId, userId, proposal, correlationId);
    case 'goal_strategy':
      return applyGoalStrategy(client, tenantId, agentId, userId, proposal, correlationId);
    case 'relationship':
      return applyRelationship(client, tenantId, agentId, userId, proposal, correlationId);
    case 'world_state':
      return applyWorldState(client, tenantId, agentId, userId, proposal, correlationId);
    case 'interest':
      return applyInterest(client, tenantId, agentId, userId, proposal, correlationId);
    case 'preference':
      return applyPreferenceProposalInTx(client, tenantId, agentId, userId, proposal, correlationId);
    default:
      throw AppError.validation(`不支持的提案目标类型：${String(proposal.target_type)}`);
  }
}

/**
 * 批准提案（FIX-11/17）：proposed → validating → applied 在同一事务内完成，
 * 应用失败整体回滚（不会出现“已批准但未落地”或“伪造 applied”），并写 approved 事件与审计。
 */
export async function approveProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  proposalId: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
      [proposalId, tenantId, agentId],
    );
    if (!cur.rows[0]) throw AppError.notFound('提案不存在');
    const proposal = cur.rows[0];
    if (proposal.user_id && proposal.user_id !== userId) {
      throw new AppError('FORBIDDEN', '该提案不属于当前用户');
    }
    if (proposal.state !== 'proposed') {
      throw AppError.conflict('VERSION_CONFLICT', `当前提案状态为 ${proposal.state}，不可批准`);
    }

    const validating = await client.query(
      `UPDATE reflection_proposals SET state='validating', reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND state='proposed'`,
      [proposalId, tenantId, agentId],
    );
    if ((validating.rowCount ?? 0) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');
    }

    const resultRef = await applyPatch(client, tenantId, agentId, userId, proposal, correlationId);

    const upd = await client.query<ProposalRow>(
      `UPDATE reflection_proposals
       SET state='applied', result_ref=$3, applied_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$4 AND state='validating'
       RETURNING ${PROPOSAL_COLUMNS}`,
      [proposalId, tenantId, resultRef, agentId],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');

    // M13：批准后同步把关联的待确认消息反馈置为 applied，并写入生效结果引用。
    await client.query(
      `UPDATE message_feedback
       SET status='applied', applied_at=COALESCE(applied_at, now()),
           applied_refs = CASE WHEN applied_refs ? $3::text THEN applied_refs ELSE applied_refs || to_jsonb($3::text) END
       WHERE tenant_id=$1 AND agent_id=$2 AND proposal_id=$4 AND status='awaiting_confirmation'`,
      [tenantId, agentId, resultRef, proposalId],
    );

    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'reflection.approved',
      aggregateType: 'reflection_proposal',
      aggregateId: proposalId,
      aggregateVersion: 1,
      idempotencyKey: `proposal-approved:${proposalId}`,
      payload: { targetType: proposal.target_type, operation: proposal.operation, resultRef },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'proposal.approve',
      targetType: 'reflection_proposal',
      targetId: proposalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { targetType: proposal.target_type, operation: proposal.operation, resultRef },
    });
    return camelRow(upd.rows[0] as unknown as Record<string, unknown>);
  });
}

/** 拒绝提案（FIX-11）：写 reflection.rejected 事件与审计（原实现无事件）。 */
export async function rejectProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  proposalId: string,
  reason?: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
      [proposalId, tenantId, agentId],
    );
    if (!cur.rows[0]) throw AppError.notFound('提案不存在');
    const proposal = cur.rows[0];
    if (proposal.user_id && proposal.user_id !== userId) {
      throw new AppError('FORBIDDEN', '该提案不属于当前用户');
    }
    if (!['proposed', 'validating'].includes(proposal.state)) {
      throw AppError.conflict('VERSION_CONFLICT', `当前提案状态为 ${proposal.state}，不可拒绝`);
    }
    const upd = await client.query<ProposalRow>(
      `UPDATE reflection_proposals
       SET state='rejected', reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND state IN ('proposed','validating')
       RETURNING ${PROPOSAL_COLUMNS}`,
      [proposalId, tenantId, agentId],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');
    // M13：拒绝提案时同步拒绝关联的待确认反馈（不再保留 awaiting_confirmation）。
    await client.query(
      `UPDATE message_feedback
       SET status='rejected', applied_refs='[]'::jsonb
       WHERE tenant_id=$1 AND agent_id=$2 AND proposal_id=$3 AND status='awaiting_confirmation'`,
      [tenantId, agentId, proposalId],
    );
    const safeReason = (reason ?? '').slice(0, 500);
    // A3：拒绝世界状态提案只回写候选条目状态，不修改已生效的 world_states。
    if (proposal.target_type === 'world_state') {
      const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
      const entryId = typeof patch.entryId === 'string' && isUuid(patch.entryId) ? patch.entryId : null;
      if (entryId) {
        await client.query(
          `UPDATE world_entries SET status='dismissed'
           WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
          [entryId, tenantId, agentId],
        );
      } else if (typeof patch.statement === 'string' && patch.statement.trim()) {
        await client.query(
          `UPDATE world_entries SET status='dismissed'
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND statement=$4 AND status='candidate'`,
          [tenantId, agentId, proposal.user_id, patch.statement.trim()],
        );
      }
    }
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'reflection.rejected',
      aggregateType: 'reflection_proposal',
      aggregateId: proposalId,
      aggregateVersion: 1,
      idempotencyKey: `proposal-rejected:${proposalId}`,
      payload: { targetType: proposal.target_type, reason: safeReason },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'proposal.reject',
      targetType: 'reflection_proposal',
      targetId: proposalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { targetType: proposal.target_type, reason: safeReason },
    });
    return camelRow(upd.rows[0] as unknown as Record<string, unknown>);
  });
}