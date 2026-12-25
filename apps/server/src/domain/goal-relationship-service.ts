import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { classifyInterestOwnership, type InterestSourceKind } from './interest-ownership.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { assertRelationshipTransition, type RelationshipStatus } from '../autonomy/relationship-guards.js';
import { cleanupProactiveQueueForRelationshipInTx } from './contact-control-service.js';
import { enqueueJob } from '../jobs/queue.js';
import { now as clockNow } from '../lib/clock.js';

export const GOAL_COLUMNS = `id, tenant_id, agent_id, user_id, origin, state, title, description,
  success_criteria, constraints, priority, resource_budget, evidence_refs,
  dependency_goal_ids, due_at, next_plan_at, planning_mode, first_plan_at, plan_version, plan_attempt,
  last_plan_at, last_plan_status, last_plan_reason, last_plan_summary,
  motivation, initiated_by, interest_refs, version, created_at, updated_at`;

export type StoredGoalPlanningMode = 'legacy' | 'record' | 'now_once' | 'scheduled_once';

export interface NormalizedGoalPlanning {
  planningMode: StoredGoalPlanningMode;
  firstPlanAt: Date | null;
  dueAt: Date | null;
  nextPlanAt: Date | null;
}

/** M15.2 A2：按用户时区转换后的 UTC 输入校验规划时机；旧客户端缺省保持原行为。 */
export function normalizeGoalPlanningInput(
  input: { planningMode?: 'record' | 'now' | 'scheduled'; firstPlanAt?: string; dueAt?: string | null },
  now: Date = new Date(),
): NormalizedGoalPlanning {
  const due = input.dueAt ? new Date(input.dueAt) : null;
  if (due && Number.isNaN(due.getTime())) throw AppError.validation('截止时间格式无效');
  if (!input.planningMode) {
    // 旧客户端：有 dueAt 时按原 COALESCE(next_plan_at,due_at) 行为，由 dueAt 触发；无时间不调度。
    return { planningMode: 'legacy', firstPlanAt: null, dueAt: due, nextPlanAt: due };
  }
  if (due && due.getTime() <= now.getTime()) throw AppError.validation('截止时间必须晚于当前时间');
  if (input.planningMode === 'record') {
    return { planningMode: 'record', firstPlanAt: null, dueAt: due, nextPlanAt: null };
  }
  if (input.planningMode === 'now') {
    return { planningMode: 'now_once', firstPlanAt: now, dueAt: due, nextPlanAt: now };
  }
  if (!input.firstPlanAt) throw AppError.validation('指定时间规划需要提供 firstPlanAt');
  const first = new Date(input.firstPlanAt);
  if (Number.isNaN(first.getTime())) throw AppError.validation('规划时间格式无效');
  if (first.getTime() <= now.getTime()) throw AppError.validation('规划时间必须晚于当前时间；如需立即执行请选择“现在规划一次”');
  if (due && first.getTime() > due.getTime()) throw AppError.validation('规划时间不能晚于截止时间');
  return { planningMode: 'scheduled_once', firstPlanAt: first, dueAt: due, nextPlanAt: first };
}

export function goalPlanJobKey(goalId: string, planVersion: number, triggerAt: Date, attempt = 0): string {
  const base = `goal.plan:${goalId}:${planVersion}:${triggerAt.getTime()}`;
  return attempt > 0 ? `${base}:retry:${attempt}` : base;
}

export const INTEREST_COLUMNS = `id, tenant_id, agent_id, user_id, topic_key, display_name, state,
  affinity, curiosity, evidence_refs, exploration_count, last_explored_at,
  next_review_at, owner_type, owner_user_id, source_kind, version, created_at, updated_at,
  recommendation_state, last_recommended_at, attempt_count, effective_exploration_count,
  evidence_count, last_evidence_at, review_schedule_reason`;

export const REL_COLUMNS = `id, tenant_id, agent_id, user_id, status, communication_preferences,
  boundaries, shared_context_refs, commitments, last_interaction_at, version,
  created_at, updated_at`;

