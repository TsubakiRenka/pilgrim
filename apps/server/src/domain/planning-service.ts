/**
 * M6-4：兴趣复审（interest.review）与目标规划（goal.plan）。
 * 原则：
 * - 模型只提案：兴趣复审只创建 state='proposed', origin='curiosity' 的 Goal；目标规划只经 proposeAction 创建 ActionRequest；
 * - 事务内不调用 LLM/网络：先读上下文 → 事务外调用 Provider → 再进事务落库（带幂等键/审计/事件）；
 * - 预算：goal.plan 在调用前 enforceGoalBudget，调用后无论成败 recordGoalUsage（model_calls 至少 +1）；
 * - 每次执行后设置 next_plan_at / next_review_at 退避，避免空转循环。
 */
import { z } from 'zod';
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { now as clockNow } from '../lib/clock.js';
import { newId, isUuid } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { preflightCapability, completeChat } from '../capabilities/gateway.js';
import { AppError } from '../lib/errors.js';
import { TOOL_REGISTRY, getTool } from '../policy/engine.js';
import { actionProposalSchema, goalProposalSchema } from '@pilgrim/contracts';
import type { GoalProposal } from '@pilgrim/contracts';
import { evidenceExists } from './reflection-service.js';
import {
  buildGoalPlanMessages,
  buildInterestReviewMessages,
  type InterestReviewContext,
  type GoalPlanContext,
} from '../llm/prompts/planning.js';
import {
  enforceGoalBudget,
  recordGoalUsage,
} from './budget-service.js';
import { getBudgetDefaults } from '../settings/proactive-service.js';
import { proposeAction } from '../actions/gateway.js';
import { getConfig } from '../config.js';
import { messageContentForPromptSlice } from '../context/message-content.js';
import { upsertMotivationCandidateInTx } from './motivation-service.js';
import {
  MOTIVATION_TERMINAL_COOLDOWN_DAYS,
  buildQuestionKey,
  defaultStopCondition,
  normalizeQuestionText,
} from './motivation-rules.js';
import {
  buildUnifiedGoalPlanContext,
  buildUnifiedInterestReviewContext,
  type CognitiveContextSnapshot,
} from '../context/cognitive-context.js';

