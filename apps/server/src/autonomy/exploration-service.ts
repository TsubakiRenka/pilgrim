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
import { isQuietHours, localDateKey, localDayRangeUtc } from '../lib/time.js';
import {
  BEHAVIOR_REASONS,
  capReviewAt,
  nextQuietEnd,
  urlRefHash,
} from '../domain/behavior-rules.js';
import {
  loadBehaviorExecutionByDecisionId,
  persistBehaviorExecutionActionRequest,
  recordBehaviorExecutionOutcome,
  type BehaviorCandidateRow,
} from '../domain/behavior-service.js';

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
  behaviorDecisionId?: string | null,
  now?: Date,
): Promise<{ skipped?: boolean; reason?: string; actionId?: string; state?: string; executed?: boolean; result?: unknown }> {
  const effectiveNow = now ?? new Date();
  const auditSkip = async (reason: string, metadata?: Record<string, unknown>): Promise<void> => {
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'exploration.readonly',
      action: 'exploration.readonly_skipped',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: reason,
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { goalId, reason, ...(metadata ?? {}) },
    }).catch(() => undefined);
  };

  if (!isUuid(tenantId) || !isUuid(agentId) || !isUuid(userId) || !isUuid(goalId)) {
    if (behaviorDecisionId && isUuid(behaviorDecisionId)) {
      await recordBehaviorExecutionOutcome({
        tenantId,
        decisionId: behaviorDecisionId,
        executor: 'readonly_exploration',
        state: 'skipped',
        reasonCode: 'INVALID_INPUT',
        candidateState: 'closed',
        reservationState: 'released',
      }, effectiveNow);
    }
    return { skipped: true, reason: 'INVALID_INPUT' };
  }

  const decisionId = behaviorDecisionId && isUuid(behaviorDecisionId) ? behaviorDecisionId : null;
  let bCandidate: BehaviorCandidateRow | null = null;
  let settings: Awaited<ReturnType<typeof getProactiveSettings>> | null = null;

  const recordBehavior = async (args: {
    state: 'running' | 'succeeded' | 'skipped' | 'failed' | 'unknown_external_outcome';
    reasonCode: string;
    candidateState?: 'deferred' | 'closed' | 'expired';
    nextReviewAt?: Date | null;
    reservationState?: 'consumed' | 'released' | 'keep';
    actionRequestId?: string | null;
  }): Promise<void> => {
    if (!decisionId) return;
    await recordBehaviorExecutionOutcome({
      tenantId,
      decisionId,
      executor: 'readonly_exploration',
      state: args.state,
      reasonCode: args.reasonCode,
      candidateState: args.candidateState,
      nextReviewAt: args.nextReviewAt ?? null,
      reservationState: args.reservationState,
      actionRequestId: args.actionRequestId ?? null,
    }, effectiveNow);
  };

  const recordGateSkip = async (gateReason: string, metadata?: Record<string, unknown>) => {
    let reason = gateReason;
    if (decisionId && bCandidate && reason.startsWith('RELATIONSHIP_')) {
      if (reason === 'RELATIONSHIP_PAUSED_BY_USER' || reason === 'RELATIONSHIP_PAUSED') {
        reason = BEHAVIOR_REASONS.RELATIONSHIP_PAUSED;
      } else if (reason === 'RELATIONSHIP_ENDED_BY_USER' || reason === 'RELATIONSHIP_ARCHIVED') {
        reason = BEHAVIOR_REASONS.RELATIONSHIP_ENDED;
      } else {
        reason = BEHAVIOR_REASONS.RELATIONSHIP_NOT_ACTIVE;
      }
    }
    await auditSkip(reason, metadata);
    if (decisionId && bCandidate) {
      const expiresAt = new Date(bCandidate.expires_at);
      let candidateState: 'deferred' | 'closed' | 'expired' = 'closed';
      let nextReviewAt: Date | null = null;
      if (settings && reason === 'QUIET_HOURS') {
        const end = nextQuietEnd(effectiveNow, settings.quietHours.timezone, settings.quietHours.start, settings.quietHours.end);
        nextReviewAt = capReviewAt(effectiveNow, end, expiresAt);
        candidateState = 'deferred';
      } else if (settings && (reason === 'BUDGET_EXHAUSTED' || reason === 'DAILY_LIMIT')) {
        nextReviewAt = capReviewAt(
          effectiveNow,
          localDayRangeUtc(effectiveNow, settings.quietHours.timezone).end,
          expiresAt,
        );
        candidateState = 'deferred';
      } else if (settings && (reason === 'TARGET_PAUSED' || reason === 'TARGET_BLOCKED')) {
        nextReviewAt = capReviewAt(effectiveNow, new Date(effectiveNow.getTime() + 3600_000), expiresAt);
        candidateState = 'deferred';
      }
      if (expiresAt.getTime() <= effectiveNow.getTime()) {
        candidateState = 'expired';
        reason = BEHAVIOR_REASONS.CANDIDATE_EXPIRED;
      }
      await recordBehavior({
        state: 'skipped',
        reasonCode: reason,
        candidateState,
        nextReviewAt,
        reservationState: 'released',
      });
    }
    return { skipped: true, reason };
  };

  if (behaviorDecisionId && !decisionId) {
    return { skipped: true, reason: 'BEHAVIOR_EXECUTION_INVALID' };
  }
  if (decisionId) {
    const loaded = await loadBehaviorExecutionByDecisionId(getPool(), tenantId, decisionId);
    if (
      !loaded ||
      loaded.execution.executor !== 'readonly_exploration' ||
      loaded.candidate.agent_id !== agentId ||
      loaded.candidate.user_id !== userId ||
      loaded.candidate.goal_id !== goalId
    ) {
      await auditSkip('BEHAVIOR_EXECUTION_INVALID');
      return { skipped: true, reason: 'BEHAVIOR_EXECUTION_INVALID' };
    }
    bCandidate = loaded.candidate;
    if (['succeeded', 'skipped', 'failed', 'unknown_external_outcome'].includes(loaded.execution.state)) {
      return { skipped: true, reason: loaded.execution.reason_code ?? 'EXECUTION_FINISHED' };
    }
    if (bCandidate.state !== 'dispatched') {
      const reason = bCandidate.state === 'expired' ? BEHAVIOR_REASONS.CANDIDATE_EXPIRED : 'BEHAVIOR_EXECUTION_INVALID';
      // P1-01A：即使候选已终态，也必须幂等收敛 execution（候选本身由终态保护保持不变）。
      await recordBehavior({
        state: 'skipped',
        reasonCode: reason,
        candidateState: bCandidate.state === 'expired' ? 'expired' : 'closed',
        reservationState: 'released',
      });
      await auditSkip(reason);
      return { skipped: true, reason };
    }
    if (new Date(bCandidate.expires_at).getTime() <= effectiveNow.getTime()) {
      await recordBehavior({
        state: 'skipped',
        reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
        candidateState: 'expired',
        reservationState: 'released',
      });
      await auditSkip('CANDIDATE_EXPIRED');
      return { skipped: true, reason: 'CANDIDATE_EXPIRED' };
    }
    await recordBehavior({ state: 'running', reasonCode: 'READ_RUNNING' });
  }

  const finalUrl = extractExplorationUrl(url);
  if (!finalUrl) {
    if (decisionId) {
      await recordBehavior({
        state: 'skipped',
        reasonCode: BEHAVIOR_REASONS.TARGET_MISSING,
        candidateState: 'closed',
        reservationState: 'released',
      });
      await auditSkip('NO_READONLY_URL');
    }
    return { skipped: true, reason: 'NO_READONLY_URL' };
  }
  settings = await getProactiveSettings(tenantId);
  if (decisionId && bCandidate) {
    const expectedHash = typeof bCandidate.trigger_ref?.url_hash === 'string' ? bCandidate.trigger_ref.url_hash : '';
    const actualHash = urlRefHash(finalUrl);
    if (!expectedHash || actualHash !== expectedHash) {
      // P2-02：执行前重算规范化 URL 哈希；不一致不提案/不执行，直接幂等终态并释放预留。
      await recordBehavior({
        state: 'skipped',
        reasonCode: BEHAVIOR_REASONS.INVALID_TARGET,
        candidateState: 'closed',
        reservationState: 'released',
      });
      await auditSkip('INVALID_TARGET', { expectedHash: expectedHash || null, actualHash });
      return { skipped: true, reason: 'INVALID_TARGET' };
    }
  }
  const actionDateKey = localDateKey(effectiveNow, settings.quietHours.timezone);
  const relRes = await query<{ status: string }>(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
    [tenantId, agentId, userId],
  );
  const relRow = relRes.rows[0];
  if (!relRow) {
    return recordGateSkip('RELATIONSHIP_NOT_FOUND');
  }
  const status = relRow.status;
  // 执行前复检目标状态：决策通过后目标可能被暂停/取消/删除，必须 0 次工具执行并释放预留。
  if (decisionId) {
    const goalRes = await query<{ state: string; deleted_at: Date | null }>(
      `SELECT state, deleted_at FROM goals WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
      [goalId, tenantId],
    );
    const goalRow = goalRes.rows[0];
    if (!goalRow || goalRow.deleted_at) return recordGateSkip('TARGET_MISSING');
    if (goalRow.state === 'paused') return recordGateSkip('TARGET_PAUSED');
    if (goalRow.state === 'blocked') return recordGateSkip('TARGET_BLOCKED');
    if (goalRow.state !== 'active') return recordGateSkip('TARGET_TERMINAL');
  }
  const consentOk = await hasActiveScope(tenantId, userId, 'web.fetch');
  const limit = explorationDailyLimit();
  let used = 0;
  if (decisionId) {
    const range = localDayRangeUtc(effectiveNow, settings.quietHours.timezone);
    const usedRes = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tool_name='web.fetch_readonly'
         AND created_at >= $4 AND created_at < $5`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    used = Number(usedRes.rows[0]?.n ?? 0);
  } else {
    const usedRes = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tool_name='web.fetch_readonly'
         AND created_at >= date_trunc('day', now())`,
      [tenantId, agentId, userId],
    );
    used = Number(usedRes.rows[0]?.n ?? 0);
  }
  const dailyBudgetOk = used < limit;
  const gate = canRunReadonlyExploration({
    relationshipStatus: status,
    proactiveEnabled: settings.enabled,
    consentOk,
    dailyBudgetOk,
    quietHours: isQuietHours(effectiveNow, settings.quietHours),
  });
  if (!gate.allowed) {
    return recordGateSkip(gate.reason ?? 'DENIED');
  }

  let proposed: Awaited<ReturnType<typeof proposeAction>>;
  try {
    proposed = await proposeAction(
      tenantId,
      agentId,
      { userId, correlationId: correlationId ?? undefined, actorType: 'agent_runtime' },
      {
        toolName: 'web.fetch_readonly',
        arguments: { url: finalUrl },
        rationale: '自主目标规划：只读探索公开来源（R0，经行动网关策略评估）',
        goalId,
        idempotencyKey: `explore:${goalId}:${finalUrl}:${actionDateKey}`,
      },
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'EXECUTION_FAILED';
    if (decisionId) {
      await recordBehavior({
        state: 'failed',
        reasonCode: code === 'POLICY_DENIED' ? BEHAVIOR_REASONS.POLICY_DENIED : BEHAVIOR_REASONS.EXECUTION_FAILED,
        candidateState: 'closed',
        reservationState: 'released',
      });
      await auditSkip(code);
      return { skipped: true, reason: code };
    }
    throw err;
  }
  const request = proposed.request as { id?: string; state?: string };
  if (decisionId && request.id) {
    // P2-06：propose 成功即持久化关联，崩溃后重试/事件消费可按 action_request_id 找回 execution。
    await persistBehaviorExecutionActionRequest(tenantId, decisionId, request.id, effectiveNow);
  }
  if (request.id && request.state === 'succeeded') {
    if (decisionId) {
      await recordBehavior({
        state: 'succeeded',
        reasonCode: BEHAVIOR_REASONS.READ_EXECUTED,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    }
    return { actionId: request.id, state: 'succeeded', executed: false };
  }
  if (request.id && request.state === 'unknown_external_outcome') {
    if (decisionId) {
      await recordBehavior({
        state: 'unknown_external_outcome',
        reasonCode: BEHAVIOR_REASONS.UNKNOWN_EXTERNAL_OUTCOME,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    }
    return { actionId: request.id, state: 'unknown_external_outcome', executed: false };
  }
  if (request.id && (request.state === 'failed' || request.state === 'timed_out')) {
    if (decisionId) {
      await recordBehavior({
        state: 'failed',
        reasonCode: BEHAVIOR_REASONS.EXECUTION_FAILED,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    }
    return { actionId: request.id, state: request.state, executed: false };
  }
  if (!request.id || request.state !== 'authorized') {
    if (decisionId) {
      const reason =
        request.state === 'denied'
          ? BEHAVIOR_REASONS.POLICY_DENIED
          : BEHAVIOR_REASONS.EXECUTION_SKIPPED;
      await recordBehavior({
        state: 'skipped',
        reasonCode: reason,
        candidateState: 'closed',
        reservationState: 'released',
        actionRequestId: request.id ?? null,
      });
    }
    return { actionId: request.id, state: request.state ?? 'unknown', executed: false };
  }
  let exec: Awaited<ReturnType<typeof executeAction>>;
  try {
    exec = await executeAction(
      tenantId,
      agentId,
      { userId, correlationId: correlationId ?? undefined, idempotencyKey: `explore-exec:${request.id}` },
      request.id,
    );
  } catch (err) {
    if (decisionId) {
      const code = (err as { code?: string } | null)?.code;
      await recordBehavior({
        state: 'failed',
        reasonCode: code === 'POLICY_DENIED' ? BEHAVIOR_REASONS.POLICY_DENIED : BEHAVIOR_REASONS.EXECUTION_FAILED,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    }
    throw err;
  }
  if (decisionId) {
    const resultStatus = (exec as { result?: { status?: string } } | null)?.result?.status;
    if (resultStatus === 'succeeded') {
      await recordBehavior({
        state: 'succeeded',
        reasonCode: BEHAVIOR_REASONS.READ_EXECUTED,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    } else if (resultStatus === 'unknown_external_outcome') {
      await recordBehavior({
        state: 'unknown_external_outcome',
        reasonCode: BEHAVIOR_REASONS.UNKNOWN_EXTERNAL_OUTCOME,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    } else {
      await recordBehavior({
        state: 'failed',
        reasonCode: BEHAVIOR_REASONS.EXECUTION_FAILED,
        candidateState: 'closed',
        reservationState: 'consumed',
        actionRequestId: request.id,
      });
    }
  }
  return { actionId: request.id, state: 'executed', executed: true, result: exec };
}