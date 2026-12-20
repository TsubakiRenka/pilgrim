import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  memoryCorrectionRollbackSchema,
  retractPreferenceSchema,
  rollbackPreferenceSchema,
  timelineKinds,
} from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { query } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import { parse } from './validate.js';
import {
  listPreferenceProfiles,
  rollbackPreferenceVersion,
  retractPreferenceProfile,
} from '../domain/preference-service.js';
import { listGrowthTimeline } from '../domain/timeline-service.js';
import { rollbackMemoryCorrection } from '../domain/memory-correction-service.js';

const listQuerySchema = z.object({
  state: z.enum(['active', 'all']).optional().default('active'),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});

const timelineQuerySchema = z.object({
  types: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});

export default async function preferencesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const requireOwner = (req: { auth?: { role: string } }) => {
    if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可执行此操作');
  };
  const requireAgent = (req: { auth?: { agentId?: string | null } }): string => {
    const agentId = req.auth?.agentId;
    if (!agentId) throw AppError.validation('尚未初始化 Agent');
    return agentId;
  };

  app.get('/preferences', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    if (!auth.agentId) return { items: [], nextCursor: null };
    const q = parse(listQuerySchema, req.query ?? {});
    return listPreferenceProfiles(auth.tenantId, auth.agentId, auth.userId, q);
  });

  app.post('/preferences/profiles/:id/rollback', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    const body = parse(rollbackPreferenceSchema, req.body ?? {});
    return rollbackPreferenceVersion(
      auth.tenantId,
      agentId,
      auth.userId,
      id,
      { versionNo: body.versionNo, clientRequestId: body.clientRequestId },
      req.correlationId ?? null,
    );
  });

  // 兼容版本 ID 入口：先解析所属 profile，再走同一事务与校验。
  app.post('/preferences/versions/:versionId/rollback', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { versionId } = req.params as { versionId: string };
    if (!isUuid(versionId)) throw new AppError('PREFERENCE_NOT_FOUND', '目标偏好版本不存在');
    const body = parse(rollbackPreferenceSchema, req.body ?? {});
    const version = await query<{ profile_id: string; version_no: number }>(
      `SELECT profile_id, version_no FROM preference_versions
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
      [versionId, auth.tenantId, agentId, auth.userId],
    );
    const row = version.rows[0];
    if (!row) throw new AppError('PREFERENCE_NOT_FOUND', '目标偏好版本不存在');
    if (Number(row.version_no) !== body.versionNo) {
      throw AppError.conflict('PREFERENCE_VERSION_CONFLICT', 'versionId 与 versionNo 不一致', {
        versionId,
        actualVersionNo: Number(row.version_no),
        requestedVersionNo: body.versionNo,
      });
    }
    return rollbackPreferenceVersion(
      auth.tenantId,
      agentId,
      auth.userId,
      row.profile_id,
      { versionNo: body.versionNo, clientRequestId: body.clientRequestId },
      req.correlationId ?? null,
    );
  });

  app.post('/preferences/profiles/:id/retract', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    const body = parse(retractPreferenceSchema, req.body ?? {});
    return retractPreferenceProfile(
      auth.tenantId,
      agentId,
      auth.userId,
      id,
      body,
      req.correlationId ?? null,
    );
  });

  app.post('/preferences/:id/retract', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    const body = parse(retractPreferenceSchema, req.body ?? {});
    return retractPreferenceProfile(
      auth.tenantId,
      agentId,
      auth.userId,
      id,
      body,
      req.correlationId ?? null,
    );
  });

  app.get('/growth/timeline', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    if (!auth.agentId) return { items: [], nextCursor: null };
    const q = parse(timelineQuerySchema, req.query ?? {});
    if (q.types) {
      const parts = q.types.split(',').map((s) => s.trim()).filter(Boolean);
      const allowed = new Set<string>(timelineKinds);
      const unknown = parts.filter((p) => !allowed.has(p));
      if (unknown.length > 0) {
        throw AppError.validation(`未知的时间线类型：${unknown.join(',')}`);
      }
    }
    return listGrowthTimeline(auth.tenantId, auth.agentId, auth.userId, {
      types: q.types,
      limit: q.limit,
      cursor: q.cursor ?? null,
    });
  });

  app.post('/memory-corrections/:id/rollback', async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const agentId = requireAgent(req);
    const { id } = req.params as { id: string };
    parse(memoryCorrectionRollbackSchema, req.body ?? {});
    return rollbackMemoryCorrection(
      auth.tenantId,
      agentId,
      auth.userId,
      id,
      req.correlationId ?? null,
    );
  });
}