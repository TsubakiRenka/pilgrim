import type { FastifyInstance } from 'fastify';
import { createMessageFeedbackSchema } from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { query } from '../db/pool.js';
import { isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { submitMessageFeedback } from '../domain/message-feedback-service.js';

export default async function feedbackRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.post('/messages/:id/feedback', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(createMessageFeedbackSchema, req.body ?? {});
    return submitMessageFeedback(
      auth.tenantId,
      { userId: auth.userId, agentId: auth.agentId ?? null, correlationId: req.correlationId ?? null },
      id,
      body,
    );
  });

  app.get('/messages/:id/feedback', async (req) => {
    const auth = req.auth!;
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.validation('消息 ID 非法');
    const own = await query(
      `SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id
       WHERE m.id=$1 AND m.tenant_id=$2 AND c.user_id=$3 AND m.deleted_at IS NULL`,
      [id, auth.tenantId, auth.userId],
    );
    if (!own.rows[0]) throw AppError.notFound('消息不存在');
    const { rows } = await query(
      `SELECT id, message_id, signal, note_redacted, confidence, status, applied_refs, created_at, applied_at
       FROM message_feedback WHERE tenant_id=$1 AND message_id=$2 ORDER BY created_at DESC LIMIT 50`,
      [auth.tenantId, id],
    );
    return { items: rows };
  });
}