type Queryable = { query: (...args: never[]) => Promise<{ rows: Record<string, unknown>[] }> } | {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

function db(): { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> } {
  return {
    query: async (text: string, params?: unknown[]) => {
      const res = await query(text, params);
      return { rows: res.rows as Record<string, unknown>[] };
    },
  };
}

export interface PlanningMeta {
  jobId: string;
  correlationId?: string | null;
  now?: Date;
  // M15.2 A2：执行前重读计划版本与触发时刻；改期/重排后的旧任务在这里失效。
  planVersion?: number;
  triggerAt?: string;
  attempt?: number;
  manualRetry?: boolean;
}

export interface PlanningOutcome {
  status: 'created' | 'proposed' | 'no_goal' | 'no_action' | 'skipped' | 'invalid' | 'failed' | 'blocked';
  reasonCode?: string | null;
  error?: string;
  goalId?: string;
  goalIds?: string[];
  actionRequestId?: string;
  actionState?: string;
  nextAt?: string;
  effective?: boolean;
  evidenceCount?: number;
  scheduleReason?: string;
}

/** 兴趣复审后的下次时间：有产出 +7 天；无产出按探索次数 14d → 28d → 30d（封顶）。 */
export function computeNextInterestReviewAt(now: Date, explorationCountAfter: number, produced: boolean): Date {
  if (produced) return new Date(now.getTime() + 7 * 24 * 3600 * 1000);
  const exp = Math.min(2, Math.max(0, explorationCountAfter - 1));
  const days = Math.min(30, 14 * Math.pow(2, exp));
  return new Date(now.getTime() + days * 24 * 3600 * 1000);
}

/** M15.5.2：区分尝试、有效探索与证据，避免零证据计数与固定回访；保留旧函数供兼容调用。 */
export function computeInterestReviewSchedule(
  now: Date,
  attemptCountAfter: number,
  opts: { produced: boolean; effective: boolean },
): { nextAt: Date; reason: string; days: number } {
  if (opts.produced && opts.effective) {
    return { nextAt: new Date(now.getTime() + 7 * 24 * 3600 * 1000), reason: 'produced_with_evidence', days: 7 };
  }
  if (opts.produced && !opts.effective) {
    return { nextAt: new Date(now.getTime() + 14 * 24 * 3600 * 1000), reason: 'produced_without_evidence', days: 14 };
  }
  const exp = Math.min(2, Math.max(0, attemptCountAfter - 1));
  const days = Math.min(30, 14 * Math.pow(2, exp));
  return { nextAt: new Date(now.getTime() + days * 24 * 3600 * 1000), reason: 'no_goal_backoff', days };
}

/** goal.plan 退避：产出动作 +6h，无动作 +12h，失败/跳过 +24h。 */
export function goalPlanBackoffMs(kind: 'produced' | 'no_action' | 'failure'): number {
  if (kind === 'produced') return 6 * 3600 * 1000;
  if (kind === 'no_action') return 12 * 3600 * 1000;
  return 24 * 3600 * 1000;
}

export function relationshipAllowsAutonomy(status: string): boolean {
  return status === 'active';
}

async function getRelationshipStatus(
  tenantId: string,
  agentId: string,
  userId: string,
): Promise<string> {
  const { rows } = await query<{ status: string }>(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
    [tenantId, agentId, userId],
  );
  return rows[0]?.status ?? 'active';
}

async function resolveAgentUserId(
  tenantId: string,
  agentId: string,
  preferred: string | null | undefined,
): Promise<string | null> {
  if (preferred && isUuid(preferred)) {
    const u = await query(
      `SELECT id FROM users WHERE id=$1 AND tenant_id=$2 AND disabled_at IS NULL LIMIT 1`,
      [preferred, tenantId],
    );
    if (u.rows[0]) return preferred;
  }
  const { rows } = await query<{ id: string }>(
    `SELECT u.id FROM users u
     JOIN agents a ON a.tenant_id = u.tenant_id
     WHERE u.tenant_id=$1 AND a.id=$2 AND u.disabled_at IS NULL
     ORDER BY (u.role='owner') DESC, u.created_at ASC LIMIT 1`,
    [tenantId, agentId],
  );
  return rows[0]?.id ?? null;
}

function extractJson(text: string): unknown | null {
  let t = text.trim();
  const fence = /^```(?:json|action-proposal)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

const interestPlanSchema = z.object({ goals: z.array(goalProposalSchema) });

/** 解析兴趣复审输出：必须是 {"goals":[...]}，最多取 2 条。 */
export function parseInterestPlanOutput(
  text: string,
): { ok: true; goals: GoalProposal[] } | { ok: false } {
  const json = extractJson(text);
  if (json === null) return { ok: false };
  const parsed = interestPlanSchema.safeParse(json);
  if (!parsed.success) return { ok: false };
  return { ok: true, goals: parsed.data.goals.slice(0, 2) };
}

export interface PlannedAction {
  toolName: string;
  arguments: Record<string, unknown>;
  rationale: string;
  evidenceRefs: string[];
}

/** 解析目标规划输出：单个 ActionProposal、{"action": {...}} 或 {"action": null}。 */
export function parseGoalPlanOutput(
  text: string,
): { ok: true; action: PlannedAction | null } | { ok: false } {
  const json = extractJson(text);
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return { ok: false };
  const obj = json as Record<string, unknown>;
  if ('action' in obj) {
    if (obj.action === null) return { ok: true, action: null };
    if (typeof obj.action !== 'object' || Array.isArray(obj.action)) return { ok: false };
    const parsed = actionProposalSchema.safeParse(obj.action);
    if (!parsed.success) return { ok: false };
    return {
      ok: true,
      action: {
        toolName: parsed.data.toolName,
        arguments: parsed.data.arguments as Record<string, unknown>,
        rationale: parsed.data.rationale ?? '',
        evidenceRefs: parsed.data.evidenceRefs ?? [],
      },
    };
  }
  if (typeof obj.toolName === 'string') {
    const parsed = actionProposalSchema.safeParse(obj);
    if (!parsed.success) return { ok: false };
    return {
      ok: true,
      action: {
        toolName: parsed.data.toolName,
        arguments: parsed.data.arguments as Record<string, unknown>,
        rationale: parsed.data.rationale ?? '',
        evidenceRefs: parsed.data.evidenceRefs ?? [],
      },
    };
  }
  return { ok: false };
}

/** 兴趣复审预算不得高于默认预算（null 表示校验通过）。 */
export function validateProposedBudget(
  budget: GoalProposal['resourceBudget'],
  defaults: { maxModelCalls: number; maxTokens: number; maxCost: number; maxDurationSeconds: number },
): string | null {
  if (!budget) return null;
  if (budget.maxModelCalls !== undefined && budget.maxModelCalls > defaults.maxModelCalls) return 'maxModelCalls 超过默认预算';
  if (budget.maxTokens !== undefined && budget.maxTokens > defaults.maxTokens) return 'maxTokens 超过默认预算';
  if (budget.maxCost !== undefined && budget.maxCost > defaults.maxCost) return 'maxCost 超过默认预算';
  if (budget.maxDurationSeconds !== undefined && budget.maxDurationSeconds > defaults.maxDurationSeconds) {
    return 'maxDurationSeconds 超过默认预算';
  }
  return null;
}

async function loadInterestReviewContext(
  tenantId: string,
  agentId: string,
  userId: string,
  interest: Record<string, unknown>,
  jobId: string,
): Promise<InterestReviewContext & { snapshot?: CognitiveContextSnapshot }> {
  if (getConfig().CONTEXT_ENGINE === 'unified') {
    return buildUnifiedInterestReviewContext({
      tenantId,
      agentId,
      userId,
      jobId,
      interest,
    });
  }
  const interestId = String(interest.id);
  const [goalsRes, memoriesRes, messagesRes] = await Promise.all([
    query(
      `SELECT id, title, state FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL) AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 8`,
      [tenantId, agentId, userId],
    ),
    query(
      `SELECT id, content FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL) AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 8`,
      [tenantId, agentId, userId],
    ),
    query(
      `SELECT m.id, m.role, m.content FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3
         AND c.deleted_at IS NULL AND m.deleted_at IS NULL
       ORDER BY m.created_at DESC LIMIT 8`,
      [tenantId, agentId, userId],
    ),
  ]);
  const goals = goalsRes.rows as { id: string; title: string; state: string }[];
  const memories = memoriesRes.rows as { id: string; content: string }[];
  const messages = messagesRes.rows as { id: string; role: string; content: string }[];
  const evidenceSet = new Set<string>();
  for (const ref of Array.isArray(interest.evidence_refs) ? interest.evidence_refs : []) {
    if (typeof ref === 'string' && isUuid(ref)) evidenceSet.add(ref);
  }
  for (const g of goals) evidenceSet.add(g.id);
  for (const m of memories) evidenceSet.add(m.id);
  for (const m of messages) evidenceSet.add(m.id);
  const evidenceIds = [...evidenceSet].filter((id) => isUuid(id)).slice(0, 20);
  return {
    interest: {
      id: interestId,
      displayName: String(interest.display_name ?? ''),
      topicKey: String(interest.topic_key ?? ''),
      state: String(interest.state ?? 'discovered'),
      affinity: Number(interest.affinity ?? 0.5),
      curiosity: Number(interest.curiosity ?? 0.5),
      explorationCount: Number(interest.exploration_count ?? 0),
    },
    goals: goals.map((g) => ({ id: g.id, title: g.title, state: g.state })),
    memories: memories.map((m) => ({ id: m.id, content: m.content.slice(0, 300) })),
    messages: messages.map((m) => ({ id: m.id, role: m.role, content: messageContentForPromptSlice(m.role, m.content, 300) })),
    evidenceIds,
    relationshipStatus: await getRelationshipStatus(tenantId, agentId, userId),
  };
}

async function loadGoalPlanContext(
  tenantId: string,
  agentId: string,
  userId: string,
  goal: Record<string, unknown>,
  jobId: string,
): Promise<GoalPlanContext & { snapshot?: CognitiveContextSnapshot }> {
  const goalId = String(goal.id);
  if (getConfig().CONTEXT_ENGINE === 'unified') {
    const built = await buildUnifiedGoalPlanContext({ tenantId, agentId, userId, jobId, goal });
    return {
      ...built,
      tools: Object.values(TOOL_REGISTRY).map((t) => ({
        name: t.name,
        description: t.description,
        impactLevel: t.impactLevel,
      })),
    };
  }
  const [actionsRes, relStatus] = await Promise.all([
    query(
      `SELECT id, tool_name, state FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND goal_id=$3
       ORDER BY created_at DESC LIMIT 5`,
      [tenantId, agentId, goalId],
    ),
    getRelationshipStatus(tenantId, agentId, userId),
  ]);
  const evidenceSet = new Set<string>([goalId]);
  const refs = Array.isArray(goal.evidence_refs) ? goal.evidence_refs : [];
  for (const ref of refs) {
    if (typeof ref === 'string' && isUuid(ref) && (await evidenceExists(tenantId, agentId, userId, ref))) {
      evidenceSet.add(ref);
    }
  }
  // Agent 级目标的 user_id 可能为空，evidenceExists 对 goals 支持 user_id IS NULL。
  const recentActions = (actionsRes.rows as { id: string; tool_name: string; state: string }[]).map((a) => ({
    id: a.id,
    toolName: a.tool_name,
    state: a.state,
  }));
  return {
    goal: {
      id: goalId,
      title: String(goal.title ?? ''),
      description: String(goal.description ?? ''),
      successCriteria: goal.success_criteria ?? [],
      constraints: goal.constraints ?? [],
      priority: Number(goal.priority ?? 0),
      evidenceRefs: goal.evidence_refs ?? [],
    },
    tools: Object.values(TOOL_REGISTRY).map((t) => ({
      name: t.name,
      description: t.description,
      impactLevel: t.impactLevel,
    })),
    recentActions,
    evidenceIds: [...evidenceSet].slice(0, 20),
    relationshipStatus: relStatus,
  };
}

async function settleInterestReview(
  tenantId: string,
  interestId: string,
  now: Date,
  jobId: string,
  opts: {
    produced: boolean;
    outcome: 'success' | 'failure' | 'denied';
    reasonCode?: string | null;
    correlationId?: string | null;
    userId?: string | null;
    agentId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<{ nextAt: Date; newVersion: number }> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`interest:${interestId}`]);
    const cur = await client.query(
      `SELECT id, agent_id, user_id, exploration_count, next_review_at, state, version
       FROM interest_profiles WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [interestId, tenantId],
    );
    const row = cur.rows[0];
    if (!row) {
      return { nextAt: new Date(now.getTime() + 14 * 24 * 3600 * 1000), newVersion: 0 };
    }
    // 兼容旧字段 exploration_count（历史代表“复审尝试次数”），同时显式增加 attempt_count；
    // 失败/无证据的复审绝不增加 effective_exploration_count 或 evidence_count。
    const countAfter = Number(row.exploration_count ?? 0) + 1;
    const attemptAfter = Number((row as Record<string, unknown>).attempt_count ?? 0) + 1;
    const schedule = computeInterestReviewSchedule(now, attemptAfter, { produced: opts.produced, effective: false });
    const nextAt = schedule.nextAt;
    const upd = await client.query(
      `UPDATE interest_profiles
       SET last_explored_at=$3, next_review_at=$4, exploration_count=exploration_count+1,
           attempt_count=attempt_count+1, review_schedule_reason=$5,
           version=version+1, updated_at=$3
       WHERE id=$1 AND tenant_id=$2
       RETURNING version`,
      [interestId, tenantId, now, nextAt, schedule.reason],
    );
    await client.query(
      `INSERT INTO interest_review_attempts(
         id, tenant_id, agent_id, user_id, interest_id, attempted_at, produced_goal, effective,
         evidence_count_delta, evidence_refs, next_review_at, schedule_reason, reason
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,false,0,'[]'::jsonb,$8,$9,$10)`,
      [
        newId(), tenantId, String(row.agent_id), (row.user_id as string | null) ?? opts.userId ?? null,
        interestId, now, opts.produced, nextAt, schedule.reason, opts.reasonCode ?? null,
      ],
    ).catch(() => undefined);
    const newVersion = Number(upd.rows[0]?.version ?? Number(row.version) + 1);
    await appendEvent(client, {
      tenantId,
      agentId: String(row.agent_id),
      userId: (row.user_id as string | null) ?? opts.userId ?? null,
      correlationId: opts.correlationId ?? null,
      eventType: 'interest.reviewed',
      aggregateType: 'interest_profile',
      aggregateId: interestId,
      aggregateVersion: newVersion,
      idempotencyKey: `interest-reviewed:${jobId}`,
      payload: {
        interestId,
        jobId,
        produced: opts.produced,
        effective: false,
        reasonCode: opts.reasonCode ?? null,
        nextReviewAt: nextAt?.toISOString(),
        scheduleReason: schedule.reason,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'interest_review',
      action: 'interest.review',
      targetType: 'interest_profile',
      targetId: interestId,
      outcome: opts.outcome,
      reasonCode: opts.reasonCode ?? null,
      correlationId: opts.correlationId ?? null,
      metadata: {
        jobId,
        produced: opts.produced,
        nextReviewAt: nextAt?.toISOString(),
        ...(opts.metadata ?? {}),
      },
    });
    return { nextAt, newVersion };
  });
}

