import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createMemorySchema,
  createGoalSchema,
  goalTransitionSchema,
  updateGoalScheduleSchema,
  interestTransitionSchema,
  relationshipTransitionSchema,
  createReflectionSchema,
  generateReflectionSchema,
  deletionScopeSchema,
} from '@pilgrim/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import {
  getCurrentIdentity,
  listIdentityVersions,
} from '../domain/identity-service.js';
import {
  listMemories,
  getMemory,
  requestMemoryEmbedding,
  createUserMemory,
  transitionMemory,
  mergeMemories,
} from '../domain/memory-service.js';
import { auditMemoryQualityHistory } from '../domain/memory-quality-service.js';
import { updateMemoryCardEntry } from '../domain/memory-card-service.js';
import {
  listGoals,
  createUserGoal,
  updateUserGoalSchedule,
  retryUserGoalPlan,
  transitionGoal,
  listInterests,
  createInterest,
  transitionInterest,
  getOrCreateRelationship,
  transitionRelationship,
} from '../domain/goal-relationship-service.js';
import {
  listProposals,
  createProposal,
  approveProposal,
  rejectProposal,
} from '../domain/proposal-service.js';
import { attachGoalBudgetSummaries } from '../domain/budget-service.js';
import { requestReflection } from '../domain/reflection-service.js';
import {
  requestDeletion,
  listDeletions,
  getDeletion,
} from '../privacy/deletion-service.js';
import { AppError } from '../lib/errors.js';

const createInterestSchema = z.object({
  topicKey: z.string().trim().min(1).max(80),
  displayName: z.string().trim().min(1).max(120),
  evidenceRefs: z.array(z.string()).optional(),
});

