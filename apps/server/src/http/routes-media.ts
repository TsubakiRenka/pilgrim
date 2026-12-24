import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { parseMultipartSingle } from './multipart.js';
import {
  MEDIA_LIMITS,
  deleteMedia,
  getOwnedMedia,
  getOwnedMediaRef,
  listMediaDetailed,
  mediaRoot,
  readOwnedMedia,
  storeMedia,
  updateMediaUserDescription,
} from '../media/media-service.js';
import { assertMediaReadable } from '../media/multimodal-service.js';
import {
  createMediaClaim,
  deleteMediaClaim,
  listMediaClaimsAndInferences,
} from '../media/media-claims-service.js';
import { deleteMediaWithDependencies, getMediaImpact } from '../media/media-deletion-service.js';
import { createMediaClaimSchema } from '@pilgrim/contracts';
import { parse } from './validate.js';

const RETENTION_CLASSES = ['ephemeral', 'session', 'standard', 'user_managed'] as const;

export default async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/media', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const q = (req.query ?? {}) as { limit?: string; kind?: string; status?: string };
    return listMediaDetailed(auth.tenantId, auth.agentId, auth.userId, {
      limit: q.limit ? Number(q.limit) : 50,
      kind: q.kind ?? null,
      status: q.status ?? null,
    });
  });

  // M15.5.2 UI 接入契约：上传限制与字段协议（实际限制仍由服务端执行，不信任客户端声明）。
  app.get('/media/upload-capabilities', async () => ({
    fieldName: 'file',
    contentType: 'multipart/form-data',
    httpBodyLimitBytes: 30 * 1024 * 1024,
    kinds: {
      image: { maxBytes: MEDIA_LIMITS.image, mimes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] },
      audio: { maxBytes: MEDIA_LIMITS.audio, maxDurationMs: MEDIA_LIMITS.audioMaxDurationMs, mimes: ['audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg'] },
      video: { maxBytes: MEDIA_LIMITS.video, maxDurationMs: MEDIA_LIMITS.videoMaxDurationMs, mimes: ['video/mp4'] },
      file: { maxBytes: MEDIA_LIMITS.file, mimes: ['application/pdf', 'text/plain', 'text/markdown', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'] },
    },
    captureSources: ['file', 'camera', 'screen', 'microphone'],
    capturePurposes: ['chat', 'research', 'record', 'other'],
    retentionClasses: ['ephemeral', 'session', 'standard', 'user_managed'],
    queryParams: ['retentionClass', 'conversationId', 'captureSource', 'capturePurpose', 'sourceChannel'],
    pasteAndDrop: '前端拖拽/粘贴后以 multipart 字段 file 上传；服务端按魔数嗅探真实类型，不接受仅扩展名信任。',
    acceptedResponse: { status: 201, shape: { media: 'MediaRef & { understandingStatus, userDescription, ... }' } },
    errorCodes: ['MEDIA_UNSUPPORTED', 'MEDIA_TOO_LARGE', 'MEDIA_CAPTURE_INVALID', 'CONSENT_REQUIRED', 'VALIDATION_ERROR'],
  }));

  app.post('/media', { bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    if (!Buffer.isBuffer(req.body)) throw AppError.validation('请以 multipart/form-data 上传单个文件');
    const file = parseMultipartSingle(req.body, req.headers['content-type']);
    const q = (req.query ?? {}) as {
      retentionClass?: string;
      conversationId?: string;
      captureSource?: string;
      capturePurpose?: string;
      sourceChannel?: string;
    };
    const retentionClass = q.retentionClass ?? 'session';
    if (!(RETENTION_CLASSES as readonly string[]).includes(retentionClass)) {
      throw AppError.validation('retentionClass 不合法');
    }
    const stored = await storeMedia({
      tenantId: auth.tenantId,
      agentId: auth.agentId,
      userId: auth.userId,
      conversationId: q.conversationId ?? null,
      buffer: file.data,
      filename: file.filename,
      retentionClass: retentionClass as (typeof RETENTION_CLASSES)[number],
      sourceChannel: q.sourceChannel ?? 'web',
      captureSource: (q.captureSource ?? 'file') as 'file' | 'camera' | 'screen' | 'microphone',
      capturePurpose: (q.capturePurpose ?? 'chat') as 'chat' | 'research' | 'record' | 'other',
      correlationId: req.correlationId ?? null,
    });
    reply.status(201);
    return { media: stored };
  });

  app.get('/media/:id', async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    // 撤权/删除后原图不可读；避免旧缓存或直链继续暴露内容。
    await assertMediaReadable(auth.tenantId, auth.userId, id);
    const { buffer, mimeType } = await readOwnedMedia(auth.tenantId, auth.userId, id, auth.agentId);
    reply.header('Content-Type', mimeType);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', 'inline');
    return reply.send(buffer);
  });

  app.get('/media/:id/thumbnail', async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    await assertMediaReadable(auth.tenantId, auth.userId, id);
    const { row, buffer, mimeType } = await readOwnedMedia(auth.tenantId, auth.userId, id, auth.agentId);
    if (String(row.kind) !== 'image') throw new AppError('MEDIA_UNSUPPORTED', '仅图片提供缩略图');
    const thumbPath = join(mediaRoot(), '.thumbnails', auth.tenantId, `${id}.jpg`);
    let thumb: Buffer | null = null;
    try { thumb = await import('node:fs/promises').then((fs) => fs.readFile(thumbPath)); } catch { /* generate */ }
    if (!thumb) {
      await mkdir(dirname(thumbPath), { recursive: true });
      const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
      const inputPath = join(mediaRoot(), '.thumbnails', auth.tenantId, `${id}.src${ext}`);
      const { writeFile } = await import('node:fs/promises');
      await writeFile(inputPath, buffer);
      try {
        await promisify(execFile)(
          process.env.FFMPEG_PATH || 'ffmpeg',
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-vf', 'scale=320:-1:force_original_aspect_ratio=decrease', '-frames:v', '1', '-q:v', '4', thumbPath],
          { timeout: 15_000, maxBuffer: 1024 * 1024 },
        );
        await import('node:fs/promises').then((fs) => fs.unlink(inputPath).catch(() => undefined));
        thumb = await import('node:fs/promises').then((fs) => fs.readFile(thumbPath));
      } catch {
        await import('node:fs/promises').then((fs) => fs.unlink(inputPath).catch(() => undefined));
        throw new AppError('THUMBNAIL_UNAVAILABLE', '缩略图生成失败，请读取原图');
      }
    }
    reply.header('Content-Type', 'image/jpeg');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', 'inline');
    return reply.send(thumb);
  });

  app.get('/media/:id/meta', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    await assertMediaReadable(auth.tenantId, auth.userId, id);
    const media = await getOwnedMediaRef(auth.tenantId, auth.userId, id, auth.agentId);
    const claims = await listMediaClaimsAndInferences(auth.tenantId, auth.agentId, auth.userId, id);
    const [msgs, obs, mems] = await Promise.all([
      query<{ id: string; conversation_id: string }>(
        `SELECT id, conversation_id FROM messages WHERE tenant_id=$1 AND deleted_at IS NULL AND meta::text LIKE $2 ORDER BY created_at DESC LIMIT 20`,
        [auth.tenantId, `%${id}%`],
      ).catch(() => ({ rows: [] as Array<{ id: string; conversation_id: string }> })),
      query<{ id: string }>(
        `SELECT id FROM observations WHERE tenant_id=$1 AND user_id=$2 AND raw_object_ref=$3 AND deleted_at IS NULL LIMIT 50`,
        [auth.tenantId, auth.userId, id],
      ).catch(() => ({ rows: [] as Array<{ id: string }> })),
      query<{ id: string }>(
        `SELECT id FROM memory_records WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
           AND (evidence_refs::text LIKE $3 OR source_refs::text LIKE $3) LIMIT 50`,
        [auth.tenantId, auth.userId, `%${id}%`],
      ).catch(() => ({ rows: [] as Array<{ id: string }> })),
    ]);
    return {
      media,
      ...claims,
      understanding: {
        status: media.understandingStatus,
        errorCode: media.understandingErrorCode,
        errorMessage: media.understandingErrorMessage,
        model: media.understandingModel,
        updatedAt: media.understandingUpdatedAt,
        note: '模型推断不是用户陈述或已确认事实；用户说明单独保存在 userDescription。',
      },
      userDescription: media.userDescription,
      linked: {
        conversationIds: Array.from(new Set([...(media.conversationId ? [media.conversationId] : []), ...msgs.rows.map((m) => String(m.conversation_id))])),
        messageIds: msgs.rows.map((m) => String(m.id)),
        observationIds: obs.rows.map((o) => String(o.id)),
        memoryIds: mems.rows.map((m) => String(m.id)),
      },
    };
  });

  app.patch('/media/:id/description', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { description?: unknown };
    if (!(typeof body.description === 'string' || body.description === null)) {
      throw AppError.validation('description 需为字符串或 null');
    }
    await assertMediaReadable(auth.tenantId, auth.userId, id);
    const media = await updateMediaUserDescription(auth.tenantId, auth.agentId, auth.userId, id, body.description as string | null);
    return { media };
  });

  app.get('/media/:id/impact', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const impact = await getMediaImpact(auth.tenantId, auth.agentId, auth.userId, id);
    const fingerprint = createHash('sha256').update(JSON.stringify({
      mediaId: id,
      observations: impact.observations,
      mediaClaims: impact.mediaClaims,
      externalSources: impact.externalSources,
      memoriesRetracted: impact.memoriesRetracted,
      knowledgeEvidence: impact.knowledgeEvidence,
      knowledgeRecomputed: impact.knowledgeRecomputed,
      contextPackages: impact.contextPackages,
      worldEntries: impact.worldEntries,
    })).digest('hex');
    return { mediaId: id, confirmationFingerprint: fingerprint, confirmRequired: true, ...impact };
  });

  // 确认删除接口：必须携带与当前影响一致的 confirmationFingerprint，防止误删/并发变化后误删。
  app.post('/media/:id/delete', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { confirm?: unknown; confirmationFingerprint?: unknown };
    if (body.confirm !== true) throw AppError.validation('删除媒体需显式 confirm=true');
    if (typeof body.confirmationFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.confirmationFingerprint)) {
      throw AppError.validation('缺少有效的 confirmationFingerprint，请先调用影响预览');
    }
    const impact = await getMediaImpact(auth.tenantId, auth.agentId, auth.userId, id);
    const expected = createHash('sha256').update(JSON.stringify({
      mediaId: id,
      observations: impact.observations,
      mediaClaims: impact.mediaClaims,
      externalSources: impact.externalSources,
      memoriesRetracted: impact.memoriesRetracted,
      knowledgeEvidence: impact.knowledgeEvidence,
      knowledgeRecomputed: impact.knowledgeRecomputed,
      contextPackages: impact.contextPackages,
      worldEntries: impact.worldEntries,
    })).digest('hex');
    if (body.confirmationFingerprint !== expected) {
      throw new AppError('VERSION_CONFLICT', '删除影响已变化，请重新查看预览后再确认');
    }
    return deleteMediaWithDependencies(auth.tenantId, auth.agentId, auth.userId, id, req.correlationId ?? null);
  });

  app.get('/media/:id/claims', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    await assertMediaReadable(auth.tenantId, auth.userId, id);
    return listMediaClaimsAndInferences(auth.tenantId, auth.agentId, auth.userId, id);
  });

  app.post('/media/:id/claims', async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = parse(createMediaClaimSchema, req.body);
    const claim = await createMediaClaim(auth.tenantId, auth.agentId, auth.userId, id, {
      text: body.text,
      observationId: body.observationId ?? null,
      kind: body.kind ?? 'statement',
      correlationId: req.correlationId ?? null,
    });
    reply.status(201);
    return { claim };
  });

  app.delete('/media/:id/claims/:claimId', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id, claimId } = req.params as { id: string; claimId: string };
    return deleteMediaClaim(auth.tenantId, auth.agentId, auth.userId, id, claimId);
  });

  app.delete('/media/:id', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    await getOwnedMedia(auth.tenantId, auth.userId, id, auth.agentId);
    return deleteMedia(auth.tenantId, auth.userId, id, req.correlationId ?? null, auth.agentId);
  });
}