import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { tombstoneMemoryInTx } from '../domain/memory-service.js';
import { recomputeAfterSourceDeletion } from '../knowledge/validation.js';
import { invalidateKnowledgeDependentsInTx } from '../knowledge/research-service.js';

export interface MediaImpact {
  observations: number;
  worldEntries: number;
  memoriesRetracted: number;
  memoriesUpdated: number;
  memoryEmbeddings: number;
  externalSources: number;
  knowledgeEvidence: number;
  knowledgeRecomputed: number;
  knowledgeRetracted: number;
  knowledgeEmbeddings: number;
  contextPackages: number;
  mediaClaims: number;
  researchCitations: number;
  researchQuestionsStaled: number;
}

export interface MediaDeleteResult {
  ok: true;
  mediaId: string;
  alreadyDeleted: boolean;
  impact: MediaImpact;
  auditId: string;
  retained: string[];
  notes: string[];
}

function zeroImpact(): MediaImpact {
  return {
    observations: 0,
    worldEntries: 0,
    memoriesRetracted: 0,
    memoriesUpdated: 0,
    memoryEmbeddings: 0,
    externalSources: 0,
    knowledgeEvidence: 0,
    knowledgeRecomputed: 0,
    knowledgeRetracted: 0,
    knowledgeEmbeddings: 0,
    contextPackages: 0,
    mediaClaims: 0,
    researchCitations: 0,
    researchQuestionsStaled: 0,
  };
}

function likePatterns(tokens: string[]): string[] {
  return tokens.map((t) => `%${t}%`);
}

function itemMatchesToken(item: unknown, tokens: string[]): boolean {
  const text = typeof item === 'string' ? item : JSON.stringify(item ?? null);
  return tokens.some((t) => text.includes(t));
}

interface MediaDependencyContext {
  observationIds: string[];
  sourceIds: string[];
  affectedKnowledgeIds: string[];
  memoryIds: string[];
  contextIds: string[];
  tokens: string[];
}

async function collectDependencies(
  db: Pick<pg.PoolClient, 'query'>,
  tenantId: string,
  mediaId: string,
): Promise<MediaDependencyContext> {
  const obs = await db.query<{ id: string }>(
    `SELECT id FROM observations
     WHERE tenant_id=$1 AND deleted_at IS NULL
       AND (raw_object_ref=$2 OR raw_object_ref=$3 OR source_ref=$2)`,
    [tenantId, mediaId, `media:${mediaId}`],
  );
  const observationIds = obs.rows.map((r) => r.id);
  const src = await db.query<{ id: string }>(
    `SELECT id FROM external_sources
     WHERE tenant_id=$1 AND deleted_at IS NULL AND raw_object_ref=$2`,
    [tenantId, `media:${mediaId}`],
  );
  const sourceIds = src.rows.map((r) => r.id);
  const knowledge = sourceIds.length
    ? (
        await db.query<{ knowledge_item_id: string }>(
          `SELECT DISTINCT knowledge_item_id FROM knowledge_evidence
           WHERE tenant_id=$1 AND external_source_id = ANY($2::uuid[])`,
          [tenantId, sourceIds],
        )
      ).rows.map((r) => r.knowledge_item_id)
    : [];
  const tokens = [
    mediaId,
    `media:${mediaId}`,
    ...observationIds,
    ...observationIds.map((id) => `observation:${id}`),
  ];
  const patterns = likePatterns(tokens);
  const mem = await db.query<{ id: string }>(
    `SELECT id FROM memory_records
     WHERE tenant_id=$1 AND deleted_at IS NULL AND status <> 'tombstoned'
       AND (evidence_refs::text LIKE ANY($2::text[]) OR source_refs::text LIKE ANY($2::text[])
            OR derived_from::text LIKE ANY($2::text[]))`,
    [tenantId, patterns],
  );
  const ctx = await db.query<{ id: string }>(
    `SELECT id FROM context_packages
     WHERE tenant_id=$1 AND (package::text LIKE ANY($2::text[]))`,
    [tenantId, patterns],
  );
  return {
    observationIds,
    sourceIds,
    affectedKnowledgeIds: knowledge,
    memoryIds: mem.rows.map((r) => r.id),
    contextIds: ctx.rows.map((r) => r.id),
    tokens,
  };
}

