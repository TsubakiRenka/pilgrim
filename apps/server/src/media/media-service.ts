import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { logger } from '../lib/logger.js';
import { findActiveConsent } from '../privacy/consent-service.js';
import { enqueueJob } from '../jobs/queue.js';
import type { MediaRef } from '@pilgrim/contracts';
import { probeVideoFile } from './video-probe.js';

export const MEDIA_LIMITS = {
  image: 10 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  video: 64 * 1024 * 1024,
  file: 20 * 1024 * 1024,
  audioMaxDurationMs: 60_000,
  videoMaxDurationMs: 30 * 60_000,
} as const;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'video/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};

export interface SniffedMedia {
  kind: 'image' | 'audio' | 'video' | 'file';
  mimeType: string;
  ext: string;
  needsProbe?: boolean;
}

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

/**
 * Magic-byte 嗅探（绝不信任客户端声明的 Content-Type）。
 * 返回 null 表示不支持或伪装文件。
 */
export function sniffMedia(buf: Buffer, filename = ''): SniffedMedia | null {
  if (!buf.length) return null;
  // 图片
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return { kind: 'image', mimeType: 'image/jpeg', ext: 'jpg' };
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { kind: 'image', mimeType: 'image/png', ext: 'png' };
  }
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(buf, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return { kind: 'image', mimeType: 'image/gif', ext: 'gif' };
  }
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { kind: 'image', mimeType: 'image/webp', ext: 'webp' };
  }
  // 音频
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return { kind: 'audio', mimeType: 'audio/wav', ext: 'wav' };
  }
  if (startsWith(buf, [0x4f, 0x67, 0x67, 0x53])) return { kind: 'audio', mimeType: 'audio/ogg', ext: 'ogg' };
  if (startsWith(buf, [0x49, 0x44, 0x33])) return { kind: 'audio', mimeType: 'audio/mpeg', ext: 'mp3' };
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    return { kind: 'audio', mimeType: 'audio/mpeg', ext: 'mp3' };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    // ftyp 仅作候选分类；真正音频/视频轨道由 storeMedia 中受限 ffprobe 确认，不凭品牌直接信任。
    if (/^(M4A|M4B)/.test(brand)) return { kind: 'audio', mimeType: 'audio/mp4', ext: 'm4a', needsProbe: true };
    if (/^(mp4|isom|iso2|mp41|avc1|M4V)/i.test(brand)) return { kind: 'video', mimeType: 'video/mp4', ext: 'mp4', needsProbe: true };
  }
  // 文档（Phase 4 来源解析）
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return { kind: 'file', mimeType: 'application/pdf', ext: 'pdf' };
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) {
    // 仅接受内部含 word/ 的 docx；普通 zip 不接受。
    if (buf.includes(Buffer.from('word/document.xml'))) {
      return {
        kind: 'file',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: 'docx',
      };
    }
    return null;
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith('.txt') || lower.endsWith('.md')) {
    // 文本必须是合法 UTF-8 且不含 NUL / 控制字节（防伪装脚本/二进制）。
    if (buf.includes(0)) return null;
    const text = buf.toString('utf8');
    if (Buffer.from(text, 'utf8').length === buf.length && !/[\u0000-\u0008\u000e-\u001f]/.test(text)) {
      return lower.endsWith('.md')
        ? { kind: 'file', mimeType: 'text/markdown', ext: 'md' }
        : { kind: 'file', mimeType: 'text/plain', ext: 'txt' };
    }
  }
  return null;
}

/** 粗略 WAV 时长（仅用于 60s 音频上限；其它格式交给能力/后续探测）。 */
export function estimateWavDurationMs(buf: Buffer): number | null {
  if (buf.length < 44) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') return null;
  const byteRate = buf.readUInt32LE(28);
  if (!byteRate) return null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return Math.round((size / byteRate) * 1000);
    offset += 8 + size + (size % 2);
  }
  return null;
}

export function mediaRoot(): string {
  return join(getConfig().DATA_DIR, 'media');
}

export function resolveStoragePath(storagePath: string): string {
  // storage_path 仅由服务端生成（tenantId/fileName），禁止用户输入拼接。
  return join(mediaRoot(), storagePath);
}

