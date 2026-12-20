/**
 * M11 行为决策服务：候选 intake/合并、固定门禁决策、跨 Worker 预算预留、
 * 执行结果对账、事件归并与到期扫描。决策路径不调用模型/Provider/网络，
 * 不执行动作；副作用只由既有执行器在决策后执行并回写。
 */
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { logger } from '../lib/logger.js';
import { localDayRangeUtc } from '../lib/time.js';
import { findActiveConsent } from '../privacy/consent-service.js';
import { getProactiveSettings } from '../settings/proactive-service.js';
import { evaluatePolicy, getTool } from '../policy/engine.js';
import { proposeActionInTx } from '../actions/gateway.js';
import { getActiveContactControlBlock, lockContactControl } from './contact-control-service.js';
import { deriveContactTopicDecision, deriveContactTopicKey, isContactTopicKey } from './contact-rules.js';
import type { EventRow } from '../jobs/worker.js';
import {
  BEHAVIOR_POLICY_VERSION,
  BEHAVIOR_REASONS,
  attentionBehaviorDedupeKey,
  behaviorBudgetLockKey,
  behaviorContactBucket,
  behaviorContactIntakeLockKey,
  behaviorDecideJobKey,
  behaviorIntakeLockKey,
  behaviorReadBucket,
  budgetUnitsExceeded,
  canTransitionCandidate,
  capReviewAt,
  candidateStateForOutcome,
  decisionKeyFor,
  evaluateBehaviorGates,
  isTerminalCandidateState,
  isValidHttpUrl,
  localDateKeyFor,
  nextLocalDayStartUtc,
  outcomeToCandidateState,
  proactiveBehaviorDedupeKey,
  readBehaviorDedupeKey,
  urlRefHash,
  type BehaviorCandidateState,
  type BehaviorOutcome,
  type BehaviorPurpose,
} from './behavior-rules.js';

export const BEHAVIOR_DECIDE_JOB = 'behavior.decide';
export const BEHAVIOR_ACTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'action.succeeded',
  'action.failed',
  'action.cancelled',
  'action.denied',
  'action.reconcile_required',
]);

export function behaviorActionEventMatches(type: string): boolean {
  return BEHAVIOR_ACTION_EVENT_TYPES.has(type);
}

type DbLike = Pick<pg.PoolClient, 'query'>;

export interface BehaviorCandidateRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string | null;
  visibility_scope: string;
  group_id: string | null;
  purpose: BehaviorPurpose;
  trigger_kind: string;
  trigger_type: string;
  trigger_event_id: string | null;
  trigger_ref: Record<string, unknown>;
  subject_type: string | null;
  subject_id: string | null;
  goal_id: string | null;
  contact_topic_key: string | null;
  dedupe_key: string;
  event_depth: number;
  state: BehaviorCandidateState;
  reason_code: string | null;
  next_review_at: Date | string | null;
  expires_at: Date | string;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface BehaviorDecisionRow {
  id: string;
  tenant_id: string;
  candidate_id: string;
  decision_key: string;
  candidate_version: number;
  outcome: BehaviorOutcome;
  reason_code: string;
  policy_version: string;
  evidence_refs: unknown[];
  constraint_snapshot: Record<string, unknown>;
  budget_bucket: string | null;
  budget_units: number;
  next_review_at: Date | string | null;
  expires_at: Date | string | null;
  correlation_id: string | null;
  decided_at: Date | string;
}

export interface BehaviorExecutionRow {
  id: string;
  tenant_id: string;
  candidate_id: string;
  decision_id: string;
  executor: 'proactive_message' | 'readonly_exploration' | 'action_propose';
  state: string;
  reason_code: string | null;
  action_request_id: string | null;
  message_id: string | null;
  proposal_id: string | null;
  result_ref: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

const CANDIDATE_COLUMNS = `id, tenant_id, agent_id, user_id, visibility_scope, group_id, purpose,
  trigger_kind, trigger_type, trigger_event_id, trigger_ref, subject_type, subject_id, goal_id,
  contact_topic_key, dedupe_key, event_depth, state, reason_code, next_review_at, expires_at, version, created_at, updated_at`;

const DECISION_COLUMNS = `id, tenant_id, candidate_id, decision_key, candidate_version, outcome,
  reason_code, policy_version, evidence_refs, constraint_snapshot, budget_bucket, budget_units,
  next_review_at, expires_at, correlation_id, decided_at`;

const EXECUTION_COLUMNS = `id, tenant_id, candidate_id, decision_id, executor, state, reason_code,
  action_request_id, message_id, proposal_id, result_ref, created_at, updated_at`;

function asDate(v: Date | string): Date {
  return v instanceof Date ? v : new Date(v);
}

function extractHttpUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s"'<>）)】。，；：！？、）》」』]+/i);
  if (!m) return null;
  const url = m[0].replace(/[.,;:!?。，；：！？]+$/g, '');
  return isValidHttpUrl(url) ? new URL(url).toString() : null;
}

function readDailyLimit(): number {
  const raw = process.env.EXPLORATION_DAILY_LIMIT;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.floor(n) : 3;
}

export interface IntakeBehaviorCandidateInput {
  tenantId: string;
  agentId: string;
  userId: string | null;
  visibilityScope?: 'private' | 'group' | 'internal';
  groupId?: string | null;
  purpose: BehaviorPurpose;
  triggerKind: 'event' | 'schedule' | 'attention' | 'manual';
  triggerType: string;
  triggerEventId?: string | null;
  triggerRef?: Record<string, unknown>;
  subjectType?: 'goal' | 'interest' | 'knowledge' | 'relationship' | 'observation' | 'none' | null;
  subjectId?: string | null;
  goalId?: string | null;
  contactTopicKey?: string | null;
  dedupeKey: string;
  eventDepth?: number;
  expiresAt: Date;
  nextReviewAt?: Date | null;
  now: Date;
  triggerInput?: Record<string, unknown> | null;
}

export interface IntakeBehaviorCandidateResult {
  candidate: BehaviorCandidateRow | null;
  created: boolean;
  merged: boolean;
  reused: boolean;
  jobEnqueued: boolean;
  suppressed?: boolean;
  reasonCode?: string;
}

async function lockIntake(
  client: DbLike,
  input: Pick<IntakeBehaviorCandidateInput, 'tenantId' | 'agentId' | 'userId' | 'purpose' | 'dedupeKey'>,
): Promise<void> {
  const key = behaviorIntakeLockKey({
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    purpose: input.purpose,
    dedupeKey: input.dedupeKey,
  });
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
  if (input.purpose === 'contact' && input.userId) {
    const contactKey = behaviorContactIntakeLockKey({
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
    });
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [contactKey]);
    await lockContactControl(client, input.tenantId, input.agentId, input.userId);
  }
}

/**
 * 在调用方事务内写入/合并候选，并原子入队 behavior.decide。
 * 合并/复用不重置 next_review_at、expires_at、version，也不产生新 job。
 */
