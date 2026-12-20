import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { writeAudit } from '../lib/audit.js';
import { isUuid, newId } from '../lib/ids.js';
import { camelRows } from '../lib/mapper.js';
import {
  MOTIVATION_COMMITMENT_HORIZON_MS,
  MOTIVATION_FAILURE_WINDOW_MS,
  MOTIVATION_REVIEW_WINDOW_MS,
  MOTIVATION_STRATEGY_FAILURE_LIMIT,
  MOTIVATION_TERMINAL_COOLDOWN_DAYS,
  MOTIVATION_UNRESOLVED_HORIZON_MS,
  buildCommitmentQuestion,
  buildQuestionKey,
  buildStrategyQuestion,
  buildUncertaintyQuestion,
  buildUserRequestQuestion,
  commitmentEvidenceRef,
  computeEvidenceVersionWithMeta,
  defaultStopCondition,
  goalMappingForMotivation,
  isAllowedMotivationTransition,
  isDueWithinCommitmentWindow,
  isTerminalMotivationState,
  normalizeEvidenceRefs,
  normalizeQuestionText,
  normalizeStopCondition,
  parseActiveCommitments,
  sha256Hex,
  type MotivationInitiator,
  type MotivationKind,
  type MotivationState,
} from './motivation-rules.js';

export const MOTIVATION_LINK_JOB = 'motivation.link';
export const MOTIVATION_REVIEW_JOB = 'motivation.review';
export const MOTIVATION_EVALUATE_JOB = 'motivation.evaluate';

export const MOTIVATION_EVENT_TYPES = [
  'goal.proposed',
  'goal.activated',
  'goal.paused',
  'goal.completed',
  'goal.cancelled',
  'goal.abandoned',
  'goal.rejected',
  'goal.expired',
  'goal.blocked',
  'goal.budget_exceeded',
  'knowledge.conflicted',
  'knowledge.evidence_changed',
  'knowledge.supported',
  'knowledge.validated',
  'knowledge.retracted',
  'knowledge.archived',
  'knowledge.deletion_completed',
  'action.failed',
  'relationship.updated',
  'privacy.deletion_completed',
] as const;
export const MOTIVATION_EVENT_TYPE_SET = new Set<string>(MOTIVATION_EVENT_TYPES);

export const CANDIDATE_COLUMNS = `id, tenant_id, agent_id, user_id, visibility_scope, group_id,
  motivation, initiated_by, question, question_key, evidence_refs, evidence_version,
  stop_condition, state, priority, goal_id, trigger_event_id, trigger_event_type,
  next_review_at, review_deadline, reason_code, version, created_at, updated_at`;

export interface MotivationCandidateRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  visibility_scope: string;
  group_id: string | null;
  motivation: MotivationKind;
  initiated_by: MotivationInitiator;
  question: string;
  question_key: string;
  evidence_refs: string[];
  evidence_version: string;
  stop_condition: string;
  state: MotivationState;
  priority: number;
  goal_id: string | null;
  trigger_event_id: string | null;
  trigger_event_type: string | null;
  next_review_at: Date | null;
  review_deadline: Date | null;
  reason_code: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface MotivationEventInput {
  event_id: string;
  event_type: string;
  tenant_id: string;
  agent_id: string | null;
  user_id: string | null;
  aggregate_id: string;
  aggregate_version?: number;
  payload?: Record<string, unknown> | null;
}

export interface MotivationApplyResult {
  handled: boolean;
  changed: boolean;
  action?: string;
  candidateIds?: string[];
}

const ACTIVE_STATES_SQL = `state IN ('candidate','linked','deferred')`;

function candidateEventPayload(row: MotivationCandidateRow): Record<string, unknown> {
  return {
    candidateId: row.id,
    state: row.state,
    motivation: row.motivation,
    goalId: row.goal_id,
    reasonCode: row.reason_code,
    version: row.version,
  };
}

async function appendCandidateEvent(
  client: pg.PoolClient,
  row: MotivationCandidateRow,
  eventType: 'motivation.candidate_created' | 'motivation.candidate_updated',
): Promise<void> {
  await appendEvent(client, {
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    userId: row.user_id,
    eventType,
    aggregateType: 'motivation_candidate',
    aggregateId: row.id,
    aggregateVersion: row.version,
    idempotencyKey: `${eventType}:${row.id}:v${row.version}`,
    payload: candidateEventPayload(row),
  });
}

async function auditCandidate(
  client: pg.PoolClient,
  row: MotivationCandidateRow,
  action: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await writeAudit(client, {
    tenantId: row.tenant_id,
    actorType: 'system',
    actorId: 'motivation-engine',
    action,
    targetType: 'motivation_candidate',
    targetId: row.id,
    outcome: 'success',
    metadata: {
      candidateId: row.id,
      motivation: row.motivation,
      state: row.state,
      goalId: row.goal_id,
      reasonCode: row.reason_code,
      version: row.version,
      ...metadata,
    },
  });
}

interface UpsertCandidateInput {
  tenantId: string;
  agentId: string;
  userId: string;
  visibilityScope?: 'private' | 'group' | 'internal';
  groupId?: string | null;
  motivation: MotivationKind;
  initiatedBy: MotivationInitiator;
  question: string;
  questionKeyOverride?: string;
  stopCondition?: string;
  evidenceRefs: string[];
  evidenceVersionMeta?: (string | number | null | undefined)[];
  priority?: number;
  state?: 'candidate' | 'linked' | 'deferred';
  goalId?: string | null;
  triggerEventId?: string | null;
  triggerEventType?: string | null;
  nextReviewAt: Date;
  reviewDeadline: Date;
  reasonCode?: string | null;
  now: Date;
  enqueueLink?: boolean;
}

export interface UpsertCandidateResult {
  action: 'inserted' | 'updated' | 'unchanged' | 'suppressed_terminal';
  row: MotivationCandidateRow | null;
}

