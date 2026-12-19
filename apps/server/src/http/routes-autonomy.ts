import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { parse } from './validate.js';
import { runScheduledReadonlyExploration, extractExplorationUrl } from '../autonomy/exploration-service.js';

const exploreSchema = z.object({
  goalId: z.string().uuid(),
  url: z.string().url().max(2048),
});

export default async function autonomyRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const requireOwner = (req: { auth?: { role: string } }) => {
    if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可执行此操作');
  };

  // 手动触发一次“自主只读探索”：仍受主动开关/关系/consent/每日预算/Policy 全部门禁约束。
  app.post('/autonomy/explore', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    if (!a.agentId) throw AppError.validation('尚未初始化 Agent');
    const body = parse(exploreSchema, req.body ?? {});
    if (!extractExplorationUrl(body.url)) throw AppError.validation('仅支持 http(s) 公开 URL');
    return runScheduledReadonlyExploration(
      a.tenantId,
      a.agentId,
      a.userId,
      body.goalId,
      body.url,
      req.correlationId ?? null,
    );
  });

  // 世界模型候选条目（待审批提案在 /proposals 中处理；此处只读展示）。
  app.get('/autonomy/world-entries', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    if (!a.agentId) return { items: [] };
    const { rows } = await query(
      `SELECT id, statement, confidence, status, source_refs, created_at
       FROM world_entries
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       ORDER BY created_at DESC LIMIT 100`,
      [a.tenantId, a.agentId, a.userId],
    );
    return { items: rows };
  });

  // 观察注意力最近评估（只读）。
  app.get('/autonomy/attention', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    if (!a.agentId) return { items: [] };
    const { rows } = await query(
      `SELECT id, modality, attention_score, attention_reason, attention_evaluated_at, created_at
       FROM observations
       WHERE tenant_id=$1 AND agent_id=$2 AND attention_evaluated_at IS NOT NULL
         AND visibility_scope='private' AND (owner_user_id=$3 OR user_id=$3)
       ORDER BY attention_evaluated_at DESC LIMIT 50`,
      [a.tenantId, a.agentId, a.userId],
    );
    return { items: rows };
  });
}