export const GOAL_TRANSITIONS: Record<string, string[]> = {
  proposed: ['evaluating', 'cancelled'],
  evaluating: ['active', 'rejected', 'cancelled'],
  active: ['paused', 'blocked', 'completed', 'abandoned', 'expired', 'cancelled'],
  paused: ['active', 'blocked', 'abandoned', 'expired', 'cancelled'],
  blocked: ['active', 'paused', 'abandoned', 'expired', 'cancelled'],
};

/** FIX-17：全部目标状态迁移事件（含 blocked/abandoned/expired/cancelled/rejected）。 */
export const GOAL_EVENTS: Record<string, string> = {
  proposed: 'goal.proposed',
  active: 'goal.activated',
  paused: 'goal.paused',
  blocked: 'goal.blocked',
  completed: 'goal.completed',
  abandoned: 'goal.abandoned',
  expired: 'goal.expired',
  cancelled: 'goal.cancelled',
  rejected: 'goal.rejected',
};

export const INTEREST_TRANSITIONS: Record<string, string[]> = {
  discovered: ['exploring', 'archived'],
  exploring: ['established', 'dormant', 'archived'],
  established: ['dormant', 'exploring', 'archived'],
  dormant: ['exploring', 'established', 'archived'],
  archived: ['discovered'],
};

export const REL_TRANSITIONS: Record<string, string[]> = {
  active: ['repair_pending', 'paused_by_user', 'ended_by_user'],
  repair_pending: ['active', 'paused_by_user', 'ended_by_user'],
  paused_by_user: ['active', 'ended_by_user'],
  ended_by_user: ['archived'],
  archived: [],
};

// ---------------- Goals ----------------

export async function listGoals(tenantId: string, agentId: string, userId?: string) {
  const params: unknown[] = [tenantId, agentId];
  let extra = '';
  if (userId) {
    extra = 'AND (user_id=$3 OR user_id IS NULL)';
    params.push(userId);
  }
  const { rows } = await query(
    `SELECT ${GOAL_COLUMNS} FROM goals
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL ${extra}
     ORDER BY priority DESC, updated_at DESC`,
    params,
  );
  return camelRows(rows);
}

export interface GoalTransitionParams {
  tenantId: string;
  agentId: string;
  userId?: string | null;
  goalId: string;
  toState: string;
  expectedVersion: number;
  correlationId?: string;
  actorType?: 'user' | 'agent_runtime' | 'system';
  /** 系统/运行时 actor 的审计标识（默认取 userId 或 actorType）。 */
  actorId?: string;
  /** 迁移原因（写入事件 payload，如 budget_exceeded）。 */
  reason?: string;
  /** 追加写入迁移事件 payload 的字段。 */
  eventPayload?: Record<string, unknown>;
}