export default async function cognitionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const agentOf = (req: { auth?: { agentId: string | null } }) => {
    if (!req.auth?.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return req.auth.agentId;
  };

  // ---- Identity ----
  app.get('/identity', async (req) => {
    const a = req.auth!;
    return getCurrentIdentity(a.tenantId, agentOf(req));
  });
  app.get('/identity/versions', async (req) => {
    const a = req.auth!;
    return { items: await listIdentityVersions(a.tenantId, agentOf(req)) };
  });

  // ---- Memories（全部按 user_id 隔离并排除 tombstoned，FIX-05/12/25）----
  app.get('/memories', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as {
      query?: string;
      type?: string;
      status?: string;
      limit?: string;
      cursor?: string;
      from?: string;
      to?: string;
      tz?: string;
      view?: string;
    };
    const view = ['confirmed', 'candidate', 'historical', 'all'].includes(String(q.view ?? '')) ? (q.view as 'confirmed' | 'candidate' | 'historical' | 'all') : undefined;
    return listMemories(a.tenantId, agentOf(req), a.userId, {
      query: q.query,
      type: q.type,
      status: q.status,
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
      dateFrom: q.from,
      dateTo: q.to,
      timeZone: q.tz,
      view,
    });
  });

  // FIX-050~055：只读历史记忆质量审计（dry-run；不修改、不删除任何历史数据）。
  app.get('/memories/quality/audit', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as { limit?: string };
    const limit = q.limit ? Number(q.limit) : undefined;
    return auditMemoryQualityHistory(a.tenantId, agentOf(req), a.userId, {
      limit: Number.isFinite(limit) && limit! > 0 ? limit : undefined,
    });
  });

  // FIX-051：显式合并（owner confirm=true；仅允许同可见域；保留来源/版本/删除级联）。
  app.post('/memories/:id/merge', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(z.object({
      sourceMemoryIds: z.array(z.string().uuid()).min(1).max(20),
      confirm: z.literal(true),
    }), req.body);
    return mergeMemories(a.tenantId, agentOf(req), a.userId, id, body.sourceMemoryIds, {
      confirm: body.confirm,
      correlationId: req.correlationId,
    });
  });

  app.post('/memories', async (req) => {
    const a = req.auth!;
    const body = parse(createMemorySchema, req.body);
    return createUserMemory(a.tenantId, agentOf(req), a.userId, body, req.correlationId);
  });

  app.get('/memories/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return getMemory(a.tenantId, agentOf(req), a.userId, id);
  });

  app.post('/memories/:id/embed', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return requestMemoryEmbedding(a.tenantId, agentOf(req), a.userId, id, req.correlationId);
  });

  // E-20：直接纠正记忆内容（带 expectedVersion 乐观锁，保留 superseded 旧记录与主体归属标签）
  app.patch('/memories/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(
      z.object({
        content: z.string().trim().min(1).max(4000),
        expectedVersion: z.number().int().min(1),
      }),
      req.body ?? {},
    );
    return updateMemoryCardEntry(
      a.tenantId,
      agentOf(req),
      a.userId,
      id,
      { content: body.content, expectedVersion: body.expectedVersion },
      req.correlationId,
    );
  });

  app.post('/memories/:id/:action', async (req) => {
    const a = req.auth!;
    const { id, action } = req.params as { id: string; action: string };
    const body = (req.body ?? {}) as { version?: number };
    if (typeof body.version !== 'number') throw AppError.validation('缺少 version');
    if (!['validate', 'activate', 'retract', 'supersede'].includes(action)) {
      throw AppError.validation('不支持的记忆操作');
    }
    return transitionMemory(
      a.tenantId,
      agentOf(req),
      a.userId,
      id,
      action as 'validate' | 'activate' | 'retract' | 'supersede',
      body.version,
      req.correlationId,
    );
  });

  // ---- Goals ----
  app.get('/goals', async (req) => {
    const a = req.auth!;
    return { items: await attachGoalBudgetSummaries(a.tenantId, await listGoals(a.tenantId, agentOf(req), a.userId)) };
  });
  app.post('/goals', async (req) => {
    const a = req.auth!;
    const body = parse(createGoalSchema, req.body);
    return createUserGoal(a.tenantId, agentOf(req), a.userId, body, req.correlationId);
  });
  app.post('/goals/:id/schedule', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(updateGoalScheduleSchema, req.body);
    return updateUserGoalSchedule(a.tenantId, agentOf(req), a.userId, id, body, req.correlationId);
  });
  app.post('/goals/:id/retry', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return retryUserGoalPlan(a.tenantId, agentOf(req), a.userId, id, req.correlationId);
  });
  app.post('/goals/:id/transitions', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(goalTransitionSchema, req.body);
    return transitionGoal(
      a.tenantId,
      agentOf(req),
      a.userId,
      id,
      body.toState,
      body.expectedVersion,
      req.correlationId,
    );
  });

  // ---- Interests ----
  app.get('/interests', async (req) => {
    const a = req.auth!;
    return { items: await listInterests(a.tenantId, agentOf(req), a.userId) };
  });
  app.post('/interests', async (req) => {
    const a = req.auth!;
    const body = parse(createInterestSchema, req.body);
    return createInterest(a.tenantId, agentOf(req), a.userId, { ...body, ownerType: 'user' }, req.correlationId);
  });
  app.post('/interests/:id/transitions', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(interestTransitionSchema, req.body);
    return transitionInterest(
      a.tenantId,
      agentOf(req),
      a.userId,
      id,
      body.toState,
      body.expectedVersion,
      req.correlationId,
    );
  });

  // ---- Relationship ----
  app.get('/relationship', async (req) => {
    const a = req.auth!;
    return getOrCreateRelationship(a.tenantId, agentOf(req), a.userId);
  });
  app.post('/relationship/transitions', async (req) => {
    const a = req.auth!;
    const body = parse(relationshipTransitionSchema, req.body);
    return transitionRelationship(
      a.tenantId,
      agentOf(req),
      a.userId,
      body.toState,
      body.expectedVersion,
      req.correlationId,
    );
  });

  // ---- Reflection proposals ----
  app.get('/proposals', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as { state?: string; targetType?: string };
    return {
      items: await listProposals(a.tenantId, agentOf(req), a.userId, {
        state: q.state,
        targetType: q.targetType,
      }),
    };
  });

  // M5.6：异步生成反思提案（仅入队 Job；提案仍为 proposed，必须人工审批）。
  app.post('/reflections/generate', async (req, reply) => {
    const a = req.auth!;
    if (a.role !== 'owner') throw AppError.forbidden('仅所有者可生成反思');
    const body = parse(generateReflectionSchema, req.body ?? {});
    const result = await requestReflection(
      a.tenantId,
      agentOf(req),
      a.userId,
      body,
      req.correlationId,
    );
    reply.status(202);
    return result;
  });

  app.post('/reflections', async (req) => {
    const a = req.auth!;
    const body = parse(createReflectionSchema, req.body);
    return createProposal(
      a.tenantId,
      agentOf(req),
      a.userId,
      {
        targetType: body.targetType,
        operation: body.operation,
        proposedPatch: body.proposedPatch,
        evidenceRefs: body.evidenceRefs,
        confidence: body.confidence,
        rationale: body.rationale,
        expectedTargetVersion: body.expectedTargetVersion,
      },
      req.correlationId,
    );
  });

  app.post('/proposals/:id/approve', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return approveProposal(a.tenantId, agentOf(req), a.userId, id, req.correlationId);
  });
  app.post('/proposals/:id/reject', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: string };
    return rejectProposal(
      a.tenantId,
      agentOf(req),
      a.userId,
      id,
      typeof body.reason === 'string' ? body.reason : undefined,
      req.correlationId,
    );
  });

  // ---- Privacy / deletion ----
  app.post('/privacy/deletions', async (req, reply) => {
    const a = req.auth!;
    const body = parse(deletionScopeSchema, req.body);
    const result = await requestDeletion(
      a.tenantId,
      a.userId,
      { types: body.types, ids: body.ids, all: body.all },
      req.correlationId,
    );
    reply.status(202);
    return result;
  });
  app.get('/privacy/deletions', async (req) => {
    const a = req.auth!;
    return { items: await listDeletions(a.tenantId, a.userId) };
  });
  app.get('/privacy/deletions/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return getDeletion(a.tenantId, a.userId, id);
  });
}