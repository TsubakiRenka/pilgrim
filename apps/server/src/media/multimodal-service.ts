import type { MediaRef } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { callCapability } from '../capabilities/gateway.js';
import { readOwnedMedia } from './media-service.js';
import { findEnabledInstanceByProvider, processWithInstance, selectRequestedProcessorInstance } from '../plugins/manager.js';

export interface ProcessedObservation {
  id: string;
  mediaId: string;
  modality: 'image' | 'audio';
  observationType: string;
  content: string;
  label: string;
}

export interface ChatAttachment {
  mediaId: string;
  mimeType: string;
  kind: string;
  sizeBytes: number;
  sha256: string;
  durationMs?: number;
  retentionClass: string;
  url: string;
  captureSource?: string;
  capturePurpose?: string;
  consentScope?: string | null;
  consentRef?: string | null;
}

export interface ProcessedChatMedia {
  attachments: ChatAttachment[];
  observations: ProcessedObservation[];
  transcripts: Array<{ mediaId: string; text: string }>;
  failures: Array<{ mediaId: string; code: string; message: string }>;
  suggestedContent: string | null;
  transcriptionOf: string | null;
}

const VISION_PROMPT = '请客观描述这张图片中可见的内容，不猜测未显示的信息。';
const MAX_BASE64_INPUT = 28 * 1024 * 1024;

async function callVisionDirect(
  tenantId: string,
  ctx: { agentId: string; userId: string; correlationId?: string | null; mediaSessionId?: string | null },
  mimeType: string,
  buffer: Buffer,
): Promise<{ text: string; model: string | null }> {
  const res = await callCapability<{ text: string; model: string }>(
    tenantId,
    { agentId: ctx.agentId, userId: ctx.userId, mediaSessionId: ctx.mediaSessionId ?? undefined, taskType: 'conversation', source: 'chat.vision', correlationId: ctx.correlationId ?? null },
    'vision.analyze',
    { image: { mimeType, dataBase64: buffer.toString('base64') }, prompt: VISION_PROMPT },
  );
  return { text: res.output.text, model: res.output.model ?? res.meta.model ?? null };
}

async function callTranscribeDirect(
  tenantId: string,
  ctx: { agentId: string; userId: string; correlationId?: string | null; mediaSessionId?: string | null },
  mimeType: string,
  buffer: Buffer,
): Promise<{ text: string; model: string | null }> {
  const res = await callCapability<{ text: string; model: string }>(
    tenantId,
    { agentId: ctx.agentId, userId: ctx.userId, mediaSessionId: ctx.mediaSessionId ?? undefined, taskType: 'conversation', source: 'chat.audio', correlationId: ctx.correlationId ?? null },
    'audio.transcribe',
    { audio: { mimeType, dataBase64: buffer.toString('base64') } },
  );
  return { text: res.output.text, model: res.output.model ?? res.meta.model ?? null };
}

/** M15：供实时会话分片处理器复用同一能力网关/已启用插件实例路径。 */
/** R11：按业务入口显式指定的实例选择处理器；指定实例不可用时抛出原因，绝不静默回退默认。 */
async function resolveMediaProcessorInstance(
  tenantId: string,
  modality: 'image' | 'audio',
  requestedInstanceId?: string | null,
): Promise<{ instanceId: string; manifest: unknown } | null> {
  const capabilityKey = modality === 'image' ? 'vision.analyze' : 'audio.transcribe';
  if (requestedInstanceId) {
    return selectRequestedProcessorInstance(tenantId, requestedInstanceId, capabilityKey);
  }
  return findEnabledInstanceByProvider(
    tenantId,
    (m) => m.kind === 'input_processor' && m.requires.capabilities.some((c) => c.key === capabilityKey),
  );
}

