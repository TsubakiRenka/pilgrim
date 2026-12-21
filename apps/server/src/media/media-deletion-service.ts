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
  messagesRedacted: number;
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
    messagesRedacted: 0,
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
  observationTexts: string[];
  sourceIds: string[];
  affectedKnowledgeIds: string[];
  memoryIds: string[];
  contextIds: string[];
  tokens: string[];
}

function collectObservationTexts(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length >= 2 && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      out.add(text);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectObservationTexts(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['text', 'transcript', 'description', 'summary', 'caption', 'label', 'content'].includes(k)) {
        collectObservationTexts(v, out);
      }
    }
  }
}

async function collectDependencies(
  db: Pick<pg.PoolClient, 'query'>,
  tenantId: string,
  mediaId: string,
): Promise<MediaDependencyContext> {
  const obs = await db.query<{ id: string; content: unknown }>(
    `SELECT id, content FROM observations
     WHERE tenant_id=$1 AND deleted_at IS NULL
       AND (raw_object_ref=$2 OR raw_object_ref=$3 OR source_ref=$2)`,
    [tenantId, mediaId, `media:${mediaId}`],
  );
  const observationIds = obs.rows.map((r) => r.id);
  const textSet = new Set<string>();
  for (const row of obs.rows) collectObservationTexts(row.content, textSet);
  const observationTexts = [...textSet];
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
    observationTexts,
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

  // 7) M15.1：不依赖 provenance 白名单，对所有引用该媒体/观察的消息做脱敏：
  //    - 媒体派生正文（转写、纯媒体占位、媒体会话 transcript、旧库正文等于观察文本）清正文并标 mediaDeleted；
  //    - 用户明确输入的文字保留，但移除附件/观察/转写引用，历史/搜索/定位/导出不再泄漏媒体派生内容。
  const messagePatterns = likePatterns(dep.tokens);
  const msgRows = await client.query<{
    id: string;
    role: string;
    content: string;
    meta: Record<string, unknown> | null;
  }>(
    `SELECT id, role, content, meta FROM messages
     WHERE tenant_id=$1 AND deleted_at IS NULL
       AND (COALESCE(meta,'{}'::jsonb)::text LIKE ANY($2::text[])
            OR content = ANY($3::text[]))`,
    [tenantId, messagePatterns, dep.observationTexts],
  );
  const sensitiveKeys = new Set([
    'attachments',
    'observationRefs',
    'mediaIds',
    'mediaId',
    'transcriptionOf',
    'mediaFailures',
    'sourceRef',
  ]);
  const sanitizeMeta = (meta: Record<string, unknown>): Record<string, unknown> => {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (sensitiveKeys.has(k)) continue;
      const json = JSON.stringify(v ?? null);
      if (dep.tokens.some((t) => json.includes(t))) continue;
      cleaned[k] = v;
    }
    return cleaned;
  };
  for (const row of msgRows.rows) {
    const meta = (row.meta && typeof row.meta === 'object' ? row.meta : {}) as Record<string, unknown>;
    const metaText = JSON.stringify(meta);
    const content = String(row.content ?? '');
    const prov = String(meta.inputProvenance ?? '');
    if (meta.mediaDeleted === true && content === '[媒体内容已删除]') continue;
    const hasRef =
      dep.tokens.some((t) => metaText.includes(t) || content.includes(t)) ||
      dep.observationTexts.some((t) => content.trim() === t);
    if (!hasRef) continue;

    const explicitUserAssertion =
      prov === 'user_assertion' &&
      meta.synthetic !== true &&
      meta.mediaDerived !== true &&
      !meta.transcriptionOf &&
      row.role !== 'system';
    const isPlaceholderText =
      content.trim() === '请查看我发送的图片。' || content.trim() === '我发送了一个附件。';
    const derivedFromMedia =
      !explicitUserAssertion &&
      (meta.synthetic === true ||
        meta.mediaDerived === true ||
        Boolean(meta.transcriptionOf) ||
        prov === 'agent_inference' ||
        prov === 'model_inference' ||
        prov === 'system_context' ||
        row.role === 'system' ||
        (row.role === 'assistant' && hasRef) ||
        (dep.observationTexts.length > 0 &&
          dep.observationTexts.some((t) => content.trim() === t || content.includes(t))) ||
        (isPlaceholderText && hasRef));

    if (derivedFromMedia) {
      // 清正文但保留 synthetic/inputProvenance/skipMemoryExtract 等语义标记：
      // 被删掉的纯图 system placeholder 仍须被历史列表按 role=system AND meta.synthetic=true 隐藏。
      const cleaned = sanitizeMeta(meta);
      cleaned.mediaDeleted = true;
      cleaned.sourceChannel = cleaned.sourceChannel ?? 'web';
      await client.query(
        `UPDATE messages
            SET content='[媒体内容已删除]',
                meta = $3::jsonb
          WHERE id=$1 AND tenant_id=$2`,
        [row.id, tenantId, JSON.stringify(cleaned)],
      );
      counts.messagesRedacted += 1;
    } else {
      const cleaned = sanitizeMeta(meta);
      await client.query(
        `UPDATE messages SET meta=$2::jsonb WHERE id=$1 AND tenant_id=$3`,
        [row.id, JSON.stringify(cleaned), tenantId],
      );
    }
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