export async function intakeBehaviorCandidateInTx(
  client: DbLike,
  input: IntakeBehaviorCandidateInput,
): Promise<IntakeBehaviorCandidateResult> {
  const now = input.now;
  if (!isUuid(input.tenantId) || !isUuid(input.agentId)) {
    throw new Error('behavior candidate tenantId/agentId 非法');
  }
  if (!input.dedupeKey || input.dedupeKey.length > 240) {
    throw new Error('behavior candidate dedupeKey 非法');
  }
  if (!(input.expiresAt instanceof Date) || Number.isNaN(input.expiresAt.getTime()) || input.expiresAt.getTime() <= now.getTime()) {
    throw new Error('behavior candidate expiresAt 必须晚于 now');
  }
  await lockIntake(client, input);

  const triggerRefObj = input.triggerRef && typeof input.triggerRef === 'object' ? input.triggerRef : {};
  const effectiveTopicKey =
    input.purpose === 'contact'
      ? isContactTopicKey(input.contactTopicKey)
        ? input.contactTopicKey
        : deriveContactTopicKey({
            triggerKind: input.triggerKind,
            triggerType: input.triggerType,
            subjectType: input.subjectType,
            goalId: input.goalId ?? (typeof triggerRefObj.goal_id === 'string' ? triggerRefObj.goal_id : null),
            interestId: typeof triggerRefObj.interest_id === 'string' ? triggerRefObj.interest_id : null,
            observationId: typeof triggerRefObj.observation_id === 'string' ? triggerRefObj.observation_id : null,
            researchQuestionId:
              typeof triggerRefObj.researchQuestionId === 'string' ? triggerRefObj.researchQuestionId : null,
            shareKind: typeof triggerRefObj.shareKind === 'string' ? triggerRefObj.shareKind : null,
          })
      : null;

  // M14 第 1 层门禁：contact 候选在 intake 即检查 active 联系控制；被抑制时不创建/合并候选、不入队 decide。
  if (input.purpose === 'contact' && input.userId) {
    const blocked = await getActiveContactControlBlock(
      client,
      input.tenantId,
      input.agentId,
      input.userId,
      effectiveTopicKey,
    );
    if (blocked) {
      await writeAudit(client as never, {
        tenantId: input.tenantId,
        actorType: 'system',
        actorId: 'behavior.intake',
        action: 'proactive.contact_suppressed',
        targetType: 'user',
        targetId: input.userId,
        outcome: 'denied',
        reasonCode: blocked,
        metadata: {
          purpose: 'contact',
          triggerType: input.triggerType,
          topicKey: effectiveTopicKey,
          phase: 'intake',
        },
      });
      return {
        candidate: null,
        created: false,
        merged: false,
        reused: false,
        jobEnqueued: false,
        suppressed: true,
        reasonCode: blocked,
      };
    }
  }

  const mergeTriggerRef = triggerRefObj;
  const mergeExisting = async (row: BehaviorCandidateRow, merged: boolean): Promise<IntakeBehaviorCandidateResult> => {
    if (merged) {
      await client.query(
        `UPDATE behavior_candidates
         SET trigger_ref = trigger_ref || $3::jsonb, updated_at=$4,
             contact_topic_key = COALESCE(contact_topic_key, $5)
         WHERE id=$1 AND tenant_id=$2`,
        [row.id, input.tenantId, JSON.stringify(mergeTriggerRef), now, effectiveTopicKey],
      );
      await writeAudit(client as never, {
        tenantId: input.tenantId,
        actorType: 'system',
        actorId: 'behavior.intake',
        action: 'behavior.candidate_merged',
        targetType: 'behavior_candidate',
        targetId: row.id,
        outcome: 'success',
        metadata: { purpose: row.purpose, triggerType: input.triggerType },
      });
      const fresh = await client.query<BehaviorCandidateRow>(
        `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates WHERE id=$1 AND tenant_id=$2`,
        [row.id, input.tenantId],
      );
      return { candidate: fresh.rows[0] ?? row, created: false, merged: true, reused: false, jobEnqueued: false };
    }
    return { candidate: row, created: false, merged: false, reused: true, jobEnqueued: false };
  };

  if (input.purpose === 'contact' && input.userId) {
    const activeContact = await client.query<BehaviorCandidateRow>(
      `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact'
         AND state IN ('pending','deferred','dispatched','awaiting_user')
       ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE`,
      [input.tenantId, input.agentId, input.userId],
    );
    if (activeContact.rows[0]) return mergeExisting(activeContact.rows[0], true);
  }

  const activeSame = await client.query<BehaviorCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates
     WHERE tenant_id=$1 AND agent_id=$2
       AND COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid)
           = COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       AND purpose=$4 AND dedupe_key=$5
       AND state IN ('pending','deferred','dispatched','awaiting_user')
     ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE`,
    [input.tenantId, input.agentId, input.userId, input.purpose, input.dedupeKey],
  );
  if (activeSame.rows[0]) {
    return mergeExisting(activeSame.rows[0], input.purpose === 'contact');
  }

  const terminatedSame = await client.query<BehaviorCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates
     WHERE tenant_id=$1 AND agent_id=$2
       AND COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid)
           = COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       AND purpose=$4 AND dedupe_key=$5
       AND state IN ('closed','expired') AND expires_at > $6
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.agentId, input.userId, input.purpose, input.dedupeKey, now],
  );
  if (terminatedSame.rows[0]) return mergeExisting(terminatedSame.rows[0], false);

  const id = newId();
  const inserted = await client.query<BehaviorCandidateRow>(
    `INSERT INTO behavior_candidates(
       id, tenant_id, agent_id, user_id, visibility_scope, group_id, purpose,
       trigger_kind, trigger_type, trigger_event_id, trigger_ref, subject_type, subject_id,
       goal_id, contact_topic_key, dedupe_key, event_depth, state, next_review_at, expires_at, version, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',$18,$19,1,$20,$20)
     RETURNING ${CANDIDATE_COLUMNS}`,
    [
      id,
      input.tenantId,
      input.agentId,
      input.userId,
      input.visibilityScope ?? 'private',
      input.groupId ?? null,
      input.purpose,
      input.triggerKind,
      input.triggerType,
      isUuid(input.triggerEventId ?? null) ? input.triggerEventId : null,
      JSON.stringify(mergeTriggerRef),
      input.subjectType ?? null,
      isUuid(input.subjectId ?? null) ? input.subjectId : null,
      isUuid(input.goalId ?? null) ? input.goalId : null,
      effectiveTopicKey,
      input.dedupeKey,
      Math.max(0, Math.min(16, Math.trunc(input.eventDepth ?? 0))),
      input.nextReviewAt ?? null,
      input.expiresAt,
      now,
    ],
  );
  const candidate = inserted.rows[0]!;

  await writeAudit(client as never, {
    tenantId: input.tenantId,
    actorType: 'system',
    actorId: 'behavior.intake',
    action: 'behavior.candidate_created',
    targetType: 'behavior_candidate',
    targetId: candidate.id,
    outcome: 'success',
    metadata: {
      purpose: candidate.purpose,
      triggerKind: candidate.trigger_kind,
      triggerType: candidate.trigger_type,
    },
  });
  const eventPayload: Record<string, unknown> = {
    candidateId: candidate.id,
    purpose: candidate.purpose,
    triggerKind: input.triggerKind,
    triggerType: input.triggerType,
  };
  if (input.triggerEventId) eventPayload.triggerEventId = input.triggerEventId;
  await appendEvent(client as pg.PoolClient, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    eventType: 'behavior.candidate_created',
    aggregateType: 'behavior_candidate',
    aggregateId: candidate.id,
    aggregateVersion: 1,
    idempotencyKey: `behavior:candidate-created:${candidate.id}`,
    payload: eventPayload,
  });

  const jobPayload: Record<string, unknown> = { candidateId: candidate.id };
  if (input.triggerInput && typeof input.triggerInput === 'object') {
    jobPayload.triggerInput = input.triggerInput;
  }
  const jobEnqueued = await enqueueJob(client as pg.PoolClient, {
    tenantId: input.tenantId,
    jobType: BEHAVIOR_DECIDE_JOB,
    idempotencyKey: behaviorDecideJobKey(candidate.id, candidate.version),
    payload: jobPayload,
    aggregateId: candidate.id,
    partitionKey: `behavior:${candidate.id}`,
    availableAt: now,
  });

  return { candidate, created: true, merged: false, reused: false, jobEnqueued };
}

export async function intakeBehaviorCandidate(
  input: IntakeBehaviorCandidateInput,
): Promise<IntakeBehaviorCandidateResult> {
  return withTransaction((client) => intakeBehaviorCandidateInTx(client, input));
}

function candidateTopicKeyFromRow(c: BehaviorCandidateRow): string {
  if (isContactTopicKey(c.contact_topic_key)) return c.contact_topic_key;
  const ref = (c.trigger_ref && typeof c.trigger_ref === 'object' ? c.trigger_ref : {}) as Record<string, unknown>;
  return deriveContactTopicDecision({
    triggerKind: c.trigger_kind,
    triggerType: c.trigger_type,
    subjectType: c.subject_type,
    goalId: c.goal_id,
    interestId: typeof ref.interest_id === 'string' ? ref.interest_id : null,
    observationId: typeof ref.observation_id === 'string' ? ref.observation_id : null,
    researchQuestionId: typeof ref.researchQuestionId === 'string' ? ref.researchQuestionId : null,
    shareKind: typeof ref.shareKind === 'string' ? ref.shareKind : null,
  }).topicKey;
}

function fieldValue(triggerRef: Record<string, unknown>, key: string): string | null {
  const v = triggerRef[key];
  return typeof v === 'string' && isUuid(v) ? v : null;
}

function safePolicyDecision(raw: string | undefined): 'allow' | 'deny' | 'require_confirmation' | 'allow_with_constraints' | 'missing' | 'invalid' {
  if (raw === 'require_confirmation') return 'require_confirmation';
  if (raw === 'allow') return 'allow';
  if (raw === 'allow_with_constraints') return 'allow_with_constraints';
  if (raw === 'deny') return 'deny';
  return 'invalid';
}

function evidenceRefsFromCandidate(candidate: BehaviorCandidateRow): string[] {
  const refs: string[] = [`candidate:${candidate.id}`];
  if (candidate.subject_type && candidate.subject_id && candidate.subject_type !== 'none') {
    refs.push(`${candidate.subject_type}:${candidate.subject_id}`);
  }
  if (candidate.goal_id) refs.push(`goal:${candidate.goal_id}`);
  if (candidate.trigger_event_id) refs.push(`event:${candidate.trigger_event_id}`);
  return refs;
}

export interface ReserveBehaviorBudgetInput {
  tenantId: string;
  candidateId: string;
  decisionId: string;
  kind: 'contact' | 'read';
  agentId: string;
  userId: string;
  dateKey: string;
  timezone: string;
  limit: number;
  expiresAt: Date;
  now: Date;
  units?: number;
}

export interface ReserveBehaviorBudgetResult {
  ok: boolean;
  bucket: string;
  reservationId?: string;
  existing?: boolean;
  nextResetAt?: Date;
}

/** 事务内核销/释放决策对应预留；带 state='reserved' 条件保证重复调用只生效一次。 */
export async function finalizeBehaviorReservationInTx(
  client: DbLike,
  tenantId: string,
  decisionId: string,
  target: 'consumed' | 'released',
  now: Date,
): Promise<number> {
  const updated = await client.query<{ id: string }>(
    `UPDATE behavior_reservations
     SET state=$3, updated_at=$4
     WHERE tenant_id=$1 AND decision_id=$2 AND state='reserved'
     RETURNING id`,
    [tenantId, decisionId, target, now],
  );
  const count = updated.rowCount ?? 0;
  if (count > 0) {
    await writeAudit(client as never, {
      tenantId,
      actorType: 'system',
      actorId: 'behavior.budget',
      action: target === 'consumed' ? 'behavior.reservation_consumed' : 'behavior.reservation_released',
      targetType: 'behavior_decision',
      targetId: decisionId,
      outcome: 'success',
      metadata: { count },
    });
  }
  return count;
}

/** 释放候选当前仍 reserved 的预留（用于决策到期分支；新 decisionId 尚无预留）。 */
export async function releaseReservedBehaviorReservationsForCandidateInTx(
  client: DbLike,
  tenantId: string,
  candidateId: string,
  now: Date,
): Promise<number> {
  const released = await client.query<{ id: string; decision_id: string }>(
    `UPDATE behavior_reservations
     SET state='released', updated_at=$3
     WHERE tenant_id=$1 AND candidate_id=$2 AND state='reserved'
     RETURNING id, decision_id`,
    [tenantId, candidateId, now],
  );
  const count = released.rowCount ?? 0;
  if (count > 0) {
    await writeAudit(client as never, {
      tenantId,
      actorType: 'system',
      actorId: 'behavior.budget',
      action: 'behavior.reservation_released',
      targetType: 'behavior_candidate',
      targetId: candidateId,
      outcome: 'success',
      metadata: { count },
    });
  }
  return count;
}

export async function reserveBehaviorBudgetInTx(
  client: DbLike,
  input: ReserveBehaviorBudgetInput,
): Promise<ReserveBehaviorBudgetResult> {
  const units = Math.max(1, Math.trunc(input.units ?? 1));
  const bucket =
    input.kind === 'contact'
      ? behaviorContactBucket(input.agentId, input.userId, input.dateKey)
      : behaviorReadBucket(input.agentId, input.userId, input.dateKey);
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    behaviorBudgetLockKey(input.tenantId, bucket),
  ]);
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM behavior_reservations
     WHERE tenant_id=$1 AND decision_id=$2 AND bucket=$3 LIMIT 1`,
    [input.tenantId, input.decisionId, bucket],
  );
  if (existing.rows[0]) {
    return { ok: true, bucket, reservationId: existing.rows[0].id, existing: true };
  }
  const reserved = await client.query<{ total: number }>(
    `SELECT COALESCE(SUM(units), 0)::int AS total FROM behavior_reservations
     WHERE tenant_id=$1 AND bucket=$2 AND state='reserved'`,
    [input.tenantId, bucket],
  );
  const range = localDayRangeUtc(input.now, input.timezone);
  let used = 0;
  if (input.kind === 'contact') {
    const res = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type='proactive.message.created'
         AND occurred_at >= $4 AND occurred_at < $5`,
      [input.tenantId, input.agentId, input.userId, range.start, range.end],
    );
    used = Number(res.rows[0]?.n ?? 0);
  } else {
    const res = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tool_name='web.fetch_readonly'
         AND created_at >= $4 AND created_at < $5`,
      [input.tenantId, input.agentId, input.userId, range.start, range.end],
    );
    used = Number(res.rows[0]?.n ?? 0);
  }
  if (budgetUnitsExceeded(used, Number(reserved.rows[0]?.total ?? 0), units, input.limit)) {
    return { ok: false, bucket, nextResetAt: range.end };
  }
  const id = newId();
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO behavior_reservations(
       id, tenant_id, candidate_id, decision_id, bucket, units, state, expires_at, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,'reserved',$7,$8,$8)
     ON CONFLICT (tenant_id, decision_id, bucket) DO UPDATE SET updated_at=behavior_reservations.updated_at
     RETURNING id`,
    [id, input.tenantId, input.candidateId, input.decisionId, bucket, units, input.expiresAt, input.now],
  );
  await writeAudit(client as never, {
    tenantId: input.tenantId,
    actorType: 'system',
    actorId: 'behavior.budget',
    action: 'behavior.reservation_created',
    targetType: 'behavior_decision',
    targetId: input.decisionId,
    outcome: 'success',
    metadata: { bucket, units },
  });
  return { ok: true, bucket, reservationId: inserted.rows[0]!.id };
}

export interface DecideBehaviorOptions {
  now: Date;
  triggerInput?: Record<string, unknown> | null;
}

export interface DecideBehaviorResult {
  status: 'decided' | 'replayed' | 'terminal' | 'not_due' | 'missing' | 'not_ready';
  candidate?: BehaviorCandidateRow;
  decision?: BehaviorDecisionRow;
  execution?: BehaviorExecutionRow;
}

function proposalTtlSeconds(policy: ReturnType<typeof evaluatePolicy>): number {
  const ttl = policy.requiredConfirmations[0]?.ttlSeconds;
  return typeof ttl === 'number' && ttl > 0 ? ttl : 600;
}

function constraintSnapshot(input: {
  candidate: BehaviorCandidateRow;
  purpose: BehaviorPurpose;
  eventDepth: number;
  autonomyEnabled: boolean;
  quietHours: { start: string; end: string; timezone: string };
  contactDayCount?: number;
  contactDailyLimit?: number;
  minIntervalMinutes?: number;
  readDayCount?: number;
  readDailyLimit?: number;
  contactTopicKey?: string | null;
  contactControlBlocked?: 'CONTACT_PAUSED' | 'TOPIC_REDUCED' | null;
  policyDecision?: string;
  policyVersion?: string;
}): Record<string, unknown> {
  return {
    purpose: input.purpose,
    scope: input.candidate.visibility_scope,
    event_depth: input.eventDepth,
    autonomy_enabled: input.autonomyEnabled,
    quiet_hours: input.quietHours,
    contact_day_count: input.contactDayCount ?? null,
    contact_daily_limit: input.contactDailyLimit ?? null,
    min_interval_minutes: input.minIntervalMinutes ?? null,
    read_day_count: input.readDayCount ?? null,
    read_daily_limit: input.readDailyLimit ?? null,
    contact_topic_key: input.contactTopicKey ?? null,
    contact_control_blocked: input.contactControlBlocked ?? null,
    policy_decision: input.policyDecision ?? null,
    policy_version: input.policyVersion ?? BEHAVIOR_POLICY_VERSION,
  };
}

/**
 * 行为决策核心（事务内）：
 * 锁候选 → 幂等/到期/复审时间判断 → 纯规则门禁 → 预算预留 → 写决策/状态/执行器/事件/Job。
 * 不调用模型/Provider/网络，不执行动作。
 */
export async function decideBehaviorCandidate(
  tenantId: string,
  candidateId: string,
  opts: DecideBehaviorOptions,
): Promise<DecideBehaviorResult> {
  if (!isUuid(tenantId) || !isUuid(candidateId)) return { status: 'missing' };
  const now = opts.now;
  const triggerInput =
    opts.triggerInput && typeof opts.triggerInput === 'object'
      ? (opts.triggerInput as Record<string, unknown>)
      : {};

  return withTransaction(async (client) => {
    // M14：contact 候选先取与创建/最终发送一致的联系控制锁，再锁候选行（避免与暂停控制创建互锁）。
    const preCand = await client.query<{ agent_id: string; user_id: string | null; purpose: string }>(
      `SELECT agent_id, user_id, purpose FROM behavior_candidates WHERE id=$1 AND tenant_id=$2`,
      [candidateId, tenantId],
    );
    if (preCand.rows[0]?.purpose === 'contact' && preCand.rows[0].user_id) {
      await lockContactControl(client, tenantId, preCand.rows[0].agent_id, preCand.rows[0].user_id);
    }
    const candRes = await client.query<BehaviorCandidateRow>(
      `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates
       WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [candidateId, tenantId],
    );
    const candidate = candRes.rows[0];
    if (!candidate) return { status: 'missing' as const };

    const latestDecisionRes = await client.query<BehaviorDecisionRow>(
      `SELECT ${DECISION_COLUMNS} FROM behavior_decisions
       WHERE tenant_id=$1 AND candidate_id=$2 ORDER BY candidate_version DESC LIMIT 1`,
      [tenantId, candidate.id],
    );
    const latestDecision = latestDecisionRes.rows[0];
    if (latestDecision) {
      // 已决策后的重放：执行中/待确认/终态，或 deferred 尚未到下次复审时间，都返回同一条最新决策。
      const deferredAndDue =
        candidate.state === 'deferred' &&
        (!candidate.next_review_at || asDate(candidate.next_review_at).getTime() <= now.getTime());
      if (!deferredAndDue) {
        const existingExecution = await client.query<BehaviorExecutionRow>(
          `SELECT ${EXECUTION_COLUMNS} FROM behavior_executions
           WHERE tenant_id=$1 AND decision_id=$2 LIMIT 1`,
          [tenantId, latestDecision.id],
        );
        return {
          status: 'replayed' as const,
          candidate,
          decision: latestDecision,
          ...(existingExecution.rows[0] ? { execution: existingExecution.rows[0] } : {}),
        };
      }
    }

    if (isTerminalCandidateState(candidate.state)) {
      return { status: 'terminal' as const, candidate };
    }
    if (candidate.state !== 'pending' && candidate.state !== 'deferred') {
      return { status: 'not_ready' as const, candidate };
    }
    if (candidate.next_review_at && asDate(candidate.next_review_at).getTime() > now.getTime()) {
      return { status: 'not_due' as const, candidate };
    }

    const decisionId = newId();
    const candidateVersion = candidate.version;
    const decisionKey = decisionKeyFor(candidate.id, candidateVersion);
    const correlationId = isUuid(triggerInput.correlationId) ? String(triggerInput.correlationId) : null;

    const finalizeDecision = async (args: {
      outcome: BehaviorOutcome;
      reasonCode: string;
      candidateState: BehaviorCandidateState;
      nextReviewAt?: Date | null;
      budgetBucket?: string | null;
      budgetUnits?: number;
      budget?: { kind: 'contact' | 'read'; limit: number; dateKey: string; timezone: string };
      evidenceRefs?: string[];
      snapshot: Record<string, unknown>;
      execution?: {
        executor: 'proactive_message' | 'readonly_exploration' | 'action_propose';
        state: 'queued' | 'awaiting_user';
        reasonCode: string;
        actionRequestId?: string | null;
      };
      enqueue?: { jobType: string; idempotencyKey: string; payload: Record<string, unknown> };
    }): Promise<DecideBehaviorResult> => {
      let finalOutcome = args.outcome;
      let finalReason = args.reasonCode;
      let finalCandidateState = args.candidateState;
      let finalNextReview = args.nextReviewAt ?? null;
      let finalBucket = args.budgetBucket ?? null;
      let finalUnits = args.budgetUnits ?? 0;
      if (args.budget) {
        finalBucket =
          args.budget.kind === 'contact'
            ? behaviorContactBucket(candidate.agent_id, candidate.user_id!, args.budget.dateKey)
            : behaviorReadBucket(candidate.agent_id, candidate.user_id!, args.budget.dateKey);
        finalUnits = 1;
      }
      const decisionRes = await client.query<BehaviorDecisionRow>(
        `INSERT INTO behavior_decisions(
           id, tenant_id, candidate_id, decision_key, candidate_version, outcome, reason_code,
           policy_version, evidence_refs, constraint_snapshot, budget_bucket, budget_units,
           next_review_at, expires_at, correlation_id, decided_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (tenant_id, decision_key) DO NOTHING
         RETURNING ${DECISION_COLUMNS}`,
        [
          decisionId,
          tenantId,
          candidate.id,
          decisionKey,
          candidateVersion,
          finalOutcome,
          finalReason,
          BEHAVIOR_POLICY_VERSION,
          JSON.stringify(args.evidenceRefs ?? evidenceRefsFromCandidate(candidate)),
          JSON.stringify(args.snapshot),
          finalBucket,
          finalUnits,
          finalNextReview,
          asDate(candidate.expires_at),
          correlationId,
          now,
        ],
      );
      let decision = decisionRes.rows[0];
      if (!decision) {
        const existed = await client.query<BehaviorDecisionRow>(
          `SELECT ${DECISION_COLUMNS} FROM behavior_decisions
           WHERE tenant_id=$1 AND candidate_id=$2 AND candidate_version=$3 LIMIT 1`,
          [tenantId, candidate.id, candidateVersion],
        );
        return { status: 'replayed' as const, candidate, decision: existed.rows[0] };
      }
      let execution: BehaviorExecutionRow | undefined;
      let shouldRunExecution = !!args.execution;
      if (args.budget) {
        const reserved = await reserveBehaviorBudgetInTx(client, {
          tenantId,
          candidateId: candidate.id,
          decisionId,
          kind: args.budget.kind,
          agentId: candidate.agent_id,
          userId: candidate.user_id!,
          dateKey: args.budget.dateKey,
          timezone: args.budget.timezone,
          limit: args.budget.limit,
          expiresAt: asDate(candidate.expires_at),
          now,
        });
        if (!reserved.ok) {
          const nextReset = reserved.nextResetAt ?? nextLocalDayStartUtc(now, args.budget.timezone);
          finalNextReview = capReviewAt(now, nextReset, asDate(candidate.expires_at));
          finalOutcome = 'defer';
          finalReason = BEHAVIOR_REASONS.BUDGET_EXHAUSTED;
          finalCandidateState = 'deferred';
          finalUnits = 0;
          shouldRunExecution = false;
          const updDec = await client.query<BehaviorDecisionRow>(
            `UPDATE behavior_decisions
             SET outcome=$2, reason_code=$3, budget_units=0, next_review_at=$4,
                 constraint_snapshot = constraint_snapshot || $5::jsonb
             WHERE id=$1 AND tenant_id=$6
             RETURNING ${DECISION_COLUMNS}`,
            [
              decisionId,
              finalOutcome,
              finalReason,
              finalNextReview,
              JSON.stringify({ budget_limit: args.budget.limit, budget_exhausted: true }),
              tenantId,
            ],
          );
          decision = updDec.rows[0] ?? decision;
        }
      }
      if (!canTransitionCandidate(candidate.state, finalCandidateState)) {
        throw new Error(`非法候选状态迁移：${candidate.state} -> ${finalCandidateState}`);
      }
      const upd = await client.query<BehaviorCandidateRow>(
        `UPDATE behavior_candidates
         SET state=$4, reason_code=$5, next_review_at=$6, version=version+1, updated_at=$7
         WHERE id=$1 AND tenant_id=$2 AND version=$3
         RETURNING ${CANDIDATE_COLUMNS}`,
        [candidate.id, tenantId, candidateVersion, finalCandidateState, finalReason, finalNextReview, now],
      );
      const updatedCandidate = upd.rows[0]!;

      if (args.execution && shouldRunExecution) {
        const execRes = await client.query<BehaviorExecutionRow>(
          `INSERT INTO behavior_executions(
             id, tenant_id, candidate_id, decision_id, executor, state, reason_code,
             action_request_id, result_ref, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,$9,$9)
           RETURNING ${EXECUTION_COLUMNS}`,
          [
            newId(),
            tenantId,
            candidate.id,
            decisionId,
            args.execution.executor,
            args.execution.state,
            args.execution.reasonCode,
            args.execution.actionRequestId ?? null,
            now,
          ],
        );
        execution = execRes.rows[0]!;
      }
      if (args.enqueue && shouldRunExecution) {
        await enqueueJob(client, {
          tenantId,
          jobType: args.enqueue.jobType,
          idempotencyKey: args.enqueue.idempotencyKey,
          payload: args.enqueue.payload,
          aggregateId: candidate.id,
          partitionKey: `behavior:${candidate.id}`,
          availableAt: now,
        });
      }

      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'behavior.decide',
        action: 'behavior.decide',
        targetType: 'behavior_candidate',
        targetId: candidate.id,
        decisionId,
        outcome: finalOutcome === 'idle' ? 'denied' : 'success',
        reasonCode: finalReason,
        correlationId,
        metadata: {
          decisionId,
          purpose: candidate.purpose,
          outcome: finalOutcome,
          candidateState: finalCandidateState,
          budgetBucket: finalBucket,
          budgetUnits: finalUnits,
        },
      });
      const eventPayload: Record<string, unknown> = {
        candidateId: candidate.id,
        decisionId,
        purpose: candidate.purpose,
        outcome: finalOutcome,
        reasonCode: finalReason,
        policyVersion: BEHAVIOR_POLICY_VERSION,
        budgetBucket: finalBucket,
        budgetUnits: finalUnits,
        candidateState: finalCandidateState,
      };
      await appendEvent(client, {
        tenantId,
        agentId: candidate.agent_id,
        userId: candidate.user_id,
        correlationId,
        eventType: 'behavior.decided',
        aggregateType: 'behavior_decision',
        aggregateId: decisionId,
        aggregateVersion: candidateVersion + 1,
        idempotencyKey: `behavior:decision:${decisionId}`,
        payload: eventPayload,
      });
      if (finalCandidateState === 'expired') {
        await appendEvent(client, {
          tenantId,
          agentId: candidate.agent_id,
          userId: candidate.user_id,
          correlationId,
          eventType: 'behavior.candidate_expired',
          aggregateType: 'behavior_candidate',
          aggregateId: candidate.id,
          aggregateVersion: candidateVersion + 1,
          idempotencyKey: `behavior:candidate-expired:${candidate.id}:v${candidateVersion}`,
          payload: {
            candidateId: candidate.id,
            decisionId,
            reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
          },
        });
      }
      return {
        status: 'decided' as const,
        candidate: updatedCandidate,
        decision: decision!,
        ...(execution ? { execution } : {}),
      };
    };

    if (asDate(candidate.expires_at).getTime() <= now.getTime()) {
      // 过期时还没有本次 decisionId 对应的预留；释放该候选既有的 reserved 预留。
      await releaseReservedBehaviorReservationsForCandidateInTx(client, tenantId, candidate.id, now);
      return finalizeDecision({
        outcome: 'idle',
        reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
        candidateState: 'expired',
        snapshot: constraintSnapshot({
          candidate,
          purpose: candidate.purpose,
          eventDepth: candidate.event_depth,
          autonomyEnabled: false,
          quietHours: { start: '00:00', end: '00:00', timezone: 'UTC' },
        }),
      });
    }

    const agentRes = await client.query<{ id: string; archived_at: Date | null; deleted_at: Date | null }>(
      `SELECT id, archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
      [candidate.agent_id, tenantId],
    );
    const userRes = candidate.user_id
      ? await client.query<{ id: string; disabled_at: Date | null }>(
          `SELECT id, disabled_at FROM users WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
          [candidate.user_id, tenantId],
        )
      : { rows: [] as { id: string; disabled_at: Date | null }[] };
    const goalRes = candidate.goal_id
      ? await client.query<{ state: string; deleted_at: Date | null }>(
          `SELECT state, deleted_at FROM goals WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
          [candidate.goal_id, tenantId],
        )
      : { rows: [] as { state: string; deleted_at: Date | null }[] };
    const relRes =
      candidate.user_id
        ? await client.query<{ status: string }>(
            `SELECT status FROM relationship_states
             WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
            [tenantId, candidate.agent_id, candidate.user_id],
          )
        : { rows: [] as { status: string }[] };

    const settings = await getProactiveSettings(tenantId, client);
    const timezone = settings.quietHours.timezone;
    const dateKey = localDateKeyFor(now, timezone);
    const range = localDayRangeUtc(now, timezone);

    let consentOk = true;
    let targetValid = true;
    let policyDecision: ReturnType<typeof safePolicyDecision> = 'missing';
    let policyVersion: string | undefined;
    let resolvedReadUrl: string | null = null;
    let externalToolName = '';
    let externalArgs: Record<string, unknown> = {};
    let externalPolicy: ReturnType<typeof evaluatePolicy> | null = null;
    let contactDayCount = 0;
    let contactLastAt: Date | null = null;
    let readDayCount = 0;
    let contactTopicKey: string | null = null;
    let contactControlBlocked: 'CONTACT_PAUSED' | 'TOPIC_REDUCED' | null = null;

    if (candidate.purpose === 'contact') {
      if (candidate.user_id) {
        contactTopicKey = candidateTopicKeyFromRow(candidate);
        contactControlBlocked = await getActiveContactControlBlock(
          client,
          tenantId,
          candidate.agent_id,
          candidate.user_id,
          contactTopicKey,
        );
        const consent = await findActiveConsent(tenantId, candidate.user_id, 'cloud.llm', { cloud: true }, client);
        consentOk = !!consent;
        const cnt = await client.query<{ n: number; last_at: Date | null }>(
          `SELECT count(*)::int AS n, max(occurred_at) AS last_at FROM events
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
             AND event_type='proactive.message.created'
             AND occurred_at >= $4 AND occurred_at < $5`,
          [tenantId, candidate.agent_id, candidate.user_id, range.start, range.end],
        );
        contactDayCount = Number(cnt.rows[0]?.n ?? 0);
        const last = await client.query<{ last_at: Date | null }>(
          `SELECT max(occurred_at) AS last_at FROM events
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
             AND event_type='proactive.message.created'`,
          [tenantId, candidate.agent_id, candidate.user_id],
        );
        contactLastAt = last.rows[0]?.last_at ? asDate(last.rows[0].last_at) : null;
      } else {
        consentOk = false;
      }
    } else if (candidate.purpose === 'read') {
      if (candidate.user_id) {
        const consent = await findActiveConsent(tenantId, candidate.user_id, 'web.fetch', {}, client);
        consentOk = !!consent;
        const cnt = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM action_requests
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND tool_name='web.fetch_readonly'
             AND created_at >= $4 AND created_at < $5`,
          [tenantId, candidate.agent_id, candidate.user_id, range.start, range.end],
        );
        readDayCount = Number(cnt.rows[0]?.n ?? 0);
      } else {
        consentOk = false;
      }
      const triggerUrl = typeof triggerInput.url === 'string' ? triggerInput.url : null;
      resolvedReadUrl = isValidHttpUrl(triggerUrl)
        ? new URL(triggerUrl).toString()
        : goalRes.rows[0]
          ? extractHttpUrl((await client.query<{ description: string | null }>(
              `SELECT description FROM goals WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
              [candidate.goal_id, tenantId],
            )).rows[0]?.description ?? null)
          : null;
      if (resolvedReadUrl && typeof candidate.trigger_ref?.url_hash === 'string') {
        const expected = String(candidate.trigger_ref.url_hash);
        if (expected && urlRefHash(resolvedReadUrl) !== expected) resolvedReadUrl = null;
      }
      targetValid = !!resolvedReadUrl;
      if (resolvedReadUrl) {
        const preflight = evaluatePolicy({
          toolName: 'web.fetch_readonly',
          arguments: { url: resolvedReadUrl },
          hasUserConfirmation: false,
        });
        policyDecision = safePolicyDecision(preflight.decision);
        policyVersion = preflight.policyVersion;
      } else {
        policyDecision = 'invalid';
        policyVersion = BEHAVIOR_POLICY_VERSION;
      }
    } else if (candidate.purpose === 'external_action') {
      externalToolName = typeof triggerInput.toolName === 'string' ? triggerInput.toolName : '';
      externalArgs =
        triggerInput.arguments && typeof triggerInput.arguments === 'object' && !Array.isArray(triggerInput.arguments)
          ? (triggerInput.arguments as Record<string, unknown>)
          : {};
      const tool = externalToolName ? getTool(externalToolName) : undefined;
      if (!externalToolName) {
        policyDecision = 'missing';
      } else {
        externalPolicy = evaluatePolicy({
          toolName: externalToolName,
          arguments: externalArgs,
          hasUserConfirmation: false,
        });
        policyDecision = externalPolicy.decision === 'deny' && externalPolicy.reasons[0]?.code === 'UNKNOWN_TOOL'
          ? 'missing'
          : safePolicyDecision(externalPolicy.decision);
        policyVersion = externalPolicy.policyVersion;
        if (tool?.requiredConsentScope && candidate.user_id) {
          const consent = await findActiveConsent(tenantId, candidate.user_id, tool.requiredConsentScope, {}, client);
          consentOk = !!consent;
        }
      }
    }

    const autonomyEnabled = settings.enabled;
    const gate = evaluateBehaviorGates({
      contactControlBlocked,
      now,
      purpose: candidate.purpose,
      visibilityScope: candidate.visibility_scope,
      userId: candidate.user_id,
      eventDepth: candidate.event_depth,
      expiresAt: asDate(candidate.expires_at),
      goalId: candidate.goal_id,
      agentExists: !!agentRes.rows[0],
      agentArchived: !!agentRes.rows[0]?.archived_at,
      agentDeleted: !!agentRes.rows[0]?.deleted_at,
      userExists: !!userRes.rows[0],
      userDisabled: !!userRes.rows[0]?.disabled_at,
      goalState: goalRes.rows[0]?.state ?? null,
      goalDeletedAt: goalRes.rows[0]?.deleted_at ?? null,
      relationshipStatus: relRes.rows[0]?.status ?? null,
      autonomyEnabled,
      consentOk,
      targetValid,
      policyDecision,
      quietHours: settings.quietHours,
      contactDayCount,
      contactDailyLimit: settings.dailyLimit,
      lastContactAt: contactLastAt,
      minIntervalMinutes: settings.minIntervalMinutes,
      readDayCount,
      readDailyLimit: readDailyLimit(),
    });

    const snapshot = constraintSnapshot({
      candidate,
      purpose: candidate.purpose,
      eventDepth: candidate.event_depth,
      autonomyEnabled,
      quietHours: settings.quietHours,
      contactDayCount: candidate.purpose === 'contact' ? contactDayCount : undefined,
      contactDailyLimit: candidate.purpose === 'contact' ? settings.dailyLimit : undefined,
      minIntervalMinutes: candidate.purpose === 'contact' ? settings.minIntervalMinutes : undefined,
      readDayCount: candidate.purpose === 'read' ? readDayCount : undefined,
      readDailyLimit: candidate.purpose === 'read' ? readDailyLimit() : undefined,
      contactTopicKey: candidate.purpose === 'contact' ? contactTopicKey : undefined,
      contactControlBlocked: candidate.purpose === 'contact' ? contactControlBlocked : undefined,
      policyDecision,
      policyVersion,
    });

    if (contactControlBlocked) {
      // M14 第 2 层门禁：联系控制命中 -> closed/idle，不预留预算、不入队、不调用模型；释放既有 reserved 预留。
      await releaseReservedBehaviorReservationsForCandidateInTx(client, tenantId, candidate.id, now);
    }

    if (gate.outcome === 'contact' || gate.outcome === 'read') {
      const limit = gate.outcome === 'contact' ? settings.dailyLimit : readDailyLimit();
      return finalizeDecision({
        outcome: gate.outcome,
        reasonCode: gate.reasonCode,
        candidateState: 'dispatched',
        nextReviewAt: null,
        budget: { kind: gate.outcome, limit, dateKey, timezone },
        snapshot: { ...snapshot, budget_limit: limit },
        execution: {
          executor: gate.outcome === 'contact' ? 'proactive_message' : 'readonly_exploration',
          state: 'queued',
          reasonCode: gate.outcome === 'contact' ? 'CONTACT_QUEUED' : 'READ_QUEUED',
        },
        enqueue:
          gate.outcome === 'contact'
            ? {
                jobType: 'proactive.message',
                idempotencyKey: `proactive.message:behavior:${decisionId}`,
                payload: {
                  agentId: candidate.agent_id,
                  userId: candidate.user_id,
                  correlationId,
                  topicKey: contactTopicKey,
                  ...(candidate.subject_type === 'observation' && candidate.subject_id
                    ? { observationId: candidate.subject_id }
                    : {}),
                  ...(candidate.goal_id ?? fieldValue(candidate.trigger_ref, 'goal_id')
                    ? { goalId: candidate.goal_id ?? fieldValue(candidate.trigger_ref, 'goal_id') }
                    : {}),
                  ...(fieldValue(candidate.trigger_ref, 'interest_id')
                    ? { interestId: fieldValue(candidate.trigger_ref, 'interest_id') }
                    : {}),
                  ...(candidate.trigger_event_id ? { eventId: candidate.trigger_event_id } : {}),
                  behaviorDecisionId: decisionId,
                },
              }
            : {
                jobType: 'exploration.readonly',
                idempotencyKey: `exploration.readonly:behavior:${decisionId}`,
                payload: {
                  agentId: candidate.agent_id,
                  userId: candidate.user_id,
                  goalId: candidate.goal_id,
                  url: resolvedReadUrl,
                  correlationId,
                  behaviorDecisionId: decisionId,
                },
              },
      });
    }

    if (gate.outcome === 'propose') {
      let proposalRequestId: string | null = null;
      let proposedPolicy: ReturnType<typeof evaluatePolicy> | null = externalPolicy;
      let recheckFailed = false;
      let proposeFailed = false;
      await client.query('SAVEPOINT behavior_propose');
      try {
        const proposal = await proposeActionInTx(
          client,
          tenantId,
          candidate.agent_id,
          {
            userId: candidate.user_id!,
            correlationId: correlationId ?? undefined,
            actorType: 'agent_runtime',
          },
          {
            toolName: externalToolName,
            arguments: externalArgs,
            rationale: '行为决策外部动作提案（待用户确认）',
            evidenceRefs: evidenceRefsFromCandidate(candidate),
            ...(candidate.goal_id ? { goalId: candidate.goal_id } : {}),
            idempotencyKey: `propose:${decisionId}`,
          },
          now,
        );
        const request = proposal.request as { id?: string; state?: string };
        proposedPolicy = proposal.policy;
        if (!request.id || request.state !== 'proposed') {
          recheckFailed = true;
          await client.query('ROLLBACK TO SAVEPOINT behavior_propose');
          await client.query('RELEASE SAVEPOINT behavior_propose');
        } else {
          proposalRequestId = request.id;
          await client.query('RELEASE SAVEPOINT behavior_propose');
        }
      } catch {
        proposeFailed = true;
        await client.query('ROLLBACK TO SAVEPOINT behavior_propose');
        await client.query('RELEASE SAVEPOINT behavior_propose');
      }
      if (!proposalRequestId) {
        return finalizeDecision({
          outcome: 'idle',
          reasonCode: recheckFailed ? BEHAVIOR_REASONS.POLICY_RECHECK_FAILED : BEHAVIOR_REASONS.POLICY_DENIED,
          candidateState: 'closed',
          nextReviewAt: null,
          budgetBucket: null,
          budgetUnits: 0,
          snapshot: { ...snapshot, proposal_failed: proposeFailed, proposal_recheck_failed: recheckFailed },
        });
      }
      const ttl = proposedPolicy ? proposalTtlSeconds(proposedPolicy) : 600;
      const nextReview = capReviewAt(now, new Date(now.getTime() + ttl * 1000), asDate(candidate.expires_at));
      return finalizeDecision({
        outcome: 'propose',
        reasonCode: BEHAVIOR_REASONS.PROPOSAL_CREATED,
        candidateState: 'awaiting_user',
        nextReviewAt: nextReview,
        budgetBucket: null,
        budgetUnits: 0,
        snapshot: {
          ...snapshot,
          budget_units: 0,
          proposal_ttl_seconds: ttl,
        },
        execution: {
          executor: 'action_propose',
          state: 'awaiting_user',
          reasonCode: BEHAVIOR_REASONS.PROPOSAL_AWAITING_USER,
          actionRequestId: proposalRequestId,
        },
      });
    }

    if (gate.outcome === 'defer') {
      const nextReview = gate.nextReviewAt ?? capReviewAt(now, new Date(now.getTime() + 60_000), asDate(candidate.expires_at));
      return finalizeDecision({
        outcome: 'defer',
        reasonCode: gate.reasonCode,
        candidateState: 'deferred',
        nextReviewAt: nextReview,
        budgetBucket: null,
        budgetUnits: 0,
        snapshot,
      });
    }

    const candidateState = gate.candidateState ?? candidateStateForOutcome('idle', candidate.purpose);
    return finalizeDecision({
      outcome: 'idle',
      reasonCode: gate.reasonCode,
      candidateState,
      nextReviewAt: null,
      budgetBucket: null,
      budgetUnits: 0,
      snapshot,
    });
  });
}

