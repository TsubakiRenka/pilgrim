/**
 * Phase 6：主动只读探索闭环（旧指引 §10.3）。
 * - 仅当 owner 开启主动设置、关系处于 active、已授权 web.fetch 同意、在预算内时运行；
 * - 只允许 R0 只读工具 web.fetch_readonly，经 ActionGateway 正常提案 → 策略评估 → 执行 → 审计/用量；
 * - 不绕过能力网关/插件直接联网；结果经既有 recordReadonlyFetch 进入来源/观察/知识候选；不自动改身份/目标。
 */
import { query } from '../db/pool.js';
import { isUuid } from '../lib/ids.js';
import { getProactiveSettings } from '../settings/proactive-service.js';
import { hasActiveScope } from '../privacy/consent-service.js';
import { canInitiateProactiveContact } from './relationship-guards.js';
import { proposeAction, executeAction } from '../actions/gateway.js';
import { writeAudit } from '../lib/audit.js';
import { getPool } from '../db/pool.js';
import { isQuietHours } from '../lib/time.js';

/** 从目标文本中提取第一个 http(s) URL（用于自主只读探索，不跟内网，交给 safeFetchText 再校验）。 */
export function extractExplorationUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s"'<>）)】。，；：！？、）》」』]+/i);
  if (!m) return null;
  const url = m[0].replace(/[.,;:!?。，；：！？]+$/g, '');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export interface ExplorationGateInput {
  relationshipStatus: string;
  proactiveEnabled: boolean;
  consentOk: boolean;
  dailyBudgetOk: boolean;
  quietHours?: boolean;
}

/** 纯函数门禁：任一条件不满足都拒绝自动探索（返回原因，不抛错）。 */
export function canRunReadonlyExploration(input: ExplorationGateInput): { allowed: boolean; reason: string | null } {
  if (!input.proactiveEnabled) return { allowed: false, reason: 'AUTONOMY_DISABLED' };
  if (!canInitiateProactiveContact(input.relationshipStatus as never, { userProactiveSwitch: true, consentOk: true })) {
    return { allowed: false, reason: `RELATIONSHIP_${input.relationshipStatus.toUpperCase()}` };
  }
  if (input.quietHours) return { allowed: false, reason: 'QUIET_HOURS' };
  if (!input.consentOk) return { allowed: false, reason: 'CONSENT_REQUIRED' };
  if (!input.dailyBudgetOk) return { allowed: false, reason: 'BUDGET_EXHAUSTED' };
  return { allowed: true, reason: null };
}

/** 每日探索预算：默认 3 次/天（env EXPLORATION_DAILY_LIMIT 可调），按 action_requests 中 web.fetch_readonly 计数。 */
export function explorationDailyLimit(): number {
  const raw = process.env.EXPLORATION_DAILY_LIMIT;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.floor(n) : 3;
}

export async function runScheduledReadonlyExploration(
  tenantId: string,
  agentId: string,
  userId: string,
  goalId: string,
  url: string,
  correlationId?: string | null,
): Promise<{ skipped?: boolean; reason?: string; actionId?: string; state?: string; executed?: boolean; result?: unknown }> {
  if (!isUuid(tenantId) || !isUuid(agentId) || !isUuid(userId) || !isUuid(goalId)) {
    return { skipped: true, reason: 'INVALID_INPUT' };
  }
  const finalUrl = extractExplorationUrl(url);
  if (!finalUrl) return { skipped: true, reason: 'NO_READONLY_URL' };
  const settings = await getProactiveSettings(tenantId);
  const relRes = await query<{ status: string }>(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
    [tenantId, agentId, userId],
  );
  const relRow = relRes.rows[0];
  if (!relRow) {
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'exploration.readonly',
      action: 'exploration.readonly_skipped',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'RELATIONSHIP_NOT_FOUND',
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { goalId, reason: 'RELATIONSHIP_NOT_FOUND' },
    }).catch(() => undefined);
    return { skipped: true, reason: 'RELATIONSHIP_NOT_FOUND' };
  }
  const status = relRow.status;
  const consentOk = await hasActiveScope(tenantId, userId, 'web.fetch');
  const limit = explorationDailyLimit();
  const usedRes = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM action_requests
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tool_name='web.fetch_readonly'
       AND created_at >= date_trunc('day', now())`,
    [tenantId, agentId, userId],
  );
  const dailyBudgetOk = (usedRes.rows[0]?.n ?? 0) < limit;
  const gate = canRunReadonlyExploration({
    relationshipStatus: status,
    proactiveEnabled: settings.enabled,
    consentOk,
    dailyBudgetOk,
    quietHours: isQuietHours(new Date(), settings.quietHours),
  });
  if (!gate.allowed) {
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'exploration.readonly',
      action: 'exploration.readonly_skipped',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: gate.reason ?? 'DENIED',
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { goalId, reason: gate.reason },
    }).catch(() => undefined);
    return { skipped: true, reason: gate.reason ?? 'DENIED' };
  }
  const proposed = await proposeAction(
    tenantId,
    agentId,
    { userId, correlationId: correlationId ?? undefined, actorType: 'agent_runtime' },
    {
      toolName: 'web.fetch_readonly',
      arguments: { url: finalUrl },
      rationale: '自主目标规划：只读探索公开来源（R0，经行动网关策略评估）',
      goalId,
      idempotencyKey: `explore:${goalId}:${finalUrl}:${new Date().toISOString().slice(0, 10)}`,
    },
  );
  const request = proposed.request as { id?: string; state?: string };
  if (!request.id || request.state !== 'authorized') {
    return { actionId: request.id, state: request.state ?? 'unknown', executed: false };
  }
  const exec = await executeAction(
    tenantId,
    agentId,
    { userId, correlationId: correlationId ?? undefined, idempotencyKey: `explore-exec:${request.id}` },
    request.id,
  );
  return { actionId: request.id, state: 'executed', executed: true, result: exec };
}