function toMediaRef(row: Record<string, unknown>): MediaRef & {
  retentionClass: string;
  conversationId: string | null;
  createdAt: unknown;
  sourceChannel: string | null;
  consentRef: string | null;
  captureSource: string;
  capturePurpose: string;
  consentScope: string | null;
  understandingStatus: 'not_started' | 'processing' | 'understood' | 'failed' | 'skipped';
  understandingErrorCode: string | null;
  understandingErrorMessage: string | null;
  understandingModel: string | null;
  understandingUpdatedAt: string | null;
  userDescription: string | null;
  descriptionUpdatedAt: string | null;
} {
  const kind = String(row.kind) as MediaRef['kind'];
  return {
    mediaId: String(row.id),
    mimeType: String(row.mime),
    sizeBytes: Number(row.size_bytes),
    kind,
    sha256: String(row.sha256),
    ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
    captureSource: (row.capture_source ? String(row.capture_source) : 'file') as NonNullable<MediaRef['captureSource']>,
    capturePurpose: (row.capture_purpose ? String(row.capture_purpose) : 'chat') as NonNullable<MediaRef['capturePurpose']>,
    consentScope: kind === 'image' ? 'media.image' : kind === 'audio' ? 'media.audio' : null,
    retentionClass: String(row.retention_class),
    conversationId: row.conversation_id ? String(row.conversation_id) : null,
    createdAt: row.created_at,
    sourceChannel: row.source_channel ? String(row.source_channel) : null,
    consentRef: row.consent_ref ? String(row.consent_ref) : null,
    understandingStatus: (['not_started','processing','understood','failed','skipped'].includes(String(row.understanding_status))
      ? String(row.understanding_status) : 'not_started') as 'not_started' | 'processing' | 'understood' | 'failed' | 'skipped',
    understandingErrorCode: row.understanding_error_code ? String(row.understanding_error_code) : null,
    understandingErrorMessage: row.understanding_error_message ? String(row.understanding_error_message) : null,
    understandingModel: row.understanding_model ? String(row.understanding_model) : null,
    understandingUpdatedAt: row.understanding_updated_at ? new Date(String(row.understanding_updated_at)).toISOString() : null,
    userDescription: row.user_description ? String(row.user_description) : null,
    descriptionUpdatedAt: row.description_updated_at ? new Date(String(row.description_updated_at)).toISOString() : null,
  };
}

const MEDIA_COLUMNS =
  'id, tenant_id, agent_id, user_id, conversation_id, kind, mime, size_bytes, sha256, storage_path, retention_class, consent_ref, source_channel, duration_ms, metadata, capture_source, capture_purpose, created_at, deleted_at, understanding_status, understanding_error_code, understanding_error_message, understanding_model, understanding_updated_at, user_description, description_updated_at';

const CAPTURE_SOURCES = ['file', 'camera', 'screen', 'microphone'] as const;
const CAPTURE_PURPOSES = ['chat', 'research', 'record', 'other'] as const;

export function validateCaptureCombination(
  kind: 'image' | 'audio' | 'video' | 'file',
  captureSource: string,
  capturePurpose: string,
): void {
  if (!(CAPTURE_SOURCES as readonly string[]).includes(captureSource)) {
    throw new AppError('MEDIA_CAPTURE_INVALID', 'captureSource 不合法');
  }
  if (!(CAPTURE_PURPOSES as readonly string[]).includes(capturePurpose)) {
    throw new AppError('MEDIA_CAPTURE_INVALID', 'capturePurpose 不合法');
  }
  if ((captureSource === 'camera' || captureSource === 'screen') && kind !== 'image') {
    throw new AppError('MEDIA_CAPTURE_INVALID', '摄像头/屏幕采集只支持图片');
  }
  if (captureSource === 'microphone' && kind !== 'audio') {
    throw new AppError('MEDIA_CAPTURE_INVALID', '麦克风采集只支持音频');
  }
}

export interface UploadMediaInput {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId?: string | null;
  buffer: Buffer;
  filename?: string;
  retentionClass?: 'ephemeral' | 'session' | 'standard' | 'user_managed';
  consentRef?: string | null;
  sourceChannel?: string | null;
  captureSource?: 'file' | 'camera' | 'screen' | 'microphone';
  capturePurpose?: 'chat' | 'research' | 'record' | 'other';
  /** 服务端生成音频（TTS）时已知真实时长/格式。 */
  trustedKind?: 'image' | 'audio' | 'video' | 'file';
  trustedMime?: string;
  durationMs?: number | null;
  metadata?: Record<string, unknown>;
  correlationId?: string | null;
  retentionMaxBytes?: number;
}