export async function runBehaviorDecideJob(
  tenantId: string,
  payload: Record<string, unknown>,
  now: Date,
): Promise<DecideBehaviorResult> {
  const candidateId = typeof payload.candidateId === 'string' ? payload.candidateId : '';
  if (!isUuid(candidateId)) throw new Error('behavior.decide 缺少有效 candidateId');
  const triggerInput =
    payload.triggerInput && typeof payload.triggerInput === 'object' && !Array.isArray(payload.triggerInput)
      ? (payload.triggerInput as Record<string, unknown>)
      : undefined;
  const result = await decideBehaviorCandidate(tenantId, candidateId, { now, triggerInput });
  logger.info('行为决策完成', {
    candidateId,
    status: result.status,
    outcome: result.decision?.outcome ?? null,
    reasonCode: result.decision?.reason_code ?? null,
  });
  return result;
}

export async function loadBehaviorExecutionByDecisionId(
  db: DbLike,
  tenantId: string,
  decisionId: string,
): Promise<{ execution: BehaviorExecutionRow; candidate: BehaviorCandidateRow; decision: BehaviorDecisionRow } | null> {
  const res = await db.query<{
    e: BehaviorExecutionRow;
    c: BehaviorCandidateRow;
    d: BehaviorDecisionRow;
  }>(
    `SELECT to_jsonb(e) AS e, to_jsonb(c) AS c, to_jsonb(d) AS d
     FROM behavior_executions e
     JOIN behavior_candidates c ON c.id=e.candidate_id AND c.tenant_id=e.tenant_id
     JOIN behavior_decisions d ON d.id=e.decision_id AND d.tenant_id=e.tenant_id
     WHERE e.tenant_id=$1 AND e.decision_id=$2 LIMIT 1`,
    [tenantId, decisionId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { execution: row.e, candidate: row.c, decision: row.d };
}

/** 只读执行在 proposeAction 成功后立即持久化 action_request_id，闭合 execute 后回写前的崩溃窗口。 */
export async function persistBehaviorExecutionActionRequest(
  tenantId: string,
  decisionId: string,
  actionRequestId: string,
  now: Date = new Date(),
): Promise<BehaviorExecutionRow | null> {
  if (!isUuid(tenantId) || !isUuid(decisionId) || !isUuid(actionRequestId)) return null;
  return withTransaction(async (client) => {
    const res = await client.query<BehaviorExecutionRow>(
      `UPDATE behavior_executions
       SET action_request_id=$3, updated_at=$4
       WHERE tenant_id=$1 AND decision_id=$2
         AND state IN ('queued','running','awaiting_user')
         AND action_request_id IS NULL
       RETURNING ${EXECUTION_COLUMNS}`,
      [tenantId, decisionId, actionRequestId, now],
    );
    return res.rows[0] ?? null;
  });
}

export async function markBehaviorExecutionRunningInTx(
  client: DbLike,
  tenantId: string,
  decisionId: string,
  now: Date,
): Promise<boolean> {
  const res = await client.query(
    `UPDATE behavior_executions
     SET state='running', updated_at=$3
     WHERE tenant_id=$1 AND decision_id=$2 AND state='queued'`,
    [tenantId, decisionId, now],
  );
  return (res.rowCount ?? 0) > 0;
}

export interface RecordBehaviorExecutionOutcomeInput {
  tenantId: string;
  decisionId: string;
  executor?: 'proactive_message' | 'readonly_exploration' | 'action_propose';
  state: 'running' | 'awaiting_user' | 'succeeded' | 'skipped' | 'failed' | 'unknown_external_outcome';
  reasonCode: string;
  actionRequestId?: string | null;
  messageId?: string | null;
  proposalId?: string | null;
  resultRef?: Record<string, unknown>;
  candidateState?: BehaviorCandidateState;
  nextReviewAt?: Date | null;
  reservationState?: 'consumed' | 'released' | 'keep';
}

export interface RecordBehaviorExecutionOutcomeResult {
  updated: boolean;
  idempotent?: boolean;
  missing?: boolean;
  execution?: BehaviorExecutionRow;
  candidate?: BehaviorCandidateRow;
}

const TERMINAL_EXECUTION_STATES = new Set(['succeeded', 'skipped', 'failed', 'unknown_external_outcome']);

/** 幂等回写执行结果、候选状态、预留核销/释放与事件；重复调用不产生第二条事件。 */
export async function recordBehaviorExecutionOutcomeInTx(
  client: DbLike,
  input: RecordBehaviorExecutionOutcomeInput,
  now: Date,
): Promise<RecordBehaviorExecutionOutcomeResult> {
  const execRes = await client.query<BehaviorExecutionRow>(
    `SELECT ${EXECUTION_COLUMNS} FROM behavior_executions
     WHERE tenant_id=$1 AND decision_id=$2 FOR UPDATE`,
    [input.tenantId, input.decisionId],
  );
  const execution = execRes.rows[0];
  if (!execution) return { updated: false, missing: true };
  if (input.executor && execution.executor !== input.executor) {
    return { updated: false, idempotent: true, execution };
  }
  if (
    execution.state === input.state &&
    execution.reason_code === input.reasonCode &&
    execution.message_id === (input.messageId ?? execution.message_id) &&
    execution.action_request_id === (input.actionRequestId ?? execution.action_request_id)
  ) {
    return { updated: false, idempotent: true, execution };
  }
  if (TERMINAL_EXECUTION_STATES.has(execution.state)) {
    return { updated: false, idempotent: true, execution };
  }
  if (input.state === 'running' && execution.state !== 'queued') {
    return { updated: false, idempotent: true, execution };
  }
  if (input.state === 'awaiting_user' && execution.state !== 'queued') {
    return { updated: false, idempotent: true, execution };
  }

  const resultRef = input.resultRef && typeof input.resultRef === 'object' ? input.resultRef : {};
  const execUpd = await client.query<BehaviorExecutionRow>(
    `UPDATE behavior_executions
     SET state=$3, reason_code=$4,
         action_request_id=COALESCE($5, action_request_id),
         message_id=COALESCE($6, message_id),
         proposal_id=COALESCE($7, proposal_id),
         result_ref = result_ref || $8::jsonb,
         updated_at=$9
     WHERE tenant_id=$1 AND decision_id=$2
     RETURNING ${EXECUTION_COLUMNS}`,
    [
      input.tenantId,
      input.decisionId,
      input.state,
      input.reasonCode,
      isUuid(input.actionRequestId ?? null) ? input.actionRequestId : null,
      isUuid(input.messageId ?? null) ? input.messageId : null,
      isUuid(input.proposalId ?? null) ? input.proposalId : null,
      JSON.stringify(resultRef),
      now,
    ],
  );
  const updatedExecution = execUpd.rows[0]!;
  if (input.state === 'running') {
    return { updated: true, execution: updatedExecution };
  }

  const candRes = await client.query<BehaviorCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates
     WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [execution.candidate_id, input.tenantId],
  );
  const candidate = candRes.rows[0];
  let updatedCandidate: BehaviorCandidateRow | undefined;
  let candidateState = input.candidateState;
  if (!candidateState) {
    if (input.state === 'succeeded' || input.state === 'unknown_external_outcome') candidateState = 'closed';
    else if (input.state === 'awaiting_user') candidateState = 'awaiting_user';
    else if (
      input.nextReviewAt &&
      ['QUIET_HOURS', 'MIN_INTERVAL', 'DAILY_LIMIT', 'BUDGET_EXHAUSTED', 'TARGET_PAUSED', 'TARGET_BLOCKED'].includes(
        input.reasonCode,
      )
    ) {
      candidateState = 'deferred';
    } else candidateState = 'closed';
  }
  if (candidate) {
    if (isTerminalCandidateState(candidate.state)) {
      // P1-01B：终态候选不可被迟到的执行结果改写 state/reason/next_review/version。
      updatedCandidate = candidate;
    } else {
      let nextState: BehaviorCandidateState =
        input.state === 'awaiting_user' && !input.candidateState ? 'awaiting_user' : candidateState;
      const nextReview = input.nextReviewAt ?? null;
      if (nextState === 'deferred' && !nextReview) {
        // 防御：deferred 必须有 next_review_at；无合法时间时安全关闭并真实更新候选行。
        nextState = 'closed';
      }
      if (nextState === candidate.state || canTransitionCandidate(candidate.state, nextState)) {
        const cUpd = await client.query<BehaviorCandidateRow>(
          `UPDATE behavior_candidates
           SET state=$4, reason_code=$5, next_review_at=$6, version=version+1, updated_at=$7
           WHERE id=$1 AND tenant_id=$2 AND version=$3
           RETURNING ${CANDIDATE_COLUMNS}`,
          [
            candidate.id,
            input.tenantId,
            candidate.version,
            nextState,
            input.reasonCode,
            nextState === 'deferred' || nextState === 'awaiting_user' ? nextReview : null,
            now,
          ],
        );
        updatedCandidate = cUpd.rows[0];
      } else {
        throw new Error(`非法候选状态迁移：${candidate.state} -> ${nextState}`);
      }
    }
  }

  let reservationState: 'consumed' | 'released' | 'keep' = input.reservationState ?? 'keep';
  if (!input.reservationState) {
    if (input.state === 'succeeded' || input.state === 'unknown_external_outcome') reservationState = 'consumed';
    else if (input.state === 'failed') {
      reservationState =
        execution.executor === 'readonly_exploration' &&
        (execution.action_request_id || input.actionRequestId)
          ? 'consumed'
          : 'released';
    } else if (input.state === 'skipped') reservationState = 'released';
  }
  if (reservationState === 'consumed' || reservationState === 'released') {
    await finalizeBehaviorReservationInTx(client, input.tenantId, input.decisionId, reservationState, now);
  }

  if (TERMINAL_EXECUTION_STATES.has(input.state)) {
    await writeAudit(client as never, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: execution.executor,
      action: 'behavior.execution_finished',
      targetType: 'behavior_execution',
      targetId: execution.id,
      outcome: input.state === 'succeeded' ? 'success' : 'failure',
      reasonCode: input.reasonCode,
      correlationId: null,
      metadata: {
        decisionId: input.decisionId,
        candidateId: execution.candidate_id,
        executor: execution.executor,
        state: input.state,
        candidateState: updatedCandidate?.state ?? candidate?.state ?? null,
        candidateUnchanged: !!candidate && isTerminalCandidateState(candidate.state),
        reservationState,
      },
    });
    await appendEvent(client as pg.PoolClient, {
      tenantId: input.tenantId,
      agentId: candidate?.agent_id ?? null,
      userId: candidate?.user_id ?? null,
      eventType: 'behavior.execution_finished',
      aggregateType: 'behavior_execution',
      aggregateId: execution.id,
      aggregateVersion: 1,
      idempotencyKey: `behavior:execution-finished:${execution.id}:${input.state}`,
      payload: {
        executionId: execution.id,
        decisionId: input.decisionId,
        candidateId: execution.candidate_id,
        executor: execution.executor,
        state: input.state,
        reasonCode: input.reasonCode,
        actionRequestId: updatedExecution.action_request_id ?? null,
        messageId: updatedExecution.message_id ?? null,
        proposalId: updatedExecution.proposal_id ?? null,
        candidateState: updatedCandidate?.state ?? candidate?.state ?? null,
      },
    });
  }
  return { updated: true, execution: updatedExecution, candidate: updatedCandidate };
}