/** 事务内目标状态迁移（供 REST 与提案应用共用）：FOR UPDATE + 状态机 + 事件 + 审计。 */
export async function transitionGoalInTx(
  client: pg.PoolClient,
  p: GoalTransitionParams,
): Promise<Record<string, unknown>> {
  const cur = await client.query<{ state: string; version: number; user_id: string | null }>(
    `SELECT state, version, user_id FROM goals
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL FOR UPDATE`,
    [p.goalId, p.tenantId, p.agentId],
  );
  if (!cur.rows[0]) throw AppError.notFound('目标不存在');
  // B1：归属校验（不泄露他人目标是否存在）。用户路径仅允许自己的目标；
  // 提案/运行时路径不得修改其他用户的目标（agent 级 user_id IS NULL 仍可被提案流程操作）。
  const goalOwner = cur.rows[0].user_id;
  if (p.actorType === 'user' || p.actorType === undefined) {
    if (goalOwner !== p.userId) throw AppError.notFound('目标不存在');
  } else if (goalOwner && p.userId && goalOwner !== p.userId) {
    throw AppError.notFound('目标不存在');
  }
  // 系统/运行时 actor 仅限当前 tenant+agent 作用域内的目标（上面 WHERE 已限定 tenant_id/agent_id）。
  if (cur.rows[0].version !== p.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '目标版本冲突，请刷新', {
      currentVersion: cur.rows[0].version,
    });
  }
  const allowed = GOAL_TRANSITIONS[cur.rows[0].state] ?? [];
  if (!allowed.includes(p.toState)) {
    throw AppError.validation(`目标不能从 ${cur.rows[0].state} 迁移到 ${p.toState}`);
  }
  const res = await client.query(
    `UPDATE goals SET state=$4, version=version+1, updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND version=$3
     RETURNING ${GOAL_COLUMNS}`,
    [p.goalId, p.tenantId, p.expectedVersion, p.toState],
  );
  if ((res.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '目标版本冲突');
  const eventType = GOAL_EVENTS[p.toState];
  if (eventType) {
    await appendEvent(client, {
      tenantId: p.tenantId,
      agentId: p.agentId,
      userId: p.userId,
      correlationId: p.correlationId ?? null,
      eventType,
      aggregateType: 'goal',
      aggregateId: p.goalId,
      aggregateVersion: p.expectedVersion + 1,
      payload: {
        fromState: cur.rows[0].state,
        toState: p.toState,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.eventPayload ?? {}),
      },
    });
  }
  await writeAudit(client, {
    tenantId: p.tenantId,
    actorType: p.actorType ?? 'user',
    actorId: p.actorId ?? p.userId ?? p.actorType ?? 'system',
    action: 'goal.transition',
    targetType: 'goal',
    targetId: p.goalId,
    outcome: 'success',
    metadata: { fromState: cur.rows[0].state, toState: p.toState, ...(p.reason ? { reason: p.reason } : {}) },
    correlationId: p.correlationId ?? null,
  });
  return camelRow(res.rows[0] as Record<string, unknown>);
}

export async function transitionGoal(
  tenantId: string,
  agentId: string,
  userId: string,
  goalId: string,
  toState: string,
  expectedVersion: number,
  correlationId?: string,
) {
  return withTransaction((client) =>
    transitionGoalInTx(client, {
      tenantId,
      agentId,
      userId,
      goalId,
      toState,
      expectedVersion,
      correlationId,
    }),
  );
}

/**
 * 用户明确创建目标（FIX-26）：遵守文档状态机 proposed → evaluating → active
 * （user_request 作为 origin 记录；用户确认创建即视为评估通过，最终返回 active 行）。
 */
export async function createUserGoal(
  tenantId: string,
  agentId: string,
  userId: string,
  input: {
    title: string;
    description?: string;
    priority?: number;
    dueAt?: string;
    planningMode?: 'record' | 'now' | 'scheduled';
    firstPlanAt?: string;
    timezone?: string;
    resourceBudget?: {
      maxModelCalls?: number;
      maxTokens?: number;
      maxCost?: number;
      maxDurationSeconds?: number;
    };
  },
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const id = newId();
    const now = clockNow();
    const plan = normalizeGoalPlanningInput(input, now);
    const inserted = await client.query(
      `INSERT INTO goals(
         id, tenant_id, agent_id, user_id, origin, state, title, description,
         priority, due_at, next_plan_at, planning_mode, first_plan_at, plan_version, plan_attempt,
         resource_budget, motivation, initiated_by, interest_refs
       ) VALUES ($1,$2,$3,$4,'user_request','proposed',$5,$6,$7,$8,$9,$10,$11,1,0,$12,'user_request','user','[]'::jsonb)
       RETURNING ${GOAL_COLUMNS}`,
      [
        id,
        tenantId,
        agentId,
        userId,
        input.title,
        input.description ?? '',
        input.priority ?? 0,
        plan.dueAt,
        plan.nextPlanAt,
        plan.planningMode,
        plan.firstPlanAt,
        JSON.stringify(input.resourceBudget ?? {}),
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'goal.proposed',
      aggregateType: 'goal',
      aggregateId: id,
      aggregateVersion: 1,
      payload: {
        origin: 'user_request',
        planningMode: plan.planningMode,
        firstPlanAt: plan.firstPlanAt?.toISOString() ?? null,
        dueAt: plan.dueAt?.toISOString() ?? null,
        nextPlanAt: plan.nextPlanAt?.toISOString() ?? null,
        timezone: input.timezone ?? null,
        planVersion: 1,
      },
    });
    // proposed(v1) -> evaluating(v2): 直接更新（状态机允许），随后走统一 transition 到 active。
    const evaluating = await client.query(
      `UPDATE goals SET state='evaluating', version=2, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND state='proposed' AND version=1
       RETURNING version`,
      [id, tenantId],
    );
    if ((evaluating.rowCount ?? 0) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '目标创建冲突');
    }
    const active = await transitionGoalInTx(client, {
      tenantId,
      agentId,
      userId,
      goalId: id,
      toState: 'active',
      expectedVersion: 2,
      correlationId,
    });
    // 显式“现在一次 / 指定一次”：在同一事务内写计划版本、事件与入队依据（按租户+目标+计划版本+触发时刻去重）。
    if (plan.nextPlanAt && (plan.planningMode === 'now_once' || plan.planningMode === 'scheduled_once')) {
      await enqueueJob(client, {
        tenantId,
        jobType: 'goal.plan',
        idempotencyKey: goalPlanJobKey(id, 1, plan.nextPlanAt),
        payload: {
          goalId: id,
          planVersion: 1,
          triggerAt: plan.nextPlanAt.toISOString(),
          attempt: 0,
        },
        aggregateId: id,
        partitionKey: `goal:${id}`,
        availableAt: plan.nextPlanAt,
      });
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId: correlationId ?? null,
        eventType: 'goal.plan.enqueued',
        aggregateType: 'goal',
        aggregateId: id,
        aggregateVersion: 3,
        payload: {
          planningMode: plan.planningMode,
          planVersion: 1,
          triggerAt: plan.nextPlanAt.toISOString(),
          basis: 'create',
        },
      });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'goal.create',
      targetType: 'goal',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        origin: 'user_request',
        initialState: inserted.rows[0]?.state ?? 'proposed',
        planningMode: plan.planningMode,
        nextPlanAt: plan.nextPlanAt?.toISOString() ?? null,
      },
    });
    return active;
  });
}

