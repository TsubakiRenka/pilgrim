import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { newId } from '../lib/ids.js';

export type MediaClaimKind = 'statement' | 'confirmation' | 'correction';

export interface MediaClaimRow {
  id: string;
  mediaId: string;
  text: string;
  sourceKind: 'user_statement';
  kind: MediaClaimKind;
  observationId: string | null;
  supersedesObservationId: string | null;
  assertionObservationId: string | null;
  provenanceSource: 'user_input';
  epistemicStatus: 'asserted';
  createdAt: string;
}

function toClaim(row: Record<string, unknown>): MediaClaimRow {
  const kind = String(row.claim_kind ?? 'statement');
  return {
    id: String(row.id),
    mediaId: String(row.media_id),
    text: String(row.text),
    sourceKind: 'user_statement',
    kind: kind === 'correction' || kind === 'confirmation' ? kind : 'statement',
    observationId: row.observation_id ? String(row.observation_id) : null,
    supersedesObservationId: row.supersedes_observation_id ? String(row.supersedes_observation_id) : null,
    assertionObservationId: row.assertion_observation_id ? String(row.assertion_observation_id) : null,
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
  input: {
    text: string;
    observationId?: string | null;
    kind?: MediaClaimKind;
    correlationId?: string | null;
  },
): Promise<MediaClaimRow> {
  const text = input.text.trim();
  if (text.length < 1 || text.length > 500) {
    throw new AppError('MEDIA_CLAIM_INVALID', '用户说明需为 1–500 字');
  }
  const kind: MediaClaimKind = input.kind ?? 'statement';
  if ((kind === 'correction' || kind === 'confirmation') && !input.observationId) {
    throw new AppError('MEDIA_CLAIM_INVALID', '确认或纠正需要关联一条模型推断观察');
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
  const assertionObservationId = newId();
  const row = await withTransaction(async (client) => {
    // 用户确认/纠正形成一条明确的用户陈述观察（asserted）；原模型推断不被改写成事实，由可信度轴区分。
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, modality, observation_type, content,
         provenance_type, source_ref, observed_at, privacy_scope,
         provenance_source, provenance_processing, epistemic_status, visibility_scope, owner_user_id, raw_object_ref
       ) VALUES ($1,$2,$3,$4,'text',$5,$6,'user_assertion',$7,now(),'agent_local',
                 'user_input','["user_confirmed"]'::jsonb,'asserted','private',$4,$8)`,
      [
        assertionObservationId,
        tenantId,
        agentId,
        userId,
        kind === 'correction' ? 'media.user_correction' : kind === 'confirmation' ? 'media.user_confirmation' : 'media.user_statement',
        JSON.stringify({ text, mediaId, claimId: id, kind }),
        id,
        mediaId,
      ],
    );
    const inserted = await client.query(
      `INSERT INTO media_claims(
         id, tenant_id, agent_id, user_id, media_id, text, source_kind, observation_id,
         provenance_source, epistemic_status, claim_kind, supersedes_observation_id, assertion_observation_id
       ) VALUES ($1,$2,$3,$4,$5,$6,'user_statement',$7,'user_input','asserted',$8,$9,$10)
       RETURNING id, media_id, text, source_kind, observation_id, claim_kind,
                 supersedes_observation_id, assertion_observation_id, provenance_source, epistemic_status, created_at`,
      [
        id, tenantId, agentId, userId, mediaId, text,
        input.observationId ?? null, kind,
        kind === 'correction' ? (input.observationId ?? null) : null,
        assertionObservationId,
      ],
    );
    await appendObservationCreatedEvent(client, {
      tenantId,
      agentId,
      userId,
      observationId: assertionObservationId,
      source: 'media.claim',
    });
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      eventType: 'media.claim_created',
      aggregateType: 'media_claim',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `media-claim:${id}`,
      payload: {
        mediaId, claimId: id, observationId: input.observationId ?? null,
        kind, assertionObservationId, supersedesObservationId: kind === 'correction' ? input.observationId ?? null : null,
      },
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
      metadata: { mediaId, observationId: input.observationId ?? null, kind, provenance: 'user_input' },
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
    `SELECT id, media_id, text, source_kind, observation_id, claim_kind,
            supersedes_observation_id, assertion_observation_id, provenance_source, epistemic_status, created_at
     FROM media_claims
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND media_id=$4
     ORDER BY created_at ASC, id ASC`,
    [tenantId, agentId, userId, mediaId],
  );
  const supersededBy = new Map<string, string>();
  for (const c of claims.rows) {
    const sup = c.supersedes_observation_id ? String(c.supersedes_observation_id) : null;
    if (sup) supersededBy.set(sup, String(c.id));
  }
  const latestCorrection = [...claims.rows].reverse().find((c) => String(c.claim_kind) === 'correction') ?? null;
  const inferences = await query(
    `SELECT id, modality, observation_type, content, provenance_source, epistemic_status, created_at
     FROM observations
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND raw_object_ref=$4 AND deleted_at IS NULL
       AND observation_type NOT IN ('media.user_statement','media.user_confirmation','media.user_correction')
     ORDER BY created_at ASC`,
    [tenantId, agentId, userId, mediaId],
  );
  return {
    claims: claims.rows.map((r) => ({
      ...toClaim(r),
      label:
        String(r.claim_kind) === 'correction'
          ? '你纠正的说明（有效版本）'
          : String(r.claim_kind) === 'confirmation'
            ? '你确认的说明'
            : '你提供的说明/已确认',
      effective: !latestCorrection || String(r.id) === String(latestCorrection.id) ? true : String(r.claim_kind) === 'correction' && String(r.id) === String(latestCorrection.id),
    })),
    effectiveCorrection: latestCorrection
      ? { claimId: String(latestCorrection.id), text: String(latestCorrection.text), supersedesObservationId: latestCorrection.supersedes_observation_id ?? null }
      : null,
    inferences: inferences.rows.map((r) => {
      const content = (r.content ?? {}) as { text?: string; model?: string | null };
      const supersededByClaimId = supersededBy.get(String(r.id)) ?? null;
      return {
        id: String(r.id),
        modality: String(r.modality),
        observationType: String(r.observation_type),
        text: typeof content.text === 'string' ? content.text : '',
        provenanceSource: String(r.provenance_source),
        epistemicStatus: String(r.epistemic_status),
        supersededByClaimId,
        effective: !supersededByClaimId,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        label: supersededByClaimId ? '模型推断（已被用户纠正，不是有效结论）' : '模型推断',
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