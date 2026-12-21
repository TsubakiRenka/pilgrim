import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { createExportSchema, upsertBudgetLimitSchema, reconcileUsageSchema } from '@pilgrim/contracts';
import {
  listBudgetLimits,
  upsertBudgetLimit,
  deleteBudgetLimit,
  reconcileUsageAttempt,
} from '../capabilities/budget-ledger.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import {
  getStats,
  listJobs,
  getJob,
  listDeadLetters,
  requeueDeadLetter,
  getUsage,
  getHealthSummary,
} from '../ops/ops-service.js';
import {
  getRetentionOverview,
  runRetention,
  reconcileDeletionResiduals,
} from '../ops/retention-service.js';
import {
  requestExport,
  listExports,
  getExportFile,
} from '../privacy/export-service.js';
import { parse } from './validate.js';
import { AppError } from '../lib/errors.js';
import { now as clockNow } from '../lib/clock.js';
import { getSchedulerStatus } from '../domain/scheduler-service.js';

export default async function opsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const requireOwner = (req: { auth?: { role: string } }) => {
    if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可访问');
  };

  app.get('/ops/stats', async (req) => {
    requireOwner(req);
    return getStats(req.auth!.tenantId);
  });

  // Phase 6：运维健康面板（DB/队列/失败/24h 用量）。
  app.get('/ops/health', async (req) => {
    requireOwner(req);
    return getHealthSummary(req.auth!.tenantId);
  });

  // Phase 6：保留期规则与执行回执；默认 dry-run 演练，显式 dryRun=false 才删除。
  app.get('/ops/retention', async (req) => {
    requireOwner(req);
    return getRetentionOverview(req.auth!.tenantId);
  });

  app.post('/ops/retention/run', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = (req.body ?? {}) as { dryRun?: unknown; ruleIds?: unknown };
    const dryRun = body.dryRun !== false;
    const ruleIds = Array.isArray(body.ruleIds)
      ? body.ruleIds.filter((x): x is string => typeof x === 'string').slice(0, 50)
      : undefined;
    const rules = ruleIds?.length ? ruleIds.map((id) => ({ id })) : undefined;
    // 校验未知规则由 runRetention 抛出 VALIDATION_ERROR。
    return runRetention(a.tenantId, {
      dryRun,
      rules: rules && rules.length ? rules : undefined,
      actorId: a.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  // Phase 6：删除对账（知识/来源/媒体残留，只读检查）。
  app.get('/ops/deletion-reconcile', async (req) => {
    requireOwner(req);
    return reconcileDeletionResiduals(req.auth!.tenantId);
  });

  app.get('/ops/jobs', async (req) => {
    requireOwner(req);
    const q = (req.query ?? {}) as { state?: string; limit?: string; cursor?: string };
    return listJobs(req.auth!.tenantId, {
      state: q.state,
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
    });
  });

  // M5.6：单 Job 状态（前端生成反思后轮询）。
  app.get('/jobs/:id', async (req) => {
    requireOwner(req);
    const { id } = req.params as { id: string };
    return getJob(req.auth!.tenantId, id);
  });

  app.get('/ops/scheduler', async (req) => {
    requireOwner(req);
    return getSchedulerStatus(req.auth!.tenantId, clockNow());
  });

  app.get('/ops/dead-letters', async (req) => {
    requireOwner(req);
    const q = (req.query ?? {}) as { limit?: string; cursor?: string; includeRequeued?: string };
    return listDeadLetters(req.auth!.tenantId, {
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
      includeRequeued: q.includeRequeued === 'true',
    });
  });

  app.post('/ops/dead-letters/:id/requeue', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return requeueDeadLetter(a.tenantId, a.userId, id, req.correlationId);
  });

  app.get('/usage', async (req) => {
    requireOwner(req);
    const q = (req.query ?? {}) as { days?: string };
    return getUsage(req.auth!.tenantId, q.days ? Number(q.days) : 30);
  });

  // B2：多作用域预算限额与迟到回执对账（owner）。
  app.get('/usage/budgets', async (req) => {
    requireOwner(req);
    return { items: await listBudgetLimits(req.auth!.tenantId) };
  });

  app.put('/usage/budgets', async (req) => {
    requireOwner(req);
    const body = parse(upsertBudgetLimitSchema, req.body ?? {});
    return upsertBudgetLimit(req.auth!.tenantId, body);
  });

  app.delete('/usage/budgets/:id', async (req) => {
    requireOwner(req);
    const { id } = req.params as { id: string };
    await deleteBudgetLimit(req.auth!.tenantId, id);
    return { ok: true };
  });

  app.post('/usage/reconcile', async (req) => {
    requireOwner(req);
    const body = parse(reconcileUsageSchema, req.body ?? {});
    return reconcileUsageAttempt(req.auth!.tenantId, body.attemptId, {
      actualCost: body.actualCost ?? null,
      costKnown: body.costKnown,
      currency: body.currency,
      note: body.note,
    });
  });

  // ---- 数据导出（M5 / FIX-14/19）----
  app.post('/privacy/exports', async (req, reply) => {
    const a = req.auth!;
    const body = parse(createExportSchema, req.body ?? {});
    const result = await requestExport(a.tenantId, a.userId, body.types, req.correlationId);
    reply.status(202);
    return result;
  });

  app.get('/privacy/exports', async (req) => {
    const a = req.auth!;
    return { items: await listExports(a.tenantId, a.userId) };
  });

  app.get('/privacy/exports/:id/download', async (req, reply) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const file = await getExportFile(a.tenantId, a.userId, id);
    const buffer = await readFile(file.filePath);
    reply
      .header('Content-Disposition', `attachment; filename="${file.fileName}"`)
      .header('Cache-Control', 'no-store')
      .type('application/json; charset=utf-8')
      .send(buffer);
  });
}