/** 创建/更新活跃候选：终态 7 天冷却、活跃唯一键幂等、版本递增、事件与审计。 */
export async function upsertMotivationCandidateInTx(
  client: pg.PoolClient,
  input: UpsertCandidateInput,
): Promise<UpsertCandidateResult> {
  const scope = input.visibilityScope ?? 'private';
  const groupId = scope === 'group' ? input.groupId ?? null : null;
  if (scope === 'group' && !groupId) throw new Error('group 候选必须提供 groupId');
  const question = normalizeQuestionText(input.question) || '待核对的动机问题';
  const questionKey = input.questionKeyOverride || buildQuestionKey(question);
  const stopCondition =
    normalizeStopCondition(input.stopCondition ?? '') ||
    defaultStopCondition(input.motivation, input.motivation === 'strategy_improvement' ? question.slice(0, 40) : undefined);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
  const baseVersion = computeEvidenceVersionWithMeta(evidenceRefs, input.evidenceVersionMeta ?? []);
  const priority = Math.max(0, Math.min(100, Math.trunc(input.priority ?? 50)));
  const desiredState = input.goalId ? 'linked' : input.state ?? 'candidate';

  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `motivation:${input.tenantId}:${input.agentId}:${input.userId}:${scope}:${groupId ?? ''}:${input.motivation}:${questionKey}`,
  ]);

  const terminal = await client.query<{ id: string; state: string }>(
    `SELECT id, state FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope=$4
       AND COALESCE(group_id,'')=$5 AND motivation=$6 AND (question_key=$7 OR question=$10)
       AND state IN ('revoked','expired')
       AND updated_at >= $8::timestamptz - make_interval(days => $9)
     ORDER BY updated_at DESC LIMIT 1`,
    [
      input.tenantId,
      input.agentId,
      input.userId,
      scope,
      groupId ?? '',
      input.motivation,
      questionKey,
      input.now,
      MOTIVATION_TERMINAL_COOLDOWN_DAYS,
      question,
    ],
  );
  if (terminal.rows[0]) {
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: 'motivation-engine',
      action: 'motivation.suppressed_terminal',
      targetType: 'motivation_candidate',
      targetId: terminal.rows[0].id,
      outcome: 'denied',
      metadata: {
        motivation: input.motivation,
        terminalState: terminal.rows[0].state,
        cooldownDays: MOTIVATION_TERMINAL_COOLDOWN_DAYS,
        triggerEventId: input.triggerEventId ?? null,
      },
    });
    return { action: 'suppressed_terminal', row: null };
  }

  const existingRes = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope=$4
       AND COALESCE(group_id,'')=$5 AND motivation=$6 AND question_key=$7
       AND ${ACTIVE_STATES_SQL}
     FOR UPDATE`,
    [
      input.tenantId,
      input.agentId,
      input.userId,
      scope,
      groupId ?? '',
      input.motivation,
      questionKey,
    ],
  );
  const existing = existingRes.rows[0];
  if (existing) {
    const mergedRefs = normalizeEvidenceRefs([...(existing.evidence_refs ?? []), ...evidenceRefs]);
    const nextVersion = computeEvidenceVersionWithMeta(mergedRefs, input.evidenceVersionMeta ?? []);
    const nextGoalId = input.goalId ?? existing.goal_id;
    let nextState: MotivationState = existing.state;
    if (!existing.goal_id && input.goalId) nextState = 'linked';
    else if (existing.state === 'candidate' || existing.state === 'deferred') {
      if (desiredState === 'linked' && input.goalId) nextState = 'linked';
      else if (desiredState === 'candidate' && existing.state === 'deferred') nextState = 'candidate';
    }
    const nextReason = input.reasonCode !== undefined ? input.reasonCode : existing.reason_code;
    const dueChanged =
      !existing.next_review_at ||
      new Date(existing.next_review_at).getTime() !== input.nextReviewAt.getTime();
    const deadlineChanged =
      !existing.review_deadline ||
      new Date(existing.review_deadline).getTime() !== input.reviewDeadline.getTime();
    const changed =
      existing.evidence_version !== nextVersion ||
      JSON.stringify(existing.evidence_refs ?? []) !== JSON.stringify(mergedRefs) ||
      existing.stop_condition !== stopCondition ||
      existing.priority !== priority ||
      existing.state !== nextState ||
      existing.goal_id !== nextGoalId ||
      existing.reason_code !== (nextReason ?? null) ||
      existing.question !== question ||
      dueChanged ||
      deadlineChanged;
    if (!changed) return { action: 'unchanged', row: existing };
    const upd = await client.query<MotivationCandidateRow>(
      `UPDATE motivation_candidates
       SET question=$2, evidence_refs=$3::jsonb, evidence_version=$4, stop_condition=$5,
           state=$6, priority=$7, goal_id=$8, trigger_event_id=COALESCE($9, trigger_event_id),
           trigger_event_type=COALESCE($10, trigger_event_type), next_review_at=$11,
           review_deadline=$12, reason_code=$13, version=version+1, updated_at=$14
       WHERE id=$1
       RETURNING ${CANDIDATE_COLUMNS}`,
      [
        existing.id,
        question,
        JSON.stringify(mergedRefs),
        nextVersion,
        stopCondition,
        nextState,
        priority,
        nextGoalId,
        input.triggerEventId ?? null,
        input.triggerEventType ?? null,
        input.nextReviewAt,
        input.reviewDeadline,
        nextReason ?? null,
        input.now,
      ],
    );
    const row = upd.rows[0]!;
    await appendCandidateEvent(client, row, 'motivation.candidate_updated');
    await auditCandidate(client, row, 'motivation.candidate_updated', { reason: 'upsert_refresh' });
    if (
      !row.goal_id &&
      input.enqueueLink !== false &&
      ((existing.state === 'deferred' && row.state === 'candidate') ||
        (existing.evidence_version !== nextVersion && (row.state === 'candidate' || row.state === 'deferred')))
    ) {
      await enqueueJob(client, {
        tenantId: row.tenant_id,
        jobType: MOTIVATION_LINK_JOB,
        idempotencyKey: `${MOTIVATION_LINK_JOB}:${row.id}:v${row.version}`,
        payload: { candidateId: row.id },
        aggregateId: row.id,
        partitionKey: `motivation:${row.id}`,
        availableAt: input.now,
      });
    }
    return { action: 'updated', row };
  }

  const id = newId();
  const ins = await client.query<MotivationCandidateRow>(
    `INSERT INTO motivation_candidates(
       id, tenant_id, agent_id, user_id, visibility_scope, group_id, motivation, initiated_by,
       question, question_key, evidence_refs, evidence_version, stop_condition, state, priority,
       goal_id, trigger_event_id, trigger_event_type, next_review_at, review_deadline,
       reason_code, version, created_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,1,$22,$22)
     RETURNING ${CANDIDATE_COLUMNS}`,
    [
      id,
      input.tenantId,
      input.agentId,
      input.userId,
      scope,
      groupId,
      input.motivation,
      input.initiatedBy,
      question,
      questionKey,
      JSON.stringify(evidenceRefs),
      baseVersion,
      stopCondition,
      desiredState,
      priority,
      input.goalId ?? null,
      input.triggerEventId ?? null,
      input.triggerEventType ?? null,
      input.nextReviewAt,
      input.reviewDeadline,
      input.reasonCode ?? null,
      input.now,
    ],
  );
  const row = ins.rows[0]!;
  await appendCandidateEvent(client, row, 'motivation.candidate_created');
  await auditCandidate(client, row, 'motivation.candidate_created', { reason: 'created' });
  if (input.enqueueLink !== false && row.state === 'candidate' && !row.goal_id) {
    await enqueueJob(client, {
      tenantId: row.tenant_id,
      jobType: MOTIVATION_LINK_JOB,
      idempotencyKey: `${MOTIVATION_LINK_JOB}:${row.id}:v${row.version}`,
      payload: { candidateId: row.id },
      aggregateId: row.id,
      partitionKey: `motivation:${row.id}`,
      availableAt: input.now,
    });
  }
  return { action: 'inserted', row };
}

async function transitionCandidateInTx(
  client: pg.PoolClient,
  candidate: MotivationCandidateRow,
  toState: MotivationState,
  opts: {
    now: Date;
    reasonCode: string;
    goalId?: string | null;
    nextReviewAt?: Date | null;
    action?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<MotivationCandidateRow> {
  if (candidate.state === toState && candidate.reason_code === opts.reasonCode && !opts.goalId) return candidate;
  if (!isAllowedMotivationTransition(candidate.state, toState)) return candidate;
  const upd = await client.query<MotivationCandidateRow>(
    `UPDATE motivation_candidates
     SET state=$2, reason_code=$3, goal_id=COALESCE($4, goal_id),
         next_review_at=CASE WHEN $5::boolean THEN $6 ELSE next_review_at END,
         version=version+1, updated_at=$7
     WHERE id=$1
     RETURNING ${CANDIDATE_COLUMNS}`,
    [
      candidate.id,
      toState,
      opts.reasonCode,
      opts.goalId ?? null,
      opts.nextReviewAt !== undefined,
      opts.nextReviewAt ?? null,
      opts.now,
    ],
  );
  const row = upd.rows[0]!;
  await appendCandidateEvent(client, row, 'motivation.candidate_updated');
  await auditCandidate(client, row, opts.action ?? `motivation.candidate_${toState}`, {
    reason: opts.reasonCode,
    ...(opts.metadata ?? {}),
  });
  return row;
}

function boundedNextReviewAt(now: Date, deadline: Date | null | undefined): Date {
  const nextMs = now.getTime() + MOTIVATION_REVIEW_WINDOW_MS;
  const deadlineMs = deadline ? new Date(deadline).getTime() : null;
  if (deadlineMs !== null && Number.isFinite(deadlineMs) && deadlineMs > now.getTime()) {
    return new Date(Math.min(nextMs, deadlineMs));
  }
  return new Date(nextMs);
}

async function touchCandidateReasonInTx(
  client: pg.PoolClient,
  candidate: MotivationCandidateRow,
  reasonCode: string,
  opts: { now: Date; nextReviewAt?: Date | null; reviewDeadline?: Date | null; action?: string },
): Promise<MotivationCandidateRow> {
  const nextReview = opts.nextReviewAt !== undefined ? opts.nextReviewAt : candidate.next_review_at;
  const nextDeadline = opts.reviewDeadline !== undefined ? opts.reviewDeadline : candidate.review_deadline;
  const nextReviewMs = nextReview ? new Date(nextReview).getTime() : null;
  const curReviewMs = candidate.next_review_at ? new Date(candidate.next_review_at).getTime() : null;
  const nextDeadlineMs = nextDeadline ? new Date(nextDeadline).getTime() : null;
  const curDeadlineMs = candidate.review_deadline ? new Date(candidate.review_deadline).getTime() : null;
  if (candidate.reason_code === reasonCode && nextReviewMs === curReviewMs && nextDeadlineMs === curDeadlineMs) {
    return candidate;
  }
  const upd = await client.query<MotivationCandidateRow>(
    `UPDATE motivation_candidates
     SET reason_code=$2, next_review_at=$3, review_deadline=$5, version=version+1, updated_at=$4
     WHERE id=$1
     RETURNING ${CANDIDATE_COLUMNS}`,
    [candidate.id, reasonCode, nextReview, opts.now, nextDeadline],
  );
  const row = upd.rows[0]!;
  await appendCandidateEvent(client, row, 'motivation.candidate_updated');
  await auditCandidate(client, row, opts.action ?? 'motivation.candidate_updated', { reason: reasonCode });
  return row;
}

// ---------------- Goal evidence resolution ----------------

const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function evidenceExistsInTx(
  client: pg.PoolClient,
  tenantId: string,
  agentId: string,
  userId: string,
  id: string,
): Promise<boolean> {
  if (!isUuid(id)) return false;
  const { rows } = await client.query<{ found: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM messages m
         JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
         WHERE m.id=$4 AND m.tenant_id=$1 AND m.deleted_at IS NULL
           AND c.agent_id=$2 AND c.user_id=$3 AND c.deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM memory_records
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL AND status <> 'tombstoned'
       )
       OR EXISTS (
         SELECT 1 FROM goals
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM observations
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM action_requests
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND user_id=$3
       )
       OR EXISTS (
         SELECT 1 FROM action_results ar
         JOIN action_requests a ON a.id = ar.action_request_id AND a.tenant_id = ar.tenant_id
         WHERE ar.id=$4 AND ar.tenant_id=$1 AND a.agent_id=$2 AND a.user_id=$3
       )
       OR EXISTS (
         SELECT 1
         FROM knowledge_evidence e
         JOIN knowledge_items ki ON ki.id=e.knowledge_item_id AND ki.tenant_id=e.tenant_id
         JOIN external_sources s ON s.id=e.external_source_id AND s.tenant_id=e.tenant_id
         WHERE e.id=$4 AND e.tenant_id=$1 AND ki.agent_id=$2
           AND ki.deleted_at IS NULL
           AND ki.epistemic_status NOT IN ('retracted','archived','superseded')
           AND (ki.owner_user_id=$3 OR ki.user_id=$3
                OR ki.visibility_scope IN ('public','tenant')
                OR (ki.visibility_scope='agent' AND ki.agent_id=$2))
           AND s.agent_id=$2 AND s.deleted_at IS NULL AND s.source_status='available'
           AND (s.visibility_scope IN ('public','tenant')
                OR (s.visibility_scope='agent' AND s.agent_id=$2)
                OR (s.visibility_scope='user' AND s.owner_user_id=$3))
       )
     ) AS found`,
    [tenantId, agentId, userId, id],
  );
  return rows[0]?.found === true;
}