/** M15.2 A2：改期/切换规划时机；递增 plan_version 使旧任务在执行前失效，并在事务内写事件与新入队依据。 */
export async function updateUserGoalSchedule(
  tenantId: string,
  agentId: string,
  userId: string,
  goalId: string,
  input: {
    planningMode: 'record' | 'now' | 'scheduled';
    firstPlanAt?: string;
    dueAt?: string | null;
    expectedVersion: number;
  },
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<{ state: string; version: number; plan_version: number }>(
      `SELECT state, version, plan_version FROM goals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL FOR UPDATE`,
      [goalId, tenantId, agentId, userId],
    );
    if (!cur.rows[0]) throw AppError.notFound('目标不存在');
    if (cur.rows[0].version !== input.expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '目标版本冲突，请刷新', { currentVersion: cur.rows[0].version });
    }
    if (!['active', 'paused'].includes(cur.rows[0].state)) {
      throw AppError.validation(`目标状态 ${cur.rows[0].state} 不允许改期`);
    }
    const now = clockNow();
    const plan = normalizeGoalPlanningInput(input, now);
    const newPlanVersion = Number(cur.rows[0].plan_version) + 1;
    const upd = await client.query(
      `UPDATE goals
       SET planning_mode=$4, first_plan_at=$5, due_at=$6, next_plan_at=$7,
           plan_version=$8, plan_attempt=0, version=version+1, updated_at=$9
       WHERE id=$1 AND tenant_id=$2 AND version=$3
       RETURNING ${GOAL_COLUMNS}`,
      [goalId, tenantId, input.expectedVersion, plan.planningMode, plan.firstPlanAt, plan.dueAt, plan.nextPlanAt, newPlanVersion, now],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '目标版本冲突');
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'goal.schedule.updated',
      aggregateType: 'goal',
      aggregateId: goalId,
      aggregateVersion: input.expectedVersion + 1,
      payload: {
        planningMode: plan.planningMode,
        firstPlanAt: plan.firstPlanAt?.toISOString() ?? null,
        dueAt: plan.dueAt?.toISOString() ?? null,
        nextPlanAt: plan.nextPlanAt?.toISOString() ?? null,
        planVersion: newPlanVersion,
        invalidatedPlanVersion: cur.rows[0].plan_version,
      },
    });
    if (plan.nextPlanAt && cur.rows[0].state === 'active' && (plan.planningMode === 'now_once' || plan.planningMode === 'scheduled_once')) {
      await enqueueJob(client, {
        tenantId,
        jobType: 'goal.plan',
        idempotencyKey: goalPlanJobKey(goalId, newPlanVersion, plan.nextPlanAt),
        payload: { goalId, planVersion: newPlanVersion, triggerAt: plan.nextPlanAt.toISOString(), attempt: 0 },
        aggregateId: goalId,
        partitionKey: `goal:${goalId}`,
        availableAt: plan.nextPlanAt,
      });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'goal.schedule.update',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        planningMode: plan.planningMode,
        planVersion: newPlanVersion,
        nextPlanAt: plan.nextPlanAt?.toISOString() ?? null,
      },
    });
    return camelRow(upd.rows[0] as Record<string, unknown>);
  });
}

