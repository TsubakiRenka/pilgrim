import type { FastifyInstance } from 'fastify';
import {
  contactControlListQuerySchema,
  contactControlResumeSchema,
  createContactControlSchema,
} from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import { parse } from './validate.js';
import {
  createContactControl,
  listContactControls,
  resumeContactControl,
} from '../domain/contact-control-service.js';

export default async function contactControlsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const requireOwner = (req: { auth?: { role: string } }) => {
    if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可执行此操作');
  };
  const requireAgent = (req: { auth?: { agentId?: string | null } }): string => {
    const agentId = req.auth?.agentId;
    if (!agentId) throw new AppError('PARTNER_REQUIRED', '尚未初始化 Agent');
    return agentId;
  };

  app.post('/contact-controls', async (req, reply) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const body = parse(createContactControlSchema, req.body ?? {});
    const result = await createContactControl(
      auth.tenantId,
      agentId,
      auth.userId,
      body,
      req.correlationId ?? null,
    );
    reply.code(result.created ? 201 : 200);
    return {
      control: result.control,
      cancelledJobCount: result.cancelledJobCount,
      closedCandidateCount: result.closedCandidateCount,
      created: result.created,
    };
  });

  app.get('/contact-controls', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const q = parse(contactControlListQuerySchema, req.query ?? {});
    return listContactControls(auth.tenantId, agentId, auth.userId, q);
  });

  app.post('/contact-controls/:id/resume', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('CONTACT_CONTROL_NOT_FOUND', '联系控制不存在');
    const body = parse(contactControlResumeSchema, req.body ?? {});
    void body;
    return resumeContactControl(
      auth.tenantId,
      agentId,
      auth.userId,
      id,
      req.correlationId ?? null,
    );
  });
}