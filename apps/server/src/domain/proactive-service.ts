/**
 * M6-5：主动消息（proactive.message）。
 * 执行前复检开关/静默时段/频控/关系/同意；全部通过才调用 Provider；写消息前先写 received audit/event，
 * 再在同一事务内以事件幂等键防重写入 assistant 消息（meta.proactive=true）。
 */
import { assertCurrentJobActive } from '../jobs/job-execution-context.js';
import { z } from 'zod';
import { normalizeAssistantOutput } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { now as clockNow } from '../lib/clock.js';
import { isUuid, newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import {
  isQuietHours,
  localDateKey,
  localDayRangeUtc,
} from '../lib/time.js';
import {
  getProactiveSettings,
  normalizeProactiveSettings,
} from '../settings/proactive-service.js';
import { preflightCapability, completeChat } from '../capabilities/gateway.js';
import { AppError } from '../lib/errors.js';
import { ensureCanonicalConversation } from './chat-service.js';
import { messageContentForPromptSlice } from '../context/message-content.js';
import { buildProactiveMessages } from '../llm/prompts/proactive.js';
import type { ProactiveContextDTO, ProactiveSettings } from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import { getActiveContactControlBlock, lockContactControl } from './contact-control-service.js';
import {
  deriveContactTopicDecision,
  isContactTopicKey,
} from './contact-rules.js';
import { loadProactiveContextPlan, type ProactiveContextPlan } from './proactive-context.js';
import {
  buildUnifiedProactiveContext,
  resolveProactiveTrigger,
} from '../context/cognitive-context.js';
import {
  loadBehaviorExecutionByDecisionId,
  recordBehaviorExecutionOutcome,
  recordBehaviorExecutionOutcomeInTx,
  type BehaviorCandidateRow,
  type BehaviorExecutionRow,
} from './behavior-service.js';
import {
  BEHAVIOR_REASONS,
  capReviewAt,
  nextQuietEnd,
} from './behavior-rules.js';
import { findActiveConsent } from '../privacy/consent-service.js';

export interface ProactiveOutcome {
  status: 'created' | 'skipped' | 'failed' | 'duplicate';
  reasonCode?: string | null;
  messageId?: string;
  conversationId?: string;
  error?: string;
}

/** 频控窗口（minIntervalMinutes 归一化为至少 1 分钟）：同一窗口内仅允许一条主动消息。 */
export function computeProactiveWindow(nowMs: number, minIntervalMinutes: number): number {
  const minutes = Math.max(1, Math.floor(minIntervalMinutes || 0));
  return Math.floor(nowMs / (minutes * 60_000));
}

export function proactiveDedupeSuffix(
  tenantId: string,
  agentId: string,
  userId: string,
  dateKey: string,
  window: number,
): string {
  return `${tenantId}:${agentId}:${userId}:${dateKey}:${window}`;
}

function resolveCandidateTopicKey(candidate: BehaviorCandidateRow): string {
  if (isContactTopicKey(candidate.contact_topic_key)) return candidate.contact_topic_key;
  const ref = (candidate.trigger_ref && typeof candidate.trigger_ref === 'object'
    ? candidate.trigger_ref
    : {}) as Record<string, unknown>;
  return deriveContactTopicDecision({
    triggerKind: candidate.trigger_kind,
    triggerType: candidate.trigger_type,
    subjectType: candidate.subject_type,
    goalId: candidate.goal_id,
    interestId: typeof ref.interest_id === 'string' ? ref.interest_id : null,
    observationId: typeof ref.observation_id === 'string' ? ref.observation_id : null,
    researchQuestionId: typeof ref.researchQuestionId === 'string' ? ref.researchQuestionId : null,
    shareKind: typeof ref.shareKind === 'string' ? ref.shareKind : null,
  }).topicKey;
}

export function mapRelationshipSkip(status: string): string | null {
  if (status === 'active') return null;
  if (status === 'ended_by_user' || status === 'archived') return 'RELATIONSHIP_ENDED';
  if (status === 'paused_by_user') return 'RELATIONSHIP_PAUSED';
  return 'RELATIONSHIP_NOT_ACTIVE';
}

export interface ParsedProactiveOutput {
  content: string;
  raw: string;
  provenance: ReturnType<typeof normalizeAssistantOutput>['provenance'];
}

function parseProactiveOutputInternal(text: string): ParsedProactiveOutput | null {
  let t = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  let json: unknown;
  try {
    json = JSON.parse(t);
  } catch {
    return null;
  }
  const parsed = z.object({ message: z.string() }).safeParse(json);
  if (!parsed.success) return null;
  const rawMessage = parsed.data.message.trim();
  const normalized = normalizeAssistantOutput(rawMessage);
  const content = normalized.content.trim();
  if (content.length < 1 || content.length > 500) return null;
  return { content, raw: rawMessage, provenance: normalized.provenance };
}

/** 解析主动消息 JSON：{"message":"..."}，规范正文 trim 后 1..500 字。 */
export function parseProactiveOutput(text: string): string | null {
  return parseProactiveOutputInternal(text)?.content ?? null;
}

export function parseProactiveOutputDetailed(text: string): ParsedProactiveOutput | null {
  return parseProactiveOutputInternal(text);
}

type DbLike = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

function poolDb(): DbLike {
  return {
    query: async (text: string, params?: unknown[]) => {
      const res = await query(text, params);
      return { rows: res.rows as Record<string, unknown>[], rowCount: res.rowCount };
    },
  };
}

async function writeSkipAudit(
  db: DbLike,
  tenantId: string,
  userId: string,
  agentId: string,
  jobId: string,
  reasonCode: string,
  correlationId: string | null,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await writeAudit(db as never, {
    tenantId,
    actorType: 'agent_runtime',
    actorId: 'proactive',
    action: 'proactive.message.skipped',
    targetType: 'user',
    targetId: userId,
    outcome: 'denied',
    reasonCode,
    correlationId,
    metadata: { jobId, agentId, ...(metadata ?? {}) },
  });
}

interface GateResult {
  skip: string | null;
  settings: ProactiveSettings;
}

async function checkGates(
  db: DbLike,
  tenantId: string,
  agentId: string,
  userId: string,
  now: Date,
  topicKey?: string | null,
): Promise<GateResult> {
  // 事务内调用时 db 是事务 client，保证与写入同一可见性快照。
  const settingsRow = await db.query(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='proactive' LIMIT 1`,
    [tenantId],
  );
  const settings = normalizeProactiveSettings(settingsRow.rows[0]?.value);
  if (!settings.enabled) return { skip: 'DISABLED', settings };
  // M14：联系控制优先级高于静默/日预算/最小间隔；暂停/减少不消耗频率计数。
  if (topicKey !== undefined) {
    const blocked = await getActiveContactControlBlock(
      db as never,
      tenantId,
      agentId,
      userId,
      topicKey,
    );
    if (blocked) return { skip: blocked, settings };
  }
  if (isQuietHours(now, settings.quietHours)) return { skip: 'QUIET_HOURS', settings };
  const rel = await db.query(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
    [tenantId, agentId, userId],
  );
  const relSkip = mapRelationshipSkip(String(rel.rows[0]?.status ?? 'active'));
  if (relSkip) return { skip: relSkip, settings };

  const range = localDayRangeUtc(now, settings.quietHours.timezone);
  const dayCount = await db.query(
    `SELECT count(*)::int AS cnt FROM events
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND event_type='proactive.message.created'
       AND occurred_at >= $4 AND occurred_at < $5`,
    [tenantId, agentId, userId, range.start, range.end],
  );
  const cnt = Number(dayCount.rows[0]?.cnt ?? 0);
  if (cnt >= settings.dailyLimit) return { skip: 'DAILY_LIMIT', settings };

  if (settings.minIntervalMinutes > 0) {
    const last = await db.query(
      `SELECT occurred_at FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type='proactive.message.created'
       ORDER BY occurred_at DESC LIMIT 1`,
      [tenantId, agentId, userId],
    );
    const lastAt = last.rows[0]?.occurred_at ? new Date(last.rows[0].occurred_at as string | Date) : null;
    if (lastAt && now.getTime() - lastAt.getTime() < settings.minIntervalMinutes * 60_000) {
      return { skip: 'MIN_INTERVAL', settings };
    }
  }
  return { skip: null, settings };
}

interface BehaviorSkipPlan {
  reasonCode: string;
  candidateState: 'deferred' | 'closed' | 'expired';
  nextReviewAt: Date | null;
  reservationState: 'released';
}

async function planBehaviorSkip(
  db: DbLike,
  candidate: BehaviorCandidateRow,
  settings: ProactiveSettings | null,
  rawReason: string,
  now: Date,
): Promise<BehaviorSkipPlan> {
  const expiresAt = new Date(candidate.expires_at);
  const reasonCode = rawReason === 'DISABLED' ? BEHAVIOR_REASONS.AUTONOMY_DISABLED : rawReason;
  if (!settings) {
    return { reasonCode, candidateState: 'closed', nextReviewAt: null, reservationState: 'released' };
  }
  const tz = settings.quietHours.timezone;
  if (rawReason === 'QUIET_HOURS') {
    const end = nextQuietEnd(now, tz, settings.quietHours.start, settings.quietHours.end);
    return {
      reasonCode,
      candidateState: 'deferred',
      nextReviewAt: capReviewAt(now, end, expiresAt),
      reservationState: 'released',
    };
  }
  if (rawReason === 'MIN_INTERVAL') {
    const last = await db.query(
      `SELECT occurred_at FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type='proactive.message.created'
       ORDER BY occurred_at DESC LIMIT 1`,
      [candidate.tenant_id, candidate.agent_id, candidate.user_id],
    );
    const lastAt = last.rows[0]?.occurred_at ? new Date(last.rows[0].occurred_at as string | Date) : null;
    const next = lastAt
      ? new Date(lastAt.getTime() + Math.max(1, settings.minIntervalMinutes) * 60_000)
      : new Date(now.getTime() + Math.max(1, settings.minIntervalMinutes) * 60_000);
    return {
      reasonCode,
      candidateState: 'deferred',
      nextReviewAt: capReviewAt(now, next, expiresAt),
      reservationState: 'released',
    };
  }
  if (rawReason === 'DAILY_LIMIT' || rawReason === 'BUDGET_EXHAUSTED') {
    const range = localDayRangeUtc(now, tz);
    return {
      reasonCode,
      candidateState: 'deferred',
      nextReviewAt: capReviewAt(now, range.end, expiresAt),
      reservationState: 'released',
    };
  }
  return { reasonCode, candidateState: 'closed', nextReviewAt: null, reservationState: 'released' };
}

export async function runProactiveMessage(
  tenantId: string,
  input: {
    agentId: string;
    userId: string;
    jobId: string;
    /** M11：行为决策 ID（自动路径必填；手工/测试低级夹具也必须指向有效 contact 决策）。 */
    behaviorDecisionId?: string | null;
    correlationId?: string | null;
    /**
     * 仅用于模型调用前的前置检查/入口时间，不会控制最终事务复检时间。
     * 只传 now 时，最终事务仍使用系统 clockNow()；需要控制最终事务时间请注入 clock。
     */
    now?: Date;
    /**
     * 可注入时钟：入口取开始时间；最终事务在拿到 advisory lock 后重新取执行时时间，
     * 若等锁期间跨窗口/午夜，会重算窗口、幂等键并继续锁定新窗口直到稳定。
     */
    clock?: () => Date;
    observationId?: string | null;
    eventId?: string | null;
    goalId?: string | null;
    interestId?: string | null;
  },
): Promise<ProactiveOutcome> {
  const currentClock = (): Date => (input.clock ? input.clock() : clockNow());
  const now = input.now ?? currentClock();
  const { agentId, userId, jobId } = input;
  const correlationId = input.correlationId ?? null;
  const db = poolDb();
  const behaviorDecisionId = input.behaviorDecisionId && isUuid(input.behaviorDecisionId) ? input.behaviorDecisionId : null;
  let bCandidate: BehaviorCandidateRow | null = null;
  let bExecution: BehaviorExecutionRow | null = null;
  let contactTopicKey: string | null = null;
  let contextPlan: ProactiveContextPlan | null = null;
  let bSettings: ProactiveSettings | null = null;

  const applyBehaviorOutcome = async (
    args: {
      state: 'running' | 'succeeded' | 'skipped' | 'failed' | 'unknown_external_outcome';
      reasonCode: string;
      candidateState?: 'deferred' | 'closed' | 'expired';
      nextReviewAt?: Date | null;
      reservationState?: 'consumed' | 'released' | 'keep';
      messageId?: string | null;
    },
    txClient?: { query: (text: string, params?: unknown[]) => Promise<unknown> },
    at: Date = now,
  ): Promise<void> => {
    if (!behaviorDecisionId) return;
    const payload = {
      tenantId,
      decisionId: behaviorDecisionId,
      executor: 'proactive_message' as const,
      state: args.state,
      reasonCode: args.reasonCode,
      candidateState: args.candidateState,
      nextReviewAt: args.nextReviewAt ?? null,
      reservationState: args.reservationState,
      messageId: args.messageId ?? null,
    };
    if (txClient) {
      await recordBehaviorExecutionOutcomeInTx(txClient as never, payload, at);
    } else {
      await recordBehaviorExecutionOutcome(payload, at);
    }
  };

  const skip = async (reasonCode: string, extra?: Record<string, unknown>): Promise<ProactiveOutcome> => {
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, reasonCode, correlationId, extra);
    if (bCandidate && bExecution) {
      const plan = await planBehaviorSkip(db, bCandidate, bSettings, reasonCode, now);
      await applyBehaviorOutcome({
        state: 'skipped',
        reasonCode: plan.reasonCode,
        candidateState: plan.candidateState,
        nextReviewAt: plan.nextReviewAt,
        reservationState: plan.reservationState,
      });
    }
    return { status: 'skipped', reasonCode };
  };
  const fail = async (reasonCode: string, error: string, at: Date = now): Promise<ProactiveOutcome> => {
    await writeAudit(db as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'proactive',
      action: 'proactive.message',
      targetType: 'user',
      targetId: userId,
      outcome: 'failure',
      reasonCode,
      correlationId,
      metadata: { jobId, agentId, error: error.slice(0, 200) },
    });
    if (bCandidate && bExecution) {
      await applyBehaviorOutcome(
        {
          state: 'failed',
          reasonCode,
          candidateState: 'closed',
          reservationState: 'released',
        },
        undefined,
        at,
      );
    }
    return { status: 'failed', reasonCode, error };
  };

  if (!isUuid(agentId) || !isUuid(userId)) return fail('INVALID_ARGUMENT', 'agentId/userId 非法');

  // M11：没有有效 behaviorDecisionId 的自动执行 Job 不执行、不产生消息。
  if (!behaviorDecisionId) {
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, 'BEHAVIOR_DECISION_REQUIRED', correlationId);
    return { status: 'skipped', reasonCode: 'BEHAVIOR_DECISION_REQUIRED' };
  }
  const loaded = await loadBehaviorExecutionByDecisionId(db as never, tenantId, behaviorDecisionId);
  if (
    !loaded ||
    loaded.execution.executor !== 'proactive_message' ||
    loaded.candidate.agent_id !== agentId ||
    loaded.candidate.user_id !== userId
  ) {
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, 'BEHAVIOR_EXECUTION_INVALID', correlationId);
    return { status: 'skipped', reasonCode: 'BEHAVIOR_EXECUTION_INVALID' };
  }
  bCandidate = loaded.candidate;
  bExecution = loaded.execution;
  contactTopicKey = resolveCandidateTopicKey(bCandidate);
  if (['succeeded', 'skipped', 'failed', 'unknown_external_outcome'].includes(bExecution.state)) {
    if (bExecution.state === 'succeeded' && bExecution.message_id) {
      return { status: 'duplicate', messageId: bExecution.message_id };
    }
    return { status: 'skipped', reasonCode: bExecution.reason_code ?? 'EXECUTION_FINISHED' };
  }
  if (bCandidate.state !== 'dispatched') {
    const reason = bCandidate.state === 'expired' ? BEHAVIOR_REASONS.CANDIDATE_EXPIRED : 'BEHAVIOR_EXECUTION_INVALID';
    // P1-01A：执行器发现非 dispatched（含终态）时先幂等收敛 execution，不能只写审计后提前返回。
    await applyBehaviorOutcome({
      state: 'skipped',
      reasonCode: reason,
      candidateState: bCandidate.state === 'expired' ? 'expired' : 'closed',
      reservationState: 'released',
    });
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, reason, correlationId);
    return { status: 'skipped', reasonCode: reason };
  }
  if (new Date(bCandidate.expires_at).getTime() <= now.getTime()) {
    await applyBehaviorOutcome({
      state: 'skipped',
      reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
      candidateState: 'expired',
      reservationState: 'released',
    });
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, 'CANDIDATE_EXPIRED', correlationId);
    return { status: 'skipped', reasonCode: 'CANDIDATE_EXPIRED' };
  }
  await applyBehaviorOutcome({ state: 'running', reasonCode: 'CONTACT_RUNNING' });

  // 作用域：用户属于租户且 Agent 属于租户且未停用/归档。
  const scope = await query(
    `SELECT u.id AS user_id, u.username, a.id AS agent_id
     FROM users u JOIN agents a ON a.tenant_id = u.tenant_id
     WHERE u.id=$1 AND a.id=$2 AND u.tenant_id=$3
       AND u.disabled_at IS NULL AND a.archived_at IS NULL LIMIT 1`,
    [userId, agentId, tenantId],
  );
  if (!scope.rows[0]) return skip('SCOPE_MISMATCH');
  const userName = String(scope.rows[0].username ?? '');

  // 执行前复检（不满足则不调用模型，直接审计 skip + 释放预留）。
  const pre = await checkGates(db, tenantId, agentId, userId, now, contactTopicKey);
  bSettings = pre.settings;
  if (pre.skip) return skip(pre.skip);
  // M14：研究分享候选在调用模型前先校验问题终端状态/版本/归属/private，已陈旧则直接跳过。
  contextPlan = await loadProactiveContextPlan(db, {
    tenantId,
    agentId,
    userId,
    candidate: bCandidate,
  });
  if (contextPlan.stale) {
    return skip(contextPlan.reasonCode ?? 'RESEARCH_SHARE_STALE');
  }

  const dateKey = localDateKey(now, pre.settings.quietHours.timezone);
  const window = computeProactiveWindow(now.getTime(), pre.settings.minIntervalMinutes);
  const suffix = proactiveDedupeSuffix(tenantId, agentId, userId, dateKey, window);
  const createdKey = `proactive-created:${suffix}`;
  const existed = await query(`SELECT aggregate_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`, [
    tenantId,
    createdKey,
  ]);
  if (existed.rows[0]) {
    await applyBehaviorOutcome({
      state: 'skipped',
      reasonCode: BEHAVIOR_REASONS.EXECUTION_SKIPPED,
      candidateState: 'closed',
      reservationState: 'released',
    });
    return { status: 'duplicate', messageId: String(existed.rows[0].aggregate_id) };
  }

  const unified = getConfig().CONTEXT_ENGINE === 'unified';
  let resolvedTrigger: Awaited<ReturnType<typeof resolveProactiveTrigger>> | null = null;
  if (unified) {
    resolvedTrigger = await resolveProactiveTrigger({
      tenantId,
      agentId,
      userId,
      observationId: input.observationId ?? null,
      eventId: input.eventId ?? null,
      goalId: input.goalId ?? null,
      interestId: input.interestId ?? null,
    });
    if (!resolvedTrigger.ok || !resolvedTrigger.trigger) {
      return skip(resolvedTrigger.reasonCode ?? 'NO_TRIGGER', {
        triggerResolution: resolvedTrigger.reasonCode ?? 'NO_TRIGGER',
        detail: resolvedTrigger.detail ?? null,
      });
    }
  }

  try {
    await preflightCapability(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'proactive',
        source: 'proactive.message',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      'llm.chat',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      return skip('CONSENT_REQUIRED');
    }
    return fail('PROVIDER_UNAVAILABLE', err instanceof Error ? err.message : String(err));
  }

  // 选取或按需创建唯一规范会话（统一走 ensureCanonicalConversation，排除已合并旧会话）。
  const canonical = await ensureCanonicalConversation(tenantId, agentId, userId, '主动关心');
  const conversationId = String(canonical.id);
  let goalId: string | null = null;
  let reason: string;
  let messages: ReturnType<typeof buildProactiveMessages>;

  if (unified && resolvedTrigger?.trigger) {
    const ctx = await buildUnifiedProactiveContext({
      tenantId,
      agentId,
      userId,
      userName,
      conversationId,
      trigger: resolvedTrigger.trigger,
      detail: resolvedTrigger.detail,
    });
    goalId =
      resolvedTrigger.trigger.kind === 'goal'
        ? resolvedTrigger.trigger.goalId
        : ctx.goals[0]?.id ?? null;
    reason = ctx.reason;
    messages = buildProactiveMessages({
      userName: ctx.userName,
      goals: ctx.goals,
      interests: ctx.interests,
      recentMessages: ctx.recentMessages,
      reason: ctx.reason,
      anchorText: ctx.anchorText,
      ...(contextPlan?.share ? { shareData: contextPlan.share } : {}),
    });
  } else {
    // legacy：保留 M8.2 之前的查询与 prompt 结构。
    const [goalsRes, interestsRes, recentRes] = await Promise.all([
      query(
        `SELECT id, title FROM goals
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active' AND deleted_at IS NULL
         ORDER BY priority DESC, updated_at DESC LIMIT 3`,
        [tenantId, agentId, userId],
      ),
      query(
        `SELECT id, display_name FROM interest_profiles
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state NOT IN ('archived','dormant')
         ORDER BY updated_at DESC LIMIT 3`,
        [tenantId, agentId, userId],
      ),
      query(
        `SELECT role, content FROM messages
         WHERE tenant_id=$1 AND conversation_id=$2 AND deleted_at IS NULL AND role IN ('user','assistant')
         ORDER BY created_at DESC LIMIT 8`,
        [tenantId, conversationId],
      ),
    ]);
    const goals = (goalsRes.rows as { id: string; title: string }[]).map((g) => ({ id: g.id, title: g.title }));
    const interests = (interestsRes.rows as { id: string; display_name: string }[]).map((i) => ({
      id: i.id,
      displayName: i.display_name,
    }));
    const recentMessages = (recentRes.rows as { role: string; content: string }[])
      .reverse()
      .map((m) => ({ role: m.role, content: messageContentForPromptSlice(m.role, m.content, 300) }));
    goalId = goals[0]?.id ?? null;
    reason = goalId ? 'goal_followup' : interests[0] ? 'interest_review' : 'check_in';
    messages = buildProactiveMessages({
      userName,
      goals,
      interests,
      recentMessages,
      reason,
      ...(contextPlan?.share ? { shareData: contextPlan.share } : {}),
    });
  }
  const started = Date.now();
  let res;
  try {
    res = await completeChat(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'proactive',
        usageTaskType: 'proactive_message',
        source: 'proactive.message',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      { messages, taskType: 'proactive', timeoutMs: 30000 },
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'LLM_CALL_FAILED';
    return fail(code, err instanceof Error ? err.message : String(err), currentClock());
  }
  void started;

  const parsedProactive = parseProactiveOutputDetailed(res.text);
  const content = parsedProactive?.content ?? null;
  if (!content || !parsedProactive) return fail('INVALID_PROACTIVE_OUTPUT', '主动消息输出不是合法 JSON 或为空/超长', currentClock());
  const proactiveOutputMeta = {
    outputProvenance: {
      version: parsedProactive.provenance.version,
      origin: parsedProactive.provenance.origin,
      strippedHeaderCount: parsedProactive.provenance.strippedHeaderCount,
      strippedHeaderKinds: parsedProactive.provenance.headers.map((h) => h.kind),
      rawLength: parsedProactive.provenance.rawLength,
      canonicalLength: parsedProactive.provenance.canonicalLength,
      rawStored: false,
    },
  };

  // 写前事务：锁 + 复检 + 幂等 + 先写 requested 审计/事件，再写消息与 created 事件。
  try {
    const result = await withTransaction(async (client) => {
      // 取锁写库前最后确认后台任务仍有效；取消后的迟到模型输出不创建主动消息。
      assertCurrentJobActive();
      // M14：锁顺序统一为 contact-control 用户锁 → 频率窗口锁 → execution/candidate 行锁。
      // 联系控制创建/恢复也先取该用户锁，保证最终复检看到的控制状态在写入期间稳定。
      await lockContactControl(client, tenantId, agentId, userId);
      // P1-02：最终事务在 advisory lock 内重新取执行时时间；入口 now 只用于模型调用前的前置检查。
      // 等锁期间若跨窗口/午夜，需要重算窗口与幂等键，并继续锁定新窗口直到锁与最终时间一致。
      const timezoneSettings = await getProactiveSettings(tenantId, client);
      const suffixAt = (at: Date) => {
        const dateKey = localDateKey(at, timezoneSettings.quietHours.timezone);
        const window = computeProactiveWindow(at.getTime(), timezoneSettings.minIntervalMinutes);
        return { dateKey, window, suffix: proactiveDedupeSuffix(tenantId, agentId, userId, dateKey, window) };
      };
      let finalNow = currentClock();
      let finalClock = suffixAt(finalNow);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const lockedSuffix = finalClock.suffix;
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`proactive:${lockedSuffix}`]);
        const lockedAt = currentClock();
        const lockedClock = suffixAt(lockedAt);
        finalNow = lockedAt;
        finalClock = lockedClock;
        if (lockedClock.suffix === lockedSuffix) break;
        if (attempt === 7) throw new Error('PROACTIVE_WINDOW_LOCK_UNSTABLE');
      }
      const finalDateKey = finalClock.dateKey;
      const finalWindow = finalClock.window;
      const finalSuffix = finalClock.suffix;
      const finalCreatedKey = `proactive-created:${finalSuffix}`;
      const finalRequestedKey = `proactive-requested:${finalSuffix}`;
      const txDb: DbLike = {
        query: async (text: string, params?: unknown[]) => {
          const r = await client.query(text, params);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount };
        },
      };
      const execLock = await client.query<BehaviorExecutionRow>(
        `SELECT * FROM behavior_executions WHERE tenant_id=$1 AND decision_id=$2 FOR UPDATE`,
        [tenantId, behaviorDecisionId],
      );
      const candLock = await client.query<BehaviorCandidateRow>(
        `SELECT * FROM behavior_candidates WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [tenantId, bCandidate!.id],
      );
      const lockedExec = execLock.rows[0];
      const lockedCand = candLock.rows[0];
      if (!lockedExec || !lockedCand) {
        return { kind: 'skipped' as const, reasonCode: 'BEHAVIOR_EXECUTION_INVALID' };
      }
      if (['succeeded', 'skipped', 'failed', 'unknown_external_outcome'].includes(lockedExec.state)) {
        if (lockedExec.state === 'succeeded' && lockedExec.message_id) {
          return { kind: 'duplicate' as const, messageId: lockedExec.message_id };
        }
        return { kind: 'skipped' as const, reasonCode: lockedExec.reason_code ?? 'EXECUTION_FINISHED' };
      }
      if (lockedCand.state !== 'dispatched') {
        const reason = lockedCand.state === 'expired' ? BEHAVIOR_REASONS.CANDIDATE_EXPIRED : 'BEHAVIOR_EXECUTION_INVALID';
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: reason,
            candidateState: lockedCand.state === 'expired' ? 'expired' : 'closed',
            reservationState: 'released',
          },
          finalNow,
        );
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, reason, correlationId, { phase: 'final' });
        return { kind: 'skipped' as const, reasonCode: reason };
      }
      if (new Date(lockedCand.expires_at).getTime() <= finalNow.getTime()) {
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
            candidateState: 'expired',
            reservationState: 'released',
          },
          finalNow,
        );
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, 'CANDIDATE_EXPIRED', correlationId, {
          phase: 'final',
        });
        return { kind: 'skipped' as const, reasonCode: 'CANDIDATE_EXPIRED' };
      }
      const already = await client.query(
        `SELECT aggregate_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
        [tenantId, finalCreatedKey],
      );
      if (already.rows[0]) {
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: BEHAVIOR_REASONS.EXECUTION_SKIPPED,
            candidateState: 'closed',
            reservationState: 'released',
          },
          finalNow,
        );
        return { kind: 'duplicate' as const, messageId: String(already.rows[0].aggregate_id) };
      }
      // 最终复检（模型调用期间开关/关系/联系控制/频控可能变化）；统一使用 finalNow。
      const gate = await checkGates(txDb, tenantId, agentId, userId, finalNow, contactTopicKey);
      if (gate.skip) {
        const plan = await planBehaviorSkip(txDb, lockedCand, gate.settings, gate.skip, finalNow);
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: plan.reasonCode,
            candidateState: plan.candidateState,
            nextReviewAt: plan.nextReviewAt,
            reservationState: plan.reservationState,
          },
          finalNow,
        );
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, gate.skip, correlationId, { phase: 'final' });
        return { kind: 'skipped' as const, reasonCode: gate.skip };
      }
      const consent = await findActiveConsent(tenantId, userId, 'cloud.llm', { cloud: true }, client);
      if (!consent) {
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: BEHAVIOR_REASONS.CONSENT_REQUIRED,
            candidateState: 'closed',
            reservationState: 'released',
          },
          finalNow,
        );
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, 'CONSENT_REQUIRED', correlationId, {
          phase: 'final',
        });
        return { kind: 'skipped' as const, reasonCode: 'CONSENT_REQUIRED' };
      }
      const finalPlan = await loadProactiveContextPlan(txDb, {
        tenantId,
        agentId,
        userId,
        candidate: lockedCand,
      });
      if (finalPlan.stale) {
        const staleReason = finalPlan.reasonCode ?? BEHAVIOR_REASONS.RESEARCH_SHARE_STALE;
        await recordBehaviorExecutionOutcomeInTx(
          client,
          {
            tenantId,
            decisionId: behaviorDecisionId,
            executor: 'proactive_message',
            state: 'skipped',
            reasonCode: staleReason,
            candidateState: 'closed',
            reservationState: 'released',
          },
          finalNow,
        );
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, staleReason, correlationId, {
          phase: 'final',
          topicKey: contactTopicKey,
        });
        return { kind: 'skipped' as const, reasonCode: staleReason };
      }
      const finalContext: ProactiveContextDTO = finalPlan.context;
      const contextMeta = {
        topicKey: finalContext.topicKey,
        topicLabel: finalContext.topicLabel,
        whyNow: finalContext.whyNow,
        source: finalContext.source,
        ...(finalContext.shareKind ? { shareKind: finalContext.shareKind } : {}),
      };
      const messageId = newId();
      // 写消息前先写审计与事件 proactive.message.requested。
      await writeAudit(client, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'proactive',
        action: 'proactive.message.requested',
        targetType: 'conversation',
        targetId: conversationId,
        outcome: 'success',
        correlationId,
        metadata: {
          jobId,
          agentId,
          userId,
          goalId,
          reason,
          contentLength: content.length,
          ...contextMeta,
        },
      });
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'proactive.message.requested',
        aggregateType: 'message',
        aggregateId: messageId,
        aggregateVersion: 1,
        idempotencyKey: finalRequestedKey,
        payload: { messageId, conversationId, goalId, reason, jobId, proactiveContext: finalContext },
      });
      await client.query(
        `INSERT INTO messages(
           id, tenant_id, conversation_id, role, content, meta, reply_to_message_id, created_at
         ) VALUES ($1,$2,$3,'assistant',$4,$5,NULL,$6)`,
        [
          messageId,
          tenantId,
          conversationId,
          content,
          JSON.stringify({ proactive: true, goalId, reason, jobId, proactiveContext: finalContext, ...proactiveOutputMeta }),
          finalNow,
        ],
      );
      await client.query(`UPDATE conversations SET updated_at=$3 WHERE id=$1 AND tenant_id=$2`, [
        conversationId,
        tenantId,
        finalNow,
      ]);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'proactive.message.created',
        aggregateType: 'message',
        aggregateId: messageId,
        aggregateVersion: 1,
        idempotencyKey: finalCreatedKey,
        payload: { messageId, conversationId, goalId, reason, jobId, proactiveContext: finalContext },
      });
      await recordBehaviorExecutionOutcomeInTx(
        client,
        {
          tenantId,
          decisionId: behaviorDecisionId,
          executor: 'proactive_message',
          state: 'succeeded',
          reasonCode: BEHAVIOR_REASONS.CONTACT_SENT,
          candidateState: 'closed',
          reservationState: 'consumed',
          messageId,
        },
        finalNow,
      );
      return { kind: 'created' as const, messageId };
    });
    if (result.kind === 'skipped') {
      return { status: 'skipped', reasonCode: result.reasonCode };
    }
    if (result.kind === 'duplicate') {
      return { status: 'duplicate', messageId: result.messageId };
    }
    return { status: 'created', messageId: result.messageId, conversationId, reasonCode: null };
  } catch (err) {
    return fail('PROACTIVE_WRITE_FAILED', err instanceof Error ? err.message : String(err), currentClock());
  }
}

/** 给 HTTP 未读红点使用：最近一条主动消息（限当前租户/Agent/用户）。 */
export async function getLatestProactiveMessage(
  tenantId: string,
  agentId: string | null,
  userId: string,
): Promise<{ id: string; conversationId: string; createdAt: string } | null> {
  if (!agentId) return null;
  const { rows } = await query<{ id: string; conversation_id: string; created_at: Date }>(
    `SELECT m.id, m.conversation_id, m.created_at
     FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3
       AND c.deleted_at IS NULL AND m.deleted_at IS NULL
       AND (m.meta->>'proactive') = 'true'
     ORDER BY m.created_at DESC LIMIT 1`,
    [tenantId, agentId, userId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    conversationId: r.conversation_id,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export { getProactiveSettings };
