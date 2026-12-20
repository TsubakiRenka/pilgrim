import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { dedupeKeyOf } from './memory-service.js';

type TxClient = pg.PoolClient;

export interface MemoryCorrectionProposalLike {
  id: string;
  proposed_patch: Record<string, unknown>;
  evidence_refs?: string[] | null;
  confidence?: number | string | null;
}

interface MemoryRow {
  id: string;
  content: string;
  normalized_claims: unknown;
  version: number;
  status: string;
  memory_type: string;
  provenance_type: string;
  evidence_refs: unknown;
  source_refs: unknown;
  confidence: number | string;
  importance: number | string;
}

interface CorrectionRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  memory_id: string;
  proposal_id: string | null;
  feedback_id: string | null;
  old_content: string;
  new_content: string;
  old_normalized_claims: unknown;
  new_normalized_claims: unknown;
  memory_version_before: number;
  memory_version_after: number;
  status: string;
  created_at: Date | string;
  rolled_back_at: Date | string | null;
}

const CORRECTION_COLUMNS = `id, tenant_id, agent_id, user_id, memory_id, proposal_id, feedback_id,
  old_content, new_content, old_normalized_claims, new_normalized_claims, memory_version_before,
  memory_version_after, status, created_at, rolled_back_at`;

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** 记忆纠正的 normalized_claims：按句/换行切分并去重保序，不改变正文文本。 */
export function normalizeMemoryClaimsForCorrection(content: string): string[] {
  const parts = content
    .split(/[。！？!?；;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of parts.length > 0 ? parts : [content.trim()]) {
    if (part && !out.includes(part)) out.push(part);
    if (out.length >= 40) break;
  }
  return out;
}

function mapCorrection(r: CorrectionRow) {
  return {
    id: r.id,
    memoryId: r.memory_id,
    proposalId: r.proposal_id,
    feedbackId: r.feedback_id,
    oldContent: r.old_content,
    newContent: r.new_content,
    oldNormalizedClaims: asStringArray(r.old_normalized_claims),
    newNormalizedClaims: asStringArray(r.new_normalized_claims),
    memoryVersionBefore: Number(r.memory_version_before),
    memoryVersionAfter: Number(r.memory_version_after),
    status: r.status,
    createdAt: iso(r.created_at),
    rolledBackAt: iso(r.rolled_back_at),
  };
}

async function resolveFeedbackIdForProposal(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: MemoryCorrectionProposalLike,
): Promise<string | null> {
  const patch = proposal.proposed_patch ?? {};
  const fromPatch = str(patch.feedbackId);
  if (fromPatch && isUuid(fromPatch)) {
    const check = await client.query<{ id: string; message_deleted: Date | null; conversation_deleted: Date | null }>(
      `SELECT f.id, m.deleted_at AS message_deleted, c.deleted_at AS conversation_deleted
       FROM message_feedback f
       JOIN messages m ON m.id=f.message_id AND m.tenant_id=f.tenant_id
       JOIN conversations c ON c.id=f.conversation_id AND c.tenant_id=f.tenant_id
       WHERE f.id=$1 AND f.tenant_id=$2 AND f.agent_id=$3 AND f.user_id=$4`,
      [fromPatch, tenantId, agentId, userId],
    );
    const row = check.rows[0];
    if (!row) {
      throw new AppError('PREFERENCE_SOURCE_INVALID', '来源反馈已失效，提案不可应用');
    }
    if (row.message_deleted || row.conversation_deleted) {
      throw new AppError('PREFERENCE_SOURCE_INVALID', '来源消息/反馈已删除，提案不可应用');
    }
    return row.id;
  }
  const linked = await client.query<{ id: string }>(
    `SELECT id FROM message_feedback
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND proposal_id=$4
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, agentId, userId, proposal.id],
  );
  return linked.rows[0]?.id ?? null;
}

async function supersedeDerivedMemoriesInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  sourceMemoryId: string,
  correctionId: string,
  baseOccurred: string,
  correlationId?: string | null,
): Promise<string[]> {
  const derived = await client.query<{ id: string; version: number }>(
    `SELECT id, version FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND id <> $4 AND deleted_at IS NULL
       AND status IN ('active','validated','conflicted')
       AND derived_from ? $4::text
     FOR UPDATE`,
    [tenantId, agentId, userId, sourceMemoryId],
  );
  const ids = derived.rows.map((r) => r.id);
  if (ids.length === 0) return ids;
  await client.query(
    `UPDATE memory_records
     SET status='superseded', version=version+1, updated_at=now()
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[])`,
    [tenantId, agentId, userId, ids],
  );
  await client.query(
    `DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])`,
    [tenantId, ids],
  );
  for (const row of derived.rows) {
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.superseded',
      aggregateType: 'memory',
      aggregateId: row.id,
      aggregateVersion: Number(row.version) + 1,
      payload: {
        reason: 'source_corrected',
        sourceMemoryId,
        correctionId,
        sourceOccurredAt: baseOccurred,
      },
    });
  }
  return ids;
}

/**
 * 批准记忆纠正提案：保留旧内容到 memory_corrections 快照、version+1、
 * 更新 normalized_claims/dedupe_key/provenance/refs、删除 embedding、派生记忆 superseded。
 */
export async function applyMemoryCorrectionInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: MemoryCorrectionProposalLike,
  correlationId?: string | null,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const memoryId = str(patch.memoryId);
  const correctedContent = str(patch.correctedContent);
  if (!memoryId || !isUuid(memoryId)) throw AppError.validation('记忆纠正缺少合法 memoryId');
  if (!correctedContent || correctedContent.length > 4000) {
    throw AppError.validation('记忆纠正内容长度必须在 1–4000 字之间');
  }
  const baseRaw = patch.baseMemoryVersion ?? null;
  const baseVersion = baseRaw === null || baseRaw === undefined ? null : Number(baseRaw);
  if (baseRaw !== null && baseRaw !== undefined && (!Number.isInteger(baseVersion) || (baseVersion as number) < 1)) {
    throw AppError.validation('记忆纠正缺少合法的 baseMemoryVersion');
  }
  const feedbackId = await resolveFeedbackIdForProposal(client, tenantId, agentId, userId, proposal);
  const cur = await client.query<MemoryRow>(
    `SELECT id, content, normalized_claims, version, status, memory_type, provenance_type,
            evidence_refs, source_refs, confidence, importance
     FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'
     FOR UPDATE`,
    [memoryId, tenantId, agentId, userId],
  );
  const memory = cur.rows[0];
  if (!memory) throw AppError.notFound('目标记忆不存在或不属于当前用户');
  if (baseVersion !== null && baseVersion !== Number(memory.version)) {
    throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本已变化，提案已失效', {
      currentVersion: Number(memory.version),
      baseMemoryVersion: baseVersion,
    });
  }
  const oldContent = memory.content;
  const newContent = correctedContent;
  const oldClaims = asStringArray(memory.normalized_claims);
  const newClaims = normalizeMemoryClaimsForCorrection(newContent);
  const correctionId = newId();
  const nextVersion = Number(memory.version) + 1;
  await client.query(
    `INSERT INTO memory_corrections(
       id, tenant_id, agent_id, user_id, memory_id, proposal_id, feedback_id,
       old_content, new_content, old_normalized_claims, new_normalized_claims,
       memory_version_before, memory_version_after, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,'applied')`,
    [
      correctionId,
      tenantId,
      agentId,
      userId,
      memoryId,
      proposal.id,
      feedbackId,
      oldContent,
      newContent,
      JSON.stringify(oldClaims),
      JSON.stringify(newClaims),
      Number(memory.version),
      nextVersion,
    ],
  );
  const evidenceAdd = feedbackId ? [`message_feedback:${feedbackId}`] : [];
  const sourceAdd = [`memory_correction:${correctionId}`, ...evidenceAdd];
  const upd = await client.query(
    `UPDATE memory_records
     SET content=$5, normalized_claims=$6::jsonb, dedupe_key=$7, version=version+1,
         status='active', provenance_type='user_assertion',
         evidence_refs = evidence_refs || $8::jsonb,
         source_refs = source_refs || $9::jsonb,
         updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND version=$10 AND deleted_at IS NULL AND status <> 'tombstoned'
     RETURNING id`,
    [
      memoryId,
      tenantId,
      agentId,
      userId,
      newContent,
      JSON.stringify(newClaims),
      dedupeKeyOf(newContent),
      JSON.stringify(evidenceAdd),
      JSON.stringify(sourceAdd),
      Number(memory.version),
    ],
  );
  if ((upd.rowCount ?? 0) === 0) {
    throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本冲突');
  }
  await client.query(`DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [tenantId, memoryId]);
  const derivedIds = await supersedeDerivedMemoriesInTx(
    client,
    tenantId,
    agentId,
    userId,
    memoryId,
    correctionId,
    new Date().toISOString(),
    correlationId,
  );
  if (feedbackId) {
    await client.query(
      `UPDATE message_feedback
       SET status='applied', applied_at=COALESCE(applied_at, now()),
           applied_refs = CASE WHEN applied_refs ? $3::text THEN applied_refs ELSE applied_refs || to_jsonb($3::text) END
       WHERE id=$1 AND tenant_id=$2`,
      [feedbackId, tenantId, correctionId],
    );
  }
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'memory.corrected',
    aggregateType: 'memory',
    aggregateId: memoryId,
    aggregateVersion: nextVersion,
    idempotencyKey: `memory-corrected:${correctionId}`,
    payload: {
      memoryId,
      correctionId,
      proposalId: proposal.id,
      feedbackId,
      versionBefore: Number(memory.version),
      versionAfter: nextVersion,
      derivedSuperseded: derivedIds.length,
    },
  });
  await writeAudit(client, {
    tenantId,
    actorType: 'user',
    actorId: userId,
    action: 'memory.correct',
    targetType: 'memory',
    targetId: memoryId,
    outcome: 'success',
    correlationId: correlationId ?? null,
    metadata: {
      memoryId,
      correctionId,
      proposalId: proposal.id,
      feedbackId,
      versionBefore: Number(memory.version),
      versionAfter: nextVersion,
      derivedSuperseded: derivedIds.length,
    },
  });
  return correctionId;
}

