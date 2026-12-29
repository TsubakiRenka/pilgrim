import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  correctGrowthDayDiary,
  createGrowthActivity,
  generateGrowthDayDiary,
  getGrowthDay,
  listGrowthDiaryVersions,
  restoreGrowthDiaryVersion,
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
import {
  addQqBlock,
  getQqInstanceStatus,
  listQqBlocks,
  listQqGroupSettings,
  removeQqBlock,
  upsertQqGroupSetting,
  type QqGroupMode,
} from '../domain/qq-group-service.js';
import {
  addBilibiliEvidence,
  bilibiliUnsupportedCapability,
  cancelBilibiliQr,
  discoverBilibiliVideos,
  executeBilibiliSocialAction,
  fetchBilibiliMedia,
  generateBilibiliQr,
  getBilibiliAccountStatus,
  getBilibiliSubtitles,
  getBilibiliVideoDetail,
  importBilibiliCookie,
  listBilibiliComments,
  listBilibiliEvidence,
  logoutBilibili,
  parseBilibiliVideoRef,
  pollBilibiliNotifications,
  pollBilibiliQr,
  pollBilibiliNotificationCursors,
  runBilibiliAutonomousActivity,
  saveBilibiliWatchProgress,
  verifyAndStoreBilibiliSubtitleTrack,
  writeBilibiliComment,
} from '../domain/bilibili-service.js';
import { getQqGroupSetting } from '../domain/qq-group-service.js';
import { listRecentBilibiliActivities, retryBilibiliActivity } from '../domain/bilibili-activity-pipeline.js';
import {
  listQqOneBotFriends,
  listQqOneBotGroups,
  testQqOneBotConnection,
} from '../domain/qq-onebot-directory.js';

function agentOf(req: { auth?: { agentId?: string | null } }): string {
  const agentId = req.auth?.agentId;
  if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return agentId;
}

