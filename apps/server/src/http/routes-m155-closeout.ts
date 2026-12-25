import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import {
  getCognitivePolicy, updateCognitivePolicy,
  getAutonomyPolicy, updateAutonomyPolicy,
  getRuntimeState, updateRuntimeState,
  type CognitivePolicy, type AutonomyPolicy,
} from '../settings/cognitive-policy-service.js';

function requireOwner(req: { auth?: { role?: string } }): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可修改运行策略与任务控制');
}
function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function agentOf(req: { auth?: { agentId?: string | null } }): string {
  const agentId = req.auth?.agentId;
  if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return agentId;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function m155CloseoutRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  // ---- 认知策略与资源预算（owner；只影响后续调用，不修改权限/历史） ----
  app.get('/settings/cognitive-policy', async (req) => {
    requireOwner(req);
    return getCognitivePolicy(req.auth!.tenantId);
  });
  app.put('/settings/cognitive-policy', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const patch: Partial<CognitivePolicy> = {};
    if (typeof body.allowL3 === 'boolean') patch.allowL3 = body.allowL3;
    if (typeof body.allowL1Consultation === 'boolean') patch.allowL1Consultation = body.allowL1Consultation;
    for (const key of ['maxModelCallsPerTurn', 'maxDurationMs', 'maxOutputTokens', 'l1ContextBudget', 'maxCognitiveDepth'] as const) {
      if (body[key] !== undefined) patch[key] = Number(body[key]);
    }
    return updateCognitivePolicy(a.tenantId, patch, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  // ---- 自主活动与主动联系偏好 + 休眠运行状态 ----
  app.get('/settings/autonomy-policy', async (req) => {
    requireOwner(req);
    return getAutonomyPolicy(req.auth!.tenantId);
  });
  app.put('/settings/autonomy-policy', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const patch: Partial<AutonomyPolicy> = {};
    if (typeof body.autonomousActivityEnabled === 'boolean') patch.autonomousActivityEnabled = body.autonomousActivityEnabled;
    if (typeof body.allowProactiveShare === 'boolean') patch.allowProactiveShare = body.allowProactiveShare;
    if (body.explorationPreference === 'cautious' || body.explorationPreference === 'balanced' || body.explorationPreference === 'exploratory') {
      patch.explorationPreference = body.explorationPreference;
    }
    if (typeof body.sleepMode === 'boolean') patch.sleepMode = body.sleepMode;
    if (body.actionPolicyMode === 'read_only' || body.actionPolicyMode === 'confirm_each_write' || body.actionPolicyMode === 'low_risk_auto') {
      patch.actionPolicyMode = body.actionPolicyMode;
    }
    if (Array.isArray(body.lowRiskCapabilities)) patch.lowRiskCapabilities = body.lowRiskCapabilities.map(String);
    if (typeof body.quietHoursEnabled === 'boolean') patch.quietHoursEnabled = body.quietHoursEnabled;
    if (typeof body.quietHoursStart === 'string') patch.quietHoursStart = body.quietHoursStart;
    if (typeof body.quietHoursEnd === 'string') patch.quietHoursEnd = body.quietHoursEnd;
    if (typeof body.quietHoursTimeZone === 'string') patch.quietHoursTimeZone = body.quietHoursTimeZone;
    for (const key of [
      'backgroundMaxModelCallsPerActivity', 'backgroundMaxTokensPerActivity', 'backgroundMaxDurationMs',
      'backgroundMaxDownloadBytes', 'backgroundMaxActivitiesPerDay', 'backgroundMaxFramesPerVideo',
    ] as const) {
      if (body[key] !== undefined) patch[key] = Number(body[key]);
    }
    return updateAutonomyPolicy(a.tenantId, patch, { userId: a.userId, correlationId: req.correlationId ?? null });
  });
  app.get('/settings/runtime-state', async (req) => {
    requireOwner(req);
    return getRuntimeState(req.auth!.tenantId);
  });
  app.put('/settings/runtime-state', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    if (typeof body.sleepMode !== 'boolean') throw AppError.validation('sleepMode 必须为布尔值');
    return updateRuntimeState(a.tenantId, { sleepMode: body.sleepMode }, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  // ---- 后台任务暂停/恢复/取消（owner；running 仅可请求取消，由 worker 信号与租约立即生效） ----
  const jobAction = async (
    req: { auth?: { tenantId: string; userId: string; role?: string }; params: unknown; correlationId?: string | null },
    action: 'pause' | 'resume' | 'cancel',
  ) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) throw AppError.validation('任务 ID 无效');
    return withTransaction(async (client) => {
      const cur = await client.query<{ id: string; job_type: string; status: string; cancel_requested_at: string | null }>(
        `SELECT id, job_type, status, cancel_requested_at FROM jobs
          WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [a.tenantId, id],
      );
      const job = cur.rows[0];
      if (!job) throw AppError.notFound('任务不存在');
      let nextStatus = job.status;
      let setCancel: string | null = job.cancel_requested_at;
      if (action === 'pause') {
        if (job.status === 'paused') return { id, status: job.status, changed: false };
        if (job.status !== 'pending') throw AppError.conflict('VERSION_CONFLICT', '只有等待中的任务可以暂停；运行中的任务请使用取消', { status: job.status });
        await client.query(`UPDATE jobs SET status='paused', paused_at=now(), updated_at=now() WHERE tenant_id=$1 AND id=$2`, [a.tenantId, id]);
        nextStatus = 'paused';
      } else if (action === 'resume') {
        if (job.status === 'pending') return { id, status: job.status, changed: false };
        if (job.status !== 'paused') throw AppError.conflict('VERSION_CONFLICT', '只有已暂停的任务可以恢复', { status: job.status });
        await client.query(`UPDATE jobs SET status='pending', paused_at=NULL, available_at=now(), updated_at=now() WHERE tenant_id=$1 AND id=$2`, [a.tenantId, id]);
        nextStatus = 'pending';
      } else {
        if (['succeeded', 'failed', 'dead', 'cancelled', 'expired'].includes(job.status)) {
          throw AppError.conflict('VERSION_CONFLICT', '任务已结束，无法取消', { status: job.status });
        }
        if (job.status === 'running') {
          await client.query(`UPDATE jobs SET cancel_requested_at=COALESCE(cancel_requested_at, now()), updated_at=now() WHERE tenant_id=$1 AND id=$2`, [a.tenantId, id]);
          nextStatus = 'running';
          setCancel = new Date().toISOString();
        } else {
          await client.query(`UPDATE jobs SET status='cancelled', cancel_requested_at=COALESCE(cancel_requested_at, now()), locked_by=NULL, locked_until=NULL, updated_at=now() WHERE tenant_id=$1 AND id=$2`, [a.tenantId, id]);
          nextStatus = 'cancelled';
        }
      }
      await writeAudit(client, {
        tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `job.${action}`,
        targetType: 'job', targetId: id, outcome: 'success', correlationId: req.correlationId ?? null,
        metadata: { jobType: job.job_type, fromStatus: job.status, toStatus: nextStatus },
      });
      await appendEvent(client, {
        tenantId: a.tenantId, userId: a.userId, correlationId: req.correlationId ?? null,
        eventType: `job.${action}_requested`, aggregateType: 'job', aggregateId: id, aggregateVersion: 1,
        payload: { jobType: job.job_type, fromStatus: job.status, toStatus: nextStatus },
      });
      return { id, status: nextStatus, changed: true, cancelRequested: Boolean(setCancel) };
    });
  };
  app.post('/ops/jobs/:id/pause', async (req) => jobAction(req, 'pause'));
  app.post('/ops/jobs/:id/resume', async (req) => jobAction(req, 'resume'));
  app.post('/ops/jobs/:id/cancel', async (req) => jobAction(req, 'cancel'));

  // ---- 开发者模式：受限认知调用链审计（仅脱敏结构，不返回原始提示词/消息正文） ----
  app.get('/dev/cognitive-traces', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = (req.query ?? {}) as { limit?: string };
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20) || 20));
    const { rows } = await query<{
      id: string; trace_id: string; task_id: string; conversation_id: string | null; mode: string;
      decision: Record<string, unknown>; steps: unknown; final_tier: string | null; status: string;
      duration_ms: number | null; created_at: string;
    }>(
      `SELECT id, trace_id, task_id, conversation_id, mode, decision, steps, final_tier, status, duration_ms, created_at
         FROM cognitive_traces
        WHERE tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
        ORDER BY created_at DESC LIMIT $4`,
      [a.tenantId, agentId, a.userId, limit],
    );
    return {
      traces: rows.map((r) => ({
        id: r.id, traceId: r.trace_id, taskId: r.task_id, conversationId: r.conversation_id,
        mode: r.mode, decision: r.decision ?? {}, steps: Array.isArray(r.steps) ? r.steps : [],
        finalTier: r.final_tier, status: r.status, durationMs: r.duration_ms, createdAt: r.created_at,
      })),
    };
  });
}