/** 解析内部引用为 evidenceExists 可验证的真实 UUID；解析失败不伪造证据。 */
export async function resolveGoalEvidenceInTx(
  client: pg.PoolClient,
  tenantId: string,
  agentId: string,
  userId: string,
  refs: readonly string[],
): Promise<string[]> {
  const out = new Set<string>();
  const tryAdd = async (id: string) => {
    if (UUID_ONLY_RE.test(id) && (await evidenceExistsInTx(client, tenantId, agentId, userId, id))) {
      out.add(id);
    }
  };
  for (const raw of refs) {
    const ref = String(raw ?? '').trim();
    if (UUID_ONLY_RE.test(ref)) {
      await tryAdd(ref);
      continue;
    }
    if (ref.startsWith('goal:') || ref.startsWith('action:')) {
      const id = ref.slice(ref.indexOf(':') + 1);
      if (UUID_ONLY_RE.test(id)) {
        if (ref.startsWith('goal:')) {
          const goal = await client.query(
            `SELECT 1 FROM goals WHERE id=$1 AND tenant_id=$2 AND agent_id=$3
               AND (user_id=$4 OR user_id IS NULL) AND deleted_at IS NULL`,
            [id, tenantId, agentId, userId],
          );
          if ((goal.rowCount ?? 0) > 0) await tryAdd(id);
        } else {
          await tryAdd(id);
        }
      }
      continue;
    }
    if (ref.startsWith('knowledge:')) {
      const kid = ref.slice('knowledge:'.length);
      if (!UUID_ONLY_RE.test(kid)) continue;
      const itemRes = await client.query<{ evidence_refs: unknown; owner_user_id: string | null; user_id: string | null }>(
        `SELECT evidence_refs, owner_user_id, user_id FROM knowledge_items
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
           AND epistemic_status NOT IN ('retracted','archived','superseded')
           AND (owner_user_id=$4 OR user_id=$4 OR visibility_scope IN ('public','tenant','agent')
                OR (visibility_scope='agent' AND agent_id=$3))
           AND visibility_scope IN ('public','tenant','agent','user')`,
        [kid, tenantId, agentId, userId],
      );
      const item = itemRes.rows[0];
      if (!item) continue;
      const rawRefs = Array.isArray(item.evidence_refs) ? item.evidence_refs : [];
      for (const candidate of rawRefs) {
        if (typeof candidate === 'string' && UUID_ONLY_RE.test(candidate)) await tryAdd(candidate);
      }
      const evRes = await client.query<{ excerpt_ref: string | null }>(
        `SELECT excerpt_ref FROM knowledge_evidence WHERE tenant_id=$1 AND knowledge_item_id=$2
         AND excerpt_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
        [tenantId, kid],
      );
      for (const r of evRes.rows) if (r.excerpt_ref) await tryAdd(r.excerpt_ref);
    }
  }
  return [...out].sort().slice(0, 10);
}

// ---------------- Link / review jobs ----------------

export interface LinkResult {
  status: 'linked' | 'already_linked' | 'skipped' | 'blocked' | 'unresolved_evidence';
  candidateId: string;
  goalId?: string | null;
  reason?: string;
}

async function checkUncertaintyCandidateLifecycleInTx(
  client: pg.PoolClient,
  tenantId: string,
  candidate: MotivationCandidateRow,
  now: Date,
): Promise<LinkResult | null> {
  if (candidate.motivation !== 'uncertainty_reduction') return null;
  const token = (candidate.evidence_refs ?? []).find((r) => r.startsWith('knowledge:')) ?? '';
  const kid = token.slice('knowledge:'.length);
  const krow = isUuid(kid)
    ? (
        await client.query<{
          epistemic_status: string;
          deleted_at: Date | null;
          agent_id: string;
          owner_user_id: string | null;
          user_id: string | null;
          visibility_scope: string;
        }>(
          `SELECT epistemic_status, deleted_at, agent_id, owner_user_id, user_id, visibility_scope
           FROM knowledge_items WHERE id=$1 AND tenant_id=$2`,
          [kid, tenantId],
        )
      ).rows[0]
    : undefined;
  const visible =
    !!krow &&
    krow.agent_id === candidate.agent_id &&
    (krow.visibility_scope === 'public' ||
      krow.visibility_scope === 'tenant' ||
      (krow.visibility_scope === 'agent' && krow.agent_id === candidate.agent_id) ||
      (krow.visibility_scope === 'user' &&
        (krow.owner_user_id === candidate.user_id || krow.user_id === candidate.user_id)));
  if (!krow || krow.deleted_at || !visible || ['retracted', 'archived', 'superseded'].includes(krow.epistemic_status)) {
    const row = await transitionCandidateInTx(client, candidate, 'revoked', {
      now,
      reasonCode: 'evidence_withdrawn',
      action: 'motivation.knowledge_closed',
    });
    return { status: 'skipped', candidateId: candidate.id, goalId: null, reason: row.reason_code ?? 'evidence_withdrawn' };
  }
  if (krow.epistemic_status !== 'conflicted') {
    const row = await transitionCandidateInTx(client, candidate, 'expired', {
      now,
      reasonCode: 'resolved',
      action: 'motivation.knowledge_resolved',
    });
    return { status: 'skipped', candidateId: candidate.id, goalId: null, reason: row.reason_code ?? 'resolved' };
  }
  return null;
}

export async function linkMotivationCandidateInTx(
  client: pg.PoolClient,
  tenantId: string,
  candidateId: string,
  now: Date,
): Promise<LinkResult> {
  const cur = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [candidateId, tenantId],
  );
  const candidate = cur.rows[0];
  if (!candidate) return { status: 'skipped', candidateId, reason: 'not_found' };
  if (isTerminalMotivationState(candidate.state)) {
    return { status: 'skipped', candidateId, reason: 'terminal' };
  }
  if (candidate.goal_id) {
    const goal = await client.query<{ id: string; state: string }>(
      `SELECT id, state FROM goals WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
      [candidate.goal_id, tenantId],
    );
    const existingGoal = goal.rows[0];
    if (!existingGoal) {
      const row = await transitionCandidateInTx(client, candidate, 'revoked', {
        now,
        reasonCode: 'goal_missing',
        action: 'motivation.goal_missing',
      });
      return { status: 'skipped', candidateId, goalId: null, reason: row.reason_code ?? 'goal_missing' };
    }
    const closed = await goalCloseForState(existingGoal.state);
    if (closed) {
      const row = await transitionCandidateInTx(client, candidate, closed.toState, {
        now,
        reasonCode: closed.reasonCode,
        action: 'motivation.goal_closed',
      });
      return { status: 'skipped', candidateId, goalId: existingGoal.id, reason: row.reason_code ?? closed.reasonCode };
    }
    if (candidate.state !== 'linked') {
      await transitionCandidateInTx(client, candidate, 'linked', {
        now,
        reasonCode: candidate.reason_code ?? 'goal_linked',
        goalId: candidate.goal_id,
      });
    }
    return { status: 'already_linked', candidateId, goalId: candidate.goal_id };
  }
  if (candidate.state === 'linked') {
    // 外键置空或目标被硬删除后不得重建新目标。
    const row = await transitionCandidateInTx(client, candidate, 'revoked', {
      now,
      reasonCode: 'goal_missing',
      action: 'motivation.goal_missing',
    });
    return { status: 'skipped', candidateId, goalId: null, reason: row.reason_code ?? 'goal_missing' };
  }
  if (
    (candidate.state === 'candidate' || candidate.state === 'deferred') &&
    candidate.review_deadline &&
    new Date(candidate.review_deadline).getTime() <= now.getTime()
  ) {
    const row = await transitionCandidateInTx(client, candidate, 'expired', {
      now,
      reasonCode: 'review_deadline',
      action: 'motivation.link_deadline_expired',
    });
    return { status: 'skipped', candidateId, goalId: null, reason: row.reason_code ?? 'review_deadline' };
  }

  const knowledgeLifecycle = await checkUncertaintyCandidateLifecycleInTx(client, tenantId, candidate, now);
  if (knowledgeLifecycle) return knowledgeLifecycle;

  const subject = await client.query<{
    agent_archived: Date | null;
    agent_deleted: Date | null;
    user_disabled: Date | null;
    relationship_status: string | null;
  }>(
    `SELECT a.archived_at AS agent_archived, a.deleted_at AS agent_deleted, u.disabled_at AS user_disabled,
            r.status AS relationship_status
     FROM motivation_candidates c
     JOIN agents a ON a.id=c.agent_id AND a.tenant_id=c.tenant_id
     JOIN users u ON u.id=c.user_id AND u.tenant_id=c.tenant_id
     LEFT JOIN relationship_states r ON r.tenant_id=c.tenant_id AND r.agent_id=c.agent_id AND r.user_id=c.user_id
     WHERE c.id=$1 AND c.tenant_id=$2`,
    [candidate.id, tenantId],
  );
  const s = subject.rows[0];
  if (!s || s.agent_archived || s.agent_deleted || s.user_disabled) {
    const next = boundedNextReviewAt(now, candidate.review_deadline);
    const row = await transitionCandidateInTx(client, candidate, 'deferred', {
      now,
      reasonCode: 'subject_inactive',
      nextReviewAt: next,
    });
    return { status: 'blocked', candidateId, goalId: null, reason: row.reason_code ?? 'subject_inactive' };
  }
  if (s.relationship_status !== 'active') {
    const next = boundedNextReviewAt(now, candidate.review_deadline);
    await transitionCandidateInTx(client, candidate, 'deferred', {
      now,
      reasonCode: 'relationship_inactive',
      nextReviewAt: next,
    });
    return { status: 'blocked', candidateId, goalId: null, reason: 'relationship_inactive' };
  }

  const concreteEvidence = await resolveGoalEvidenceInTx(
    client,
    tenantId,
    candidate.agent_id,
    candidate.user_id,
    candidate.evidence_refs ?? [],
  );
  if (concreteEvidence.length === 0) {
    const next = boundedNextReviewAt(now, candidate.review_deadline);
    await touchCandidateReasonInTx(client, candidate, 'evidence_unresolved', {
      now,
      nextReviewAt: next,
      action: 'motivation.evidence_unresolved',
    });
    return { status: 'unresolved_evidence', candidateId, goalId: null, reason: 'evidence_unresolved' };
  }

  const interestRef = (candidate.evidence_refs ?? []).find((r) => r.startsWith('interest:'));
  const interestId = interestRef ? interestRef.slice('interest:'.length) : null;
  const mapping = goalMappingForMotivation(candidate.motivation, { interestId });
  let goalId = newId();
  let reusedGoal = false;
  if (candidate.visibility_scope === 'private' && !candidate.group_id) {
    const sameQuestion = normalizeQuestionText(candidate.question);
    const existingGoals = await client.query<{ id: string; title: string }>(
      `SELECT id, title FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
         AND motivation=$4
         AND state NOT IN ('completed','cancelled','abandoned','rejected','expired')
       ORDER BY created_at ASC, id ASC`,
      [tenantId, candidate.agent_id, candidate.user_id, candidate.motivation],
    );
    const matched = existingGoals.rows.find((r) => normalizeQuestionText(r.title) === sameQuestion);
    if (matched) {
      goalId = matched.id;
      reusedGoal = true;
    }
  }
  if (!reusedGoal) {
    await client.query(
      `INSERT INTO goals(
         id, tenant_id, agent_id, user_id, origin, state, title, description,
         success_criteria, constraints, priority, resource_budget, evidence_refs, due_at,
         motivation, initiated_by, interest_refs, version, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,'proposed',$6,$7,$8::jsonb,$9::jsonb,$10,'{}'::jsonb,$11::jsonb,$12,$13,$14,$15::jsonb,1,$16,$16)`,
      [
        goalId,
        tenantId,
        candidate.agent_id,
        candidate.user_id,
        mapping.origin,
        candidate.question,
        `由动机候选 ${candidate.id} 生成的 proposed 目标`,
        JSON.stringify(['解决该问题并记录证据']),
        JSON.stringify([candidate.stop_condition]),
        candidate.priority,
        JSON.stringify(concreteEvidence),
        null,
        mapping.motivation,
        mapping.initiatedBy,
        JSON.stringify(mapping.interestRefs),
        now,
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId: candidate.agent_id,
      userId: candidate.user_id,
      eventType: 'goal.proposed',
      aggregateType: 'goal',
      aggregateId: goalId,
      aggregateVersion: 1,
      idempotencyKey: `${MOTIVATION_LINK_JOB}:${candidate.id}:v${candidate.version}:goal`,
      payload: {
        origin: mapping.origin,
        motivation: mapping.motivation,
        initiatedBy: mapping.initiatedBy,
        sourceCandidateId: candidate.id,
        ...(interestId ? { sourceInterestId: interestId } : {}),
        evidenceRefs: concreteEvidence,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'motivation-engine',
      action: 'goal.propose',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'success',
      metadata: {
        origin: mapping.origin,
        motivation: mapping.motivation,
        initiatedBy: mapping.initiatedBy,
        sourceCandidateId: candidate.id,
        evidenceCount: concreteEvidence.length,
      },
    });
  } else {
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'motivation-engine',
      action: 'motivation.goal_reused',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'success',
      metadata: {
        candidateId: candidate.id,
        motivation: candidate.motivation,
        goalState: 'reused_nonterminal',
      },
    });
  }
  const linked = await transitionCandidateInTx(client, candidate, 'linked', {
    now,
    reasonCode: reusedGoal ? 'goal_reused' : 'goal_created',
    goalId,
    action: 'motivation.linked',
    metadata: reusedGoal ? { reusedGoalId: goalId } : { createdGoalId: goalId },
  });
  return { status: 'linked', candidateId, goalId: linked.goal_id };
}

