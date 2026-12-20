import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { newId } from '../lib/ids.js';

export interface MediaClaimRow {
  id: string;
  mediaId: string;
  text: string;
  sourceKind: 'user_statement';
  observationId: string | null;
  provenanceSource: 'user_input';
  epistemicStatus: 'asserted';
  createdAt: string;
}

function toClaim(row: Record<string, unknown>): MediaClaimRow {
  return {
    id: String(row.id),
    mediaId: String(row.media_id),
    text: String(row.text),
    sourceKind: 'user_statement',
    observationId: row.observation_id ? String(row.observation_id) : null,
    provenanceSource: 'user_input',
    epistemicStatus: 'asserted',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

async function assertOwnedLiveMedia(tenantId: string, agentId: string, userId: string, mediaId: string) {
  const res = await query(
    `SELECT id FROM media_objects
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
    [mediaId, tenantId, agentId, userId],
  );
  if (!res.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
}

export async function createMediaClaim(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
  input: { text: string; observationId?: string | null; correlationId?: string | null },
): Promise<MediaClaimRow> {
  const text = input.text.trim();
  if (text.length < 1 || text.length > 500) {
    throw new AppError('MEDIA_CLAIM_INVALID', '用户说明需为 1–500 字');
  }
  await assertOwnedLiveMedia(tenantId, agentId, userId, mediaId);
  if (input.observationId) {
    const obs = await query(
      `SELECT id FROM observations
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND raw_object_ref=$4 AND deleted_at IS NULL`,
      [input.observationId, tenantId, userId, mediaId],
    );
    if (!obs.rows[0]) {
      throw new AppError('MEDIA_CLAIM_INVALID', '关联的模型推断观察不存在、已删除或不属于该媒体');
    }
  }
  const id = newId();
  const row = await withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO media_claims(
         id, tenant_id, agent_id, user_id, media_id, text, source_kind, observation_id,
         provenance_source, epistemic_status
       ) VALUES ($1,$2,$3,$4,$5,$6,'user_statement',$7,'user_input','asserted')
       RETURNING id, media_id, text, source_kind, observation_id, provenance_source, epistemic_status, created_at`,
      [id, tenantId, agentId, userId, mediaId, text, input.observationId ?? null],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      eventType: 'media.claim_created',
      aggregateType: 'media_claim',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `media-claim:${id}`,
      payload: { mediaId, claimId: id, observationId: input.observationId ?? null },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'media.claim_created',
      targetType: 'media_claim',
      targetId: id,
      outcome: 'success',
      correlationId: input.correlationId ?? null,
      metadata: { mediaId, observationId: input.observationId ?? null, provenance: 'user_input' },
    });
    return inserted.rows[0]!;
  });
  return toClaim(row);
}

export async function listMediaClaimsAndInferences(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
) {
  await assertOwnedLiveMedia(tenantId, agentId, userId, mediaId);
  const claims = await query(
    `SELECT id, media_id, text, source_kind, observation_id, provenance_source, epistemic_status, created_at
     FROM media_claims
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND media_id=$4
     ORDER BY created_at ASC, id ASC`,
    [tenantId, agentId, userId, mediaId],
  );
  const inferences = await query(
    `SELECT id, modality, observation_type, content, provenance_source, epistemic_status, created_at
     FROM observations
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND raw_object_ref=$4 AND deleted_at IS NULL
     ORDER BY created_at ASC`,
    [tenantId, agentId, userId, mediaId],
  );
  return {
    claims: claims.rows.map((r) => ({ ...toClaim(r), label: '你提供的说明/已确认' })),
    inferences: inferences.rows.map((r) => {
      const content = (r.content ?? {}) as { text?: string; model?: string | null };
      return {
        id: String(r.id),
        modality: String(r.modality),
        observationType: String(r.observation_type),
        text: typeof content.text === 'string' ? content.text : '',
        provenanceSource: String(r.provenance_source),
        epistemicStatus: String(r.epistemic_status),
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        label: '模型推断',
      };
    }),
  };
}

export async function deleteMediaClaim(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
  claimId: string,
) {
  await assertOwnedLiveMedia(tenantId, agentId, userId, mediaId);
  const res = await query(
    `DELETE FROM media_claims
     WHERE id=$1 AND media_id=$2 AND tenant_id=$3 AND agent_id=$4 AND user_id=$5
     RETURNING id`,
    [claimId, mediaId, tenantId, agentId, userId],
  );
  if (!res.rows[0]) throw new AppError('MEDIA_CLAIM_INVALID', '说明不存在');
  return { ok: true, claimId };
}