export async function recordBehaviorExecutionOutcome(
  input: RecordBehaviorExecutionOutcomeInput,
  now: Date = new Date(),
): Promise<RecordBehaviorExecutionOutcomeResult> {
  return withTransaction((client) => recordBehaviorExecutionOutcomeInTx(client, input, now));
}

function actionEventOutcome(event: EventRow): {
  state: 'succeeded' | 'skipped' | 'failed' | 'unknown_external_outcome';
  reasonCode: string;
  candidateState: BehaviorCandidateState;
  reservationState?: 'consumed' | 'released' | 'keep';
} | null {
  const payload = event.payload ?? {};
  const payloadStatus = typeof payload.status === 'string' ? payload.status : '';
  if (
    event.event_type === 'action.reconcile_required' ||
    payloadStatus === 'unknown_external_outcome' ||
    payload.newState === 'unknown_external_outcome'
  ) {
    return {
      state: 'unknown_external_outcome',
      reasonCode: BEHAVIOR_REASONS.UNKNOWN_EXTERNAL_OUTCOME,
      candidateState: 'closed',
      reservationState: 'consumed',
    };
  }
  switch (event.event_type) {
    case 'action.succeeded':
      return { state: 'succeeded', reasonCode: BEHAVIOR_REASONS.READ_EXECUTED, candidateState: 'closed' };
    case 'action.cancelled':
      return {
        state: 'skipped',
        reasonCode: BEHAVIOR_REASONS.EXECUTION_SKIPPED,
        candidateState: 'closed',
      };
    case 'action.denied':
      return {
        state: 'failed',
        reasonCode: BEHAVIOR_REASONS.POLICY_DENIED,
        candidateState: 'closed',
        reservationState: 'released',
      };
    case 'action.failed':
      return {
        state: 'failed',
        reasonCode: BEHAVIOR_REASONS.EXECUTION_FAILED,
        candidateState: 'closed',
      };
    default:
      return null;
  }
}