interface RollbackResponse {
  correction: ReturnType<typeof mapCorrection>;
  memory: {
    id: string;
    content: string;
    version: number;
    status: string;
    normalizedClaims: string[];
  };
  duplicate: boolean;
}

async function readCurrentMemory(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  memoryId: string,
): Promise<RollbackResponse['memory']> {
  const res = await client.query<{ id: string; content: string; version: number; status: string; normalized_claims: unknown }>(
    `SELECT id, content, version, status, normalized_claims FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [memoryId, tenantId, agentId, userId],
  );
  const m = res.rows[0];
  if (!m) throw AppError.notFound('记忆不存在');
  return {
    id: m.id,
    content: m.content,
    version: Number(m.version),
    status: m.status,
    normalizedClaims: asStringArray(m.normalized_claims),
  };
}

/**
 * 回滚记忆纠正：不修改原 memory_records 历史，生成新迁移（correction 记录）+ 新记忆版本，
 * 恢复 old_content，重新清理 embedding 并让派生记忆失效。
 */
export async function rollbackMemoryCorrection(
  tenantId: string,
  agentId: string,
  userId: string,
  correctionId: string,
  correlationId?: string | null,
): Promise<RollbackResponse> {
  if (!isUuid(correctionId)) throw AppError.notFound('记忆纠正记录不存在');
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `memory-correction:${tenantId}:${correctionId}`,
    ]);
    const cRes = await client.query<CorrectionRow>(
      `SELECT ${CORRECTION_COLUMNS} FROM memory_corrections
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [correctionId, tenantId, agentId, userId],
    );
    const correction = cRes.rows[0];
    if (!correction) throw AppError.notFound('记忆纠正记录不存在');
    if (correction.status === 'rolled_back') {
      const memory = await readCurrentMemory(client, tenantId, agentId, userId, correction.memory_id);
      return { correction: mapCorrection(correction), memory, duplicate: true };
    }
    const cur = await client.query<MemoryRow>(
      `SELECT id, content, normalized_claims, version, status, memory_type, provenance_type,
              evidence_refs, source_refs, confidence, importance
       FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND deleted_at IS NULL AND status <> 'tombstoned'
       FOR UPDATE`,
      [correction.memory_id, tenantId, agentId, userId],
    );
    const memory = cur.rows[0];
    if (!memory) throw AppError.notFound('记忆不存在或已删除');
    const restoreContent = correction.old_content;
    const restoreClaims = asStringArray(correction.old_normalized_claims);
    const nextVersion = Number(memory.version) + 1;
    const rollbackCorrectionId = newId();
    const inserted = await client.query<CorrectionRow>(
      `INSERT INTO memory_corrections(
         id, tenant_id, agent_id, user_id, memory_id, proposal_id, feedback_id,
         old_content, new_content, old_normalized_claims, new_normalized_claims,
         memory_version_before, memory_version_after, status
       ) VALUES ($1,$2,$3,$4,$5,NULL,NULL,$6,$7,$8::jsonb,$9::jsonb,$10,$11,'applied')
       RETURNING ${CORRECTION_COLUMNS}`,
      [
        rollbackCorrectionId,
        tenantId,
        agentId,
        userId,
        correction.memory_id,
        memory.content,
        restoreContent,
        JSON.stringify(asStringArray(memory.normalized_claims)),
        JSON.stringify(restoreClaims),
        Number(memory.version),
        nextVersion,
      ],
    );
    await client.query(
      `UPDATE memory_corrections SET status='rolled_back', rolled_back_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [correctionId, tenantId],
    );
    const upd = await client.query(
      `UPDATE memory_records
       SET content=$5, normalized_claims=$6::jsonb, dedupe_key=$7, version=version+1,
           status='active', provenance_type='user_assertion', updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
         AND version=$8 AND deleted_at IS NULL AND status <> 'tombstoned'
       RETURNING id`,
      [
        correction.memory_id,
        tenantId,
        agentId,
        userId,
        restoreContent,
        JSON.stringify(restoreClaims),
        dedupeKeyOf(restoreContent),
        Number(memory.version),
      ],
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '记忆版本冲突');
    }
    await client.query(`DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [
      tenantId,
      correction.memory_id,
    ]);
    const derivedIds = await supersedeDerivedMemoriesInTx(
      client,
      tenantId,
      agentId,
      userId,
      correction.memory_id,
      rollbackCorrectionId,
      new Date().toISOString(),
      correlationId,
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.correction_rolled_back',
      aggregateType: 'memory',
      aggregateId: correction.memory_id,
      aggregateVersion: nextVersion,
      idempotencyKey: `memory-correction-rollback:${correctionId}`,
      payload: {
        memoryId: correction.memory_id,
        rollbackOfCorrectionId: correctionId,
        newCorrectionId: rollbackCorrectionId,
        versionBefore: Number(memory.version),
        versionAfter: nextVersion,
        derivedSuperseded: derivedIds.length,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'memory.correction_rollback',
      targetType: 'memory',
      targetId: correction.memory_id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        memoryId: correction.memory_id,
        rollbackOfCorrectionId: correctionId,
        newCorrectionId: rollbackCorrectionId,
        versionBefore: Number(memory.version),
        versionAfter: nextVersion,
        derivedSuperseded: derivedIds.length,
      },
    });
    const memoryNow = await readCurrentMemory(client, tenantId, agentId, userId, correction.memory_id);
    return {
      correction: mapCorrection(inserted.rows[0]!),
      memory: memoryNow,
      duplicate: false,
    };
  });
}