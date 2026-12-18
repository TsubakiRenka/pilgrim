import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { createExportSchema } from '@companion/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import {
  getStats,
  listJobs,
  getJob,
  listDeadLetters,
  requeueDeadLetter,
  getUsage,
} from '../ops/ops-service.js';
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