export async function storeMedia(input: UploadMediaInput) {
  const sniffed = sniffMedia(input.buffer, input.filename ?? '');
  if (!sniffed) {
    throw new AppError('MEDIA_UNSUPPORTED', '不支持的文件类型或文件内容与扩展名不符');
  }
  if (input.trustedKind && sniffed.kind !== input.trustedKind) {
    throw new AppError('MEDIA_UNSUPPORTED', '生成媒体类型校验失败');
  }
  const captureSource = input.captureSource ?? 'file';
  const capturePurpose = input.capturePurpose ?? 'chat';
  validateCaptureCombination(sniffed.kind, captureSource, capturePurpose);
  const limit = MEDIA_LIMITS[sniffed.kind];
  const effectiveLimit = Math.min(limit, input.retentionMaxBytes ?? limit);
  if (input.buffer.length > effectiveLimit) {
    throw new AppError('MEDIA_TOO_LARGE', `文件超出大小限制（最大 ${Math.round(effectiveLimit / 1024 / 1024)}MB）`);
  }
  if (sniffed.kind === 'audio' && !sniffed.needsProbe) {
    const duration = input.durationMs ?? estimateWavDurationMs(input.buffer);
    if (duration !== null && duration !== undefined && duration > MEDIA_LIMITS.audioMaxDurationMs) {
      throw new AppError('MEDIA_TOO_LARGE', '音频时长超过 60 秒限制');
    }
  }
  if (input.conversationId) {
    const conv = await query(
      `SELECT id FROM conversations WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
      [input.conversationId, input.tenantId, input.agentId, input.userId],
    );
    if (!conv.rows[0]) throw AppError.notFound('对话不存在');
  }
  const id = randomUUID();
  // 媒体同意：图片/音频必须绑定有效 media.image / media.audio 同意；Web 上传缺同意直接拒绝，其它来源记录已存在同意。
  const consentScope = sniffed.kind === 'image' ? 'media.image' : sniffed.kind === 'audio' ? 'media.audio' : null;
  let consentRef: string | null = input.consentRef ?? null;
  if (consentRef) {
    const valid = await query(
      `SELECT id FROM consent_grants WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())`,
      [consentRef, input.tenantId, input.userId],
    );
    if (!valid.rows[0]) throw new AppError('CONSENT_REQUIRED', '媒体关联的同意记录无效或已撤销');
  } else if (consentScope) {
    const active = await findActiveConsent(input.tenantId, input.userId, consentScope);
    if (active) consentRef = String(active.id);
    else if ((input.sourceChannel ?? 'web') === 'web') {
      throw new AppError('CONSENT_REQUIRED', `上传${sniffed.kind === 'image' ? '图片' : '音频'}前需要授予「${consentScope}」同意`);
    }
  }
  const sha256 = createHash('sha256').update(input.buffer).digest('hex');
  const storagePath = `${input.tenantId}/${id}.${sniffed.ext}`;
  const fullPath = resolveStoragePath(storagePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, input.buffer, { mode: 0o600 });

  let durationMs: number | null =
    input.durationMs ?? (sniffed.kind === 'audio' && !sniffed.needsProbe ? estimateWavDurationMs(input.buffer) : null);
  const retentionClass = input.retentionClass ?? 'session';
  try {
    if (sniffed.needsProbe) {
      // MP4/M4A 不能仅凭 ftyp 品牌判定：使用受限 ffprobe 确认容器、轨道与时长。
      let probe;
      try {
        probe = await probeVideoFile(fullPath);
      } catch {
        await unlink(fullPath).catch(() => undefined);
        throw new AppError('MEDIA_UNSUPPORTED', '媒体容器或轨道校验失败（需要有效 MP4/M4A）');
      }
      const mp4Family = /mp4|mov|m4a|3gp/i.test(probe.container);
      if (!mp4Family) {
        await unlink(fullPath).catch(() => undefined);
        throw new AppError('MEDIA_UNSUPPORTED', '不支持的媒体容器');
      }
      if (sniffed.kind === 'video') {
        if (!probe.hasVideo) {
          await unlink(fullPath).catch(() => undefined);
          throw new AppError('MEDIA_UNSUPPORTED', '文件不包含视频轨道');
        }
        if (probe.durationMs > MEDIA_LIMITS.videoMaxDurationMs) {
          await unlink(fullPath).catch(() => undefined);
          throw new AppError('MEDIA_TOO_LARGE', '视频时长超过限制');
        }
      } else if (sniffed.kind === 'audio') {
        if (!probe.hasAudio || probe.hasVideo) {
          await unlink(fullPath).catch(() => undefined);
          throw new AppError('MEDIA_UNSUPPORTED', 'M4A 文件轨道与音频类型不符');
        }
        if (probe.durationMs > MEDIA_LIMITS.audioMaxDurationMs) {
          await unlink(fullPath).catch(() => undefined);
          throw new AppError('MEDIA_TOO_LARGE', '音频时长超过 60 秒限制');
        }
      }
      durationMs = probe.durationMs;
      input.metadata = { ...(input.metadata ?? {}), probe: { container: probe.container, hasVideo: probe.hasVideo, hasAudio: probe.hasAudio, videoCodec: probe.videoCodec, audioCodec: probe.audioCodec, width: probe.width, height: probe.height } };
    }
    const row = await withTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO media_objects(
           id, tenant_id, agent_id, user_id, conversation_id, kind, mime, size_bytes, sha256,
           storage_path, retention_class, consent_ref, source_channel, duration_ms, metadata,
           capture_source, capture_purpose
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING ${MEDIA_COLUMNS}`,
        [
          id,
          input.tenantId,
          input.agentId,
          input.userId,
          input.conversationId ?? null,
          sniffed.kind,
          sniffed.mimeType,
          input.buffer.length,
          sha256,
          storagePath,
          retentionClass,
          consentRef,
          input.sourceChannel ?? 'web',
          durationMs,
          JSON.stringify(input.metadata ?? {}),
          captureSource,
          capturePurpose,
        ],
      );
      await writeAudit(client, {
        tenantId: input.tenantId,
        actorType: 'user',
        actorId: input.userId,
        action: 'media.upload',
        targetType: 'media_object',
        targetId: id,
        outcome: 'success',
        correlationId: input.correlationId ?? null,
        metadata: {
          kind: sniffed.kind,
          mime: sniffed.mimeType,
          sizeBytes: input.buffer.length,
          retentionClass,
          captureSource,
          capturePurpose,
          consentScope,
        },
      });
      return inserted.rows[0]!;
    });
    return toMediaRef(row);
  } catch (err) {
    await unlink(fullPath).catch(() => undefined);
    throw err;
  }
}