function requireOwner(req: { auth?: { role?: string } }, message: string): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden(message);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function assertUuidParam(id: string, label = 'ID'): string {
  if (!UUID_RE.test(id)) throw AppError.validation(`${label} 格式非法`);
  return id;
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
    const modelTier = body.modelTier === 'L1' ? 'L1' : body.modelTier === 'L2' ? 'L2' : undefined;
    // F059：手动生成正式日记默认开启模型链路（useModel !== false），不再默认走 L0 模板。
    return generateGrowthDayDiary(a.tenantId, agentId, a.userId, date, timeZone, {
      useModel: body.useModel !== false,
      force: body.force === true,
      overwriteUserEdit: body.overwriteUserEdit === true,
      ...(modelTier ? { modelTier } : {}),
    });
  });

  // C-18：预览再生成（只读生成预览，不覆盖当前正式版本，需用户确认后再调用 /growth/day/diary 写入）
  app.post('/growth/day/diary/preview', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : 'Asia/Shanghai';
    const date =
      typeof body.date === 'string' && body.date.trim()
        ? body.date.trim()
        : new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return generateGrowthDayDiary(a.tenantId, agentId, a.userId, date, timeZone, {
      useModel: true,
      force: true,
      previewOnly: true,
    });
  });

  // C-18：查询某日全部历史日记版本
  app.get('/growth/day/diary/versions', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const timeZone = typeof q.timeZone === 'string' && q.timeZone.trim() ? q.timeZone.trim() : 'Asia/Shanghai';
    const date =
      typeof q.date === 'string' && q.date.trim()
        ? q.date.trim()
        : new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return listGrowthDiaryVersions(a.tenantId, agentId, a.userId, date);
  });

  // C-18 & E-15：用户编辑/纠正某日日记（带 expectedVersion 乐观锁，保留旧版行）
  const handleDiaryCorrect = async (req: FastifyRequest) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : 'Asia/Shanghai';
    const date = typeof body.date === 'string' && body.date.trim() ? body.date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw AppError.validation('请提供有效的日记日期（YYYY-MM-DD）');
    if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) {
      throw AppError.validation('缺少有效的 expectedVersion 版本号');
    }
    return correctGrowthDayDiary(a.tenantId, agentId, a.userId, date, {
      content: String(body.content ?? ''),
      expectedVersion: body.expectedVersion,
      reason: typeof body.reason === 'string' ? body.reason : null,
      timeZone,
    });
  };
  app.patch('/growth/day/diary', handleDiaryCorrect);
  app.post('/growth/day/diary/correct', handleDiaryCorrect);

  // C-18：恢复某日日记到指定历史版本
  app.post('/growth/day/diary/restore', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : 'Asia/Shanghai';
    const date = typeof body.date === 'string' && body.date.trim() ? body.date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw AppError.validation('请提供有效的日记日期（YYYY-MM-DD）');
    if (typeof body.targetVersion !== 'number' || typeof body.expectedVersion !== 'number') {
      throw AppError.validation('请提供有效的 targetVersion 与 expectedVersion');
    }
    return restoreGrowthDiaryVersion(a.tenantId, agentId, a.userId, date, {
      targetVersion: body.targetVersion,
      expectedVersion: body.expectedVersion,
      timeZone,
    });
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
    assertUuidParam(id, '日记 ID');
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
    requireOwner(req, '仅所有者可执行社交模拟回放');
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
    requireOwner(req, '仅所有者可推进社交外发状态');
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
    assertUuidParam(id, '草稿 ID');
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
  // ================= M15.4 QQ 插件：群授权 / 模式 / 拉黑 / 状态诊断（普通用户配置，不暴露实例/Manifest/路由） =================
  app.get('/plugins/instances/:id/qq/status', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return getQqInstanceStatus(a.tenantId, id);
  });

  app.get('/plugins/instances/:id/qq/groups', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return { items: await listQqGroupSettings(a.tenantId, id) };
  });

  // M15.4.1 QQ 首次连接向导：仅所有者可通过已绑定 OneBot 读取登录账号、好友与群列表（只读动作）。
  app.post('/plugins/instances/:id/qq/onebot/test', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可测试 OneBot 连接');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return testQqOneBotConnection(a.tenantId, id, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.get('/plugins/instances/:id/qq/onebot/friends', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可读取 OneBot 好友列表');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return listQqOneBotFriends(a.tenantId, id);
  });

  app.get('/plugins/instances/:id/qq/onebot/groups', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可读取 OneBot 群列表');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return listQqOneBotGroups(a.tenantId, id);
  });

  app.put('/plugins/instances/:id/qq/groups/:groupId', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可授权 QQ 群');
    const a = req.auth!;
    const { id, groupId } = req.params as { id: string; groupId: string };
    const body = asRecord(req.body);
    const mode = body.mode === undefined ? undefined : String(body.mode) as QqGroupMode;
    return upsertQqGroupSetting(a.tenantId, id, groupId, {
      displayName: typeof body.displayName === 'string' ? body.displayName : null,
      enabled: body.enabled === undefined ? true : body.enabled === true,
      mode,
      allowNaturalContinuation: typeof body.allowNaturalContinuation === 'boolean' ? body.allowNaturalContinuation : undefined,
      allowProactiveTopic: typeof body.allowProactiveTopic === 'boolean' ? body.allowProactiveTopic : undefined,
      allowVoice: typeof body.allowVoice === 'boolean' ? body.allowVoice : undefined,
      allowText: typeof body.allowText === 'boolean' ? body.allowText : undefined,
      allowImage: typeof body.allowImage === 'boolean' ? body.allowImage : undefined,
      allowAudio: typeof body.allowAudio === 'boolean' ? body.allowAudio : undefined,
      proactiveMaxPerHour: typeof body.proactiveMaxPerHour === 'number' ? body.proactiveMaxPerHour : undefined,
      proactiveMaxPerDay: typeof body.proactiveMaxPerDay === 'number' ? body.proactiveMaxPerDay : undefined,
      proactiveCooldownSeconds: typeof body.proactiveCooldownSeconds === 'number' ? body.proactiveCooldownSeconds : undefined,
      dailyTokenBudget: body.dailyTokenBudget === null ? null : (typeof body.dailyTokenBudget === 'number' ? body.dailyTokenBudget : undefined),
      disabledTopics: Array.isArray(body.disabledTopics) ? body.disabledTopics.map(String) : undefined,
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
    }, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.delete('/plugins/instances/:id/qq/groups/:groupId', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可关闭 QQ 群授权');
    const a = req.auth!;
    const { id, groupId } = req.params as { id: string; groupId: string };
    const cur = await getQqGroupSetting(a.tenantId, id, groupId);
    if (!cur) return { groupId, enabled: false, mode: 'close' };
    return upsertQqGroupSetting(a.tenantId, id, groupId, {
      displayName: cur.displayName, enabled: false, mode: 'close',
      allowNaturalContinuation: false, allowProactiveTopic: false, allowVoice: false,
      expectedVersion: cur.version,
    }, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.get('/plugins/instances/:id/qq/blocks', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return { items: await listQqBlocks(a.tenantId, id) };
  });

  app.post('/plugins/instances/:id/qq/blocks', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可管理 QQ 拉黑名单');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return addQqBlock(a.tenantId, id, String(body.externalUserId ?? ''), typeof body.reason === 'string' ? body.reason : null, {
      userId: a.userId, correlationId: req.correlationId ?? null,
    });
  });

  app.delete('/plugins/instances/:id/qq/blocks/:externalUserId', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可管理 QQ 拉黑名单');
    const a = req.auth!;
    const { id, externalUserId } = req.params as { id: string; externalUserId: string };
    await removeQqBlock(a.tenantId, id, externalUserId);
    return { removed: true };
  });

  // ================= M15.4 B站插件：账号 / 发现 / 观看证据 / 评论 / 通知 / 写操作 =================
  app.get('/plugins/instances/:id/bilibili/status', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return getBilibiliAccountStatus(a.tenantId, id, a.role === 'owner' ? a.userId : undefined);
  });

  app.post('/plugins/instances/:id/bilibili/login/qr', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可生成 B站登录二维码');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return generateBilibiliQr(a.tenantId, id, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/bilibili/login/qr/poll', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可轮询 B站登录状态');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return pollBilibiliQr(a.tenantId, id, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/bilibili/login/qr/cancel', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可取消 B站登录');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const expectedGeneration = typeof body.expectedGeneration === 'number' && Number.isInteger(body.expectedGeneration)
      ? body.expectedGeneration
      : undefined;
    return cancelBilibiliQr(a.tenantId, id, expectedGeneration);
  });

  app.post('/plugins/instances/:id/bilibili/login/cookie', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可导入 B站凭据');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return importBilibiliCookie(a.tenantId, id, String(body.cookie ?? ''), { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/bilibili/logout', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可退出 B站账号');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const expectedGeneration = typeof body.expectedGeneration === 'number' && Number.isInteger(body.expectedGeneration)
      ? body.expectedGeneration
      : undefined;
    return logoutBilibili(a.tenantId, id, { userId: a.userId, correlationId: req.correlationId ?? null }, expectedGeneration);
  });

  app.get('/plugins/instances/:id/bilibili/discover', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    const mode = String(q.mode ?? 'recommend');
    if (!['recommend', 'popular', 'search', 'following'].includes(mode)) throw AppError.validation('非法发现模式');
    return discoverBilibiliVideos(a.tenantId, id, {
      mode: mode as 'recommend' | 'popular' | 'search' | 'following',
      keyword: typeof q.keyword === 'string' ? q.keyword : undefined,
      maxCandidates: typeof q.max === 'string' ? Number(q.max) : undefined,
    });
  });

  app.get('/plugins/instances/:id/bilibili/video', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    return getBilibiliVideoDetail(a.tenantId, id, String(q.ref ?? ''));
  });

  app.get('/plugins/instances/:id/bilibili/subtitles', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    return getBilibiliSubtitles(a.tenantId, id, String(q.ref ?? ''), typeof q.cid === 'string' ? q.cid : undefined);
  });

  // M15.5.1：服务端 WBI 校验并持久化字幕轨，返回短期验证票据；客户端不能自行提交字幕文本作为已观看证据。
  app.post('/plugins/instances/:id/bilibili/subtitles/verify', async (req) => {
    requireOwner(req, '仅所有者可触发 B站字幕校验');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return verifyAndStoreBilibiliSubtitleTrack({
      tenantId: a.tenantId, instanceId: id, agentId,
      rawRef: String(body.ref ?? body.bvid ?? ''),
      cid: typeof body.cid === 'string' ? body.cid : undefined,
      partRef: typeof body.partRef === 'string' ? body.partRef : undefined,
      mode: 'interactive',
    });
  });

  // M15.5.1：近期自主活动生命周期与感知摘要（只读，供 UI 展示与操作）。
  app.get('/plugins/instances/:id/bilibili/activities/recent', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    const instanceCheck = await query(`SELECT 1 FROM plugin_instances WHERE tenant_id=$1 AND id=$2`, [a.tenantId, id]);
    if (!instanceCheck.rows[0]) throw new AppError('NOT_FOUND', '插件实例不存在');
    return { items: await listRecentBilibiliActivities(a.tenantId, agentId, a.userId, typeof q.limit === 'string' ? Number(q.limit) : 20) };
  });

  app.post('/plugins/instances/:id/bilibili/activities/:activityId/retry', async (req) => {
    requireOwner(req, '仅所有者可重试 B站自主活动');
    const a = req.auth!;
    const { id, activityId } = req.params as { id: string; activityId: string };
    assertUuidParam(activityId, '活动 ID');
    const own = await query(
      `SELECT 1 FROM growth_activities WHERE tenant_id=$1 AND id=$2 AND plugin_instance_id=$3 AND user_id=$4`,
      [a.tenantId, activityId, id, a.userId],
    );
    if (!own.rows[0]) throw new AppError('NOT_FOUND', '活动不存在');
    return retryBilibiliActivity(a.tenantId, activityId, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/bilibili/media/fetch', async (req) => {
    requireOwner(req, '仅所有者可拉取 B站媒体流');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const res = await fetchBilibiliMedia(a.tenantId, id, String(body.ref ?? ''), {
      cid: typeof body.cid === 'string' ? body.cid : undefined,
      quality: typeof body.quality === 'number' ? body.quality : undefined,
      actor: { userId: a.userId, correlationId: req.correlationId ?? null },
    });
    void agentId;
    return res;
  });

  app.get('/plugins/instances/:id/bilibili/evidence', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    return { items: await listBilibiliEvidence(a.tenantId, id, typeof q.limit === 'string' ? Number(q.limit) : 50) };
  });

  app.post('/plugins/instances/:id/bilibili/evidence', async (req) => {
    requireOwner(req, '仅所有者可写入 B站观看证据');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const allowedSources = ['metadata', 'subtitle', 'frame', 'audio', 'danmaku', 'comment'];
    if (!allowedSources.includes(String(body.sourceType ?? ''))) throw AppError.validation('非法证据来源');
    return addBilibiliEvidence(a.tenantId, id, agentId, {
      videoRef: String(body.videoRef ?? ''),
      cid: typeof body.cid === 'string' ? body.cid : null,
      partRef: typeof body.partRef === 'string' ? body.partRef : null,
      sourceType: body.sourceType as 'metadata' | 'subtitle' | 'frame' | 'audio' | 'danmaku' | 'comment',
      startMs: Number(body.startMs),
      endMs: Number(body.endMs),
      actualSampleTimestamps: Array.isArray(body.actualSampleTimestamps) ? body.actualSampleTimestamps.map(Number) : [],
      mediaRef: typeof body.mediaRef === 'string' ? body.mediaRef : null,
      contentHash: String(body.contentHash ?? ''),
      modelRoute: typeof body.modelRoute === 'string' ? body.modelRoute : null,
      limitations: Array.isArray(body.limitations) ? body.limitations.map(String) : [],
    });
  });

  app.post('/plugins/instances/:id/bilibili/watch/progress', async (req) => {
    requireOwner(req, '仅所有者可记录 B站观看进度');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return saveBilibiliWatchProgress(a.tenantId, agentId, a.userId, id, {
      activityId: typeof body.activityId === 'string' ? body.activityId : null,
      bvid: String(body.bvid ?? body.videoRef ?? ''),
      cid: String(body.cid ?? ''),
      partRef: typeof body.partRef === 'string' ? body.partRef : undefined,
      sourceVersion: typeof body.sourceVersion === 'string' ? body.sourceVersion : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      durationMs: Number(body.durationMs),
      playedRanges: Array.isArray(body.playedRanges) ? body.playedRanges as Array<[number, number]> : [],
      subtitleRanges: Array.isArray(body.subtitleRanges) ? body.subtitleRanges as Array<[number, number]> : [],
      analyzedFrameMs: Array.isArray(body.analyzedFrameMs) ? body.analyzedFrameMs.map(Number) : [],
      paused: body.paused === true,
      finished: body.finished === true,
      reason: typeof body.reason === 'string' ? body.reason : null,
      evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs.map(String) : [],
      mediaRef: typeof body.mediaRef === 'string' ? body.mediaRef : null,
    });
  });

  app.get('/plugins/instances/:id/bilibili/comments', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    return listBilibiliComments(a.tenantId, id, String(q.ref ?? ''), typeof q.root === 'string' && q.root ? q.root : undefined);
  });

  app.post('/plugins/instances/:id/bilibili/comments/write', async (req) => {
    if (req.auth!.role !== 'owner') throw AppError.forbidden('仅所有者可批准并执行 B站公开写入');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    if (typeof body.expectedVersion !== 'number' || !body.draftId || !body.contentHash || !body.idempotencyKey) {
      throw AppError.validation('缺少 draftId/expectedVersion/contentHash/idempotencyKey');
    }
    return writeBilibiliComment(a.tenantId, agentId, a.userId, id, {
      draftId: String(body.draftId),
      expectedVersion: body.expectedVersion,
      contentHash: String(body.contentHash),
      bvid: String(body.bvid ?? ''),
      message: String(body.message ?? ''),
      rootId: typeof body.rootId === 'string' ? body.rootId : null,
      parentId: typeof body.parentId === 'string' ? body.parentId : null,
      idempotencyKey: String(body.idempotencyKey),
    }, { correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/bilibili/notifications/poll', async (req) => {
    requireOwner(req, '仅所有者可轮询 B站通知');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return pollBilibiliNotifications(a.tenantId, id);
  });

  app.get('/plugins/instances/:id/bilibili/sync-state', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return { items: await pollBilibiliNotificationCursors(a.tenantId, id) };
  });

  app.post('/plugins/instances/:id/bilibili/actions/:action', async (req) => {
    requireOwner(req, '仅所有者可执行 B站互动写操作');
    const a = req.auth!;
    const { id, action } = req.params as { id: string; action: string };
    const body = asRecord(req.body);
    // like/favorite/follow 走独立开关与幂等账本；其余未授权/未实现能力明确 unsupported，不模拟成功。
    if (['like', 'favorite', 'follow'].includes(action)) {
      return executeBilibiliSocialAction(a.tenantId, a.userId, id, {
        action,
        bvid: String(body.bvid ?? body.videoRef ?? ''),
        idempotencyKey: String(body.idempotencyKey ?? `bili-${action}-${randomUUID()}`),
        folderId: body.folderId ? String(body.folderId) : null,
        mode: 'interactive',
        approvalConfirmed: body.approvalConfirmed === true,
      }, { correlationId: req.correlationId ?? null });
    }
    await getBilibiliAccountStatus(a.tenantId, id);
    return bilibiliUnsupportedCapability(action);
  });

  // 手动触发一次自主活动链路（仍受 activityMode=autonomous/启用/登录与模型路由约束；非发布接口）。
  app.post('/plugins/instances/:id/bilibili/activity/run', async (req) => {
    requireOwner(req, '仅所有者可触发 B站自主活动');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return runBilibiliAutonomousActivity({
      tenantId: a.tenantId, pluginInstanceId: id, triggerSource: 'manual_api',
      mode: (['recommend', 'popular', 'search', 'following'].includes(String(body.mode)) ? String(body.mode) : 'popular') as 'recommend' | 'popular' | 'search' | 'following',
      keyword: typeof body.keyword === 'string' ? body.keyword : undefined,
    });
  });

  // B站视频分享给 QQ：只创建经审批的草稿（目标群必须已授权且经统一权限门），不绕过核心动作/审批网关。
  app.post('/plugins/instances/:id/bilibili/share-qq', async (req) => {
    requireOwner(req, '仅所有者可创建 B站分享到 QQ 的草稿');
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const status = await getBilibiliAccountStatus(a.tenantId, id);
    if (!status.enabled) throw new AppError('POLICY_DENIED', '请先启用 B站插件');
    if (!status.settings.allowQqShare) return { status: 'blocked', errorCode: 'QQ_SHARE_SWITCH_DISABLED' };
    const ref = parseBilibiliVideoRef(String(body.bvid ?? body.ref ?? ''));
    if (!ref || ref.kind === 'short') return { status: 'blocked', errorCode: 'VIDEO_REF_INVALID' };
    const qqInstanceId = String(body.qqInstanceId ?? '');
    const groupId = String(body.groupId ?? '');
    if (!qqInstanceId || !groupId) throw AppError.validation('缺少 qqInstanceId/groupId');
    const { evaluatePluginPermission } = await import('../plugins/permission-service.js');
    const qqGate = await evaluatePluginPermission({
      tenantId: a.tenantId, pluginInstanceId: qqInstanceId, agentId,
      capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: `group:${groupId}`,
      context: { mode: 'interactive', isOwner: true, userId: a.userId, agentId, groupId, replyToInbound: true },
    });
    if (!qqGate.allowed && !qqGate.requiresApproval) {
      return { status: 'blocked', errorCode: qqGate.reasonCode ?? 'QQ_GROUP_NOT_AUTHORIZED' };
    }
    const group = await getQqGroupSetting(a.tenantId, qqInstanceId, groupId);
    if (!group || !group.enabled || group.mode === 'close' || group.mode === 'listen') {
      return { status: 'blocked', errorCode: 'QQ_GROUP_NOT_AUTHORIZED' };
    }
    const url = `https://www.bilibili.com/video/${ref.value}`;
    const draft = await createSocialDraft(a.tenantId, agentId, a.userId, {
      pluginInstanceId: qqInstanceId,
      platform: 'qq',
      action: 'share.video',
      audience: { kind: 'group', groupId },
      targetRef: { groupId, videoRef: ref.value, url },
      content: `${String(body.title ?? '分享一个B站视频').slice(0, 120)} ${url}`,
      mediaRefs: [],
      riskSummary: { source: 'bilibili', requiresApproval: true, realSend: false },
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    return { status: 'draft_created', draftId: draft.id, requiresApproval: true, delivered: false };
  });

}