/**
 * behavior-engine 事件消费者：只处理 action 终态事件，按 action_request_id 找到
 * behavior_executions 并对账；不消费 behavior.* 自身事件。重复事件幂等。
 */
export async function applyBehaviorActionEvent(
  client: DbLike,
  event: EventRow,
  opts: { now: Date },
): Promise<void> {
  if (!BEHAVIOR_ACTION_EVENT_TYPES.has(event.event_type)) return;
  // 注意：action.* 事件 payload.decisionId 是动作策略决策 ID（并非 behavior_decisions.id），
  // 不能用于匹配执行器；按 action_request_id 关联，并优先选择仍非终态的执行器。
  const execRes = await client.query<BehaviorExecutionRow & { candidate_agent_id: string; candidate_user_id: string | null }>(
    `SELECT ${EXECUTION_COLUMNS.split(',').map((c) => `e.${c.trim()}`).join(', ')},
            c.agent_id AS candidate_agent_id, c.user_id AS candidate_user_id
     FROM behavior_executions e
     JOIN behavior_candidates c ON c.id=e.candidate_id AND c.tenant_id=e.tenant_id
     WHERE e.tenant_id=$1 AND e.action_request_id=$2
     ORDER BY CASE WHEN e.state IN ('queued','running','awaiting_user') THEN 0 ELSE 1 END,
              e.updated_at DESC, e.created_at DESC, e.id DESC
     LIMIT 1`,
    [event.tenant_id, event.aggregate_id],
  );
  const execution = execRes.rows[0];
  if (!execution) return;
  if (event.agent_id && event.agent_id !== execution.candidate_agent_id) return;
  const mapped = actionEventOutcome(event);
  if (!mapped) return;
  let reasonCode = mapped.reasonCode;
  if (event.event_type === 'action.succeeded') {
    reasonCode = execution.executor === 'action_propose' ? BEHAVIOR_REASONS.PROPOSAL_EXECUTED : BEHAVIOR_REASONS.READ_EXECUTED;
  }
  if (event.event_type === 'action.cancelled') {
    const reason = typeof event.payload?.reason === 'string' ? event.payload.reason : '';
    if (reason === 'consent_revoked') {
      await recordBehaviorExecutionOutcomeInTx(
        client,
        {
          tenantId: event.tenant_id,
          decisionId: execution.decision_id,
          executor: execution.executor,
          state: 'skipped',
          reasonCode: BEHAVIOR_REASONS.CONSENT_REQUIRED,
          candidateState: 'closed',
          reservationState: execution.executor === 'readonly_exploration' ? 'consumed' : 'released',
          resultRef: { actionRequestId: event.aggregate_id, eventType: event.event_type },
        },
        opts.now,
      );
      return;
    }
  }
  let reservationState = mapped.reservationState;
  if (!reservationState && (mapped.state === 'succeeded' || mapped.state === 'unknown_external_outcome')) {
    reservationState = 'consumed';
  }
  if (!reservationState && event.event_type === 'action.failed') {
    reservationState = execution.executor === 'readonly_exploration' ? 'consumed' : 'released';
  }
  if (!reservationState && event.event_type === 'action.cancelled') {
    reservationState = execution.executor === 'readonly_exploration' ? 'consumed' : 'released';
  }
  await recordBehaviorExecutionOutcomeInTx(
    client,
    {
      tenantId: event.tenant_id,
      decisionId: execution.decision_id,
      executor: execution.executor,
      state: mapped.state,
      reasonCode,
      candidateState: mapped.candidateState,
      reservationState,
      actionRequestId: event.aggregate_id,
      resultRef: {
        actionRequestId: event.aggregate_id,
        eventType: event.event_type,
        status: typeof event.payload?.status === 'string' ? event.payload.status : null,
      },
    },
    opts.now,
  );
}