export async function analyzeMediaBuffer(
  tenantId: string,
  ctx: {
    agentId: string;
    userId: string;
    correlationId?: string | null;
    mediaSessionId?: string | null;
    processorInstanceId?: string | null;
  },
  modality: 'image' | 'audio',
  mediaRef: MediaRef,
  mimeType: string,
  buffer: Buffer,
): Promise<{ observationType: string; content: string; model: string | null }> {
  const instance = await resolveMediaProcessorInstance(tenantId, modality, ctx.processorInstanceId);
  if (instance) {
    const processed = await processWithInstance(tenantId, instance.instanceId, {
      mediaRef,
      modality,
      hints: {},
      actor: { userId: ctx.userId, agentId: ctx.agentId },
    });
    return {
      observationType: processed.observationType,
      content: processed.content,
      model: processed.model ?? null,
    };
  }
  if (modality === 'image') {
    const direct = await callVisionDirect(tenantId, ctx, mimeType, buffer);
    return { observationType: 'vision_description', content: direct.text, model: direct.model };
  }
  const direct = await callTranscribeDirect(tenantId, ctx, mimeType, buffer);
  return { observationType: 'transcript', content: direct.text, model: direct.model };
}

/** R05：读取/分析前先校验媒体授权仍有效；撤权后不得读取内容、调用视觉/转写模型或返回旧观察。 */
async function assertMediaConsentActive(tenantId: string, userId: string, mediaId: string): Promise<void> {
  const res = await query<{
    deleted_at: Date | null;
    consent_ref: string | null;
    consent_active: string | null;
  }>(
    `SELECT m.deleted_at, m.consent_ref,
            (SELECT c.id FROM consent_grants c
              WHERE c.id=m.consent_ref AND c.tenant_id=m.tenant_id AND c.user_id=m.user_id
                AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > now())
              LIMIT 1) AS consent_active
       FROM media_objects m
      WHERE m.id=$1 AND m.tenant_id=$2 AND m.user_id=$3
      LIMIT 1`,
    [mediaId, tenantId, userId],
  );
  const row = res.rows[0];
  if (!row || row.deleted_at) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  if (row.consent_ref && !row.consent_active) {
    throw new AppError('CONSENT_REQUIRED', '媒体授权已撤销，无法读取或分析');
  }
}

