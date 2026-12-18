import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parseMultipartSingle } from './multipart.js';
import {
  deleteMedia,
  getOwnedMedia,
  listMedia,
  readOwnedMedia,
  storeMedia,
} from '../media/media-service.js';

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
    const q = (req.query ?? {}) as { retentionClass?: string; conversationId?: string };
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
      sourceChannel: 'web',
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

  app.delete('/media/:id', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    await getOwnedMedia(auth.tenantId, auth.userId, id, auth.agentId);
    return deleteMedia(auth.tenantId, auth.userId, id, req.correlationId ?? null);
  });
}