/** M15.2 A2：手动重试（沿用同一 plan_version + first_plan_at 逻辑执行标识，attempt 递增避免重复消费）。 */
export async function retryUserGoalPlan(
  tenantId: string,
  agentId: string,
  userId: string,
  goalId: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<{
      state: string;
      planning_mode: StoredGoalPlanningMode;
      first_plan_at: Date | null;
      plan_version: number;
      plan_attempt: number;
    }>(
      `SELECT state, planning_mode, first_plan_at, plan_version, plan_attempt FROM goals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL FOR UPDATE`,
      [goalId, tenantId, agentId, userId],
    );
    if (!cur.rows[0]) throw AppError.notFound('目标不存在');
    const g = cur.rows[0];
    if (g.state !== 'active') throw AppError.validation('只有 active 目标可以手动重试规划');
    if (g.planning_mode === 'record') {
      throw AppError.validation('“只记录”目标不会自行规划；请先改为现在或指定时间规划');
    }
    const now = clockNow();
    const triggerAt = g.first_plan_at ? new Date(g.first_plan_at) : now;
    const attempt = Number(g.plan_attempt ?? 0) + 1;
    await client.query(
      `UPDATE goals SET plan_attempt=$3, updated_at=$4 WHERE id=$1 AND tenant_id=$2`,
      [goalId, tenantId, attempt, now],
    );
    const enqueued = await enqueueJob(client, {
      tenantId,
      jobType: 'goal.plan',
      idempotencyKey: goalPlanJobKey(goalId, Number(g.plan_version), triggerAt, attempt),
      payload: {
        goalId,
        planVersion: Number(g.plan_version),
        triggerAt: triggerAt.toISOString(),
        attempt,
        manualRetry: true,
      },
      aggregateId: goalId,
      partitionKey: `goal:${goalId}`,
      availableAt: now,
    });
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'goal.plan.retry_requested',
      aggregateType: 'goal',
      aggregateId: goalId,
      aggregateVersion: Number(g.plan_version),
      payload: { planVersion: Number(g.plan_version), triggerAt: triggerAt.toISOString(), attempt, enqueued },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'goal.plan.retry',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { planVersion: Number(g.plan_version), triggerAt: triggerAt.toISOString(), attempt, enqueued },
    });
    return { goalId, enqueued, planVersion: Number(g.plan_version), triggerAt: triggerAt.toISOString(), attempt };
  });
}

// ---------------- Interests ----------------

export async function listInterests(tenantId: string, agentId: string, userId?: string) {
  const params: unknown[] = [tenantId, agentId];
  let extra = '';
  if (userId) {
    extra = 'AND (user_id=$3 OR user_id IS NULL)';
    params.push(userId);
  }
  const { rows } = await query(
    `SELECT ${INTEREST_COLUMNS} FROM interest_profiles
     WHERE tenant_id=$1 AND agent_id=$2 ${extra} ORDER BY updated_at DESC`,
    params,
  );
  return camelRows(rows);
}