export async function getOwnedMedia(tenantId: string, userId: string, mediaId: string, agentId?: string | null) {
  const params: unknown[] = [tenantId, mediaId, userId];
  let sql = `SELECT ${MEDIA_COLUMNS} FROM media_objects WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND deleted_at IS NULL`;
  if (agentId) {
    params.push(agentId);
    sql += ` AND agent_id=$${params.length}`;
  }
  const { rows } = await query(sql, params);
  if (!rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  return rows[0] as Record<string, unknown>;
}

export async function getOwnedMediaRef(
  tenantId: string,
  userId: string,
  mediaId: string,
  agentId?: string | null,
) {
  const row = await getOwnedMedia(tenantId, userId, mediaId, agentId);
  return toMediaRef(row);
}

export async function readOwnedMedia(tenantId: string, userId: string, mediaId: string, agentId?: string | null) {
  const row = await getOwnedMedia(tenantId, userId, mediaId, agentId);
  let buffer: Buffer;
  try {
    buffer = await readFile(resolveStoragePath(String(row.storage_path)));
  } catch {
    throw new AppError('MEDIA_NOT_FOUND', '媒体文件已不可用');
  }
  return { row, buffer, mimeType: String(row.mime), kind: String(row.kind) };
}

export async function listMedia(tenantId: string, agentId: string, userId: string, limit = 50) {
  const { rows } = await query(
    `SELECT ${MEDIA_COLUMNS} FROM media_objects
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC LIMIT $4`,
    [tenantId, agentId, userId, Math.min(200, Math.max(1, limit))],
  );
  return rows.map((r) => toMediaRef(r as Record<string, unknown>));
}

/** M15.5.2：显式更新媒体理解状态，供列表/详情和 UI 展示真实失败原因（绝不伪造成功）。 */
export async function markMediaUnderstanding(
  tenantId: string,
  mediaId: string,
  input: {
    status: 'not_started' | 'processing' | 'understood' | 'failed' | 'skipped';
    errorCode?: string | null;
    errorMessage?: string | null;
    model?: string | null;
  },
) {
  await query(
    `UPDATE media_objects SET understanding_status=$3, understanding_error_code=$4,
       understanding_error_message=$5, understanding_model=COALESCE($6, understanding_model),
       understanding_updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [tenantId, mediaId, input.status, input.errorCode ?? null, input.errorMessage ? input.errorMessage.slice(0, 300) : null, input.model ?? null],
  ).catch(() => undefined);
}

/** 用户对媒体的说明/标注；与模型推断保持独立字段，不覆盖观察内容。 */
export async function updateMediaUserDescription(
  tenantId: string,
  agentId: string,
  userId: string,
  mediaId: string,
  description: string | null,
) {
  const clean = description === null ? null : description.trim().slice(0, 2000);
  const res = await query(
    `UPDATE media_objects SET user_description=$5, description_updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL
     RETURNING ${MEDIA_COLUMNS}`,
    [mediaId, tenantId, agentId, userId, clean],
  );
  if (!res.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  return toMediaRef(res.rows[0] as Record<string, unknown>);
}

/** 媒体列表（M15.5.2 兼容分页/筛选）；沿用原 toMediaRef 字段并增加理解状态和用户说明。 */
export async function listMediaDetailed(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { limit?: number; kind?: string | null; status?: string | null } = {},
) {
  const limit = Math.max(1, Math.min(100, Number(opts.limit ?? 50)));
  const params: unknown[] = [tenantId, agentId, userId];
  const where = [`tenant_id=$1`, `agent_id=$2`, `user_id=$3`, `deleted_at IS NULL`];
  if (opts.kind && ['image','audio','video','file'].includes(opts.kind)) { params.push(opts.kind); where.push(`kind=$${params.length}`); }
  if (opts.status && ['not_started','processing','understood','failed','skipped'].includes(opts.status)) {
    params.push(opts.status); where.push(`understanding_status=$${params.length}`);
  }
  params.push(limit);
  const { rows } = await query(
    `SELECT ${MEDIA_COLUMNS} FROM media_objects WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  const items = rows.map((r) => toMediaRef(r as Record<string, unknown>));
  const totals = { image: 0, audio: 0, video: 0, file: 0, understood: 0, failed: 0, processing: 0 };
  for (const it of items) {
    totals[it.kind as keyof typeof totals] += 1;
    if (it.understandingStatus === 'understood') totals.understood += 1;
    if (it.understandingStatus === 'failed') totals.failed += 1;
    if (it.understandingStatus === 'processing') totals.processing += 1;
  }
  return { items, totals, nextCursor: null };
}

export async function deleteMedia(
  tenantId: string,
  userId: string,
  mediaId: string,
  correlationId?: string | null,
  agentId?: string | null,
) {
  // M15：删除不再只写墓碑，而是同一事务内停止读取并传播清理观察/世界/记忆/知识/上下文依赖。
  const { deleteMediaWithDependencies } = await import('./media-deletion-service.js');
  let resolvedAgentId = agentId ?? null;
  if (!resolvedAgentId) {
    const own = await getOwnedMedia(tenantId, userId, mediaId, null);
    resolvedAgentId = String(own.agent_id);
  }
  return deleteMediaWithDependencies(tenantId, resolvedAgentId, userId, mediaId, correlationId);
}

export interface MediaPurgeResult {
  found: boolean;
  purged: boolean;
  fileDeleted: boolean;
  alreadyGone: boolean;
  error?: string;
}

/**
 * 物理清理已墓碑的对象；幂等。
 * 成功时在 metadata 写入 purgeStatus='purged' + purgedAt；失败时写 purgeStatus='failed' + purgeError
 * 并输出 error 日志，返回结构化结果供 Job/Retention/对账观测（不再吞异常）。
 */
export async function purgeMediaObject(tenantId: string, mediaId: string): Promise<MediaPurgeResult> {
  const { rows } = await query(
    `SELECT id, storage_path, deleted_at, metadata FROM media_objects WHERE tenant_id=$1 AND id=$2`,
    [tenantId, mediaId],
  );
  const row = rows[0] as
    | { id: string; storage_path: string; deleted_at: Date | null; metadata: Record<string, unknown> | null }
    | undefined;
  if (!row) {
    return { found: false, purged: false, fileDeleted: false, alreadyGone: false };
  }
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const alreadyMarked = meta.purgeStatus === 'purged';
  if (!row.deleted_at) {
    await query(`UPDATE media_objects SET deleted_at=now() WHERE id=$1 AND tenant_id=$2`, [mediaId, tenantId]);
  }
  let fileDeleted = false;
  let missingFile = false;
  try {
    await unlink(resolveStoragePath(String(row.storage_path)));
    fileDeleted = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      missingFile = true;
    } else {
      const message = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      await query(
        `UPDATE media_objects
         SET deleted_at=COALESCE(deleted_at, now()),
             metadata=(COALESCE(metadata,'{}'::jsonb) - 'purgeError' - 'purgeFailedAt')
               || jsonb_build_object('purgeStatus','failed','purgeError',$3::text,'purgeFailedAt',now()::text)
         WHERE id=$1 AND tenant_id=$2`,
        [mediaId, tenantId, message],
      ).catch(() => undefined);
      logger.error('媒体物理清理失败', { tenantId, mediaId, code: code ?? null, error: message });
      return { found: true, purged: false, fileDeleted: false, alreadyGone: false, error: message };
    }
  }
  await query(
    `UPDATE media_objects
     SET deleted_at=COALESCE(deleted_at, now()),
         metadata=(COALESCE(metadata,'{}'::jsonb) - 'purgeError' - 'purgeFailedAt')
           || jsonb_build_object('purgeStatus','purged','purgedAt',now()::text)
     WHERE id=$1 AND tenant_id=$2`,
    [mediaId, tenantId],
  );
  return {
    found: true,
    purged: true,
    fileDeleted,
    alreadyGone: missingFile || (alreadyMarked && !fileDeleted),
  };
}

/** 清理过期的 ephemeral（1h）与 session（7d）媒体及未标记清理完成的墓碑，返回成功/失败统计。 */
export async function cleanupExpiredMedia(limit = 200): Promise<{
  cleaned: number;
  failed: number;
  errors: { mediaId: string; error: string }[];
}> {
  const { rows } = await query(
    `SELECT tenant_id, id, user_id FROM media_objects
     WHERE (deleted_at IS NOT NULL AND COALESCE(metadata->>'purgeStatus','') <> 'purged') OR (
       deleted_at IS NULL AND (
         (retention_class='ephemeral' AND created_at < now() - interval '1 hour')
         OR (retention_class='session' AND created_at < now() - interval '7 days')
       )
     )
     ORDER BY created_at ASC LIMIT $1`,
    [limit],
  );
  let cleaned = 0;
  let failed = 0;
  const errors: { mediaId: string; error: string }[] = [];
  const { propagateExpiredMediaInTx } = await import('./media-deletion-service.js');
  for (const row of rows) {
    const mediaId = String(row.id);
    try {
      // M15：过期清理与用户删除走同一依赖失效路径，避免文件删了但派生观察/记忆仍在。
      await withTransaction((client) =>
        propagateExpiredMediaInTx(client, String(row.tenant_id), mediaId, row.user_id ? String(row.user_id) : null),
      );
      const result = await purgeMediaObject(String(row.tenant_id), mediaId);
      if (result.found && result.purged) cleaned++;
      else if (result.found) {
        failed++;
        errors.push({ mediaId, error: result.error ?? 'PURGE_FAILED' });
      }
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
      errors.push({ mediaId, error: message });
      logger.error('媒体清理任务异常', { tenantId: String(row.tenant_id), mediaId, error: message });
    }
  }
  return { cleaned, failed, errors };
}