export async function runMotivationLinkJob(
  tenantId: string,
  candidateId: string,
  now: Date = new Date(),
): Promise<LinkResult> {
  return withTransaction((client) => linkMotivationCandidateInTx(client, tenantId, candidateId, now));
}

export interface EvaluateCommitmentPayload {
  relationshipId?: unknown;
  commitmentId?: unknown;
  dueAt?: unknown;
}

export async function runMotivationEvaluateJob(
  tenantId: string,
  payload: EvaluateCommitmentPayload,
  now: Date = new Date(),
): Promise<{ status: string; candidateId?: string }> {
  const relationshipId = typeof payload.relationshipId === 'string' ? payload.relationshipId : '';
  const commitmentId = typeof payload.commitmentId === 'string' ? payload.commitmentId : '';
  const dueRaw = typeof payload.dueAt === 'string' ? payload.dueAt : '';
  if (!isUuid(relationshipId) || !commitmentId || !dueRaw) return { status: 'skipped_invalid' };
  const dueAt = new Date(dueRaw);
  if (Number.isNaN(dueAt.getTime())) return { status: 'skipped_invalid' };
  return withTransaction(async (client) => {
    const relRes = await client.query<{
      agent_id: string;
      user_id: string;
      status: string;
      commitments: unknown;
      agent_archived: Date | null;
      agent_deleted: Date | null;
      user_disabled: Date | null;
    }>(
      `SELECT r.agent_id, r.user_id, r.status, r.commitments,
              a.archived_at AS agent_archived, a.deleted_at AS agent_deleted, u.disabled_at AS user_disabled
       FROM relationship_states r
       JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
       JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id
       WHERE r.id=$1 AND r.tenant_id=$2 FOR UPDATE OF r`,
      [relationshipId, tenantId],
    );
    const rel = relRes.rows[0];
    if (!rel || rel.status !== 'active' || rel.agent_archived || rel.agent_deleted || rel.user_disabled) {
      return { status: 'skipped_relationship_inactive' };
    }
    const commitment = parseActiveCommitments(rel.commitments).find(
      (c) => c.id === commitmentId && c.dueAt.getTime() === dueAt.getTime(),
    );
    if (!commitment) return { status: 'skipped_commitment_inactive' };
    if (!isDueWithinCommitmentWindow(commitment.dueAt, now)) return { status: 'skipped_not_in_window' };
    const ref = commitmentEvidenceRef(relationshipId, commitment.id);
    const res = await upsertMotivationCandidateInTx(client, {
      tenantId,
      agentId: rel.agent_id,
      userId: rel.user_id,
      motivation: 'commitment',
      initiatedBy: 'system',
      question: buildCommitmentQuestion(commitment.text),
      stopCondition: defaultStopCondition('commitment', commitment.id.slice(0, 24)),
      evidenceRefs: [ref],
      evidenceVersionMeta: [relationshipId, commitment.id, commitment.dueAt.toISOString(), sha256Hex(commitment.text).slice(0, 16)],
      priority: 80,
      state: 'candidate',
      nextReviewAt: commitment.dueAt,
      reviewDeadline: commitment.dueAt,
      now,
      enqueueLink: true,
    });
    return { status: res.action, candidateId: res.row?.id };
  });
}

export interface ReviewResult {
  status: 'reviewed' | 'skipped';
  changed: boolean;
  reason: string;
  candidate?: MotivationCandidateRow;
}