async function persistObservation(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  mediaId: string;
  modality: 'image' | 'audio';
  observationType: string;
  text: string;
  model: string | null;
  retentionClass: string;
  consentRef: string | null;
}): Promise<ProcessedObservation> {
  const id = newId();
  const label =
    input.modality === 'image'
      ? `[图片理解|模型推断|基于 media:${input.mediaId}]`
      : `[语音转写|模型推断|基于 media:${input.mediaId}]`;
  await withTransaction(async (client) => {
    // M15：提交前在事务内锁定媒体行并复检删除/同意，避免“删除先提交、迟到转写/视觉结果仍落库”。
    const mediaGate = await client.query<{
      deleted_at: Date | null;
      consent_ref: string | null;
      retention_class: string;
    }>(
      `SELECT deleted_at, consent_ref, retention_class FROM media_objects
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR SHARE`,
      [input.mediaId, input.tenantId, input.agentId, input.userId],
    );
    const mediaRow = mediaGate.rows[0];
    if (!mediaRow || mediaRow.deleted_at) {
      throw new AppError('MEDIA_NOT_FOUND', '媒体已删除，迟到结果已丢弃');
    }
    const effectiveConsentRef = mediaRow.consent_ref ?? input.consentRef;
    if (effectiveConsentRef) {
      const consentOk = await client.query(
        `SELECT id FROM consent_grants
         WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now()) FOR SHARE`,
        [effectiveConsentRef, input.tenantId, input.userId],
      );
      if (!consentOk.rows[0]) {
        throw new AppError('CONSENT_REQUIRED', '媒体同意已撤销，迟到结果已丢弃');
      }
    }
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
         provenance_type, source_ref, confidence, observed_at, privacy_scope, retention_class,
         consent_ref, raw_object_ref, provenance_source, provenance_processing, epistemic_status,
         visibility_scope, owner_user_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'inference',$9,0.6,now(),'agent_local',$10,$11,$12,
                 'system_generated','["inferred"]'::jsonb,'inferred','private',$4)`,
      [
        id,
        input.tenantId,
        input.agentId,
        input.userId,
        input.conversationId,
        input.modality,
        input.observationType,
        JSON.stringify({ text: input.text, mediaId: input.mediaId, model: input.model }),
        input.mediaId,
        input.retentionClass,
        effectiveConsentRef,
        input.mediaId,
      ],
    );
    await appendObservationCreatedEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      sessionId: input.conversationId,
      observationId: id,
      source: 'media.multimodal',
    });
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: 'multimodal',
      action: 'media.process',
      targetType: 'observation',
      targetId: id,
      outcome: 'success',
      metadata: {
        modality: input.modality,
        mediaId: input.mediaId,
        observationType: input.observationType,
        provenance: 'inferred',
      },
    });
  });
  return {
    id,
    mediaId: input.mediaId,
    modality: input.modality,
    observationType: input.observationType,
    content: input.text,
    label,
  };
}

/**
 * 多模态消息前处理：媒体归属 → 第一方插件/能力网关 → Observation（模型推断）→ 返回上下文片段。
 * 单个附件失败不阻断整条消息，但会写入失败列表与审计，绝不伪造 Observation。
 */
export async function processChatMedia(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  mediaIds: string[],
  correlationId?: string | null,
  opts?: {
    beforePersist?: (mediaId: string) => Promise<void>;
    beforeRead?: (mediaId: string) => Promise<void>;
    processorInstanceId?: string | null;
  },
): Promise<ProcessedChatMedia> {
  const result: ProcessedChatMedia = {
    attachments: [],
    observations: [],
    transcripts: [],
    failures: [],
    suggestedContent: null,
    transcriptionOf: null,
  };
  if (!mediaIds.length) return result;

  // R11：未显式指定时才按已启用实例默认解析；显式指定在具体媒体的处理分支中严格校验。
  const visionInstance = opts?.processorInstanceId
    ? null
    : await resolveMediaProcessorInstance(tenantId, 'image');
  const audioInstance = opts?.processorInstanceId
    ? null
    : await resolveMediaProcessorInstance(tenantId, 'audio');

  for (const mediaId of mediaIds) {
    let row: Record<string, unknown>;
    let buffer: Buffer;
    let mimeType: string;
    try {
      await assertMediaConsentActive(tenantId, userId, mediaId);
      if (opts?.beforeRead) await opts.beforeRead(mediaId);
      const loaded = await readOwnedMedia(tenantId, userId, mediaId, agentId);
      row = loaded.row;
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
      result.attachments.push({
        mediaId,
        mimeType,
        kind: String(row.kind),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
        retentionClass: String(row.retention_class),
        consentScope: String(row.kind) === 'image' ? 'media.image' : String(row.kind) === 'audio' ? 'media.audio' : null,
        captureSource: row.capture_source ? String(row.capture_source) : 'file',
        capturePurpose: row.capture_purpose ? String(row.capture_purpose) : 'chat',
        consentRef: row.consent_ref ? String(row.consent_ref) : null,
        url: `/api/media/${mediaId}`,
      });
    } catch (err) {
      const e = err instanceof AppError ? err : null;
      result.failures.push({
        mediaId,
        code: e?.code ?? 'MEDIA_NOT_FOUND',
        message: err instanceof Error ? err.message : '媒体不可用',
      });
      continue;
    }

    // 未绑定会话的媒体，绑定到当前会话（便于后续保留期/删除传播）。
    if (!row.conversation_id) {
      await query(
        `UPDATE media_objects SET conversation_id=$3 WHERE id=$1 AND tenant_id=$2 AND conversation_id IS NULL`,
        [mediaId, tenantId, conversationId],
      ).catch(() => undefined);
    }

    const kind = String(row.kind);
    if (kind !== 'image' && kind !== 'audio') continue;
    if (buffer.length > MAX_BASE64_INPUT) {
      result.failures.push({ mediaId, code: 'MEDIA_TOO_LARGE', message: '附件过大，无法进行多模态理解' });
      continue;
    }
    const mediaRef: MediaRef = {
      mediaId,
      mimeType,
      sizeBytes: buffer.length,
      kind: kind as 'image' | 'audio',
      sha256: String(row.sha256),
      ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
    };

    try {
      let out: { observationType: string; content: string; model: string | null };
      if (kind === 'image') {
        const chosen = opts?.processorInstanceId
          ? await resolveMediaProcessorInstance(tenantId, 'image', opts.processorInstanceId)
          : visionInstance;
        if (chosen) {
          const processed = await processWithInstance(tenantId, chosen.instanceId, {
            mediaRef,
            modality: 'image',
            hints: {},
            actor: { userId, agentId },
          });
          out = {
            observationType: processed.observationType,
            content: processed.content,
            model: processed.model ?? null,
          };
        } else {
          const direct = await callVisionDirect(tenantId, { agentId, userId, correlationId }, mimeType, buffer);
          out = { observationType: 'vision_description', content: direct.text, model: direct.model };
        }
      } else {
        const chosen = opts?.processorInstanceId
          ? await resolveMediaProcessorInstance(tenantId, 'audio', opts.processorInstanceId)
          : audioInstance;
        if (chosen) {
          const processed = await processWithInstance(tenantId, chosen.instanceId, {
            mediaRef,
            modality: 'audio',
            hints: {},
            actor: { userId, agentId },
          });
          out = {
            observationType: processed.observationType,
            content: processed.content,
            model: processed.model ?? null,
          };
        } else {
          const direct = await callTranscribeDirect(tenantId, { agentId, userId, correlationId }, mimeType, buffer);
          out = { observationType: 'transcript', content: direct.text, model: direct.model };
        }
      }
      if (opts?.beforePersist) await opts.beforePersist(mediaId);
      const obs = await persistObservation({
        tenantId,
        agentId,
        userId,
        conversationId,
        mediaId,
        modality: kind,
        observationType: out.observationType,
        text: out.content,
        model: out.model,
        retentionClass: String(row.retention_class),
        consentRef: row.consent_ref ? String(row.consent_ref) : null,
      });
      result.observations.push(obs);
      if (kind === 'audio') {
        result.transcripts.push({ mediaId, text: out.content });
        if (!result.transcriptionOf) result.transcriptionOf = mediaId;
      }
    } catch (err) {
      const e = err instanceof AppError ? err : null;
      const failure = {
        mediaId,
        code: e?.code ?? 'PROVIDER_UNAVAILABLE',
        message: err instanceof Error ? err.message.slice(0, 200) : '附件理解失败',
      };
      result.failures.push(failure);
      await withTransaction(async (client) => {
        await writeAudit(client, {
          tenantId,
          actorType: 'system',
          actorId: 'multimodal',
          action: 'media.process',
          targetType: 'media_object',
          targetId: mediaId,
          outcome: 'failure',
          reasonCode: failure.code,
          correlationId: correlationId ?? null,
          metadata: { modality: kind, mediaId },
        });
      }).catch(() => undefined);
    }
  }

  if (result.transcripts.length > 0) {
    result.suggestedContent = result.transcripts.map((t) => t.text).join('\n');
  } else if (result.attachments.some((a) => a.kind === 'image')) {
    result.suggestedContent = '请查看我发送的图片。';
  } else if (result.attachments.length > 0) {
    result.suggestedContent = '我发送了一个附件。';
  }
  return result;
}

/** 显式转写（POST /api/media/:id/transcribe 的可选重试入口）。 */
export async function transcribeOwnedMedia(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
  correlationId?: string | null,
  processorInstanceId?: string | null,
) {
  await assertMediaConsentActive(tenantId, userId, mediaId);
  const { row, buffer, mimeType } = await readOwnedMedia(tenantId, userId, mediaId, agentId);
  if (String(row.kind) !== 'audio') throw new AppError('MEDIA_UNSUPPORTED', '仅音频可转写');
  const convId = row.conversation_id ? String(row.conversation_id) : null;
  const audioInstance = await resolveMediaProcessorInstance(tenantId, 'audio', processorInstanceId);
  let out: { observationType: string; content: string; model: string | null };
  if (audioInstance) {
    const p = await processWithInstance(tenantId, audioInstance.instanceId, {
      mediaRef: { mediaId, mimeType, sizeBytes: buffer.length, kind: 'audio', sha256: String(row.sha256) },
      modality: 'audio',
      hints: {},
      actor: { userId, agentId },
    });
    out = { observationType: p.observationType, content: p.content, model: p.model ?? null };
  } else {
    const d = await callTranscribeDirect(tenantId, { agentId, userId, correlationId }, mimeType, buffer);
    out = { observationType: 'transcript', content: d.text, model: d.model };
  }
  if (convId) {
    const obs = await persistObservation({
      tenantId,
      agentId,
      userId,
      conversationId: convId,
      mediaId,
      modality: 'audio',
      observationType: out.observationType,
      text: out.content,
      model: out.model,
      retentionClass: String(row.retention_class),
      consentRef: row.consent_ref ? String(row.consent_ref) : null,
    });
    return { observation: obs, text: out.content };
  }
  return {
    observation: null,
    text: out.content,
    provenance: { provenanceSource: 'system_generated', epistemicStatus: 'inferred' },
  };
}