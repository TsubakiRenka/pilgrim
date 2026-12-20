import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createResearchQuestionSchema, RESEARCH_STATES } from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parse } from './validate.js';
import { isUuid } from '../lib/ids.js';
import {
  cancelResearchQuestion,
  createResearchQuestion,
  deleteResearchQuestion,
  getResearchQuestion,
  listResearchQuestions,
  rerunResearchQuestion,
} from '../knowledge/research-service.js';

const listQuerySchema = z.object({
  state: z.enum(RESEARCH_STATES).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export default async function researchRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const ownerOnly = (role: string | undefined, action: string) => {
    if (role !== 'owner') throw AppError.forbidden(`仅所有者可${action}`);
  };
  const requireAgent = (agentId: string | null | undefined): string => {
    if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return agentId;
  };

  app.post('/research/questions', async (req, reply) => {
    ownerOnly(req.auth?.role, '创建研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const body = parse(createResearchQuestionSchema, req.body);
    const result = await createResearchQuestion(auth.tenantId, agentId, auth.userId, body, {
      correlationId: req.correlationId ?? undefined,
    });
    reply.status(result.duplicate ? 200 : 201);
    return result;
  });

  app.get('/research/questions', async (req) => {
    ownerOnly(req.auth?.role, '查看研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const q = parse(listQuerySchema, req.query ?? {});
    return listResearchQuestions(auth.tenantId, agentId, auth.userId, q);
  });

  app.get('/research/questions/:id', async (req) => {
    ownerOnly(req.auth?.role, '查看研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.notFound('研究问题不存在');
    return getResearchQuestion(auth.tenantId, agentId, auth.userId, id);
  });

  app.post('/research/questions/:id/run', async (req) => {
    ownerOnly(req.auth?.role, '运行研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.notFound('研究问题不存在');
    return rerunResearchQuestion(auth.tenantId, agentId, auth.userId, id, {
      correlationId: req.correlationId ?? undefined,
    });
  });

  app.post('/research/questions/:id/cancel', async (req) => {
    ownerOnly(req.auth?.role, '取消研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.notFound('研究问题不存在');
    return cancelResearchQuestion(auth.tenantId, agentId, auth.userId, id, {
      correlationId: req.correlationId ?? undefined,
    });
  });

  app.delete('/research/questions/:id', async (req) => {
    ownerOnly(req.auth?.role, '删除研究问题');
    const auth = req.auth!;
    const agentId = requireAgent(auth.agentId);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.notFound('研究问题不存在');
    return deleteResearchQuestion(auth.tenantId, agentId, auth.userId, id, {
      correlationId: req.correlationId ?? undefined,
    });
  });
}