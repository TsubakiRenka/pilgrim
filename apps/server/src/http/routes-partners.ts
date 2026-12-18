import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  createAgentSchema,
  updateAgentSchema,
  updatePersonaCardSchema,
  rollbackPersonaCardSchema,
  createMemoryCardEntrySchema,
  updateMemoryCardEntrySchema,
  deleteAgentQuerySchema,
  deleteAgentBodySchema,
  memoryCardSections,
  memoryClarities,
} from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import {
  listAgents,
  getAgentDetail,
  createAgent,
  updateAgent,
  activateAgent,
  archiveAgent,
  restoreAgent,
  deleteAgent,
} from '../domain/agent-service.js';
import {
  getPersonaCard,
  listPersonaVersions,
  updatePersonaCard,
  rollbackPersonaCard,
} from '../domain/persona-service.js';
import {
  listMemoryCard,
  createMemoryCardEntry,
  updateMemoryCardEntry,
  getMemoryCardEntry,
} from '../domain/memory-card-service.js';
import { requestDeletion } from '../privacy/deletion-service.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') {
    throw AppError.forbidden('仅所有者可管理伙伴与人设卡');
  }
}

function agentIdParam(req: FastifyRequest): string {
  const { id } = req.params as { id: string };
  if (!isUuid(id)) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
  return id;
}

function activeAgentId(req: FastifyRequest): string {
  const id = req.auth?.agentId;
  if (!id) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return id;
}

function parseBool(v: unknown): boolean {
  return v === true || v === 'true' || v === '1';
}

export default async function partnerRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  // ---- 伙伴管理 ----
  app.get('/agents', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as { includeArchived?: string };
    return listAgents(a.tenantId, a.userId, parseBool(q.includeArchived));
  });

  app.post('/agents', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const body = parse(createAgentSchema, req.body ?? {});
    return createAgent(a.tenantId, a.userId, body, req.correlationId);
  });

  app.get('/agents/:id', async (req) => {
    const a = req.auth!;
    return getAgentDetail(a.tenantId, a.userId, agentIdParam(req));
  });

  app.patch('/agents/:id', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const body = parse(updateAgentSchema, req.body ?? {});
    return updateAgent(a.tenantId, a.userId, agentIdParam(req), body, req.correlationId);
  });

  app.post('/agents/:id/activate', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    return activateAgent(a.tenantId, a.userId, agentIdParam(req), req.correlationId);
  });

  app.post('/agents/:id/archive', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    return archiveAgent(a.tenantId, a.userId, agentIdParam(req), req.correlationId);
  });

  app.post('/agents/:id/restore', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    return restoreAgent(a.tenantId, a.userId, agentIdParam(req), req.correlationId);
  });

  app.delete('/agents/:id', async (req, reply) => {
    const a = req.auth!;
    requireOwner(req);
    const agentId = agentIdParam(req);
    const q = parse(deleteAgentQuerySchema, req.query ?? {});
    const body = parse(deleteAgentBodySchema, req.body ?? {});
    const job = await deleteAgent(
      a.tenantId,
      a.userId,
      agentId,
      { confirmName: body.confirmName, reassignTo: q.reassignTo },
      req.correlationId,
    );
    reply.status(202);
    return job;
  });

  // ---- 人设卡（版本化） ----
  app.get('/agents/:id/persona-card', async (req) => {
    const a = req.auth!;
    return getPersonaCard(a.tenantId, agentIdParam(req));
  });

  app.put('/agents/:id/persona-card', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const body = parse(updatePersonaCardSchema, req.body ?? {});
    return updatePersonaCard(a.tenantId, agentIdParam(req), a.userId, body, req.correlationId);
  });

  app.get('/agents/:id/persona-card/versions', async (req) => {
    const a = req.auth!;
    return { items: await listPersonaVersions(a.tenantId, agentIdParam(req)) };
  });

  app.post('/agents/:id/persona-card/rollback', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const body = parse(rollbackPersonaCardSchema, req.body ?? {});
    return rollbackPersonaCard(
      a.tenantId,
      agentIdParam(req),
      a.userId,
      body.toVersion,
      body.expectedVersion,
      req.correlationId,
    );
  });

  // 当前伙伴别名（等价于 /agents/:id/...）
  app.get('/persona-card', async (req) => {
    const a = req.auth!;
    return getPersonaCard(a.tenantId, activeAgentId(req));
  });
  app.put('/persona-card', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const body = parse(updatePersonaCardSchema, req.body ?? {});
    return updatePersonaCard(a.tenantId, activeAgentId(req), a.userId, body, req.correlationId);
  });

  // ---- 记忆卡 ----
  app.get('/agents/:id/memory-card', async (req) => {
    const a = req.auth!;
    const agentId = agentIdParam(req);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const section = typeof q.section === 'string' && memoryCardSections.includes(q.section as never)
      ? q.section
      : undefined;
    const clarity = typeof q.clarity === 'string' && memoryClarities.includes(q.clarity as never)
      ? q.clarity
      : undefined;
    return listMemoryCard(a.tenantId, agentId, a.userId, {
      section,
      clarity,
      q: typeof q.q === 'string' ? q.q : undefined,
      includeForgotten: parseBool(q.includeForgotten),
      includePending: parseBool(q.includePending),
    });
  });

  app.post('/agents/:id/memory-card', async (req) => {
    const a = req.auth!;
    const agentId = agentIdParam(req);
    const body = parse(createMemoryCardEntrySchema, req.body ?? {});
    return createMemoryCardEntry(a.tenantId, agentId, a.userId, body, req.correlationId);
  });

  app.patch('/agents/:id/memory-card/:memoryId', async (req) => {
    const a = req.auth!;
    const agentId = agentIdParam(req);
    const { memoryId } = req.params as { memoryId: string };
    if (!isUuid(memoryId)) throw AppError.notFound('记忆卡条目不存在');
    const body = parse(updateMemoryCardEntrySchema, req.body ?? {});
    return updateMemoryCardEntry(a.tenantId, agentId, a.userId, memoryId, body, req.correlationId);
  });

  app.delete('/agents/:id/memory-card/:memoryId', async (req, reply) => {
    const a = req.auth!;
    const agentId = agentIdParam(req);
    const { memoryId } = req.params as { memoryId: string };
    if (!isUuid(memoryId)) throw AppError.notFound('记忆卡条目不存在');
    await getMemoryCardEntry(a.tenantId, agentId, a.userId, memoryId);
    const job = await requestDeletion(
      a.tenantId,
      a.userId,
      { types: ['memory'], ids: [memoryId] },
      req.correlationId,
    );
    reply.status(202);
    return job;
  });
}