async function goalCloseForState(state: string): Promise<{ toState: MotivationState; reasonCode: string } | null> {
  switch (state) {
    case 'completed':
      return { toState: 'expired', reasonCode: 'goal_completed' };
    case 'cancelled':
      return { toState: 'revoked', reasonCode: 'goal_cancelled' };
    case 'abandoned':
      return { toState: 'revoked', reasonCode: 'goal_abandoned' };
    case 'rejected':
      return { toState: 'revoked', reasonCode: 'goal_rejected' };
    case 'expired':
      return { toState: 'expired', reasonCode: 'goal_expired' };
    default:
      return null;
  }
}

export async function reviewMotivationCandidateInTx(
  client: pg.PoolClient,
  tenantId: string,
  candidateId: string,
  now: Date,
): Promise<ReviewResult> {
  const cur = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
    [candidateId, tenantId],
  );
  const candidate = cur.rows[0];
  if (!candidate) return { status: 'skipped', changed: false, reason: 'not_found' };
  if (isTerminalMotivationState(candidate.state)) {
    return { status: 'skipped', changed: false, reason: 'terminal', candidate };
  }
  if (candidate.state === 'linked' && !candidate.goal_id) {
    const row = await transitionCandidateInTx(client, candidate, 'revoked', {
      now,
      reasonCode: 'goal_missing',
      action: 'motivation.reviewed',
    });
    return { status: 'reviewed', changed: true, reason: 'goal_missing', candidate: row };
  }
  if (candidate.state === 'linked' && candidate.goal_id) {
    const goal = await client.query<{ state: string; due_at: Date | null }>(
      `SELECT state, due_at FROM goals WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL`,
      [candidate.goal_id, tenantId, candidate.agent_id],
    );
    const goalRow = goal.rows[0];
    if (!goalRow) {
      const row = await transitionCandidateInTx(client, candidate, 'revoked', {
        now,
        reasonCode: 'goal_missing',
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: 'goal_missing', candidate: row };
    }
    const closed = await goalCloseForState(goalRow.state);
    if (closed) {
      const row = await transitionCandidateInTx(client, candidate, closed.toState, {
        now,
        reasonCode: closed.reasonCode,
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: closed.reasonCode, candidate: row };
    }
    const nowMs = now.getTime();
    const dueAt = goalRow.due_at ? new Date(goalRow.due_at) : null;
    const dueMs = dueAt ? dueAt.getTime() : null;
    // proposed/evaluating 目标尚未激活但候选仍应保持关联：滚动复审与截止，避免待批超过 7 天后
    // 候选过期、随后目标获批进入 active 形成“active Goal + expired 候选”的不一致。
    if (goalRow.state === 'proposed' || goalRow.state === 'evaluating') {
      const next = new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
      const row = await touchCandidateReasonInTx(client, candidate, 'goal_pending', {
        now,
        nextReviewAt: next,
        reviewDeadline: next,
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: row.version !== candidate.version, reason: 'goal_pending', candidate: row };
    }
    if (goalRow.state === 'blocked' || goalRow.state === 'paused') {
      const preservedReason =
        candidate.reason_code && /(budget|blocked|paused)/i.test(candidate.reason_code)
          ? candidate.reason_code
          : goalRow.state === 'blocked'
            ? 'goal_blocked'
            : 'goal_paused';
      const next = new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
      const rolling = dueMs === null || dueMs <= nowMs;
      const nextDeadline = rolling ? next : dueAt!;
      const row = await touchCandidateReasonInTx(client, candidate, preservedReason, {
        now,
        nextReviewAt: next,
        reviewDeadline: nextDeadline,
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: row.version !== candidate.version, reason: preservedReason, candidate: row };
    }
    if (goalRow.state === 'active') {
      if (dueMs === null) {
        const next = new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
        const row = await touchCandidateReasonInTx(client, candidate, 'goal_linked', {
          now,
          nextReviewAt: next,
          reviewDeadline: next,
          action: 'motivation.reviewed',
        });
        return { status: 'reviewed', changed: row.version !== candidate.version, reason: 'goal_linked', candidate: row };
      }
      if (dueMs <= nowMs) {
        const next = new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
        const row = await touchCandidateReasonInTx(client, candidate, 'goal_due_pending', {
          now,
          nextReviewAt: next,
          reviewDeadline: next,
          action: 'motivation.reviewed',
        });
        return { status: 'reviewed', changed: row.version !== candidate.version, reason: 'goal_due_pending', candidate: row };
      }
      const next = new Date(Math.min(nowMs + MOTIVATION_REVIEW_WINDOW_MS, dueMs));
      const row = await touchCandidateReasonInTx(client, candidate, 'goal_linked', {
        now,
        nextReviewAt: next,
        reviewDeadline: dueAt,
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: row.version !== candidate.version, reason: 'goal_linked', candidate: row };
    }
  }
  const due = !candidate.next_review_at || new Date(candidate.next_review_at).getTime() <= now.getTime();
  const deadlinePassed = !!candidate.review_deadline && new Date(candidate.review_deadline).getTime() <= now.getTime();
  if (!due && !deadlinePassed) {
    return { status: 'skipped', changed: false, reason: 'not_due', candidate };
  }
  if (deadlinePassed && (candidate.state === 'candidate' || candidate.state === 'deferred')) {
    const row = await transitionCandidateInTx(client, candidate, 'expired', {
      now,
      reasonCode: 'review_deadline',
      action: 'motivation.reviewed',
    });
    return { status: 'reviewed', changed: true, reason: 'review_deadline', candidate: row };
  }

  if (
    !candidate.goal_id &&
    candidate.reason_code === 'evidence_unresolved' &&
    (candidate.state === 'candidate' || candidate.state === 'deferred')
  ) {
    const link = await linkMotivationCandidateInTx(client, tenantId, candidate.id, now);
    const latestRes = await client.query<MotivationCandidateRow>(
      `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates WHERE id=$1 AND tenant_id=$2`,
      [candidate.id, tenantId],
    );
    const latest = latestRes.rows[0] ?? candidate;
    return {
      status: 'reviewed',
      changed: latest.version !== candidate.version,
      reason: link.status === 'linked' || link.status === 'already_linked' ? 'goal_linked' : link.reason ?? link.status,
      candidate: latest,
    };
  }

  if (candidate.motivation === 'commitment') {
    const token = (candidate.evidence_refs ?? []).find((r) => r.startsWith('relationship:')) ?? '';
    const match = /^relationship:([0-9a-f-]{36})#commitment:(.+)$/i.exec(token);
    if (!match) {
      const row = await transitionCandidateInTx(client, candidate, 'revoked', {
        now,
        reasonCode: 'commitment_cancelled',
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: 'commitment_cancelled', candidate: row };
    }
    const relRes = await client.query<{ status: string; commitments: unknown; agent_archived: Date | null; agent_deleted: Date | null; user_disabled: Date | null }>(
      `SELECT r.status, r.commitments, a.archived_at AS agent_archived, a.deleted_at AS agent_deleted, u.disabled_at AS user_disabled
       FROM relationship_states r
       JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
       JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id
       WHERE r.id=$1 AND r.tenant_id=$2`,
      [match[1], tenantId],
    );
    const rel = relRes.rows[0];
    const active = rel
      ? parseActiveCommitments(rel.commitments).find(
          (c) =>
            c.id === match[2] &&
            (!candidate.review_deadline || c.dueAt.getTime() === new Date(candidate.review_deadline).getTime()),
        )
      : undefined;
    if (!rel || rel.status !== 'active' || rel.agent_archived || rel.agent_deleted || rel.user_disabled || !active) {
      const row = await transitionCandidateInTx(client, candidate, 'revoked', {
        now,
        reasonCode: 'commitment_cancelled',
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: 'commitment_cancelled', candidate: row };
    }
  }

  if (candidate.motivation === 'uncertainty_reduction') {
    const token = (candidate.evidence_refs ?? []).find((r) => r.startsWith('knowledge:')) ?? '';
    const kid = token.slice('knowledge:'.length);
    const krow = kid
      ? (
          await client.query<{ epistemic_status: string; deleted_at: Date | null }>(
            `SELECT epistemic_status, deleted_at FROM knowledge_items WHERE id=$1 AND tenant_id=$2`,
            [kid, tenantId],
          )
        ).rows[0]
      : undefined;
    if (!krow || krow.deleted_at || ['retracted', 'archived', 'superseded'].includes(krow.epistemic_status)) {
      const row = await transitionCandidateInTx(client, candidate, 'revoked', {
        now,
        reasonCode: 'evidence_withdrawn',
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: 'evidence_withdrawn', candidate: row };
    }
    if (krow.epistemic_status !== 'conflicted') {
      const row = await transitionCandidateInTx(client, candidate, 'expired', {
        now,
        reasonCode: 'resolved',
        action: 'motivation.reviewed',
      });
      return { status: 'reviewed', changed: true, reason: 'resolved', candidate: row };
    }
  }

  if (deadlinePassed) {
    const row = await transitionCandidateInTx(client, candidate, 'expired', {
      now,
      reasonCode: 'review_deadline',
      action: 'motivation.reviewed',
    });
    return { status: 'reviewed', changed: true, reason: 'review_deadline', candidate: row };
  }

  const next = boundedNextReviewAt(now, candidate.review_deadline);
  const row = await touchCandidateReasonInTx(client, candidate, candidate.reason_code ?? 'review_rescheduled', {
    now,
    nextReviewAt: next,
    action: 'motivation.reviewed',
  });
  if (row.version === candidate.version) {
    const updated = await transitionCandidateInTx(client, candidate, candidate.state, {
      now,
      reasonCode: `${candidate.reason_code ?? 'active'}_reviewed`,
      nextReviewAt: next,
      action: 'motivation.reviewed',
    });
    return { status: 'reviewed', changed: true, reason: 'rescheduled', candidate: updated };
  }
  return { status: 'reviewed', changed: true, reason: 'rescheduled', candidate: row };
}

export async function reviewMotivationCandidateById(
  tenantId: string,
  candidateId: string,
  now: Date = new Date(),
): Promise<ReviewResult> {
  return withTransaction((client) => reviewMotivationCandidateInTx(client, tenantId, candidateId, now));
}

// ---------------- Event consumer ----------------

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

async function closeCandidatesByGoalStateInTx(
  client: pg.PoolClient,
  tenantId: string,
  goalId: string,
  opts: { now: Date; toState?: MotivationState; reasonCode: string; action?: string; preserveState?: boolean },
): Promise<MotivationCandidateRow[]> {
  const rows = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND goal_id=$2 AND ${ACTIVE_STATES_SQL} FOR UPDATE`,
    [tenantId, goalId],
  );
  const changed: MotivationCandidateRow[] = [];
  for (const c of rows.rows) {
    if (opts.preserveState) {
      const next = boundedNextReviewAt(opts.now, c.review_deadline);
      const nextDeadline =
        c.review_deadline && new Date(c.review_deadline).getTime() > opts.now.getTime() ? c.review_deadline : next;
      const row = await touchCandidateReasonInTx(client, c, opts.reasonCode, {
        now: opts.now,
        nextReviewAt: next,
        reviewDeadline: nextDeadline,
        action: opts.action,
      });
      if (row.version !== c.version) changed.push(row);
    } else if (opts.toState) {
      const row = await transitionCandidateInTx(client, c, opts.toState, {
        now: opts.now,
        reasonCode: opts.reasonCode,
        action: opts.action,
      });
      if (row.version !== c.version) changed.push(row);
    }
  }
  return changed;
}

async function handleGoalProposed(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  const payload = asRecord(event.payload);
  if (payload.origin !== 'user_request' || !event.user_id || !event.agent_id) {
    return { handled: true, changed: false, action: 'ignored_goal_proposed' };
  }
  const goalRes = await client.query<{
    id: string;
    title: string;
    user_id: string | null;
    origin: string;
    state: string;
    due_at: Date | null;
    evidence_refs: unknown;
  }>(
    `SELECT id, title, user_id, origin, state, due_at, evidence_refs FROM goals
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
    [event.aggregate_id, event.tenant_id, event.agent_id, event.user_id],
  );
  const goal = goalRes.rows[0];
  if (!goal || goal.origin !== 'user_request') {
    return { handled: true, changed: false, action: 'goal_not_found' };
  }
  const close = await goalCloseForState(goal.state);
  if (close) {
    const closed = await closeCandidatesByGoalStateInTx(client, event.tenant_id, goal.id, {
      now,
      toState: close.toState,
      reasonCode: close.reasonCode,
      action: 'motivation.goal_closed',
    });
    return {
      handled: true,
      changed: closed.length > 0,
      action: 'ignored_goal_terminal',
      candidateIds: closed.map((r) => r.id),
    };
  }
  const existingByGoal = await client.query<{ id: string }>(
    `SELECT id FROM motivation_candidates WHERE tenant_id=$1 AND goal_id=$2 AND ${ACTIVE_STATES_SQL} LIMIT 1`,
    [event.tenant_id, goal.id],
  );
  if (existingByGoal.rows[0]) {
    return { handled: true, changed: false, action: 'already_linked_goal', candidateIds: [existingByGoal.rows[0].id] };
  }
  const nowMs = now.getTime();
  const dueMs = goal.due_at ? new Date(goal.due_at).getTime() : null;
  const nextReviewAt =
    dueMs !== null
      ? new Date(Math.min(nowMs + MOTIVATION_REVIEW_WINDOW_MS, dueMs))
      : new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
  const reviewDeadline = dueMs !== null ? new Date(dueMs) : nextReviewAt;
  const question = buildUserRequestQuestion(goal.title);
  const res = await upsertMotivationCandidateInTx(client, {
    tenantId: event.tenant_id,
    agentId: event.agent_id,
    userId: event.user_id,
    motivation: 'user_request',
    initiatedBy: 'user',
    question,
    questionKeyOverride: buildQuestionKey(`goal:${goal.id}:${question}`),
    stopCondition: defaultStopCondition('user_request', goal.id.slice(0, 24)),
    evidenceRefs: [`goal:${goal.id}`],
    evidenceVersionMeta: [goal.id, String(goal.state ?? '')],
    priority: 90,
    state: 'linked',
    goalId: goal.id,
    triggerEventId: event.event_id,
    triggerEventType: event.event_type,
    nextReviewAt: nextReviewAt,
    reviewDeadline,
    reasonCode: 'goal_linked',
    now,
    enqueueLink: false,
  });
  return {
    handled: true,
    changed: res.action === 'inserted' || res.action === 'updated',
    action: `candidate_${res.action}`,
    candidateIds: res.row ? [res.row.id] : [],
  };
}

async function handleKnowledgeConflict(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  const payload = asRecord(event.payload);
  const itemId = typeof payload.itemId === 'string' ? payload.itemId : event.aggregate_id;
  if (!isUuid(itemId)) return { handled: true, changed: false, action: 'invalid_knowledge_item' };
  const itemRes = await client.query<{
    id: string;
    agent_id: string;
    user_id: string | null;
    owner_user_id: string | null;
    visibility_scope: string;
    subject: string | null;
    predicate: string | null;
    epistemic_status: string;
    version: number;
    evidence_refs: unknown;
    deleted_at: Date | null;
  }>(
    `SELECT id, agent_id, user_id, owner_user_id, visibility_scope, subject, predicate,
            epistemic_status, version, evidence_refs, deleted_at
     FROM knowledge_items WHERE id=$1 AND tenant_id=$2`,
    [itemId, event.tenant_id],
  );
  const item = itemRes.rows[0];
  if (!item || item.deleted_at || item.epistemic_status !== 'conflicted') {
    return { handled: true, changed: false, action: 'knowledge_not_conflicted' };
  }
  if (event.agent_id && item.agent_id !== event.agent_id) {
    return { handled: true, changed: false, action: 'agent_mismatch' };
  }
  const userId = event.user_id ?? item.owner_user_id ?? item.user_id;
  if (!userId) return { handled: true, changed: false, action: 'no_user_scope' };
  const visible =
    item.visibility_scope === 'public' ||
    item.visibility_scope === 'tenant' ||
    item.visibility_scope === 'agent' ||
    (item.visibility_scope === 'user' && (item.owner_user_id === userId || item.user_id === userId));
  if (!visible) return { handled: true, changed: false, action: 'not_visible' };

  const relRes = await client.query<{ id: string }>(
    `SELECT id FROM knowledge_relations
     WHERE tenant_id=$1 AND relation_type='contradicts'
       AND (from_knowledge_id=$2 OR to_knowledge_id=$2)
     ORDER BY id`,
    [event.tenant_id, item.id],
  );
  const itemRefs = Array.isArray(item.evidence_refs)
    ? item.evidence_refs.filter((x): x is string => typeof x === 'string')
    : [];
  const question = buildUncertaintyQuestion(item.subject, item.predicate);
  const existingScheduleRes = await client.query<{ next_review_at: Date | null; review_deadline: Date | null }>(
    `SELECT next_review_at, review_deadline FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND visibility_scope='private' AND group_id IS NULL
       AND motivation='uncertainty_reduction' AND question_key=$4 AND ${ACTIVE_STATES_SQL}
     ORDER BY created_at ASC, id ASC LIMIT 1`,
    [event.tenant_id, item.agent_id, userId, buildQuestionKey(question)],
  );
  const existingSchedule = existingScheduleRes.rows[0];
  const evidenceVersion =
    typeof payload.evidenceVersion === 'string' && payload.evidenceVersion.trim()
      ? payload.evidenceVersion.trim()
      : null;
  const meta = [
    `knowledge:${item.id}`,
    `itemVersion:${item.version}`,
    `trigger:${event.event_type}`,
    ...(evidenceVersion ? [`evidenceVersion:${evidenceVersion}`] : []),
    ...relRes.rows.map((r) => `relation:${r.id}`),
    ...itemRefs.map((r) => `evidence:${r}`),
  ];
  // 复核周期 24h 与硬截止 7d 分离；首次产生时间决定上限，重放沿用既有时间不续期。
  const nextReviewAt = existingSchedule?.next_review_at
    ? new Date(existingSchedule.next_review_at)
    : new Date(now.getTime() + MOTIVATION_REVIEW_WINDOW_MS);
  const reviewDeadline = existingSchedule?.review_deadline
    ? new Date(existingSchedule.review_deadline)
    : new Date(now.getTime() + MOTIVATION_UNRESOLVED_HORIZON_MS);
  const res = await upsertMotivationCandidateInTx(client, {
    tenantId: event.tenant_id,
    agentId: item.agent_id,
    userId,
    motivation: 'uncertainty_reduction',
    initiatedBy: 'agent',
    question,
    stopCondition: defaultStopCondition('uncertainty_reduction', item.id.slice(0, 24)),
    evidenceRefs: [`knowledge:${item.id}`],
    evidenceVersionMeta: meta,
    priority: 70,
    state: 'candidate',
    triggerEventId: event.event_id,
    triggerEventType: event.event_type,
    nextReviewAt,
    reviewDeadline,
    now,
    enqueueLink: true,
  });
  return {
    handled: true,
    changed: res.action === 'inserted' || res.action === 'updated',
    action: `candidate_${res.action}`,
    candidateIds: res.row ? [res.row.id] : [],
  };
}

async function handleKnowledgeEvidenceChanged(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  const payload = asRecord(event.payload);
  const itemId = typeof payload.itemId === 'string' ? payload.itemId : event.aggregate_id;
  if (!isUuid(itemId)) return { handled: true, changed: false, action: 'invalid_knowledge_item' };
  const itemRes = await client.query<{ epistemic_status: string; deleted_at: Date | null }>(
    `SELECT epistemic_status, deleted_at FROM knowledge_items WHERE id=$1 AND tenant_id=$2`,
    [itemId, event.tenant_id],
  );
  const item = itemRes.rows[0];
  if (!item || item.deleted_at || ['retracted', 'archived', 'superseded'].includes(item.epistemic_status)) {
    return closeKnowledgeCandidates(client, event, now, 'revoked', 'evidence_withdrawn');
  }
  if (item.epistemic_status !== 'conflicted') {
    return closeKnowledgeCandidates(client, event, now, 'expired', 'resolved');
  }
  return handleKnowledgeConflict(client, event, now);
}

async function closeKnowledgeCandidates(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
  toState: MotivationState,
  reasonCode: string,
): Promise<MotivationApplyResult> {
  const payload = asRecord(event.payload);
  const itemId = typeof payload.itemId === 'string' ? payload.itemId : event.aggregate_id;
  if (!isUuid(itemId)) return { handled: true, changed: false, action: 'invalid_knowledge_item' };
  const token = `knowledge:${itemId}`;
  const rows = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND evidence_refs @> $2::jsonb AND ${ACTIVE_STATES_SQL}
     FOR UPDATE`,
    [event.tenant_id, JSON.stringify([token])],
  );
  const changed: string[] = [];
  for (const c of rows.rows) {
    const row = await transitionCandidateInTx(client, c, toState, {
      now,
      reasonCode,
      action: 'motivation.knowledge_closed',
    });
    if (row.version !== c.version) changed.push(row.id);
  }
  return { handled: true, changed: changed.length > 0, action: `closed_${toState}`, candidateIds: changed };
}

async function handleActionFailed(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  if (!isUuid(event.aggregate_id)) return { handled: true, changed: false, action: 'invalid_action' };
  const actionRes = await client.query<{
    id: string;
    agent_id: string;
    user_id: string | null;
    tool_name: string;
    goal_id: string | null;
    state: string;
    updated_at: Date;
  }>(
    `SELECT id, agent_id, user_id, tool_name, goal_id, state, updated_at FROM action_requests
     WHERE id=$1 AND tenant_id=$2`,
    [event.aggregate_id, event.tenant_id],
  );
  const action = actionRes.rows[0];
  if (!action) return { handled: true, changed: false, action: 'action_not_found' };
  if (!['failed', 'timed_out'].includes(action.state)) {
    return { handled: true, changed: false, action: 'not_failure_terminal' };
  }
  const userId = event.user_id ?? action.user_id;
  if (!userId) return { handled: true, changed: false, action: 'no_user_scope' };
  const windowStart = new Date(now.getTime() - MOTIVATION_FAILURE_WINDOW_MS);
  const actionGoalId = action.goal_id ?? null;
  const failsRes = await client.query<{ id: string }>(
    `SELECT a.id FROM action_requests a
     WHERE a.tenant_id=$1 AND a.agent_id=$2 AND a.user_id=$3 AND a.tool_name=$4
       AND (($6::uuid IS NOT NULL AND a.goal_id=$6::uuid) OR ($6::uuid IS NULL AND a.goal_id IS NULL))
       AND a.state IN ('failed','timed_out')
       AND GREATEST(a.updated_at, COALESCE((SELECT max(ar.completed_at) FROM action_results ar WHERE ar.action_request_id=a.id), a.updated_at)) >= $5
     ORDER BY a.updated_at DESC, a.id LIMIT 10`,
    [event.tenant_id, action.agent_id, userId, action.tool_name, windowStart, actionGoalId],
  );
  const failureCount = failsRes.rows.length;
  if (failureCount < 2) return { handled: true, changed: false, action: 'below_threshold', candidateIds: [] };
  const failureRefs = failsRes.rows.map((r) => `action:${r.id}`);
  const groupingDetail = actionGoalId
    ? `${action.tool_name.slice(0, 80)}@${actionGoalId}`
    : action.tool_name.slice(0, 80);
  const stopCondition = defaultStopCondition('strategy_improvement', groupingDetail);
  const question = buildStrategyQuestion(action.tool_name, failureCount, actionGoalId);
  const existingRes = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND motivation='strategy_improvement'
       AND stop_condition=$4 AND ${ACTIVE_STATES_SQL}
     FOR UPDATE`,
    [event.tenant_id, action.agent_id, userId, stopCondition],
  );
  const existing = existingRes.rows[0];
  if (existing && failureCount > MOTIVATION_STRATEGY_FAILURE_LIMIT) {
    await writeAudit(client, {
      tenantId: event.tenant_id,
      actorType: 'system',
      actorId: 'motivation-engine',
      action: 'motivation.suppressed_attempt_limit',
      targetType: 'action_request',
      targetId: action.id,
      outcome: 'denied',
      metadata: { toolName: action.tool_name, goalId: actionGoalId, failureCount, limit: MOTIVATION_STRATEGY_FAILURE_LIMIT },
    });
    return { handled: true, changed: false, action: 'suppressed_attempt_limit', candidateIds: existing ? [existing.id] : [] };
  }
  if (existing) {
    const mergedRefs = normalizeEvidenceRefs([...(existing.evidence_refs ?? []), ...failureRefs]);
    const evidenceVersion = computeEvidenceVersionWithMeta(mergedRefs, [
      action.tool_name,
      actionGoalId ?? 'no-goal',
      failureCount,
      ...failsRes.rows.map((r) => r.id),
    ]);
    const qNorm = normalizeQuestionText(question);
    const qKey = buildQuestionKey(qNorm);
    const nextReviewAt = new Date(now.getTime() + MOTIVATION_REVIEW_WINDOW_MS);
    if (
      existing.question === qNorm &&
      existing.evidence_version === evidenceVersion &&
      JSON.stringify(existing.evidence_refs ?? []) === JSON.stringify(mergedRefs)
    ) {
      return { handled: true, changed: false, action: 'unchanged', candidateIds: [existing.id] };
    }
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `motivation:${event.tenant_id}:${action.agent_id}:${userId}:private::strategy_improvement:${qKey}`,
    ]);
    const upd = await client.query<MotivationCandidateRow>(
      `UPDATE motivation_candidates
       SET question=$2, question_key=$3, evidence_refs=$4::jsonb, evidence_version=$5,
           next_review_at=$6, review_deadline=$7, version=version+1, updated_at=$8
       WHERE id=$1 RETURNING ${CANDIDATE_COLUMNS}`,
      [existing.id, qNorm, qKey, JSON.stringify(mergedRefs), evidenceVersion, nextReviewAt, nextReviewAt, now],
    );
    const row = upd.rows[0]!;
    await appendCandidateEvent(client, row, 'motivation.candidate_updated');
    await auditCandidate(client, row, 'motivation.strategy_evidence_updated', { failureCount });
    return { handled: true, changed: true, action: 'candidate_updated', candidateIds: [row.id] };
  }
  const reviewDeadline = new Date(now.getTime() + MOTIVATION_REVIEW_WINDOW_MS);
  const res = await upsertMotivationCandidateInTx(client, {
    tenantId: event.tenant_id,
    agentId: action.agent_id,
    userId,
    motivation: 'strategy_improvement',
    initiatedBy: 'agent',
    question,
    stopCondition,
    evidenceRefs: failureRefs,
    evidenceVersionMeta: [action.tool_name, actionGoalId ?? 'no-goal', failureCount, ...failsRes.rows.map((r) => r.id)],
    priority: 60,
    state: 'candidate',
    triggerEventId: event.event_id,
    triggerEventType: event.event_type,
    nextReviewAt: reviewDeadline,
    reviewDeadline,
    now,
    enqueueLink: true,
  });
  return {
    handled: true,
    changed: res.action === 'inserted' || res.action === 'updated',
    action: `candidate_${res.action}`,
    candidateIds: res.row ? [res.row.id] : [],
  };
}

async function handleRelationshipUpdated(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  if (!event.agent_id || !event.user_id) return { handled: true, changed: false, action: 'no_scope' };
  const relRes = await client.query<{ id: string; status: string; commitments: unknown }>(
    `SELECT id, status, commitments FROM relationship_states
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 FOR UPDATE`,
    [event.tenant_id, event.agent_id, event.user_id],
  );
  const rel = relRes.rows[0];
  if (!rel) return { handled: true, changed: false, action: 'relationship_not_found' };
  const candRes = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND motivation='commitment'
       AND ${ACTIVE_STATES_SQL} FOR UPDATE`,
    [event.tenant_id, event.agent_id, event.user_id],
  );
  const changed: string[] = [];
  if (rel.status !== 'active') {
    for (const c of candRes.rows) {
      const token = (c.evidence_refs ?? []).find((r) => r.startsWith(`relationship:${rel.id}#commitment:`));
      if (!token) continue;
      const row = await transitionCandidateInTx(client, c, 'revoked', {
        now,
        reasonCode: `relationship_${rel.status}`,
        action: 'motivation.relationship_closed',
      });
      if (row.version !== c.version) changed.push(row.id);
    }
    return { handled: true, changed: changed.length > 0, action: 'relationship_inactive', candidateIds: changed };
  }
  const active = parseActiveCommitments(rel.commitments);
  for (const c of candRes.rows) {
    const token = (c.evidence_refs ?? []).find((r) => r.startsWith(`relationship:${rel.id}#commitment:`)) ?? '';
    const match = /#commitment:(.+)$/.exec(token);
    if (!match) continue;
    const commitment = active.find(
      (item) =>
        item.id === match[1] &&
        (!c.review_deadline || item.dueAt.getTime() === new Date(c.review_deadline).getTime()),
    );
    if (!commitment) {
      const row = await transitionCandidateInTx(client, c, 'revoked', {
        now,
        reasonCode: 'commitment_cancelled',
        action: 'motivation.relationship_closed',
      });
      if (row.version !== c.version) changed.push(row.id);
    }
  }
  return { handled: true, changed: changed.length > 0, action: 'commitments_reconciled', candidateIds: changed };
}

async function handleGoalPaused(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  const rows = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND goal_id=$2 AND state='linked' FOR UPDATE`,
    [event.tenant_id, event.aggregate_id],
  );
  const changed: string[] = [];
  for (const c of rows.rows) {
    const preservedReason =
      c.reason_code && /(budget|blocked)/i.test(c.reason_code) ? c.reason_code : 'goal_paused';
    const next = boundedNextReviewAt(now, c.review_deadline);
    const nextDeadline =
      c.review_deadline && new Date(c.review_deadline).getTime() > now.getTime() ? c.review_deadline : next;
    const row = await touchCandidateReasonInTx(client, c, preservedReason, {
      now,
      nextReviewAt: next,
      reviewDeadline: nextDeadline,
      action: 'motivation.goal_paused',
    });
    if (row.version !== c.version) changed.push(row.id);
  }
  return { handled: true, changed: changed.length > 0, action: 'goal_paused', candidateIds: changed };
}

async function handleGoalActivated(
  client: pg.PoolClient,
  event: MotivationEventInput,
  now: Date,
): Promise<MotivationApplyResult> {
  const goalRes = await client.query<{ due_at: Date | null }>(
    `SELECT due_at FROM goals WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [event.aggregate_id, event.tenant_id],
  );
  if (!goalRes.rows[0]) return { handled: true, changed: false, action: 'goal_not_found' };
  const rows = await client.query<MotivationCandidateRow>(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND goal_id=$2 AND state='linked' FOR UPDATE`,
    [event.tenant_id, event.aggregate_id],
  );
  const dueAt = goalRes.rows[0].due_at ? new Date(goalRes.rows[0].due_at) : null;
  const nowMs = now.getTime();
  const dueMs = dueAt ? dueAt.getTime() : null;
  const next =
    dueMs !== null && dueMs > nowMs
      ? new Date(Math.min(nowMs + MOTIVATION_REVIEW_WINDOW_MS, dueMs))
      : new Date(nowMs + MOTIVATION_REVIEW_WINDOW_MS);
  const nextDeadline =
    dueMs !== null && dueMs > nowMs ? dueAt! : next;
  const changed: string[] = [];
  for (const c of rows.rows) {
    if (!['goal_pending', 'goal_paused', 'goal_blocked', 'goal_budget_exceeded', 'goal_due_pending'].includes(c.reason_code ?? '')) {
      continue;
    }
    const reason = dueMs !== null && dueMs <= nowMs ? 'goal_due_pending' : 'goal_linked';
    const row = await touchCandidateReasonInTx(client, c, reason, {
      now,
      nextReviewAt: next,
      reviewDeadline: nextDeadline,
      action: 'motivation.goal_activated',
    });
    if (row.version !== c.version) changed.push(row.id);
  }
  return { handled: true, changed: changed.length > 0, action: 'goal_activated', candidateIds: changed };
}

/** 处理单个事件（由 inbox 消费者或集成测试调用）；不调用模型/Provider/外部网络。 */
export async function applyMotivationEvent(
  client: pg.PoolClient,
  event: MotivationEventInput,
  opts: { now?: Date } = {},
): Promise<MotivationApplyResult> {
  const now = opts.now ?? new Date();
  if (!MOTIVATION_EVENT_TYPE_SET.has(event.event_type)) return { handled: false, changed: false };
  if (event.event_type === 'goal.proposed') return handleGoalProposed(client, event, now);
  if (event.event_type === 'goal.paused') return handleGoalPaused(client, event, now);
  if (event.event_type === 'goal.activated') return handleGoalActivated(client, event, now);
  if (event.event_type.startsWith('goal.')) {
    const payload = asRecord(event.payload);
    if (event.event_type === 'goal.budget_exceeded' || (event.event_type === 'goal.blocked' && payload.reason === 'budget_exceeded')) {
      const rows = await closeCandidatesByGoalStateInTx(client, event.tenant_id, event.aggregate_id, {
        now,
        reasonCode: 'goal_budget_exceeded',
        action: 'motivation.goal_budget_exceeded',
        preserveState: true,
      });
      return { handled: true, changed: rows.length > 0, action: 'goal_budget_exceeded', candidateIds: rows.map((r) => r.id) };
    }
    if (event.event_type === 'goal.blocked') {
      const rows = await closeCandidatesByGoalStateInTx(client, event.tenant_id, event.aggregate_id, {
        now,
        reasonCode: 'goal_blocked',
        action: 'motivation.goal_blocked',
        preserveState: true,
      });
      return { handled: true, changed: rows.length > 0, action: 'goal_blocked', candidateIds: rows.map((r) => r.id) };
    }
    const toStateByEvent: Record<string, { toState: MotivationState; reasonCode: string }> = {
      'goal.completed': { toState: 'expired', reasonCode: 'goal_completed' },
      'goal.cancelled': { toState: 'revoked', reasonCode: 'goal_cancelled' },
      'goal.abandoned': { toState: 'revoked', reasonCode: 'goal_abandoned' },
      'goal.rejected': { toState: 'revoked', reasonCode: 'goal_rejected' },
      'goal.expired': { toState: 'expired', reasonCode: 'goal_expired' },
    };
    const close = toStateByEvent[event.event_type];
    if (!close) return { handled: true, changed: false, action: 'ignored_goal_event' };
    const rows = await closeCandidatesByGoalStateInTx(client, event.tenant_id, event.aggregate_id, {
      now,
      toState: close.toState,
      reasonCode: close.reasonCode,
      action: 'motivation.goal_closed',
    });
    return { handled: true, changed: rows.length > 0, action: `closed_${close.toState}`, candidateIds: rows.map((r) => r.id) };
  }
  if (event.event_type === 'knowledge.conflicted') return handleKnowledgeConflict(client, event, now);
  if (event.event_type === 'knowledge.evidence_changed') return handleKnowledgeEvidenceChanged(client, event, now);
  if (event.event_type === 'knowledge.supported' || event.event_type === 'knowledge.validated') {
    return closeKnowledgeCandidates(client, event, now, 'expired', 'resolved');
  }
  if (event.event_type === 'knowledge.retracted' || event.event_type === 'knowledge.archived') {
    return closeKnowledgeCandidates(client, event, now, 'revoked', 'evidence_withdrawn');
  }
  if (event.event_type === 'knowledge.deletion_completed') {
    if (event.aggregate_id && isUuid(event.aggregate_id)) {
      return closeKnowledgeCandidates(client, event, now, 'revoked', 'evidence_withdrawn');
    }
    return { handled: true, changed: false, action: 'deletion_handled_by_privacy' };
  }
  if (event.event_type === 'action.failed') return handleActionFailed(client, event, now);
  if (event.event_type === 'relationship.updated') return handleRelationshipUpdated(client, event, now);
  if (event.event_type === 'privacy.deletion_completed') {
    // 隐私删除由 deletion-service 同事务精确清理，本消费者只确认事件，不重建数据。
    return { handled: true, changed: false, action: 'privacy_deletion_observed' };
  }
  return { handled: true, changed: false };
}

// ---------------- Read surface / export ----------------

export async function listMotivationCandidates(tenantId: string, agentId: string, userId: string) {
  const { rows } = await query(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
     ORDER BY created_at DESC, id`,
    [tenantId, agentId, userId],
  );
  return camelRows(rows);
}

export async function listMotivationCandidatesForUser(tenantId: string, userId: string) {
  const { rows } = await query(
    `SELECT ${CANDIDATE_COLUMNS} FROM motivation_candidates
     WHERE tenant_id=$1 AND user_id=$2
     ORDER BY created_at ASC, id`,
    [tenantId, userId],
  );
  return rows;
}