/**
 * M10：兴趣探索目标 + 关联候选在同一事务落库。
 * 相同 scope/interest/问题已有活跃候选或活跃 Goal 时跳过新 Goal，并写审计 reasonCode=interest_duplicate。
 */
export async function createInterestExplorationGoalInTx(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    interestId: string;
    jobId: string;
    goalKey: string;
    proposed: {
      title: string;
      description?: string;
      successCriteria?: unknown[];
      constraints?: unknown[];
      priority?: number;
      resourceBudget?: Record<string, unknown>;
      evidenceRefs: string[];
      rationale?: string;
    };
    now: Date;
    correlationId?: string | null;
  },
): Promise<{ skipped: boolean; goalId?: string; candidateId?: string; reason?: string; existingGoalId?: string }> {
  const question = normalizeQuestionText(input.proposed.title);
  const questionKey = buildQuestionKey(question);
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `motivation:${input.tenantId}:${input.agentId}:${input.userId}:private::interest_exploration:${questionKey}`,
  ]);
  const existingCandidate = await client.query<{ id: string; goal_id: string | null }>(
    `SELECT id, goal_id FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope='private' AND group_id IS NULL
       AND motivation='interest_exploration' AND question_key=$4
       AND state IN ('candidate','linked','deferred')
     LIMIT 1`,
    [input.tenantId, input.agentId, input.userId, questionKey],
  );
  const activeGoals = await client.query<{ id: string; title: string }>(
    `SELECT id, title FROM goals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
       AND state IN ('proposed','evaluating','active')
       AND interest_refs @> $4::jsonb`,
    [input.tenantId, input.agentId, input.userId, JSON.stringify([input.interestId])],
  );
  const duplicateGoal = activeGoals.rows.find((r) => normalizeQuestionText(r.title) === question);
  const existingCandidateId = existingCandidate.rows[0]?.id ?? null;
  const existingGoalId = existingCandidate.rows[0]?.goal_id ?? duplicateGoal?.id ?? null;
  if (existingCandidateId || duplicateGoal) {
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'agent_runtime',
      actorId: 'interest_review',
      action: 'motivation.interest_duplicate_skipped',
      targetType: 'interest_profile',
      targetId: input.interestId,
      outcome: 'denied',
      reasonCode: 'interest_duplicate',
      correlationId: input.correlationId ?? null,
      metadata: {
        interestId: input.interestId,
        jobId: input.jobId,
        existingCandidateId,
        existingGoalId,
      },
    });
    return {
      skipped: true,
      reason: 'interest_duplicate',
      candidateId: existingCandidateId ?? undefined,
      existingGoalId: existingGoalId ?? undefined,
    };
  }

  const terminalRes = await client.query<{ id: string; state: string }>(
    `SELECT id, state FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope='private' AND group_id IS NULL
       AND motivation='interest_exploration' AND question_key=$4
       AND state IN ('revoked','expired')
       AND updated_at >= $5::timestamptz - make_interval(days => $6)
     ORDER BY updated_at DESC LIMIT 1`,
    [input.tenantId, input.agentId, input.userId, questionKey, input.now, MOTIVATION_TERMINAL_COOLDOWN_DAYS],
  );
  const terminal = terminalRes.rows[0];
  if (terminal) {
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'agent_runtime',
      actorId: 'interest_review',
      action: 'motivation.suppressed_terminal',
      targetType: 'motivation_candidate',
      targetId: terminal.id,
      outcome: 'denied',
      correlationId: input.correlationId ?? null,
      metadata: {
        motivation: 'interest_exploration',
        terminalState: terminal.state,
        cooldownDays: MOTIVATION_TERMINAL_COOLDOWN_DAYS,
        interestId: input.interestId,
        jobId: input.jobId,
      },
    });
    return { skipped: true, reason: 'terminal_cooldown', candidateId: terminal.id };
  }

  await client.query('SAVEPOINT motivation_interest_goal');
  const goalId = newId();
  const priority = input.proposed.priority ?? 0;
  await client.query(
    `INSERT INTO goals(
       id, tenant_id, agent_id, user_id, origin, state, title, description,
       success_criteria, constraints, priority, resource_budget, evidence_refs,
       motivation, initiated_by, interest_refs, version, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,'curiosity','proposed',$5,$6,$7,$8,$9,$10,$11,
               'interest_exploration','agent',$12::jsonb,1,$13,$13)`,
    [
      goalId,
      input.tenantId,
      input.agentId,
      input.userId,
      input.proposed.title,
      input.proposed.description ?? '',
      JSON.stringify(input.proposed.successCriteria ?? []),
      JSON.stringify(input.proposed.constraints ?? []),
      priority,
      JSON.stringify(input.proposed.resourceBudget ?? {}),
      JSON.stringify(input.proposed.evidenceRefs),
      JSON.stringify([input.interestId]),
      input.now,
    ],
  );
  await appendEvent(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    correlationId: input.correlationId ?? null,
    eventType: 'goal.proposed',
    aggregateType: 'goal',
    aggregateId: goalId,
    aggregateVersion: 1,
    idempotencyKey: input.goalKey,
    payload: {
      origin: 'curiosity',
      motivation: 'interest_exploration',
      initiatedBy: 'agent',
      sourceInterestId: input.interestId,
      jobId: input.jobId,
      evidenceRefs: input.proposed.evidenceRefs,
      rationale: input.proposed.rationale ?? '',
      priority,
    },
  });
  await writeAudit(client, {
    tenantId: input.tenantId,
    actorType: 'agent_runtime',
    actorId: 'interest_review',
    action: 'goal.propose',
    targetType: 'goal',
    targetId: goalId,
    outcome: 'success',
    correlationId: input.correlationId ?? null,
    metadata: {
      origin: 'curiosity',
      motivation: 'interest_exploration',
      sourceInterestId: input.interestId,
      jobId: input.jobId,
      evidenceRefs: input.proposed.evidenceRefs,
    },
  });
  const reviewDeadline = new Date(input.now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const cand = await upsertMotivationCandidateInTx(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    motivation: 'interest_exploration',
    initiatedBy: 'agent',
    question,
    stopCondition: defaultStopCondition('interest_exploration', input.interestId.slice(0, 24)),
    evidenceRefs: [`goal:${goalId}`, `interest:${input.interestId}`],
    evidenceVersionMeta: [input.interestId, goalId],
    priority,
    state: 'linked',
    goalId,
    triggerEventType: 'goal.proposed',
    nextReviewAt: new Date(input.now.getTime() + 24 * 60 * 60 * 1000),
    reviewDeadline,
    reasonCode: 'goal_linked',
    now: input.now,
    enqueueLink: false,
  });
  if (cand.action === 'suppressed_terminal') {
    await client.query('ROLLBACK TO SAVEPOINT motivation_interest_goal');
    await client.query('RELEASE SAVEPOINT motivation_interest_goal');
    const terminalAfter = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM motivation_candidates
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope='private' AND group_id IS NULL
         AND motivation='interest_exploration' AND question_key=$4
         AND state IN ('revoked','expired')
       ORDER BY updated_at DESC LIMIT 1`,
      [input.tenantId, input.agentId, input.userId, questionKey],
    );
    const terminalRow = terminalAfter.rows[0];
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'agent_runtime',
      actorId: 'interest_review',
      action: 'motivation.suppressed_terminal',
      targetType: 'motivation_candidate',
      targetId: terminalRow?.id ?? null,
      outcome: 'denied',
      correlationId: input.correlationId ?? null,
      metadata: {
        motivation: 'interest_exploration',
        terminalState: terminalRow?.state ?? 'terminal',
        cooldownDays: MOTIVATION_TERMINAL_COOLDOWN_DAYS,
        interestId: input.interestId,
        jobId: input.jobId,
        rolledBackGoalId: goalId,
      },
    });
    return { skipped: true, reason: 'terminal_cooldown', candidateId: terminalRow?.id };
  }
  await client.query('RELEASE SAVEPOINT motivation_interest_goal');
  return { skipped: false, goalId, candidateId: cand.row?.id };
}

/**
 * 兴趣复审主流程：只读上下文 → Provider 输出校验（evidence/预算/上限）→ 落 proposed Goal。
 * 无效输出不落任何 Goal，写失败审计并推进 next_review_at 退避。
 */
export async function runInterestReview(
  tenantId: string,
  interestId: string,
  meta: PlanningMeta,
): Promise<PlanningOutcome> {
  const now = meta.now ?? clockNow();
  const correlationId = meta.correlationId ?? null;
  const jobId = meta.jobId;
  const failAudit = async (
    agentId: string | null,
    userId: string | null,
    code: string,
    outcome: 'failure' | 'denied' = 'failure',
    extra?: Record<string, unknown>,
  ) => {
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'interest_review',
      action: 'interest.review',
      targetType: 'interest_profile',
      targetId: isUuid(interestId) ? interestId : null,
      outcome,
      reasonCode: code,
      correlationId,
      metadata: { jobId, agentId, userId, ...(extra ?? {}) },
    });
  };

  if (!isUuid(interestId)) {
    return { status: 'invalid', reasonCode: 'INVALID_ARGUMENT', error: 'interestId 非法' };
  }
  const { rows } = await query(
    `SELECT * FROM interest_profiles WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
    [interestId, tenantId],
  );
  const interest = rows[0] as Record<string, unknown> | undefined;
  if (!interest) {
    await failAudit(null, null, 'INTEREST_NOT_FOUND');
    return { status: 'invalid', reasonCode: 'INTEREST_NOT_FOUND', error: '兴趣不存在' };
  }
  const agentId = String(interest.agent_id);
  if (['archived', 'dormant'].includes(String(interest.state))) {
    await failAudit(agentId, null, 'INTEREST_NOT_ACTIVE', 'denied');
    return { status: 'skipped', reasonCode: 'INTEREST_NOT_ACTIVE' };
  }
  const userId = await resolveAgentUserId(tenantId, agentId, (interest.user_id as string | null) ?? null);
  if (!userId) {
    await failAudit(agentId, null, 'USER_NOT_FOUND');
    return { status: 'invalid', reasonCode: 'USER_NOT_FOUND', error: '找不到所属用户' };
  }
  // 多用户隔离：interest.user_id 非空时必须与解析出的用户一致。
  if (interest.user_id && interest.user_id !== userId) {
    await failAudit(agentId, userId, 'SCOPE_MISMATCH', 'denied');
    return { status: 'skipped', reasonCode: 'SCOPE_MISMATCH' };
  }
  const relStatus = await getRelationshipStatus(tenantId, agentId, userId);
  if (!relationshipAllowsAutonomy(relStatus)) {
    await failAudit(agentId, userId, 'RELATIONSHIP_NOT_ACTIVE', 'denied', { relationshipStatus: relStatus });
    return { status: 'skipped', reasonCode: 'RELATIONSHIP_NOT_ACTIVE' };
  }

  try {
    await preflightCapability(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'planning',
        source: 'interest.review',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      'llm.chat',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
        produced: false,
        outcome: 'denied',
        reasonCode: 'CONSENT_REQUIRED',
        correlationId,
        userId,
        agentId,
      });
      return { status: 'skipped', reasonCode: 'CONSENT_REQUIRED', nextAt: settled.nextAt?.toISOString() };
    }
    const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
      produced: false,
      outcome: 'failure',
      reasonCode: 'PROVIDER_UNAVAILABLE',
      correlationId,
      userId,
      agentId,
    });
    return {
      status: 'failed',
      reasonCode: 'PROVIDER_UNAVAILABLE',
      error: err instanceof Error ? err.message : String(err),
      nextAt: settled.nextAt?.toISOString(),
    };
  }

  const ctx = await loadInterestReviewContext(tenantId, agentId, userId, interest, jobId);
  const messages = buildInterestReviewMessages(ctx);
  const started = Date.now();
  let res;
  try {
    res = await completeChat(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'planning',
        usageTaskType: 'interest_review',
        source: 'interest.review',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      { messages, taskType: 'planning', timeoutMs: 45000 },
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'LLM_CALL_FAILED';
    const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
      produced: false,
      outcome: 'failure',
      reasonCode: code,
      correlationId,
      userId,
      agentId,
    });
    return {
      status: 'failed',
      reasonCode: code,
      error: err instanceof Error ? err.message : String(err),
      nextAt: settled.nextAt?.toISOString(),
    };
  }
  void started;

  const parsed = parseInterestPlanOutput(res.text);
  if (!parsed.ok) {
    const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
      produced: false,
      outcome: 'failure',
      reasonCode: 'INVALID_PLANNING_OUTPUT',
      correlationId,
      userId,
      agentId,
    });
    return {
      status: 'invalid',
      reasonCode: 'INVALID_PLANNING_OUTPUT',
      error: '兴趣复审输出不是合法的 Goal 提案 JSON',
      nextAt: settled.nextAt?.toISOString(),
    };
  }
  if (parsed.goals.length === 0) {
    const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
      produced: false,
      outcome: 'success',
      reasonCode: 'NO_GOAL',
      correlationId,
      userId,
      agentId,
    });
    return { status: 'no_goal', reasonCode: 'NO_GOAL', nextAt: settled.nextAt?.toISOString() };
  }

  const defaults = await getBudgetDefaults(tenantId);
  for (const g of parsed.goals) {
    const budgetErr = validateProposedBudget(g.resourceBudget, defaults);
    if (budgetErr) {
      const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
        produced: false,
        outcome: 'failure',
        reasonCode: 'PLANNING_POLICY_VIOLATION',
        correlationId,
        userId,
        agentId,
        metadata: { detail: budgetErr },
      });
      return {
        status: 'invalid',
        reasonCode: 'PLANNING_POLICY_VIOLATION',
        error: budgetErr,
        nextAt: settled.nextAt?.toISOString(),
      };
    }
    const whitelist = ctx.snapshot ? new Set(ctx.evidenceIds) : null;
    for (const ref of g.evidenceRefs) {
      const ok = (await evidenceExists(tenantId, agentId, userId, ref)) && (!whitelist || whitelist.has(ref));
      if (!ok) {
        const settled = await settleInterestReview(tenantId, interestId, now, jobId, {
          produced: false,
          outcome: 'failure',
          reasonCode: 'EVIDENCE_NOT_FOUND',
          correlationId,
          userId,
          agentId,
          metadata: { evidenceRef: ref },
        });
        return {
          status: 'invalid',
          reasonCode: 'EVIDENCE_NOT_FOUND',
          error: `证据不存在或不在作用域内：${ref}`,
          nextAt: settled.nextAt?.toISOString(),
        };
      }
    }
  }

  try {
    const result = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`interest:${interestId}`]);
      const cur = await client.query(
        `SELECT id, agent_id, user_id, exploration_count, attempt_count, effective_exploration_count,
                evidence_count, evidence_refs, last_explored_at, next_review_at, state, version
         FROM interest_profiles WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
        [interestId, tenantId],
      );
      const row = cur.rows[0];
      if (!row) throw new Error('兴趣不存在');
      const countAfter = Number(row.exploration_count ?? 0) + 1;
      const goalIds: string[] = [];
      for (let i = 0; i < parsed.goals.length; i++) {
        const g = parsed.goals[i]!;
        const goalKey = `interest-review-goal:${jobId}:${i}`;
        const existed = await client.query(
          `SELECT aggregate_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
          [tenantId, goalKey],
        );
        if (existed.rows[0]) {
          goalIds.push(String(existed.rows[0].aggregate_id));
          continue;
        }
        const created = await createInterestExplorationGoalInTx(client, {
          tenantId,
          agentId,
          userId,
          interestId,
          jobId,
          goalKey,
          proposed: g,
          now,
          correlationId,
        });
        if (!created.skipped && created.goalId) goalIds.push(created.goalId);
      }
      const produced = goalIds.length > 0;
      // 有效探索必须同时满足：真实创建了 Goal 且附有通过服务端白名单校验的证据引用。
      const evidenceSet = new Set<string>();
      if (produced) {
        for (const g of parsed.goals) for (const ref of g.evidenceRefs) evidenceSet.add(ref);
      }
      const validatedEvidence = Array.from(evidenceSet);
      const effective = produced && validatedEvidence.length > 0;
      const attemptAfter = Number(row.attempt_count ?? 0) + 1;
      const schedule = computeInterestReviewSchedule(now, attemptAfter, { produced, effective });
      // 兼容旧契约：无产出时沿用原退避公式；有产出时由新调度区分“有证据 7 天 / 零证据 14 天”。
      const legacyNoGoalNextAt = computeNextInterestReviewAt(now, countAfter, produced);
      const nextAt = produced ? schedule.nextAt : legacyNoGoalNextAt;
      const evidenceDelta = produced ? validatedEvidence.length : 0;
      const upd = await client.query(
        `UPDATE interest_profiles
         SET last_explored_at=$3, next_review_at=$4, exploration_count=exploration_count+1,
             attempt_count=attempt_count+1,
             effective_exploration_count=effective_exploration_count + $5,
             evidence_count=GREATEST(evidence_count, 0) + $6,
             evidence_refs = CASE WHEN $6 > 0 THEN (
               SELECT COALESCE(jsonb_agg(DISTINCT r), '[]'::jsonb)
               FROM jsonb_array_elements_text(COALESCE(interest_profiles.evidence_refs,'[]'::jsonb) || $7::jsonb) AS r
             ) ELSE interest_profiles.evidence_refs END,
             last_evidence_at = CASE WHEN $6 > 0 THEN $3 ELSE interest_profiles.last_evidence_at END,
             review_schedule_reason=$8,
             version=version+1, updated_at=$3
         WHERE id=$1 AND tenant_id=$2
         RETURNING version`,
        [interestId, tenantId, now, nextAt, effective ? 1 : 0, evidenceDelta, JSON.stringify(validatedEvidence), schedule.reason],
      );
      await client.query(
        `INSERT INTO interest_review_attempts(
           id, tenant_id, agent_id, user_id, interest_id, attempted_at, produced_goal, effective,
           evidence_count_delta, evidence_refs, next_review_at, schedule_reason, reason
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
        [
          newId(), tenantId, agentId, userId, interestId, now, produced, effective,
          evidenceDelta, JSON.stringify(validatedEvidence), nextAt, schedule.reason,
          produced ? 'INTEREST_GOAL_CREATED' : 'INTEREST_GOAL_SKIPPED',
        ],
      );
      const newVersion = Number(upd.rows[0]?.version ?? Number(row.version) + 1);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'interest.reviewed',
        aggregateType: 'interest_profile',
        aggregateId: interestId,
        aggregateVersion: newVersion,
        idempotencyKey: `interest-reviewed:${jobId}`,
        payload: {
          interestId,
          jobId,
          produced,
          effective,
          evidenceCount: validatedEvidence.length,
          reasonCode: produced ? null : 'INTEREST_GOAL_SKIPPED',
          goalIds,
          nextReviewAt: nextAt?.toISOString(),
          scheduleReason: schedule.reason,
        },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'interest_review',
        action: 'interest.review',
        targetType: 'interest_profile',
        targetId: interestId,
        outcome: 'success',
        reasonCode: produced ? null : 'INTEREST_GOAL_SKIPPED',
        correlationId,
        metadata: { jobId, produced, effective, evidenceCount: validatedEvidence.length, goalIds, nextReviewAt: nextAt?.toISOString(), scheduleReason: schedule.reason },
      });
      return { nextAt, goalIds, produced, effective, evidenceCount: validatedEvidence.length };
    });
    if (!result.produced) {
      return {
        status: 'skipped',
        reasonCode: 'INTEREST_GOAL_SKIPPED',
        goalIds: [],
        nextAt: result.nextAt?.toISOString(),
      };
    }
    return {
      status: 'created',
      reasonCode: null,
      goalId: result.goalIds[0],
      goalIds: result.goalIds,
      nextAt: result.nextAt?.toISOString(),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await failAudit(agentId, userId, 'INTEREST_REVIEW_FAILED', 'failure', { error: msg.slice(0, 200) });
    return { status: 'failed', reasonCode: 'INTEREST_REVIEW_FAILED', error: msg };
  }
}

async function rescheduleGoalPlan(
  tenantId: string,
  goalId: string,
  now: Date,
  kind: 'produced' | 'no_action' | 'failure',
  reason?: string,
  guard?: { planVersion: number; attempt: number },
): Promise<Date | null> {
  const cur = await query<{ planning_mode: string; first_plan_at: Date | null; plan_version: number | null; plan_attempt: number | null }>(
    `SELECT planning_mode, first_plan_at, plan_version, plan_attempt FROM goals WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1`,
    [goalId, tenantId],
  );
  if (!cur.rows[0]) return null;
  if (
    guard &&
    (Number(cur.rows[0].plan_version ?? 1) !== guard.planVersion ||
      Number(cur.rows[0].plan_attempt ?? 0) !== guard.attempt)
  ) {
    // R07：执行期间被改期/重试/取消的旧运行不得回写 next_plan_at 或最近结果。
    return null;
  }
  const mode = cur.rows[0]?.planning_mode ?? 'legacy';
  const status = kind === 'failure' ? 'failed' : kind === 'produced' ? 'proposed' : 'no_action';
  const summary = reason ?? (kind === 'produced' ? '已生成待确认动作提案' : kind === 'no_action' ? '模型判断本轮无需行动' : '规划执行失败');
  if (mode === 'record') {
    return null;
  }
  if (mode === 'now_once' || mode === 'scheduled_once') {
    // 单次目标：首次执行后不再自动规划；不进入自动退避循环，保留 first_plan_at 作为逻辑执行标识供手动重试。
    await query(
      `UPDATE goals
       SET next_plan_at=NULL, last_plan_at=$3, last_plan_status=$4, last_plan_reason=$5, last_plan_summary=$6, updated_at=$3
       WHERE id=$1 AND tenant_id=$2 AND state='active' AND deleted_at IS NULL
         AND ($7::int IS NULL OR plan_version=$7::int)
         AND ($8::int IS NULL OR plan_attempt=$8::int)`,
      [goalId, tenantId, now, status, reason ?? null, summary, guard?.planVersion ?? null, guard?.attempt ?? null],
    );
    return null;
  }
  const nextAt = new Date(now.getTime() + goalPlanBackoffMs(kind));
  await query(
    `UPDATE goals
     SET next_plan_at=$3, last_plan_at=$4, last_plan_status=$5, last_plan_reason=$6, last_plan_summary=$7,
         version=version+1, updated_at=$4
     WHERE id=$1 AND tenant_id=$2 AND state='active' AND deleted_at IS NULL
       AND ($8::int IS NULL OR plan_version=$8::int)
       AND ($9::int IS NULL OR plan_attempt=$9::int)`,
    [goalId, tenantId, nextAt, now, status, reason ?? null, summary, guard?.planVersion ?? null, guard?.attempt ?? null],
  );
  return nextAt;
}

/**
 * 目标规划主流程：前置预算/关系复检 → 上下文 → Provider → 输出校验 → proposeAction（不自动确认/执行）。
 */
export async function runGoalPlan(
  tenantId: string,
  goalId: string,
  meta: PlanningMeta,
): Promise<PlanningOutcome> {
  const now = meta.now ?? clockNow();
  const correlationId = meta.correlationId ?? null;
  const jobId = meta.jobId;
  if (!isUuid(goalId)) return { status: 'invalid', reasonCode: 'INVALID_ARGUMENT', error: 'goalId 非法' };

  const { rows } = await query(`SELECT * FROM goals WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1`, [
    goalId,
    tenantId,
  ]);
  const goal = rows[0] as Record<string, unknown> | undefined;
  if (!goal) return { status: 'skipped', reasonCode: 'GOAL_NOT_FOUND' };
  const agentId = String(goal.agent_id);
  const userId = await resolveAgentUserId(tenantId, agentId, (goal.user_id as string | null) ?? null);
  if (!userId) return { status: 'skipped', reasonCode: 'USER_NOT_FOUND' };
  if (goal.user_id && goal.user_id !== userId) return { status: 'skipped', reasonCode: 'SCOPE_MISMATCH' };
  if (String(goal.state) !== 'active') {
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'GOAL_NOT_ACTIVE',
      correlationId,
      metadata: { jobId, state: goal.state },
    });
    return { status: 'skipped', reasonCode: 'GOAL_NOT_ACTIVE' };
  }
  const planningMode = String(goal.planning_mode ?? 'legacy');
  const oneShotGoal = planningMode === 'now_once' || planningMode === 'scheduled_once';
  if (planningMode === 'record') {
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'GOAL_RECORD_ONLY',
      correlationId,
      metadata: { jobId, planningMode },
    });
    return { status: 'skipped', reasonCode: 'GOAL_RECORD_ONLY' };
  }
  if (meta.planVersion !== undefined && Number(meta.planVersion) !== Number(goal.plan_version ?? 1)) {
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'PLAN_VERSION_STALE',
      correlationId,
      metadata: { jobId, jobPlanVersion: meta.planVersion, currentPlanVersion: goal.plan_version ?? 1 },
    });
    return { status: 'skipped', reasonCode: 'PLAN_VERSION_STALE' };
  }
  // 单次目标：未手动重试时，已完成/已取消/已改期的旧任务不能再次执行；原子 claim 保证双 Worker/双击最多一次有效执行。
  if (oneShotGoal && !meta.manualRetry) {
    if (!goal.next_plan_at) {
      return { status: 'skipped', reasonCode: 'GOAL_ALREADY_PLANNED' };
    }
    const claimed = await query(
      `UPDATE goals
       SET plan_attempt=plan_attempt+1, last_plan_status='running', updated_at=$3
       WHERE id=$1 AND tenant_id=$2 AND state='active' AND deleted_at IS NULL
         AND planning_mode IN ('now_once','scheduled_once') AND next_plan_at IS NOT NULL
         AND plan_attempt = 0
         AND plan_version=$4
       RETURNING plan_attempt`,
      [goalId, tenantId, now, Number(goal.plan_version ?? 1)],
    );
    if ((claimed.rowCount ?? 0) === 0) {
      return { status: 'skipped', reasonCode: 'GOAL_ALREADY_PLANNED' };
    }
  }

  const expectedPlanAttempt =
    Number(goal.plan_attempt ?? 0) + (oneShotGoal && !meta.manualRetry ? 1 : 0);
  const planGuard = { planVersion: Number(goal.plan_version ?? 1), attempt: expectedPlanAttempt };
  const relStatus = await getRelationshipStatus(tenantId, agentId, userId);
  if (!relationshipAllowsAutonomy(relStatus)) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'RELATIONSHIP_NOT_ACTIVE',
      correlationId,
      metadata: { jobId, relationshipStatus: relStatus, nextPlanAt: nextAt?.toISOString() },
    });
    return { status: 'skipped', reasonCode: 'RELATIONSHIP_NOT_ACTIVE', nextAt: nextAt?.toISOString() };
  }

  // M6-3：调用前预算检查；超限 → 目标置 blocked（并写审计/事件），不调用模型。
  const budget = await enforceGoalBudget(tenantId, agentId, goalId, { userId, correlationId });
  if (budget.missing) return { status: 'skipped', reasonCode: 'GOAL_NOT_FOUND' };
  if (!budget.ok) {
    await query(
      `UPDATE goals
       SET last_plan_at=$3, last_plan_status='blocked', last_plan_reason=$4, last_plan_summary=$5,
           next_plan_at=CASE WHEN planning_mode IN ('now_once','scheduled_once') THEN NULL ELSE next_plan_at END,
           updated_at=$3
       WHERE id=$1 AND tenant_id=$2`,
      [goalId, tenantId, now, budget.code, budget.reason ?? '预算超限'],
    );
    return {
      status: 'blocked',
      reasonCode: budget.code,
      error: budget.reason ?? '预算超限',
    };
  }

  let preflightConsentDenied = false;
  try {
    await preflightCapability(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'planning',
        source: 'goal.plan',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      'llm.chat',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      preflightConsentDenied = true;
    } else {
      const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
      await writeAudit(db() as never, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'goal_planner',
        action: 'goal.plan',
        targetType: 'goal',
        targetId: goalId,
        outcome: 'failure',
        reasonCode: 'PROVIDER_UNAVAILABLE',
        correlationId,
        metadata: { jobId, nextPlanAt: nextAt?.toISOString() },
      });
      return {
        status: 'failed',
        reasonCode: 'PROVIDER_UNAVAILABLE',
        error: err instanceof Error ? err.message : String(err),
        nextAt: nextAt?.toISOString(),
      };
    }
  }
  if (preflightConsentDenied) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'denied',
      reasonCode: 'CONSENT_REQUIRED',
      correlationId,
      metadata: { jobId, nextPlanAt: nextAt?.toISOString() },
    });
    return { status: 'skipped', reasonCode: 'CONSENT_REQUIRED', nextAt: nextAt?.toISOString() };
  }

  const ctx = await loadGoalPlanContext(tenantId, agentId, userId, goal, jobId);
  const messages = buildGoalPlanMessages(ctx);
  const started = Date.now();
  let res;
  try {
    res = await completeChat(
      tenantId,
      {
        agentId,
        userId,
        goalId,
        taskType: 'planning',
        usageTaskType: 'goal_plan',
        source: 'goal.plan',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      { messages, taskType: 'planning', timeoutMs: 45000 },
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'LLM_CALL_FAILED';
    const durationMs = Date.now() - started;
    await recordGoalUsage(tenantId, agentId, goalId, { modelCalls: 1, durationMs }).catch(() => undefined);
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: code,
      correlationId,
      metadata: { jobId, durationMs, nextPlanAt: nextAt?.toISOString() },
    });
    return {
      status: 'failed',
      reasonCode: code,
      error: err instanceof Error ? err.message : String(err),
      nextAt: nextAt?.toISOString(),
    };
  }
  const durationMs = Date.now() - started;
  const usage = await recordGoalUsage(tenantId, agentId, goalId, {
    modelCalls: 1,
    inputTokens: res.usage.inputTokens,
    outputTokens: res.usage.outputTokens,
    ...(res.meta.costKnown && typeof res.meta.cost === 'number' ? { cost: res.meta.cost } : {}),
    durationMs,
  }).catch((e) => {
    logger.warn('记录目标预算用量失败', { goalId, error: e instanceof Error ? e.message : String(e) });
    return null;
  });

  const parsed = parseGoalPlanOutput(res.text);
  if (!parsed.ok) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: 'INVALID_PLANNING_OUTPUT',
      correlationId,
      metadata: { jobId, usage, nextPlanAt: nextAt?.toISOString() },
    });
    return {
      status: 'invalid',
      reasonCode: 'INVALID_PLANNING_OUTPUT',
      error: '目标规划输出不是合法的 Action 提案 JSON',
      nextAt: nextAt?.toISOString(),
    };
  }

  const action = parsed.action;
  if (!action) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'no_action', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'success',
      reasonCode: 'NO_ACTION',
      correlationId,
      metadata: { jobId, usage, nextPlanAt: nextAt?.toISOString() },
    });
    await appendEvent(db() as never, {
      tenantId,
      agentId,
      userId,
      correlationId,
      eventType: 'goal.plan.no_action',
      aggregateType: 'goal',
      aggregateId: goalId,
      aggregateVersion: Number(goal.version ?? 1),
      idempotencyKey: `goal-plan-no-action:${jobId}`,
      payload: { goalId, jobId, reason: 'no_action', nextPlanAt: nextAt?.toISOString() },
    });
    return { status: 'no_action', reasonCode: 'NO_ACTION', nextAt: nextAt?.toISOString() };
  }

  // 策略/证据前置校验：未知工具、非法参数或作用域外证据 → 失败审计、不建 Action。
  const tool = getTool(action.toolName);
  if (!tool) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: 'PLANNING_POLICY_VIOLATION',
      correlationId,
      metadata: { jobId, toolName: action.toolName.slice(0, 80), nextPlanAt: nextAt?.toISOString() },
    });
    return {
      status: 'invalid',
      reasonCode: 'PLANNING_POLICY_VIOLATION',
      error: `工具不在白名单：${action.toolName}`,
      nextAt: nextAt?.toISOString(),
    };
  }
  const argCheck = tool.parameters.safeParse(action.arguments);
  if (!argCheck.success) {
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: 'PLANNING_POLICY_VIOLATION',
      correlationId,
      metadata: { jobId, toolName: action.toolName, nextPlanAt: nextAt?.toISOString() },
    });
    return {
      status: 'invalid',
      reasonCode: 'PLANNING_POLICY_VIOLATION',
      error: '工具参数不合法',
      nextAt: nextAt?.toISOString(),
    };
  }
  const allowedEvidence = new Set(ctx.evidenceIds);
  for (const ref of action.evidenceRefs) {
    if (!allowedEvidence.has(ref) || !(await evidenceExists(tenantId, agentId, userId, ref))) {
      const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
      await writeAudit(db() as never, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'goal_planner',
        action: 'goal.plan',
        targetType: 'goal',
        targetId: goalId,
        outcome: 'failure',
        reasonCode: 'EVIDENCE_NOT_FOUND',
        correlationId,
        metadata: { jobId, evidenceRef: ref, nextPlanAt: nextAt?.toISOString() },
      });
      return {
        status: 'invalid',
        reasonCode: 'EVIDENCE_NOT_FOUND',
        error: `证据不存在或不在作用域内：${ref}`,
        nextAt: nextAt?.toISOString(),
      };
    }
  }

  // R07：提案前先按版本/尝试/活跃状态做条件领取，旧运行不得在用户改期或重试后生成提案。
  const claimedForProposal = await query(
    `UPDATE goals SET last_plan_status='producing', updated_at=$3
     WHERE id=$1 AND tenant_id=$2 AND state='active' AND deleted_at IS NULL
       AND plan_version=$4 AND plan_attempt=$5`,
    [goalId, tenantId, now, planGuard.planVersion, planGuard.attempt],
  );
  if ((claimedForProposal.rowCount ?? 0) === 0) {
    return { status: 'skipped', reasonCode: 'PLAN_VERSION_STALE' };
  }

  try {
    const proposed = await proposeAction(
      tenantId,
      agentId,
      { userId, correlationId: correlationId ?? undefined, actorType: 'agent_runtime' },
      {
        toolName: action.toolName,
        arguments: argCheck.data as Record<string, unknown>,
        rationale: action.rationale,
        evidenceRefs: action.evidenceRefs,
        goalId,
        idempotencyKey: `action:goal-plan:${jobId}`,
      },
    );
    const request = proposed.request as Record<string, unknown>;
    const actionRequestId = String(request.id);
    const actionState = String(request.state ?? 'proposed');
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'produced', undefined, planGuard);
    await withTransaction(async (client) => {
      const g = await client.query(
        `SELECT version FROM goals WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
        [goalId, tenantId],
      );
      const version = Number(g.rows[0]?.version ?? Number(goal.version ?? 1));
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'goal.plan.created',
        aggregateType: 'goal',
        aggregateId: goalId,
        aggregateVersion: version,
        idempotencyKey: `goal-plan-created:${jobId}`,
        payload: {
          goalId,
          jobId,
          actionRequestId,
          state: actionState,
          decision: proposed.policy?.decision ?? null,
          nextPlanAt: nextAt?.toISOString(),
        },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'goal_planner',
        action: 'goal.plan',
        targetType: 'goal',
        targetId: goalId,
        outcome: 'success',
        correlationId,
        metadata: {
          jobId,
          toolName: action.toolName,
          actionRequestId,
          actionState,
          decision: proposed.policy?.decision ?? null,
          usage,
          nextPlanAt: nextAt?.toISOString(),
        },
      });
    });
    return {
      status: 'proposed',
      reasonCode: null,
      actionRequestId,
      actionState,
      nextAt: nextAt?.toISOString(),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const nextAt = await rescheduleGoalPlan(tenantId, goalId, now, 'failure', undefined, planGuard);
    await writeAudit(db() as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'goal_planner',
      action: 'goal.plan',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: 'ACTION_PROPOSE_FAILED',
      correlationId,
      metadata: { jobId, error: msg.slice(0, 200), nextPlanAt: nextAt?.toISOString() },
    });
    return { status: 'failed', reasonCode: 'ACTION_PROPOSE_FAILED', error: msg, nextAt: nextAt?.toISOString() };
  }
}

/** 供集成/测试脚本引用的类型别名（避免未使用告警）。 */
export type { Queryable };