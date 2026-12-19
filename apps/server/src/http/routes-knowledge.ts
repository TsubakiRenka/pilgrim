import type { FastifyInstance } from 'fastify';
import {
  collectSourceSchema,
  knowledgeActionSchema,
  knowledgeQuerySchema,
  sourceQuerySchema,
} from '@companion/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parse } from './validate.js';
import {
  createSourceCollection,
  getSource,
  listSources,
  requestSourceDeletion,
} from '../knowledge/source-service.js';
import {
  getKnowledgeItem,
  getKnowledgeStats,
  listKnowledge,
  performKnowledgeAction,
} from '../knowledge/knowledge-service.js';
import { isUuid } from '../lib/ids.js';

export default async function knowledgeRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const ownerOnly = (role: string | undefined, action: string) => {
    if (role !== 'owner') throw AppError.forbidden(`仅所有者可${action}`);
  };

  // ---- 外部来源（只读采集） ----
  app.post('/sources/collect', async (req, reply) => {
    ownerOnly(req.auth?.role, '采集外部来源');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const body = parse(collectSourceSchema, req.body);
    const result = await createSourceCollection(auth.tenantId, auth.agentId, auth.userId, body, req.correlationId ?? undefined);
    reply.status(202);
    return result;
  });

  app.get('/sources', async (req) => {
    ownerOnly(req.auth?.role, '查看来源');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const q = parse(sourceQuerySchema, req.query ?? {});
    return listSources(auth.tenantId, auth.agentId, auth.userId, q);
  });

  app.get('/sources/:id', async (req) => {
    ownerOnly(req.auth?.role, '查看来源');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('SOURCE_NOT_FOUND', '来源不存在或无权访问');
    return { source: await getSource(auth.tenantId, auth.agentId, auth.userId, id) };
  });

  app.delete('/sources/:id', async (req, reply) => {
    ownerOnly(req.auth?.role, '删除来源');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('SOURCE_NOT_FOUND', '来源不存在或无权访问');
    const result = await requestSourceDeletion(auth.tenantId, auth.agentId, auth.userId, id, req.correlationId ?? undefined);
    reply.status(202);
    return { deletion: result };
  });

  // ---- 知识与来源统计 ----
  app.get('/knowledge/stats', async (req) => {
    ownerOnly(req.auth?.role, '查看知识统计');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return { stats: await getKnowledgeStats(auth.tenantId, auth.agentId, auth.userId) };
  });

  app.get('/knowledge', async (req) => {
    ownerOnly(req.auth?.role, '查看知识');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const q = parse(knowledgeQuerySchema, req.query ?? {});
    return listKnowledge(auth.tenantId, auth.agentId, auth.userId, q);
  });

  app.get('/knowledge/:id', async (req) => {
    ownerOnly(req.auth?.role, '查看知识');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('KNOWLEDGE_NOT_FOUND', '知识项不存在或无权访问');
    return getKnowledgeItem(auth.tenantId, auth.agentId, auth.userId, id);
  });

  app.post('/knowledge/:id/actions', async (req) => {
    ownerOnly(req.auth?.role, '操作知识项');
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('KNOWLEDGE_NOT_FOUND', '知识项不存在或无权访问');
    const body = parse(knowledgeActionSchema, req.body);
    return performKnowledgeAction(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      id,
      body,
      req.correlationId ?? null,
      auth.role ?? null,
    );
  });
}