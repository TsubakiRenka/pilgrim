/**
 * M15.5.2 第一阶段新增 API 契约路由（无正式 UI；供 ChatGPT 制作正式前端接入）。
 * 所有写操作要求 owner；所有跨租户/跨用户访问由服务层绑定 tenantId + agentId + userId。
 */
import { pending, receipt, decide } from '../plugins/private-ledger.js';
import { dispatchApproved, invokePrivate } from '../plugins/private-tools.js';
import { isUuid } from '../lib/ids.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { ensureCanonicalConversation } from '../domain/chat-service.js';
import {
  listDiaryJournals,
  updateDiaryVisibility,
  requestJournalPublish,
  listJournalPublishRequests,
  decideJournalPublish,
  listSharedExperiences,
  createSharedExperience,
  deriveSharedExperiences,
  updateSharedExperienceStatus,
  listGrowthMoments,
  createGrowthMoment,
  deriveGrowthMoments,
  dismissGrowthMoment,
} from '../domain/life-growth-service.js';
import { listExplorationFindings } from '../domain/exploration-findings-service.js';
import {
  scanMemoryContamination,
  quarantineMemoryContamination,
  listContaminationFindings,
} from '../domain/memory-contamination-service.js';
import {
  discoverSubjectTools,
  invokeSubjectToolForConversation,
  type SubjectToolChannel,
} from '../domain/subject-tool-service.js';
import { analyzeOwnedVideo } from '../media/multimodal-service.js';
import {
  listNetworkProxies,
  getNetworkProxy,
  createNetworkProxy,
  updateNetworkProxy,
  deleteNetworkProxy,
  testNetworkProxy,
  listProxyAssignments,
  setProxyAssignment,
  removeProxyAssignment,
  previewLegacyProxyMigration,
  applyLegacyProxyMigration,
  rollbackLegacyProxyMigration,
  listSubscriptions,
  createSubscription,
  refreshSubscription,
  deleteSubscription,
  getMihomoConfig,
  updateMihomoConfig,
  testMihomoController,
  getMihomoProxies,
  selectMihomoNode,
  testMihomoNodeLatency,
  runMihomoFailover,
} from '../connections/network-proxy-service.js';

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function agentOf(req: { auth?: { agentId?: string | null } }): string {
  const id = req.auth?.agentId;
  if (!id) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
  return id;
}

function requireOwner(req: { auth?: { role: string } }): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可执行此操作');
}

function optionalDate(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw AppError.validation(`${field} 需为 YYYY-MM-DD`);
  return s;
}

function optionalIsoDate(v: unknown, field: string): string {
  const s = String(v ?? '').trim();
  const d = new Date(s);
  if (!s || Number.isNaN(d.getTime())) throw AppError.validation(`${field} 需为 ISO 时间`);
  return d.toISOString();
}

