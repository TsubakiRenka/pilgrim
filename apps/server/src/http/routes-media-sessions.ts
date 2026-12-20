import type { FastifyInstance } from 'fastify';
import {
  createMediaSessionSchema,
  mediaSessionActionSchema,
  mediaSessionTtsRequestSchema,
  submitMediaSessionTurnSchema,
  uploadChunkQuerySchema,
} from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parse } from './validate.js';
import { parseMultipartSingle } from './multipart.js';
import {
  actionMediaSession,
  getMediaSessionDetail,
  startMediaSession,
  submitMediaSessionTurn,
  uploadMediaSessionChunk,
} from '../media/media-session-service.js';
import { synthesizeMediaSessionTurnSpeech } from '../media/media-session-tts-service.js';

export default async function mediaSessionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.post('/media/sessions', async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const body = parse(createMediaSessionSchema, req.body);
    const session = await startMediaSession(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      body,
      req.correlationId ?? null,
    );
    reply.code(201);
    return { session };
  });

  app.get('/media/sessions/:id', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    return getMediaSessionDetail(auth.tenantId, auth.agentId, auth.userId, id);
  });

  app.post('/media/sessions/:id/actions', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = parse(mediaSessionActionSchema, req.body);
    return actionMediaSession(auth.tenantId, auth.agentId, auth.userId, id, body.action, {
      turnId: body.turnId ?? null,
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/media/sessions/:id/chunks', { bodyLimit: 6 * 1024 * 1024 }, async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    if (!Buffer.isBuffer(req.body)) throw AppError.validation('请以 multipart/form-data 上传单个分片');
    const q = parse(uploadChunkQuerySchema, req.query);
    const file = parseMultipartSingle(req.body, req.headers['content-type']);
    const result = await uploadMediaSessionChunk(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      id,
      { epoch: q.epoch, seq: q.seq, kind: q.kind, buffer: file.data, filename: file.filename },
      req.correlationId ?? null,
    );
    reply.code(201);
    return result;
  });

  app.post('/media/sessions/:id/turns', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = parse(submitMediaSessionTurnSchema, req.body ?? {});
    const headerKey = req.headers['idempotency-key'];
    const requestId = body.requestId ?? (typeof headerKey === 'string' && headerKey.trim() ? headerKey.trim() : null);
    if (requestId && (requestId.length < 8 || requestId.length > 128)) {
      throw AppError.validation('requestId 长度需为 8–128');
    }
    return submitMediaSessionTurn(auth.tenantId, auth.agentId, auth.userId, id, {
      correlationId: req.correlationId ?? null,
      requestId,
      retryTurnId: body.retryTurnId ?? null,
      throughSeq: body.throughSeq ?? null,
    });
  });

  app.post('/media/sessions/:id/turns/:turnId/tts', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id, turnId } = req.params as { id: string; turnId: string };
    const body = parse(mediaSessionTtsRequestSchema, req.body ?? {});
    return synthesizeMediaSessionTurnSpeech(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      id,
      turnId,
      { epoch: body.epoch },
      { correlationId: req.correlationId ?? null },
    );
  });
}