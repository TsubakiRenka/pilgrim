import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createAgentSchema,
  updateAgentSchema,
  updatePersonaCardSchema,
  rollbackPersonaCardSchema,
  archivePersonaVersionSchema,
  deletePersonaVersionQuerySchema,
  createMemoryCardEntrySchema,
  updateMemoryCardEntrySchema,
  deleteAgentQuerySchema,
  deleteAgentBodySchema,
  memoryCardSections,
  memoryClarities,
} from '@pilgrim/contracts';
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
  archivePersonaVersion,
  deletePersonaVersion,
} from '../domain/persona-service.js';
import {
  listMemoryCard,
  createMemoryCardEntry,
  updateMemoryCardEntry,
  getMemoryCardEntry,
} from '../domain/memory-card-service.js';
import { requestDeletion } from '../privacy/deletion-service.js';
import { runMemoryDecayIfDue } from '../domain/memory-decay-service.js';
import {
  partnerCreateRateLimiter,
  memoryCardRateLimiter,
  parseRateLimit,
  type LoginRateLimiter,
  type RateLimitRule,
} from '../auth/rate-limit.js';
import { getConfig } from '../config.js';
import { logger } from '../lib/logger.js';
import { query } from '../db/pool.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') {
    throw AppError.forbidden('仅所有者可管理伙伴与人设卡');
  }
}

/** F-11：按 tenant+user+IP 的固定窗口限流；超限返回 429 RATE_LIMITED 并带 Retry-After。 */
function enforceRateLimit(
  limiter: LoginRateLimiter,
  req: FastifyRequest,
  reply: FastifyReply,
  rawRule: string,
  fallback: RateLimitRule,
): void {
  limiter.configure(parseRateLimit(rawRule, fallback));
  const a = req.auth!;
  const key = `${a.tenantId}:${a.userId}`;
  const ip = req.ip;
  const blocked = limiter.blocked(key, ip);
  if (blocked.blocked) {
    reply.header('Retry-After', String(blocked.retryAfterSec));
    throw new AppError('RATE_LIMITED', '操作过于频繁，请稍后再试', {
      retryable: true,
      details: { retryAfterSec: blocked.retryAfterSec },
    });
  }
  limiter.recordFailure(key, ip);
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

  app.post('/agents', async (req, reply) => {
    const a = req.auth!;
    requireOwner(req);
    enforceRateLimit(
      partnerCreateRateLimiter,
      req,
      reply,
      getConfig().PARTNER_CREATE_RATE_LIMIT,
      { maxFailures: 10, windowMs: 60_000 },
    );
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

  app.patch('/agents/:id/persona-card/versions/:version/archive', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const params = req.params as { version?: string };
    const version = Number(params.version);
    if (!Number.isInteger(version) || version < 1) throw AppError.validation('版本号无效');
    const body = parse(archivePersonaVersionSchema, req.body ?? {});
    return archivePersonaVersion(
      a.tenantId,
      agentIdParam(req),
      a.userId,
      version,
      body.archived,
      body.expectedVersion,
      req.correlationId,
    );
  });

  app.delete('/agents/:id/persona-card/versions/:version', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const params = req.params as { version?: string };
    const version = Number(params.version);
    if (!Number.isInteger(version) || version < 1) throw AppError.validation('版本号无效');
    const query = parse(deletePersonaVersionQuerySchema, req.query ?? {});
    return deletePersonaVersion(
      a.tenantId,
      agentIdParam(req),
      a.userId,
      version,
      query.expectedVersion,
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

  // ---- 记忆卡（F-10：个人记忆卡归属 tenant+agent+user，当前仅 owner 可访问；user_id 永远取会话用户） ----
  app.get('/agents/:id/memory-card', async (req) => {
    const a = req.auth!;
    requireOwner(req);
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

  app.post('/agents/:id/memory-card', async (req, reply) => {
    const a = req.auth!;
    requireOwner(req);
    enforceRateLimit(
      memoryCardRateLimiter,
      req,
      reply,
      getConfig().MEMORY_CARD_RATE_LIMIT,
      { maxFailures: 60, windowMs: 60_000 },
    );
    const agentId = agentIdParam(req);
    const body = parse(createMemoryCardEntrySchema, req.body ?? {});
    return createMemoryCardEntry(a.tenantId, agentId, a.userId, body, req.correlationId);
  });

  // F-08：owner-only 手动触发每日记忆衰减维护（走 F-04 安全路径：advisory lock + 行锁 + 幂等 + 事件/审计）。
  app.post('/agents/:id/memory-card/decay', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const agentId = agentIdParam(req);
    const { rows } = await query<{ id: string }>(
      `SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1`,
      [agentId, a.tenantId],
    );
    if (!rows[0]) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    const res = await runMemoryDecayIfDue(a.tenantId, agentId, a.userId, {
      trigger: 'manual',
      correlationId: req.correlationId ?? null,
    });
    logger.info('手动触发记忆衰减', {
      tenantId: a.tenantId,
      agentId,
      userId: a.userId,
      ran: res.ran,
      changed: res.changed,
      date: res.date,
      actorId: a.userId,
      correlationId: req.correlationId ?? null,
    });
    return res;
  });

  app.patch('/agents/:id/memory-card/:memoryId', async (req, reply) => {
    const a = req.auth!;
    requireOwner(req);
    enforceRateLimit(
      memoryCardRateLimiter,
      req,
      reply,
      getConfig().MEMORY_CARD_RATE_LIMIT,
      { maxFailures: 60, windowMs: 60_000 },
    );
    const agentId = agentIdParam(req);
    const { memoryId } = req.params as { memoryId: string };
    if (!isUuid(memoryId)) throw AppError.notFound('记忆卡条目不存在');
    const body = parse(updateMemoryCardEntrySchema, req.body ?? {});
    return updateMemoryCardEntry(a.tenantId, agentId, a.userId, memoryId, body, req.correlationId);
  });

  app.delete('/agents/:id/memory-card/:memoryId', async (req, reply) => {
    const a = req.auth!;
    requireOwner(req);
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