export default async function m1552Routes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  /* ---------------- 生活数据契约：日记 ---------------- */
  app.get('/life/diary', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    const view = typeof q.view === 'string' && ['all', 'private', 'shared', 'public'].includes(q.view) ? q.view : 'all';
    return listDiaryJournals(a.tenantId, agentId, a.userId, {
      from: optionalDate(q.from, 'from'),
      to: optionalDate(q.to, 'to'),
      view: view as 'all' | 'private' | 'shared' | 'public',
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  app.patch('/life/diary/:id/visibility', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const visibility = String(body.visibility ?? '');
    if (visibility !== 'private' && visibility !== 'shared' && visibility !== 'public') {
      throw AppError.validation('visibility 仅支持 private/shared/public；public 必须走发布审批');
    }
    const expectedRaw = body.expectedJournalVersion ?? body.expectedVersion;
    let expectedJournalVersion: number | undefined;
    if (expectedRaw !== undefined && expectedRaw !== null) {
      const n = Number(expectedRaw);
      if (!Number.isInteger(n) || n < 1) throw AppError.validation('expectedJournalVersion 必须为正整数');
      expectedJournalVersion = n;
    }
    return updateDiaryVisibility(a.tenantId, agentId, a.userId, id, {
      visibility,
      expectedJournalVersion,
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/life/diary/:id/publish-request', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const expectedRaw = body.expectedJournalVersion ?? body.expectedVersion;
    let expectedJournalVersion: number | undefined;
    if (expectedRaw !== undefined && expectedRaw !== null) {
      const n = Number(expectedRaw);
      if (!Number.isInteger(n) || n < 1) throw AppError.validation('expectedJournalVersion 必须为正整数');
      expectedJournalVersion = n;
    }
    return requestJournalPublish(a.tenantId, agentId, a.userId, id, {
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      requestedByActor: 'user',
      correlationId: req.correlationId ?? null,
      expectedJournalVersion,
    });
  });

  app.get('/life/publish-requests', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    return listJournalPublishRequests(a.tenantId, agentId, a.userId, typeof q.status === 'string' ? q.status : undefined);
  });

  app.post('/life/publish-requests/:id/decision', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const decision = String(body.decision ?? '');
    if (decision !== 'approve' && decision !== 'reject' && decision !== 'revoke') {
      throw AppError.validation('decision 仅支持 approve/reject/revoke');
    }
    const expectedRaw = body.expectedJournalVersion ?? body.expectedVersion;
    let expectedJournalVersion: number | undefined;
    if (expectedRaw !== undefined && expectedRaw !== null) {
      const n = Number(expectedRaw);
      if (!Number.isInteger(n) || n < 1) throw AppError.validation('expectedJournalVersion 必须为正整数');
      expectedJournalVersion = n;
    }
    const expectedContentHash = typeof body.expectedContentHash === 'string' && body.expectedContentHash.trim()
      ? body.expectedContentHash.trim().slice(0, 200)
      : undefined;
    return decideJournalPublish(a.tenantId, agentId, a.userId, id, {
      decision,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      correlationId: req.correlationId ?? null,
      expectedJournalVersion,
      expectedContentHash,
    });
  });

  /* ---------------- 生活数据契约：共同经历 ---------------- */
  app.get('/life/shared-experiences', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    return listSharedExperiences(a.tenantId, agentId, a.userId, q.limit ? Number(q.limit) : 50);
  });

  app.post('/life/shared-experiences', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    return createSharedExperience(a.tenantId, agentId, a.userId, {
      title: String(body.title ?? ''),
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      occurredAt: optionalIsoDate(body.occurredAt, 'occurredAt'),
      eventRefs: Array.isArray(body.eventRefs) ? body.eventRefs : [],
      evidenceRefs: Array.isArray(body.evidenceRefs) ? body.evidenceRefs : [],
      visibility: body.visibility === 'shared' ? 'shared' : 'private',
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/life/shared-experiences/derive', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    return deriveSharedExperiences(a.tenantId, agentId, a.userId, {
      sinceDays: body.sinceDays !== undefined ? Number(body.sinceDays) : undefined,
      timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
      minScore: body.minScore !== undefined ? Number(body.minScore) : undefined,
      correlationId: req.correlationId ?? null,
    });
  });

  app.patch('/life/shared-experiences/:id/status', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const status = String(body.status ?? '');
    if (status !== 'dismissed' && status !== 'retracted') throw AppError.validation('status 仅支持 dismissed/retracted');
    return updateSharedExperienceStatus(a.tenantId, agentId, a.userId, id, { status, correlationId: req.correlationId ?? null });
  });

  /* ---------------- 生活数据契约：成长瞬间 ---------------- */
  app.get('/life/growth-moments', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    return listGrowthMoments(a.tenantId, agentId, a.userId, {
      includeDismissed: q.includeDismissed === 'true',
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  app.post('/life/growth-moments', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    return createGrowthMoment(a.tenantId, agentId, a.userId, {
      title: String(body.title ?? ''),
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      occurredAt: optionalIsoDate(body.occurredAt, 'occurredAt'),
      eventRefs: Array.isArray(body.eventRefs) ? body.eventRefs : [],
      visibility: body.visibility === 'shared' ? 'shared' : 'private',
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/life/growth-moments/derive', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    return deriveGrowthMoments(a.tenantId, agentId, a.userId, {
      sinceDays: body.sinceDays !== undefined ? Number(body.sinceDays) : undefined,
      timeZone: typeof body.timeZone === 'string' ? body.timeZone : undefined,
      minScore: body.minScore !== undefined ? Number(body.minScore) : undefined,
      correlationId: req.correlationId ?? null,
    });
  });

  app.patch('/life/growth-moments/:id/dismiss', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    return dismissGrowthMoment(a.tenantId, agentId, a.userId, id);
  });

  /* ---------------- 探索发现（分类：问题/未验证主张/支持证据/冲突证据/已核实事实） ---------------- */
  app.get('/exploration/findings', async (req) => {
    const a = req.auth!;
    const agentId = agentOf(req);
    const q = asRecord(req.query);
    return listExplorationFindings(a.tenantId, agentId, a.userId, {
      topic: typeof q.topic === 'string' ? q.topic : null,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  /* ---------------- FIX-029 记忆污染扫描/定点隔离 ---------------- */
  app.get('/memory/contamination/scan', async (req) => {
    const a = req.auth!;
    requireOwner(req);
    const q = asRecord(req.query);
    return scanMemoryContamination(a.tenantId, {
      agentId: typeof q.agentId === 'string' && q.agentId ? q.agentId : undefined,
      userId: q.allUsers === 'true' ? undefined : a.userId,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });

  app.get('/memory/contamination/findings', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const q = asRecord(req.query);
    return { items: await listContaminationFindings(a.tenantId, q.limit ? Number(q.limit) : 100) };
  });

  app.post('/memory/contamination/quarantine', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    if (!Array.isArray(body.memoryIds)) throw AppError.validation('memoryIds 必须为显式 ID 数组');
    return quarantineMemoryContamination(a.tenantId, a.userId, {
      memoryIds: body.memoryIds.map(String),
      confirm: body.confirm === true,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      correlationId: req.correlationId ?? null,
    });
  });

  /* ---------------- FIX-011 主体工具发现/调用 ---------------- */
  const ownerOf=(req:FastifyRequest)=>{
    requireOwner(req);
    return {tenantId:req.auth!.tenantId,userId:req.auth!.userId,agentId:agentOf(req)};
  };
  app.get('/subject-tools/pending',async(req)=>({items:await pending(ownerOf(req))}));
  app.get('/subject-tools/operations/:id',async(req)=>{
    const id=asRecord(req.params).id;
    if(!isUuid(id)) throw AppError.validation();
    return receipt(ownerOf(req),id);
  });
  app.post('/subject-tools/operations/:id/decision',async(req)=>{
    const {digest,approve}=asRecord(req.body),id=asRecord(req.params).id;
    if(!isUuid(id)||typeof digest!=='string'||typeof approve!=='boolean') throw AppError.validation();
    return decide(ownerOf(req),id,digest,approve,dispatchApproved);
  });

  app.get('/subject-tools', async (req) => {
    const a = req.auth!;
    const q = asRecord(req.query);
    const channel: SubjectToolChannel = q.channel === 'qq' ? 'qq' : 'web';
    const visibility = typeof q.visibilityScope === 'string' ? q.visibilityScope : 'private';
    return { items: await discoverSubjectTools(a.tenantId, channel, visibility,a.role==='owner'&&a.agentId?ownerOf(req):undefined) };
  });

  app.post('/subject-tools/invoke', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const body = asRecord(req.body);
    const toolName = String(body.toolName ?? '').trim();
    if (!toolName) throw AppError.validation('toolName 必填');
    const args = asRecord(body.args);
    const channel: SubjectToolChannel = body.channel === 'qq' ? 'qq' : 'web';
    const visibilityScope = typeof body.visibilityScope === 'string' ? body.visibilityScope : 'private';
    if(!['web.fetch_readonly','communication.voice','expression.play','device.status'].includes(toolName)) {
      if((body.channel??'web')!=='web'||visibilityScope!=='private'||(body.args!==undefined&&body.args!==args)) throw AppError.forbidden();
      const key=req.headers['idempotency-key'];
      if(typeof key!=='string'||!key.trim()||key.length>160) throw AppError.validation('私有工具需要稳定的 Idempotency-Key');
      return {result:await invokePrivate(ownerOf(req),toolName,args,'api:'+key),toolMessageId:null};
    }
    const convRow = await ensureCanonicalConversation(a.tenantId, agentId, a.userId);
    const conversationId = typeof (convRow as { id?: unknown }).id === 'string' ? String((convRow as { id?: string }).id) : '';
    if (!conversationId) throw AppError.validation('无法解析规范会话');
    const last = await query<{ id: string }>(
      `SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
      [a.tenantId, conversationId],
    );
    const triggerMessageId = last.rows[0]?.id ?? '';
    if (!triggerMessageId) throw AppError.validation('会话尚无消息，无法记录工具结果；请先在会话中发送一条消息');
    const inv = await invokeSubjectToolForConversation({
      tenantId: a.tenantId, agentId, userId: a.userId, conversationId, triggerMessageId,
      channel, visibilityScope, toolName, args, source: 'api', correlationId: req.correlationId ?? null,
    });
    return inv;
  });

  /* ---------------- FIX-012/041 非实时视频关键帧感知 ---------------- */
  app.post('/media/:id/video-understanding', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const agentId = agentOf(req);
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return analyzeOwnedVideo(a.tenantId, agentId, a.userId, id, {
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
      correlationId: req.correlationId ?? null,
      maxFrames: body.maxFrames !== undefined ? Number(body.maxFrames) : undefined,
    });
  });

  /* ---------------- FIX-032..040 网络代理 / 分配 / 旧配置迁移 ---------------- */
  app.get('/network/proxies', async (req) => {
    requireOwner(req);
    return { items: await listNetworkProxies(req.auth!.tenantId) };
  });

  app.post('/network/proxies', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const protocol = body.protocol === 'socks5' ? 'socks5' : body.protocol === 'http' ? 'http' : null;
    if (!protocol) throw AppError.validation('protocol 仅支持 http 或 socks5');
    return createNetworkProxy(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      name: String(body.name ?? ''), protocol, url: String(body.url ?? ''),
    });
  });

  app.get('/network/proxies/:id', async (req) => {
    requireOwner(req);
    const { id } = req.params as { id: string };
    return getNetworkProxy(req.auth!.tenantId, id);
  });

  app.patch('/network/proxies/:id', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    return updateNetworkProxy(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id, {
      name: body.name !== undefined ? String(body.name) : undefined,
      protocol: body.protocol === 'socks5' ? 'socks5' : body.protocol === 'http' ? 'http' : undefined,
      url: body.url !== undefined ? String(body.url) : undefined,
      disabled: body.disabled === true ? true : body.disabled === false ? false : undefined,
    });
  });

  app.delete('/network/proxies/:id', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return deleteNetworkProxy(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id);
  });

  app.post('/network/proxies/:id/test', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return testNetworkProxy(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id);
  });

  app.get('/network/assignments', async (req) => {
    requireOwner(req);
    return { items: await listProxyAssignments(req.auth!.tenantId) };
  });

  app.put('/network/assignments', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const targetType = body.targetType === 'model_route' ? 'model_route' : body.targetType === 'connection' ? 'connection' : null;
    const mode = body.mode === 'direct' ? 'direct' : body.mode === 'proxy' ? 'proxy' : null;
    if (!targetType || !mode) throw AppError.validation('targetType（connection/model_route）与 mode（direct/proxy）必填');
    return setProxyAssignment(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      targetType, targetId: String(body.targetId ?? ''), mode,
      proxyId: body.proxyId ? String(body.proxyId) : null,
    });
  });

  app.delete('/network/assignments', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const targetType = body.targetType === 'model_route' ? 'model_route' : body.targetType === 'connection' ? 'connection' : null;
    if (!targetType) throw AppError.validation('targetType 仅支持 connection/model_route');
    return removeProxyAssignment(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, targetType, String(body.targetId ?? ''));
  });

  app.get('/network/legacy-migration/preview', async (req) => {
    requireOwner(req);
    return previewLegacyProxyMigration(req.auth!.tenantId);
  });

  app.post('/network/legacy-migration/apply', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    return applyLegacyProxyMigration(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      connectionIds: Array.isArray(body.connectionIds) ? body.connectionIds.map(String) : undefined,
      confirm: body.confirm === true,
    });
  });

  app.post('/network/legacy-migration/:id/rollback', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return rollbackLegacyProxyMigration(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id);
  });

  /* ---------------- 订阅导入（兼容 Clash YAML / vmess Base64 / nodes JSON） ---------------- */
  app.get('/network/subscriptions', async (req) => {
    requireOwner(req);
    return { items: await listSubscriptions(req.auth!.tenantId) };
  });

  app.post('/network/subscriptions', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    const format = typeof body.format === 'string' && ['auto', 'clash_yaml', 'vmess_base64', 'nodes_json'].includes(body.format) ? body.format : 'auto';
    const refreshIntervalMinutes = body.refreshIntervalMinutes !== undefined ? Number(body.refreshIntervalMinutes) : undefined;
    if (refreshIntervalMinutes !== undefined && (!Number.isFinite(refreshIntervalMinutes) || refreshIntervalMinutes < 5 || refreshIntervalMinutes > 10080)) {
      throw AppError.validation('refreshIntervalMinutes 需为 5-10080 的整数');
    }
    return createSubscription(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      name: String(body.name ?? ''), url: String(body.url ?? ''), format: format as 'auto' | 'clash_yaml' | 'vmess_base64' | 'nodes_json',
      ...(refreshIntervalMinutes !== undefined ? { refreshIntervalMinutes: Math.floor(refreshIntervalMinutes) } : {}),
    });
  });

  app.post('/network/subscriptions/:id/refresh', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return refreshSubscription(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id);
  });

  app.delete('/network/subscriptions/:id', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return deleteSubscription(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, id);
  });

  /* ---------------- Mihomo 可选控制器（默认关闭；不自动拉起容器） ---------------- */
  app.get('/network/mihomo', async (req) => {
    requireOwner(req);
    return getMihomoConfig(req.auth!.tenantId);
  });

  app.put('/network/mihomo', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    return updateMihomoConfig(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      enabled: body.enabled === true,
      controllerUrl: body.controllerUrl !== undefined ? String(body.controllerUrl) : undefined,
      secret: body.secret !== undefined ? String(body.secret) : body.secret === null ? null : undefined,
      clearSecret: body.clearSecret === true,
      allowedGroups: Array.isArray(body.allowedGroups) ? body.allowedGroups.map(String) : undefined,
      autoFailover: typeof body.autoFailover === 'boolean' ? body.autoFailover : undefined,
      failoverIntervalSec: body.failoverIntervalSec !== undefined ? Number(body.failoverIntervalSec) : undefined,
    });
  });

  app.post('/network/mihomo/test', async (req) => {
    requireOwner(req);
    return testMihomoController(req.auth!.tenantId);
  });

  app.get('/network/mihomo/proxies', async (req) => {
    requireOwner(req);
    return getMihomoProxies(req.auth!.tenantId);
  });

  app.post('/network/mihomo/select', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    return selectMihomoNode(a.tenantId, { userId: a.userId, correlationId: req.correlationId ?? null }, {
      group: String(body.group ?? ''), node: String(body.node ?? ''),
    });
  });

  // 收尾增量：节点延迟检测与故障状态（仅 allowedGroups；节点凭据永不出 Mihomo 控制器）。
  app.post('/network/mihomo/latency', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = asRecord(req.body);
    return testMihomoNodeLatency(a.tenantId, { userId: a.userId, actorType: 'user', correlationId: req.correlationId ?? null }, {
      group: String(body.group ?? ''),
      ...(body.node !== undefined ? { node: String(body.node) } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
    });
  });

  // 收尾增量：手动触发一次自动故障转移（仍受 allowedGroups 与 fail-closed 约束）。
  app.post('/network/mihomo/failover', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    return runMihomoFailover(a.tenantId, { actorUserId: a.userId, actorType: 'user', correlationId: req.correlationId ?? null });
  });
}