export async function getMediaImpact(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
): Promise<MediaImpact & { irreversible: boolean; notes: string[]; retained: string[] }> {
  const owned = await query(
    `SELECT id FROM media_objects
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
    [mediaId, tenantId, agentId, userId],
  );
  if (!owned.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  return withTransaction(async (client) => {
    const counts = zeroImpact();
    const dep = await collectDependencies(client, tenantId, mediaId);
    counts.observations = dep.observationIds.length;
    counts.externalSources = dep.sourceIds.length;
    counts.mediaClaims = Number(
      (await client.query(`SELECT count(*)::int AS n FROM media_claims WHERE tenant_id=$1 AND media_id=$2`, [tenantId, mediaId])).rows[0]?.n ?? 0,
    );
    counts.contextPackages = dep.contextIds.length;
    const patterns = likePatterns(dep.tokens);
    counts.worldEntries = Number(
      (await client.query(
        `SELECT count(*)::int AS n FROM world_entries
         WHERE tenant_id=$1 AND (observation_id = ANY($2::uuid[]) OR source_refs::text LIKE ANY($3::text[]))`,
        [tenantId, dep.observationIds, patterns],
      )).rows[0]?.n ?? 0,
    );
    counts.memoryEmbeddings = dep.memoryIds.length
      ? Number(
          (await client.query(
            `SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])`,
            [tenantId, dep.memoryIds],
          )).rows[0]?.n ?? 0,
        )
      : 0;
    counts.memoriesRetracted = dep.memoryIds.length;
    counts.knowledgeEvidence = dep.sourceIds.length
      ? Number(
          (await client.query(
            `SELECT count(*)::int AS n FROM knowledge_evidence WHERE tenant_id=$1 AND external_source_id = ANY($2::uuid[])`,
            [tenantId, dep.sourceIds],
          )).rows[0]?.n ?? 0,
        )
      : 0;
    counts.knowledgeRecomputed = dep.affectedKnowledgeIds.length;
    counts.knowledgeEmbeddings = dep.affectedKnowledgeIds.length
      ? Number(
          (await client.query(
            `SELECT count(*)::int AS n FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id = ANY($2::uuid[])`,
            [tenantId, dep.affectedKnowledgeIds],
          )).rows[0]?.n ?? 0,
        )
      : 0;
    return {
      ...counts,
      irreversible: true,
      notes: [
        '删除不可逆：媒体文件、用户说明、模型推断观察及相关派生数据将被清除或失效',
        '独立来源支持的外部知识会重新验证并保留；仅由该媒体支持的知识将撤回并移除向量',
      ],
      retained: ['其他独立来源的外部知识（按规则重新验证后保留）', '历史对话中已写入的助手正文（按现有隐私规则保留）'],
    };
  });
}

export async function propagateMediaDependenciesInTx(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  mediaId: string,
  mode: 'user_delete' | 'expiry' | 'source_delete' = 'user_delete',
): Promise<MediaImpact> {
  const counts = zeroImpact();
  const dep = await collectDependencies(client, tenantId, mediaId);
  const patterns = likePatterns(dep.tokens);

  // 1) claims
  const claimDel = await client.query(
    `DELETE FROM media_claims WHERE tenant_id=$1 AND media_id=$2`,
    [tenantId, mediaId],
  );
  counts.mediaClaims += claimDel.rowCount ?? 0;

  // 2) observations：清空正文、软删除（持久化保留墓碑供审计/隐私核验）
  if (dep.observationIds.length > 0) {
    const obsUpd = await client.query(
      `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
       WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [tenantId, dep.observationIds],
    );
    counts.observations += obsUpd.rowCount ?? 0;
  }

  // 3) world_entries
  const wDel = await client.query(
    `DELETE FROM world_entries
     WHERE tenant_id=$1 AND (observation_id = ANY($2::uuid[]) OR source_refs::text LIKE ANY($3::text[]))`,
    [tenantId, dep.observationIds, patterns],
  );
  counts.worldEntries += wDel.rowCount ?? 0;

  // 4) memory_records：移除证据引用；无独立证据则 tombstone，否则保留剩余证据并清向量
  for (const memoryId of dep.memoryIds) {
    const rowRes = await client.query<{
      id: string;
      evidence_refs: unknown;
      source_refs: unknown;
      derived_from: unknown;
    }>(
      `SELECT id, evidence_refs, source_refs, derived_from FROM memory_records
       WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned' FOR UPDATE`,
      [memoryId, tenantId],
    );
    const row = rowRes.rows[0];
    if (!row) continue;
    const filterArr = (val: unknown) =>
      Array.isArray(val) ? val.filter((item) => !itemMatchesToken(item, dep.tokens)) : [];
    const nextEvidence = filterArr(row.evidence_refs);
    const nextSources = filterArr(row.source_refs);
    const nextDerived = filterArr(row.derived_from);
    const affected = JSON.stringify(row.evidence_refs ?? []) !== JSON.stringify(nextEvidence)
      || JSON.stringify(row.source_refs ?? []) !== JSON.stringify(nextSources)
      || JSON.stringify(row.derived_from ?? []) !== JSON.stringify(nextDerived);
    if (!affected) continue;
    // 向量可能仍包含被删内容：无论保留与否都清除旧嵌入。
    const embDel = await client.query(
      `DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`,
      [tenantId, memoryId],
    );
    counts.memoryEmbeddings += embDel.rowCount ?? 0;
    if (nextEvidence.length === 0 && nextSources.length === 0) {
      if (await tombstoneMemoryInTx(client, tenantId, userId, memoryId)) counts.memoriesRetracted++;
    } else {
      await client.query(
        `UPDATE memory_records
         SET evidence_refs=$3::jsonb, source_refs=$4::jsonb, derived_from=$5::jsonb,
             version=version+1, updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [memoryId, tenantId, JSON.stringify(nextEvidence), JSON.stringify(nextSources), JSON.stringify(nextDerived)],
      );
      counts.memoriesUpdated++;
    }
  }

  // 5) external_sources / knowledge_evidence / knowledge_items 重算
  if (dep.sourceIds.length > 0) {
    const inv = await invalidateKnowledgeDependentsInTx(
      client,
      tenantId,
      { knowledgeIds: dep.affectedKnowledgeIds, sourceIds: dep.sourceIds },
      new Date(),
      'source_deleted',
    );
    counts.researchQuestionsStaled += inv.staledQuestionIds.length;
    counts.researchCitations += inv.citationsDeleted;
    const evDel = await client.query(
      `DELETE FROM knowledge_evidence WHERE tenant_id=$1 AND external_source_id = ANY($2::uuid[])`,
      [tenantId, dep.sourceIds],
    );
    counts.knowledgeEvidence += evDel.rowCount ?? 0;
    for (const sid of dep.sourceIds) {
      await client.query(
        `UPDATE external_sources
         SET title='[已删除]', canonical_url=NULL, summary=NULL, permitted_excerpt=NULL,
             raw_object_ref=NULL, content_hash=NULL, last_error=NULL,
             source_status='deleted', deleted_at=now(), updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [sid, tenantId],
      );
      counts.externalSources += 1;
      await appendEvent(client, {
        tenantId,
        userId,
        eventType: 'knowledge.deletion_completed',
        aggregateType: 'external_source',
        aggregateId: sid,
        aggregateVersion: 1,
        idempotencyKey: `external-source-deleted:${sid}`,
        payload: { sourceId: sid, reason: mode, mediaId },
      });
    }
    for (const kid of dep.affectedKnowledgeIds) {
      const itemRes = await client.query<{
        id: string;
        version: number;
        agent_id: string;
        owner_user_id: string | null;
      }>(
        `SELECT id, version, agent_id, owner_user_id FROM knowledge_items
         WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`,
        [kid, tenantId],
      );
      const item = itemRes.rows[0];
      if (!item) continue;
      const evRows = await client.query<{
        id: string;
        evidence_role: string;
        independence_group: string | null;
        excerpt_hash: string | null;
      }>(
        `SELECT e.id, e.evidence_role, e.independence_group, e.excerpt_hash
         FROM knowledge_evidence e JOIN external_sources s ON s.id=e.external_source_id
         WHERE e.tenant_id=$1 AND e.knowledge_item_id=$2
           AND s.deleted_at IS NULL AND s.source_status='available'`,
        [tenantId, kid],
      );
      const recomputed = recomputeAfterSourceDeletion(
        evRows.rows.map((e) => ({
          role: e.evidence_role as 'supports' | 'refutes' | 'qualifies' | 'context',
          independenceGroup: e.independence_group,
          excerptHash: e.excerpt_hash,
        })),
      );
      const nextVersion = Number(item.version) + 1;
      if (recomputed.status === 'retracted') {
        const keDel = await client.query(
          `DELETE FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id=$2`,
          [tenantId, kid],
        );
        counts.knowledgeEmbeddings += keDel.rowCount ?? 0;
        counts.knowledgeRetracted += 1;
      } else {
        // 证据集合变化后旧向量不再可靠，清理由后续嵌入任务重建。
        const keDel = await client.query(
          `DELETE FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id=$2`,
          [tenantId, kid],
        );
        counts.knowledgeEmbeddings += keDel.rowCount ?? 0;
      }
      await client.query(
        `UPDATE knowledge_items
         SET epistemic_status=$2, version=$3, evidence_refs=$4::jsonb, last_validated_at=now(), updated_at=now()
         WHERE id=$1 AND tenant_id=$5`,
        [kid, recomputed.status, nextVersion, JSON.stringify(evRows.rows.map((e) => e.id)), tenantId],
      );
      counts.knowledgeRecomputed += 1;
      await appendEvent(client, {
        tenantId,
        userId,
        agentId: item.agent_id,
        eventType: 'knowledge.deletion_completed',
        aggregateType: 'knowledge_item',
        aggregateId: kid,
        aggregateVersion: nextVersion,
        idempotencyKey: `knowledge-revalidated-after-media-delete:${kid}:${nextVersion}`,
        payload: { knowledgeId: kid, status: recomputed.status, mediaId },
      });
    }
  }

  // 6) context_packages：删除包含媒体/观察引用的缓存包
  if (dep.contextIds.length > 0) {
    const ctxDel = await client.query(
      `DELETE FROM context_packages WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
      [tenantId, dep.contextIds],
    );
    counts.contextPackages += ctxDel.rowCount ?? 0;
  }

  // 7) M15.1：由媒体推断生成的转写/占位消息立即脱敏，避免搜索/历史继续暴露已删媒体正文。
  const obsRefTokens = [...dep.observationIds, mediaId];
  for (const token of obsRefTokens) {
    const redacted = await client.query(
      `UPDATE messages
          SET content='[媒体内容已删除]',
              meta = (COALESCE(meta,'{}'::jsonb) - 'observationRefs' - 'mediaIds' - 'attachments')
                     || '{"mediaDeleted":true}'::jsonb
        WHERE tenant_id=$1 AND deleted_at IS NULL
          AND (meta->>'inputProvenance' IN ('model_inference','system_context') OR meta->>'synthetic'='true')
          AND (COALESCE(meta,'{}'::jsonb)::text LIKE '%' || $2 || '%' OR content LIKE '%' || $2 || '%')`,
      [tenantId, token],
    );
    counts.observations += 0; // 保持结构兼容（脱敏计数并入受影响观察处理）
    void redacted;
  }
  return counts;
}

export async function deleteMediaWithDependencies(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
  correlationId?: string | null,
): Promise<MediaDeleteResult> {
  return withTransaction(async (client) => {
    const rowRes = await client.query<{
      id: string;
      kind: string;
      deleted_at: Date | null;
      retention_class: string;
    }>(
      `SELECT id, kind, deleted_at, retention_class FROM media_objects
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [mediaId, tenantId, agentId, userId],
    );
    const row = rowRes.rows[0];
    if (!row) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
    const alreadyDeleted = row.deleted_at !== null;
    if (!alreadyDeleted) {
      await client.query(
        `UPDATE media_objects SET deleted_at=now() WHERE id=$1 AND tenant_id=$2`,
        [mediaId, tenantId],
      );
    }
    const impact = await propagateMediaDependenciesInTx(client, tenantId, userId, mediaId, 'user_delete');
    const auditId = await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'media.delete',
      targetType: 'media_object',
      targetId: mediaId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { kind: row.kind, alreadyDeleted, impact },
    });
    if (!alreadyDeleted) {
      await appendEvent(client, {
        tenantId,
        userId,
        agentId,
        eventType: 'media.deleted',
        aggregateType: 'media_object',
        aggregateId: mediaId,
        aggregateVersion: 1,
        idempotencyKey: `media-deleted:${mediaId}`,
        payload: { mediaId, impact },
      });
    }
    await enqueueJob(client, {
      tenantId,
      jobType: 'media.cleanup',
      idempotencyKey: `media-delete:${mediaId}:${alreadyDeleted ? 'retry' : 'v1'}`,
      payload: { mediaId, tenantId, reason: 'delete' },
      aggregateId: mediaId,
    });
    return {
      ok: true,
      mediaId,
      alreadyDeleted,
      impact,
      auditId,
      retained: ['其他独立来源的外部知识（按规则重新验证后保留）', '历史对话中已写入的助手正文（按现有隐私规则保留）'],
      notes: [
        '媒体读取立即失效；物理文件由 media.cleanup 任务删除',
        '模型推断观察与用户说明均已清空/删除，上下文缓存已失效',
      ],
    };
  });
}

/** 排查/测试辅助：未过期媒体被清理任务处理前，先在同一事务传播依赖失效。 */
export async function propagateExpiredMediaInTx(
  client: pg.PoolClient,
  tenantId: string,
  mediaId: string,
  userId: string | null,
): Promise<MediaImpact> {
  const row = await client.query<{ deleted_at: Date | null; user_id: string | null }>(
    `SELECT deleted_at, user_id FROM media_objects WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [mediaId, tenantId],
  );
  if (!row.rows[0]) return zeroImpact();
  if (!row.rows[0].deleted_at) {
    await client.query(`UPDATE media_objects SET deleted_at=now() WHERE id=$1 AND tenant_id=$2`, [mediaId, tenantId]);
  }
  return propagateMediaDependenciesInTx(
    client,
    tenantId,
    userId ?? row.rows[0].user_id ?? '',
    mediaId,
    'expiry',
  );
}