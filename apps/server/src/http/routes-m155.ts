import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { getGrowthAutonomyInsight } from '../domain/growth-autonomy-service.js';
import { consumeBilibiliSubtitleRanges } from '../domain/bilibili-service.js';
import { listRecentBilibiliActivities } from '../domain/bilibili-activity-pipeline.js';

function agentOf(req: { auth?: { agentId?: string | null } }): string {
  const agentId = req.auth?.agentId;
  if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return agentId;
}
function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export default async function m155Routes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  // M15.5：规则驱动的路径依赖与暂停边界摘要（不调用模型，不主动外发）。
  app.get('/growth/autonomy', async (req) => {
    const a = req.auth!;
    return getGrowthAutonomyInsight(a.tenantId, agentOf(req), a.userId);
  });

  // M15.5.1：近期自主活动状态（只读；不把准备探索显示成已观看）。
  app.get('/growth/bilibili/activities', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    return { items: await listRecentBilibiliActivities(a.tenantId, agentId, a.userId, typeof q.limit === 'string' ? Number(q.limit) : 10) };
  });

  // M15.5 E01/E02：字幕证据 + 字幕覆盖进度原子消费；字幕读取不等同于完整观看，更不等于已发布动态。
  app.post('/growth/bilibili/evidence/consume', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const subtitles = Array.isArray(body.subtitles)
      ? body.subtitles.map((x) => {
          const row = asRecord(x);
          return { startMs: Number(row.startMs), endMs: Number(row.endMs), text: String(row.text ?? '') };
        })
      : [];
    return consumeBilibiliSubtitleRanges({
      tenantId: a.tenantId,
      instanceId: String(body.instanceId ?? ''),
      agentId,
      userId: a.userId,
      activityId: typeof body.activityId === 'string' ? body.activityId : null,
      videoRef: String(body.videoRef ?? body.bvid ?? ''),
      cid: String(body.cid ?? ''),
      partRef: typeof body.partRef === 'string' ? body.partRef : undefined,
      verificationId: typeof body.verificationId === 'string' ? body.verificationId : null,
      subtitles,
    });
  });
}