export async function createInterest(
  tenantId: string,
  agentId: string,
  userId: string,
  input: {
    topicKey: string; displayName: string; evidenceRefs?: string[]; affinity?: number; curiosity?: number;
    /** 归属：用户自述/伙伴自主探索/共同约定；未知历史保留 unknown，不凭一次委托写成长期偏好。 */
    ownerType?: 'user' | 'agent' | 'joint';
    /** 来源细分：用户兴趣/用户委托/共同兴趣/自身兴趣/临时好奇。 */
    sourceKind?: InterestSourceKind;
    sourceText?: string;
  },
  correlationId?: string,
  client?: pg.PoolClient,
) {
  const run = async (c: pg.PoolClient) => {
    const id = newId();
    const sourceKind = classifyInterestOwnership({
      explicitSourceKind: input.sourceKind ?? null,
      ownerType: input.ownerType ?? null,
      text: input.sourceText ?? `${input.displayName} ${input.topicKey}`,
    });
    // 归属必须与来源一致：unknown 不能默认写成 agent/自身兴趣；只有显式 self_interest 才是主体自身兴趣。
    const derivedOwnerType: 'user' | 'agent' | 'joint' | 'unknown' = input.ownerType
      ?? (sourceKind === 'self_interest' ? 'agent'
        : sourceKind === 'user_interest' ? 'user'
          : sourceKind === 'joint_interest' ? 'joint'
            : 'unknown');
    // F024：校验并规范 evidenceRefs（拒绝空串、超长非法引用，仅接受结构化 ref 或 UUID，限制上限 50）。
    const VALID_EVIDENCE_REF_RE = /^[a-z0-9_.-]{1,40}:[a-zA-Z0-9_.:/-]{1,120}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uniqueEvidence = Array.from(
      new Set(
        (input.evidenceRefs ?? [])
          .filter((r): r is string => typeof r === 'string')
          .map((r) => r.trim())
          .filter((r) => r.length > 0 && r.length <= 160 && VALID_EVIDENCE_REF_RE.test(r)),
      ),
    ).slice(0, 50);
    const initialEvidenceCount = uniqueEvidence.length;
    // 初始回访不写死 1 天：有真实证据 3 天后复审；零证据 14 天后再尝试，避免空转消耗预算。
    const initialDays = initialEvidenceCount > 0 ? 3 : 14;
    const initialNextReviewAt = new Date(Date.now() + initialDays * 24 * 3600 * 1000);
    const initialReason = initialEvidenceCount > 0 ? 'initial_with_evidence' : 'initial_without_evidence';
    // F023：ON CONFLICT 合并已有与新增有效 evidence_refs 并重算去重后的 evidence_count，不再覆盖丢失旧证据；
    // F024：不以未知/冲突归属覆盖已确认 owner_type/source_kind。
    const { rows } = await c.query(
      `INSERT INTO interest_profiles(
         id, tenant_id, agent_id, user_id, topic_key, display_name, state,
         affinity, curiosity, evidence_refs, owner_type, owner_user_id, source_kind, next_review_at,
         attempt_count, effective_exploration_count, evidence_count, last_evidence_at, review_schedule_reason
       ) VALUES ($1,$2,$3,$4,$5,$6,'discovered',$7,$8,$9,$10,$11,$12,$13,0,0,$14,
                 CASE WHEN $14 > 0 THEN now() ELSE NULL END, $15)
       ON CONFLICT (tenant_id, agent_id, (COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid)), topic_key) DO UPDATE SET
         evidence_refs = COALESCE((
           SELECT jsonb_agg(DISTINCT v)
           FROM jsonb_array_elements_text(
             COALESCE(interest_profiles.evidence_refs, '[]'::jsonb) || COALESCE(EXCLUDED.evidence_refs, '[]'::jsonb)
           ) AS t(v)
           WHERE length(trim(v)) > 0
         ), '[]'::jsonb),
         evidence_count = COALESCE((
           SELECT count(DISTINCT v)::int
           FROM jsonb_array_elements_text(
             COALESCE(interest_profiles.evidence_refs, '[]'::jsonb) || COALESCE(EXCLUDED.evidence_refs, '[]'::jsonb)
           ) AS t(v)
           WHERE length(trim(v)) > 0
         ), interest_profiles.evidence_count),
         last_evidence_at = CASE WHEN EXCLUDED.evidence_count > 0 THEN now() ELSE interest_profiles.last_evidence_at END,
         owner_type = CASE WHEN interest_profiles.owner_type='unknown' AND EXCLUDED.owner_type <> 'unknown' THEN EXCLUDED.owner_type ELSE interest_profiles.owner_type END,
         owner_user_id = COALESCE(interest_profiles.owner_user_id, EXCLUDED.owner_user_id),
         source_kind = CASE WHEN interest_profiles.source_kind='unknown' AND EXCLUDED.source_kind <> 'unknown' THEN EXCLUDED.source_kind ELSE interest_profiles.source_kind END,
         affinity = CASE WHEN interest_profiles.source_kind='unknown' THEN GREATEST(interest_profiles.affinity, EXCLUDED.affinity) ELSE interest_profiles.affinity END,
         version = interest_profiles.version + 1,
         updated_at = now()
       RETURNING ${INTEREST_COLUMNS}`,
      [
        id,
        tenantId,
        agentId,
        userId,
        input.topicKey,
        input.displayName,
        input.affinity ?? 0.5,
        input.curiosity ?? 0.5,
        JSON.stringify(uniqueEvidence),
        derivedOwnerType,
        derivedOwnerType === 'unknown' ? null : userId,
        sourceKind,
        initialNextReviewAt,
        initialEvidenceCount,
        initialReason,
      ],
    );
    const row = camelRow(rows[0] as Record<string, unknown>);
    await appendEvent(c, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'interest.created',
      aggregateType: 'interest',
      aggregateId: row.id as string,
      aggregateVersion: Number(row.version ?? 1),
      payload: { topicKey: input.topicKey },
    });
    await writeAudit(c, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'interest.create',
      targetType: 'interest',
      targetId: row.id as string,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { topicKey: input.topicKey },
    });
    return row;
  };
  return client ? run(client) : withTransaction(run);
}

