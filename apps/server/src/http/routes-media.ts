import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parseMultipartSingle } from './multipart.js';
import {
  deleteMedia,
  getOwnedMedia,
  getOwnedMediaRef,
  listMedia,
  readOwnedMedia,
  storeMedia,
} from '../media/media-service.js';
import {
  createMediaClaim,
  deleteMediaClaim,
  listMediaClaimsAndInferences,
} from '../media/media-claims-service.js';
import { getMediaImpact } from '../media/media-deletion-service.js';
import { createMediaClaimSchema } from '@pilgrim/contracts';
import { parse } from './validate.js';

const RETENTION_CLASSES = ['ephemeral', 'session', 'standard', 'user_managed'] as const;

export default async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/media', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return { items: await listMedia(auth.tenantId, auth.agentId, auth.userId, 50) };
  });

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
    const { buffer, mimeType } = await readOwnedMedia(auth.tenantId, auth.userId, id, auth.agentId);
    reply.header('Content-Type', mimeType);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', 'inline');
    return reply.send(buffer);
  });

  app.get('/media/:id/meta', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const media = await getOwnedMediaRef(auth.tenantId, auth.userId, id, auth.agentId);
    const claims = await listMediaClaimsAndInferences(auth.tenantId, auth.agentId, auth.userId, id);
    return { media, ...claims };
  });

  app.get('/media/:id/impact', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    return { mediaId: id, ...(await getMediaImpact(auth.tenantId, auth.agentId, auth.userId, id)) };
  });

  app.get('/media/:id/claims', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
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