export interface ScanBehaviorResult {
  expired: number;
  due: number;
  enqueued: number;
}

/** 到期清理 + 到期复审入队；过滤归档/删除 agent 与停用 user，所有分支隔离异常。 */
export async function scanBehaviorCandidatesForTenant(
  db: pg.Pool | pg.PoolClient,
  tenantId: string,
  now: Date,
): Promise<ScanBehaviorResult> {
  const out: ScanBehaviorResult = { expired: 0, due: 0, enqueued: 0 };

  try {
    const expiredRows = await db.query<{ id: string; version: number; agent_id: string; user_id: string | null }>(
      `SELECT id, version, agent_id, user_id FROM behavior_candidates
       WHERE tenant_id=$1
         AND state IN ('pending','deferred','dispatched','awaiting_user')
         AND expires_at <= $2
       ORDER BY expires_at ASC, id ASC
       LIMIT 100`,
      [tenantId, now],
    );
    for (const row of expiredRows.rows) {
      try {
        const didExpire = await withTransaction(async (client) => {
          // 与 recordBehaviorExecutionOutcomeInTx 保持一致的锁顺序：executions -> candidate。
          const execRows = await client.query<{ decision_id: string }>(
            `SELECT decision_id FROM behavior_executions
             WHERE tenant_id=$1 AND candidate_id=$2
               AND state IN ('queued','running','awaiting_user')
             ORDER BY decision_id
             FOR UPDATE`,
            [tenantId, row.id],
          );
          const locked = await client.query<{
            id: string;
            version: number;
            state: string;
            agent_id: string;
            user_id: string | null;
            expires_at: Date | string;
          }>(
            `SELECT id, version, state, agent_id, user_id, expires_at FROM behavior_candidates
             WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
            [row.id, tenantId],
          );
          const cur = locked.rows[0];
          if (!cur || !['pending', 'deferred', 'dispatched', 'awaiting_user'].includes(cur.state)) return false;
          if (asDate(cur.expires_at).getTime() > now.getTime()) return false;
          await client.query(
            `UPDATE behavior_candidates
             SET state='expired', reason_code=$4, version=version+1, updated_at=$5
             WHERE id=$1 AND tenant_id=$2 AND version=$3`,
            [cur.id, tenantId, cur.version, BEHAVIOR_REASONS.CANDIDATE_EXPIRED, now],
          );
          const released = await client.query<{ id: string }>(
            `UPDATE behavior_reservations
             SET state='released', updated_at=$3
             WHERE tenant_id=$1 AND candidate_id=$2 AND state='reserved'
             RETURNING id`,
            [tenantId, cur.id, now],
          );
          if ((released.rowCount ?? 0) > 0) {
            await writeAudit(client, {
              tenantId,
              actorType: 'system',
              actorId: 'behavior.expiry',
              action: 'behavior.reservation_released',
              targetType: 'behavior_candidate',
              targetId: cur.id,
              outcome: 'success',
              reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
              metadata: { count: released.rowCount ?? 0 },
            });
          }
          await writeAudit(client, {
            tenantId,
            actorType: 'system',
            actorId: 'behavior.expiry',
            action: 'behavior.candidate_expired',
            targetType: 'behavior_candidate',
            targetId: cur.id,
            outcome: 'success',
            reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
            metadata: { previousVersion: cur.version },
          });
          await appendEvent(client, {
            tenantId,
            agentId: cur.agent_id,
            userId: cur.user_id,
            eventType: 'behavior.candidate_expired',
            aggregateType: 'behavior_candidate',
            aggregateId: cur.id,
            aggregateVersion: cur.version + 1,
            idempotencyKey: `behavior:candidate-expired:${cur.id}:v${cur.version}`,
            payload: {
              candidateId: cur.id,
              reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
            },
          });
          // P1-01A：同一事务内收敛仍非终态的关联执行，避免 queued/running/awaiting_user 永久遗留。
          for (const ex of execRows.rows) {
            await recordBehaviorExecutionOutcomeInTx(
              client,
              {
                tenantId,
                decisionId: ex.decision_id,
                state: 'skipped',
                reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
                candidateState: 'expired',
                reservationState: 'released',
              },
              now,
            );
          }
          return true;
        });
        if (didExpire) out.expired += 1;
      } catch (err) {
        logger.warn('behavior 候选到期清理失败', {
          tenantId,
          candidateId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    logger.warn('behavior 候选到期扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const dueRows = await db.query<{
      id: string;
      version: number;
      purpose: string;
      goal_id: string | null;
      goal_description: string | null;
    }>(
      `SELECT c.id, c.version, c.purpose, c.goal_id, g.description AS goal_description
       FROM behavior_candidates c
       JOIN agents a ON a.id=c.agent_id AND a.tenant_id=c.tenant_id
         AND a.archived_at IS NULL AND a.deleted_at IS NULL
       JOIN users u ON u.id=c.user_id AND u.tenant_id=c.tenant_id AND u.disabled_at IS NULL
       LEFT JOIN goals g ON g.id=c.goal_id AND g.tenant_id=c.tenant_id AND g.deleted_at IS NULL
       WHERE c.tenant_id=$1
         AND c.state IN ('pending','deferred')
         AND c.expires_at > $2
         AND (c.next_review_at IS NULL OR c.next_review_at <= $2)
       ORDER BY COALESCE(c.next_review_at, c.created_at) ASC, c.created_at ASC, c.id ASC
       LIMIT 100`,
      [tenantId, now],
    );
    out.due = dueRows.rows.length;
    for (const row of dueRows.rows) {
      try {
        const triggerInput: Record<string, unknown> = {};
        if (row.purpose === 'read' && row.goal_description) {
          const url = extractHttpUrl(row.goal_description);
          if (url) triggerInput.url = url;
        }
        const payload: Record<string, unknown> = { candidateId: row.id };
        if (row.purpose === 'read' && triggerInput.url) payload.triggerInput = triggerInput;
        const ok = await enqueueJob(db, {
          tenantId,
          jobType: BEHAVIOR_DECIDE_JOB,
          idempotencyKey: behaviorDecideJobKey(row.id, row.version),
          payload,
          aggregateId: row.id,
          partitionKey: `behavior:${row.id}`,
          availableAt: now,
        });
        if (ok) out.enqueued += 1;
      } catch (err) {
        logger.warn('behavior.decide 到期入队失败', {
          tenantId,
          candidateId: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    logger.warn('behavior 到期复审扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return out;
}

export async function releaseExpiredBehaviorReservationsForTenant(
  db: pg.Pool | pg.PoolClient,
  tenantId: string,
  now: Date,
): Promise<number> {
  try {
    const res = await db.query<{ id: string }>(
      `UPDATE behavior_reservations
       SET state='released', updated_at=$2
       WHERE tenant_id=$1 AND state='reserved' AND expires_at <= $2
       RETURNING id`,
      [tenantId, now],
    );
    const count = res.rowCount ?? 0;
    if (count > 0) {
      await writeAudit(db as never, {
        tenantId,
        actorType: 'system',
        actorId: 'behavior.expiry',
        action: 'behavior.reservation_released',
        targetType: 'tenant',
        targetId: null,
        outcome: 'success',
        reasonCode: BEHAVIOR_REASONS.CANDIDATE_EXPIRED,
        metadata: { count },
      });
    }
    return count;
  } catch (err) {
    logger.warn('behavior 预留到期释放失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/** 供调度器/路由/测试复用的去重键包装，集中规则入口。 */
export const behaviorDedupe = {
  proactive: proactiveBehaviorDedupeKey,
  attention: attentionBehaviorDedupeKey,
  read: readBehaviorDedupeKey,
  urlHash: urlRefHash,
  propose: (decisionId: string) => `propose:${decisionId}`,
};

export async function listBehaviorCandidateStatesForTest(tenantId: string, candidateId: string) {
  const r = await query<BehaviorCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM behavior_candidates WHERE tenant_id=$1 AND id=$2`,
    [tenantId, candidateId],
  );
  return r.rows[0] ?? null;
}