/** 兴趣状态迁移（FIX-27）：事务 + FOR UPDATE + 版本 CAS + rowCount + 事件 + 审计。 */
export async function transitionInterest(
  tenantId: string,
  agentId: string,
  userId: string,
  interestId: string,
  toState: string,
  expectedVersion: number,
  correlationId?: string,
  client?: pg.PoolClient,
) {
  const run = async (c: pg.PoolClient) => {
    const cur = await c.query<{ state: string; version: number; user_id: string | null }>(
      `SELECT state, version, user_id FROM interest_profiles
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND (user_id=$4 OR user_id IS NULL) FOR UPDATE`,
      [interestId, tenantId, agentId, userId],
    );
    if (!cur.rows[0]) throw AppError.notFound('兴趣不存在');
    if (cur.rows[0].version !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '兴趣版本冲突', {
        currentVersion: cur.rows[0].version,
      });
    }
    if (!(INTEREST_TRANSITIONS[cur.rows[0].state] ?? []).includes(toState)) {
      throw AppError.validation(`兴趣不能从 ${cur.rows[0].state} 迁移到 ${toState}`);
    }
    const { rows } = await c.query(
      `UPDATE interest_profiles SET state=$4, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND version=$3 AND (user_id=$5 OR user_id IS NULL)
       RETURNING ${INTEREST_COLUMNS}`,
      [interestId, tenantId, expectedVersion, toState, userId],
    );
    if ((rows.length ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '兴趣版本冲突');
    await appendEvent(c, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'interest.updated',
      aggregateType: 'interest',
      aggregateId: interestId,
      aggregateVersion: expectedVersion + 1,
      payload: { fromState: cur.rows[0].state, toState },
    });
    await writeAudit(c, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'interest.transition',
      targetType: 'interest',
      targetId: interestId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { fromState: cur.rows[0].state, toState },
    });
    return camelRow(rows[0] as Record<string, unknown>);
  };
  return client ? run(client) : withTransaction(run);
}

// ---------------- Relationship ----------------

