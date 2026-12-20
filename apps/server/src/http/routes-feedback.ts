import type { FastifyInstance } from 'fastify';
import { createMessageFeedbackSchema } from '@pilgrim/contracts';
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
      `SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
       WHERE m.id=$1 AND m.tenant_id=$2 AND c.user_id=$3 AND m.deleted_at IS NULL
         AND ($4::uuid IS NULL OR c.agent_id=$4::uuid)`,
      [id, auth.tenantId, auth.userId, auth.agentId ?? null],
    );
    if (!own.rows[0]) throw AppError.notFound('消息不存在');
    const { rows } = await query(
      `SELECT id, message_id, conversation_id, signal, note_redacted, confidence, status, applied_refs,
              created_at, applied_at, category, scope_kind, scope_key, explicit_request, target_kind,
              proposal_id, target_memory_id, client_request_id
       FROM message_feedback
       WHERE tenant_id=$1 AND message_id=$2 AND user_id=$3
         AND ($4::uuid IS NULL OR agent_id=$4::uuid)
       ORDER BY created_at DESC LIMIT 50`,
      [auth.tenantId, id, auth.userId, auth.agentId ?? null],
    );
    return { items: rows };
  });
}