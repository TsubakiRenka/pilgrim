import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  createGrowthActivity,
  generateGrowthDayDiary,
  getGrowthDay,
  resumeDueGrowthActivities,
  setGrowthDiaryPaused,
  transitionGrowthActivity,
} from '../domain/growth-day-service.js';
import {
  advanceSocialPipeline,
  createSocialDraft,
  getSocialPolicy,
  listSocialCapabilities,
  replaySocial,
  submitSocialDraftForApproval,
  updateSocialDraft,
  upsertSocialPolicy,
} from '../domain/social-service.js';
import { query } from '../db/pool.js';

function agentOf(req: { auth?: { agentId?: string | null } }): string {
  const agentId = req.auth?.agentId;
  if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return agentId;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export default async function m153Routes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  // S1：她的今天（客观时间线，不调用模型）
  app.get('/growth/day', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    const timeZone = typeof q.tz === 'string' && q.tz.trim() ? q.tz.trim() : 'Asia/Shanghai';
    const date =
      typeof q.date === 'string' && q.date.trim()
        ? q.date.trim()
        : new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return getGrowthDay(a.tenantId, agentId, a.userId, date, timeZone);
  });

  app.post('/growth/day/diary', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : 'Asia/Shanghai';
    const date =
      typeof body.date === 'string' && body.date.trim()
        ? body.date.trim()
        : new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return generateGrowthDayDiary(a.tenantId, agentId, a.userId, date, timeZone);
  });

  app.post('/growth/day/diary/pause', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    return setGrowthDiaryPaused(a.tenantId, agentId, a.userId, body.paused === true);
  });

  app.delete('/growth/day/diary/:id', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const res = await query(
      `UPDATE growth_day_journals SET state='deleted', updated_at=now()
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$4 RETURNING id, state`,
      [a.tenantId, agentId, a.userId, id],
    );
    if (!res.rows[0]) throw new AppError('NOT_FOUND', '日记不存在');
    return { id, state: 'deleted' };
  });

  // S2/H4：活动恢复点
  app.post('/growth/activities', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const kinds = ['photo_select', 'photo_study', 'video_watch', 'other'];
    if (!kinds.includes(String(body.kind ?? ''))) throw AppError.validation('非法活动类型');
    if (!String(body.title ?? '').trim()) throw AppError.validation('缺少活动标题');
    return createGrowthActivity(a.tenantId, agentId, a.userId, {
      goalId: typeof body.goalId === 'string' ? body.goalId : null,
      interestId: typeof body.interestId === 'string' ? body.interestId : null,
      kind: body.kind as 'photo_select' | 'photo_study' | 'video_watch' | 'other',
      title: String(body.title).trim(),
      step: typeof body.step === 'string' ? body.step : undefined,
      progress: asRecord(body.progress),
      evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs : [],
      inputVersion: typeof body.inputVersion === 'string' ? body.inputVersion : undefined,
      resumeAfter: typeof body.resumeAfter === 'string' ? body.resumeAfter : null,
      groupKey: typeof body.groupKey === 'string' ? body.groupKey : null,
      constraints: Array.isArray(body.constraints) ? body.constraints : [],
      mediaRefs: Array.isArray(body.mediaRefs) ? body.mediaRefs : [],
    });
  });

  app.post('/growth/activities/resume-due', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可触发到期活动恢复扫描');
    const body = asRecord(req.body);
    const now = typeof body.now === 'string' && body.now ? new Date(body.now) : new Date();
    if (Number.isNaN(now.getTime())) throw AppError.validation('now 不是有效时间');
    return resumeDueGrowthActivities(req.auth!.tenantId, now);
  });

  const activityAction = async (req: { auth?: { tenantId: string; userId: string; agentId?: string | null }; params: unknown; body: unknown }, action: 'pause' | 'resume' | 'cancel') => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return transitionGrowthActivity(a.tenantId, agentId, a.userId, id, action, {
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : undefined,
      resumeAfter: typeof body.resumeAfter === 'string' ? body.resumeAfter : null,
      step: typeof body.step === 'string' ? body.step : undefined,
      progress: body.progress && typeof body.progress === 'object' ? asRecord(body.progress) : undefined,
    });
  };
  app.post('/growth/activities/:id/pause', async (req) => activityAction(req, 'pause'));
  app.post('/growth/activities/:id/resume', async (req) => activityAction(req, 'resume'));
  app.post('/growth/activities/:id/cancel', async (req) => activityAction(req, 'cancel'));
  app.post('/social/activities/:id/pause', async (req) => activityAction(req, 'pause'));
  app.post('/social/activities/:id/resume', async (req) => activityAction(req, 'resume'));
  app.post('/social/activities/:id/cancel', async (req) => activityAction(req, 'cancel'));

  // H4：插件社交能力/策略/强制模拟回放
  app.get('/plugins/instances/:id/social-capabilities', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return listSocialCapabilities(a.tenantId, id);
  });

  app.get('/plugins/instances/:id/social-policy', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    if (!q.action || !q.subjectType || !q.subjectRef) throw AppError.validation('缺少 action/subjectType/subjectRef');
    return getSocialPolicy(a.tenantId, id, String(q.subjectType), String(q.subjectRef), String(q.action));
  });

  app.put('/plugins/instances/:id/social-policy', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可配置社交策略');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const allowedSubjects = ['account', 'group', 'contact', 'object', 'global'];
    const allowedModes = ['deny', 'draft', 'confirm', 'allow_simulated', 'allow'];
    if (!allowedSubjects.includes(String(body.subjectType ?? ''))) throw AppError.validation('非法 subjectType');
    if (!allowedModes.includes(String(body.mode ?? ''))) throw AppError.validation('非法 mode');
    if (!String(body.action ?? '').trim() || !String(body.subjectRef ?? '').trim()) throw AppError.validation('缺少 action/subjectRef');
    return upsertSocialPolicy(
      a.tenantId,
      id,
      {
        subjectType: body.subjectType as 'account' | 'group' | 'contact' | 'object' | 'global',
        subjectRef: String(body.subjectRef),
        action: String(body.action),
        mode: body.mode as 'deny' | 'draft' | 'confirm' | 'allow_simulated' | 'allow',
        config: asRecord(body.config),
        expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      },
      { userId: a.userId, correlationId: req.correlationId ?? null },
    );
  });

  app.post('/plugins/instances/:id/social-replay', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const allowedModes = ['close', 'mention', 'natural', 'quiet'];
    if (!allowedModes.includes(String(body.mode ?? ''))) throw AppError.validation('非法群模式');
    const events = Array.isArray(body.events) ? (body.events as never[]) : [];
    return replaySocial(a.tenantId, id, {
      mode: body.mode as 'close' | 'mention' | 'natural' | 'quiet',
      allowedGroups: Array.isArray(body.allowedGroups) ? body.allowedGroups.map(String) : undefined,
      selfId: typeof body.selfId === 'string' ? body.selfId : undefined,
      interestTerms: Array.isArray(body.interestTerms) ? body.interestTerms.map(String) : undefined,
      events,
    });
  });

  // S6：公开草稿与逐稿审批绑定
  app.post('/social/outbox/advance', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const stages = ['received', 'selected', 'decided', 'dispatched', 'reconciled', 'failed', 'dropped'];
    if (!stages.includes(String(body.toStage ?? ''))) throw AppError.validation('非法 toStage');
    if (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim()) throw AppError.validation('缺少 idempotencyKey');
    return advanceSocialPipeline(a.tenantId, agentId, {
      idempotencyKey: body.idempotencyKey,
      eventId: typeof body.eventId === 'string' ? body.eventId : null,
      pluginInstanceId: typeof body.pluginInstanceId === 'string' ? body.pluginInstanceId : null,
      direction: body.direction === 'inbound' ? 'inbound' : 'outbound',
      toStage: body.toStage as 'received' | 'selected' | 'decided' | 'dispatched' | 'reconciled' | 'failed' | 'dropped',
      payload: asRecord(body.payload),
      receipt: asRecord(body.receipt),
      decidedBy: a.userId,
    });
  });

  app.post('/social/drafts', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const platform = String(body.platform ?? '');
    if (platform !== 'qq' && platform !== 'bilibili') throw AppError.validation('platform 仅支持 qq/bilibili');
    if (!String(body.action ?? '').trim()) throw AppError.validation('缺少 action');
    return createSocialDraft(a.tenantId, agentId, a.userId, {
      pluginInstanceId: typeof body.pluginInstanceId === 'string' ? body.pluginInstanceId : null,
      platform,
      action: String(body.action),
      audience: asRecord(body.audience),
      targetRef: asRecord(body.targetRef),
      content: String(body.content ?? ''),
      mediaRefs: Array.isArray(body.mediaRefs) ? body.mediaRefs : [],
      riskSummary: asRecord(body.riskSummary),
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
    });
  });

  app.get('/social/drafts', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    const state = typeof q.state === 'string' && q.state.trim() ? q.state.trim() : null;
    const rows = await query(
      `SELECT id, plugin_instance_id, platform, action, audience, target_ref, content, content_hash,
              media_refs, risk_summary, state, version, approval_action_id, approval_snapshot,
              expires_at, created_at, updated_at
       FROM social_drafts
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND ($4::text IS NULL OR state=$4)
       ORDER BY updated_at DESC LIMIT 50`,
      [a.tenantId, agentId, a.userId, state],
    );
    return { items: rows.rows };
  });

  app.get('/social/drafts/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const res = await query(`SELECT * FROM social_drafts WHERE tenant_id=$1 AND user_id=$2 AND id=$3`, [a.tenantId, a.userId, id]);
    if (!res.rows[0]) throw new AppError('NOT_FOUND', '草稿不存在');
    return res.rows[0];
  });

  app.patch('/social/drafts/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    if (typeof body.expectedVersion !== 'number') throw AppError.validation('必须提供 expectedVersion');
    return updateSocialDraft(a.tenantId, a.userId, id, {
      expectedVersion: body.expectedVersion,
      content: typeof body.content === 'string' ? body.content : undefined,
      audience: body.audience && typeof body.audience === 'object' ? asRecord(body.audience) : undefined,
      targetRef: body.targetRef && typeof body.targetRef === 'object' ? asRecord(body.targetRef) : undefined,
      mediaRefs: Array.isArray(body.mediaRefs) ? body.mediaRefs : undefined,
      action: typeof body.action === 'string' ? body.action : undefined,
      pluginInstanceId: typeof body.pluginInstanceId === 'string' ? body.pluginInstanceId : undefined,
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : undefined,
    });
  });

  app.post('/social/drafts/:id/submit', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    return submitSocialDraftForApproval(a.tenantId, agentId, a.userId, id, { correlationId: req.correlationId ?? null });
  });
}