export async function getOrCreateRelationship(
  tenantId: string,
  agentId: string,
  userId: string,
) {
  await query(
    `INSERT INTO relationship_states(id, tenant_id, agent_id, user_id)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (agent_id, user_id) DO NOTHING`,
    [newId(), tenantId, agentId, userId],
  );
  const { rows } = await query(
    `SELECT ${REL_COLUMNS} FROM relationship_states
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
    [tenantId, agentId, userId],
  );
  return camelRow(rows[0]!);
}

export interface RelationshipTransitionParams {
  tenantId: string;
  agentId: string;
  userId: string;
  toState: string;
  expectedVersion: number;
  correlationId?: string;
  actorType?: 'user' | 'agent_runtime' | 'system';
  /** M14：guard 用原因（如 no_reply/disagreement/ordinary_conflict）。 */
  reason?: string;
}

export async function transitionRelationshipInTx(
  client: pg.PoolClient,
  p: RelationshipTransitionParams,
): Promise<Record<string, unknown>> {
  const cur = await client.query<{ status: string; version: number }>(
    `SELECT status, version FROM relationship_states
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 FOR UPDATE`,
    [p.tenantId, p.agentId, p.userId],
  );
  if (!cur.rows[0]) throw AppError.notFound('关系状态不存在');
  if (cur.rows[0].version !== p.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '关系状态版本冲突', {
      currentVersion: cur.rows[0].version,
    });
  }
  const fromStatus = cur.rows[0].status;
  if (!(REL_TRANSITIONS[fromStatus] ?? []).includes(p.toState)) {
    throw AppError.validation(`关系不能从 ${fromStatus} 迁移到 ${p.toState}`);
  }
  const guardActor = p.actorType === 'agent_runtime' ? 'agent' : p.actorType === 'system' ? 'system' : 'user';
  const deniedReason = assertRelationshipTransition(
    fromStatus as RelationshipStatus,
    p.toState as RelationshipStatus,
    guardActor,
    p.reason,
  );
  if (deniedReason) throw AppError.validation(deniedReason);
  const res = await client.query(
    `UPDATE relationship_states SET status=$4, version=version+1,
            last_interaction_at=now(), updated_at=now()
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND version=$5
     RETURNING ${REL_COLUMNS}`,
    [p.tenantId, p.agentId, p.userId, p.toState, p.expectedVersion],
  );
  if ((res.rowCount ?? 0) === 0) {
    throw AppError.conflict('VERSION_CONFLICT', '关系状态版本冲突');
  }
  // M14：暂停/结束/归档时在同一事务内清理 pending 主动 job 与 pending/deferred contact 候选。
  if (
    p.toState === 'paused_by_user' ||
    p.toState === 'paused' ||
    p.toState === 'ended_by_user' ||
    p.toState === 'ended_by_system' ||
    p.toState === 'archived'
  ) {
    await cleanupProactiveQueueForRelationshipInTx(client, {
      tenantId: p.tenantId,
      agentId: p.agentId,
      userId: p.userId,
      toState: p.toState,
      correlationId: p.correlationId ?? null,
    });
  }
  await appendEvent(client, {
    tenantId: p.tenantId,
    agentId: p.agentId,
    userId: p.userId,
    correlationId: p.correlationId ?? null,
    eventType: 'relationship.updated',
    aggregateType: 'relationship',
    aggregateId: res.rows[0]!.id as string,
    aggregateVersion: p.expectedVersion + 1,
    payload: { fromStatus, toStatus: p.toState },
  });
  await writeAudit(client, {
    tenantId: p.tenantId,
    actorType: p.actorType ?? 'user',
    actorId: p.userId,
    action: 'relationship.transition',
    targetType: 'relationship',
    targetId: res.rows[0]!.id as string,
    outcome: 'success',
    metadata: { fromStatus, toStatus: p.toState },
    correlationId: p.correlationId ?? null,
  });
  return camelRow(res.rows[0] as Record<string, unknown>);
}

export async function transitionRelationship(
  tenantId: string,
  agentId: string,
  userId: string,
  toState: string,
  expectedVersion: number,
  correlationId?: string,
) {
  return withTransaction((client) =>
    transitionRelationshipInTx(client, {
      tenantId,
      agentId,
      userId,
      toState,
      expectedVersion,
      correlationId,
    }),
  );
}