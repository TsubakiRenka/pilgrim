import type { FastifyInstance } from 'fastify';
import {
  upsertProviderSchema,
  activeProviderSchema,
  createConsentSchema,
  actionProposalSchema,
  actionConfirmSchema,
  updateProactiveSettingsSchema,
  updateBudgetDefaultsSchema,
} from '@pilgrim/contracts';
import {
  getProactiveSettings,
  updateProactiveSettings,
  getBudgetDefaults,
  updateBudgetDefaults,
} from '../settings/proactive-service.js';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import {
  listProviders,
  upsertProvider,
  setActiveProvider,
  getActiveProviderId,
} from '../settings/provider-service.js';
import {
  CONSENT_SCOPE_CATALOG,
  listConsents,
  grantConsent,
  revokeConsent,
} from '../privacy/consent-service.js';
import {
  proposeAction,
  getAction,
  listActions,
  listRecentExpressionEffects,
  confirmAction,
  executeAction,
  authorizeAction,
  cancelAction,
} from '../actions/gateway.js';
import { listAudit } from '../ops/ops-service.js';
import { AppError } from '../lib/errors.js';

export default async function governanceRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  const requireOwner = (req: { auth?: { role: string } }) => {
    if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可执行此操作');
  };

  // ---- Provider 设置（API Key 仅返回掩码；写接口仅 owner，FIX-16）----
  app.get('/settings/providers', async (req) => {
    const a = req.auth!;
    return { items: await listProviders(a.tenantId) };
  });

  app.put('/settings/providers/:providerId', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { providerId } = req.params as { providerId: string };
    const body = parse(upsertProviderSchema, req.body);
    return upsertProvider(a.tenantId, providerId, body, {
      userId: a.userId,
      correlationId: req.correlationId,
    });
  });

  app.get('/settings/active-provider', async (req) => {
    const a = req.auth!;
    return { activeProviderId: await getActiveProviderId(a.tenantId) };
  });

  app.put('/settings/active-provider', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = parse(activeProviderSchema, req.body);
    await setActiveProvider(a.tenantId, body.providerId, {
      userId: a.userId,
      correlationId: req.correlationId,
    });
    return { ok: true, activeProviderId: body.providerId };
  });

  // ---- M6：主动行为设置与默认预算（均 owner，写入审计+事件）----
  app.get('/settings/proactive', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    return getProactiveSettings(a.tenantId);
  });

  app.put('/settings/proactive', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = parse(updateProactiveSettingsSchema, req.body ?? {});
    return updateProactiveSettings(a.tenantId, body, {
      userId: a.userId,
      correlationId: req.correlationId,
    });
  });

  app.get('/settings/budget-defaults', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    return getBudgetDefaults(a.tenantId);
  });

  app.put('/settings/budget-defaults', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = parse(updateBudgetDefaultsSchema, req.body ?? {});
    return updateBudgetDefaults(a.tenantId, body, {
      userId: a.userId,
      correlationId: req.correlationId,
    });
  });

  // ---- 同意授权（写接口仅 owner，FIX-16）----
  app.get('/consents', async (req) => {
    const a = req.auth!;
    return { items: await listConsents(a.tenantId, a.userId) };
  });

  app.get('/consents/scopes', async () => ({
    items: CONSENT_SCOPE_CATALOG,
    processingLocations: [
      { key: 'local_only', label: '仅本地处理', description: '数据不离开本机/NAS。' },
      { key: 'approved_cloud', label: '指定云端提供方', description: '仅发送给你选定的云端提供方。' },
      { key: 'either', label: '本地或指定云端', description: '按当前路由选择本地或指定云端提供方。' },
    ],
    retentionClasses: [
      { key: 'ephemeral', label: '临时' },
      { key: 'session', label: '会话期间' },
      { key: 'standard', label: '标准期限' },
      { key: 'user_managed', label: '由用户手动管理' },
    ],
    note: '查看目录不会授予任何权限；授权必须通过 POST /consents 由所有者明确提交。',
  }));

  app.post('/consents', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const body = parse(createConsentSchema, req.body);
    return grantConsent(a.tenantId, a.userId, body, req.correlationId);
  });

  app.post('/consents/:id/revoke', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return revokeConsent(a.tenantId, a.userId, id, req.correlationId);
  });

  // ---- 行动网关（提案/评估/确认/取消/执行）----
  app.post('/actions/proposals', async (req) => {
    const a = req.auth!;
    if (!a.agentId) throw AppError.validation('尚未初始化 Agent');
    const body = parse(actionProposalSchema, req.body);
    return proposeAction(
      a.tenantId,
      a.agentId,
      { userId: a.userId, correlationId: req.correlationId },
      {
        toolName: body.toolName,
        arguments: body.arguments,
        rationale: body.rationale,
        evidenceRefs: body.evidenceRefs,
        goalId: body.goalId,
      },
    );
  });

  app.get('/actions', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as { state?: string };
    return { items: await listActions(a.tenantId, a.userId, q.state) };
  });

  // Phase 6：Chat 轮询最近成功表情动作（expression.play，仅当前用户）。
  app.get('/actions/effects/latest', async (req) => {
    const a = req.auth!;
    const q = (req.query ?? {}) as { since?: string; limit?: string };
    return {
      items: a.agentId ? await listRecentExpressionEffects(a.tenantId, a.userId, a.agentId, q.since ?? null, q.limit ? Number(q.limit) : 3) : [],
    };
  });

  app.get('/actions/:id', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return getAction(a.tenantId, a.userId, id);
  });

  // 重新评估策略：proposed 状态可重评并生成新的 PolicyDecision（FIX-03）。
  app.post('/actions/:id/authorize', async (req) => {
    const a = req.auth!;
    if (!a.agentId) throw AppError.validation('尚未初始化 Agent');
    const { id } = req.params as { id: string };
    return authorizeAction(
      a.tenantId,
      a.agentId,
      { userId: a.userId, correlationId: req.correlationId },
      id,
    );
  });

  app.post('/actions/:id/confirm', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = parse(actionConfirmSchema, req.body);
    return confirmAction(
      a.tenantId,
      a.userId,
      id,
      body.argsHash,
      body.expectedVersion,
      req.correlationId,
    );
  });

  app.post('/actions/:id/cancel', async (req) => {
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return cancelAction(a.tenantId, a.userId, id, req.correlationId);
  });

  app.post('/actions/:id/execute', async (req) => {
    const a = req.auth!;
    if (!a.agentId) throw AppError.validation('尚未初始化 Agent');
    const { id } = req.params as { id: string };
    const hdr = req.headers['idempotency-key'];
    const idempotencyKey = typeof hdr === 'string' && hdr.trim() ? hdr.trim().slice(0, 200) : null;
    return executeAction(
      a.tenantId,
      a.agentId,
      { userId: a.userId, correlationId: req.correlationId, idempotencyKey },
      id,
    );
  });

  // ---- 审计（仅 owner）----
  app.get('/audit', async (req) => {
    requireOwner(req);
    const a = req.auth!;
    const q = (req.query ?? {}) as { action?: string; limit?: string; cursor?: string };
    return listAudit(a.tenantId, {
      action: q.action,
      limit: q.limit ? Number(q.limit) : 50,
      cursor: q.cursor,
    });
  });
}