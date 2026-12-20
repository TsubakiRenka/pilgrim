/**
 * M14 研究完成事件消费者（proactive-research-share）：
 * 只把可分享的 answered/conflicted 研究终态送入既有 behavior intake → decide → proactive.message 链路；
 * 不直接写 messages，不直接入队 proactive.message，不调用模型。
 */
import type pg from 'pg';
import { now as clockNow } from '../lib/clock.js';
import { isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { intakeBehaviorCandidateInTx } from './behavior-service.js';
import { behaviorContactIntakeLockKey, behaviorIntakeLockKey } from './behavior-rules.js';
import {
  getActiveContactControlBlock,
  lockContactControl,
} from './contact-control-service.js';
import { asResearchShareKind } from './contact-rules.js';
import type { EventRow } from '../jobs/worker.js';

interface ResearchQuestionShareRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  visibility_scope: string;
  state: string;
  version: number;
}

export interface ResearchShareConsumerResult {
  outcome: 'candidate_created' | 'merged' | 'suppressed' | 'noop';
  reasonCode?: string;
  candidateId?: string | null;
}

async function auditShare(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId: string | null;
    userId: string | null;
    action: 'proactive.share_suppressed' | 'proactive.share_candidate_created' | 'proactive.share_schedule_superseded';
    reasonCode?: string | null;
    outcome: 'success' | 'denied';
    metadata: Record<string, unknown>;
    correlationId?: string | null;
  },
): Promise<void> {
  await writeAudit(client, {
    tenantId: input.tenantId,
    actorType: 'system',
    actorId: 'proactive-research-share',
    action: input.action,
    targetType: 'research_question',
    targetId:
      typeof input.metadata.questionId === 'string' && isUuid(input.metadata.questionId)
        ? input.metadata.questionId
        : null,
    outcome: input.outcome,
    reasonCode: input.reasonCode ?? null,
    correlationId: input.correlationId ?? null,
    metadata: input.metadata,
  });
}

export async function handleResearchQuestionCompletedInTx(
  client: pg.PoolClient,
  event: EventRow,
): Promise<ResearchShareConsumerResult> {
  const tenantId = event.tenant_id;
  const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>;
  const questionId = typeof payload.questionId === 'string' && isUuid(payload.questionId) ? payload.questionId : null;
  const eventState = typeof payload.state === 'string' ? payload.state : '';
  const eventVersion = typeof payload.version === 'number' ? payload.version : Number(payload.version);
  if (
    !questionId ||
    (eventState !== 'answered' && eventState !== 'conflicted') ||
    !Number.isInteger(eventVersion) ||
    eventVersion < 1
  ) {
    return { outcome: 'noop', reasonCode: 'STALE_OR_INVALID' };
  }
  const qRes = await client.query<ResearchQuestionShareRow>(
    `SELECT id, tenant_id, agent_id, user_id, visibility_scope, state, version
     FROM research_questions
     WHERE id=$1 AND tenant_id=$2
     LIMIT 1 FOR UPDATE`,
    [questionId, tenantId],
  );
  const q = qRes.rows[0];
  if (!q) {
    return { outcome: 'noop', reasonCode: 'STALE_OR_INVALID' };
  }
  const baseMeta = { questionId, version: eventVersion, state: eventState };
  if (
    event.agent_id !== q.agent_id ||
    event.user_id !== q.user_id ||
    q.visibility_scope !== 'private' ||
    (q.state !== 'answered' && q.state !== 'conflicted') ||
    q.state !== eventState ||
    q.version !== eventVersion
  ) {
    await auditShare(client, {
      tenantId,
      agentId: q.agent_id,
      userId: q.user_id,
      action: 'proactive.share_suppressed',
      reasonCode: 'STALE_OR_INVALID',
      outcome: 'denied',
      metadata: { ...baseMeta, currentState: q.state, currentVersion: q.version },
      correlationId: event.correlation_id,
    });
    return { outcome: 'suppressed', reasonCode: 'STALE_OR_INVALID' };
  }
  const shareKind = q.state === 'answered' ? 'research_answer' : 'research_conflict';
  if (!asResearchShareKind(shareKind)) {
    return { outcome: 'noop', reasonCode: 'STALE_OR_INVALID' };
  }

  // 与 behavior intake 完全一致的锁顺序（去重键 → contact intake → contact 控制用户锁），
// 避免与研究事件并发/其他 contact intake 产生循环等待；先锁再判断控制与活跃候选。
  const dedupeKey = `research-share:${q.id}:v${q.version}`;
  const dedupeLock = behaviorIntakeLockKey({
    tenantId,
    agentId: q.agent_id,
    userId: q.user_id,
    purpose: 'contact',
    dedupeKey,
  });
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [dedupeLock]);
  const contactIntakeLock = behaviorContactIntakeLockKey({
    tenantId,
    agentId: q.agent_id,
    userId: q.user_id,
  });
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [contactIntakeLock]);
  await lockContactControl(client, tenantId, q.agent_id, q.user_id);
  const blocked = await getActiveContactControlBlock(
    client,
    tenantId,
    q.agent_id,
    q.user_id,
    'research_share',
  );
  if (blocked) {
    await auditShare(client, {
      tenantId,
      agentId: q.agent_id,
      userId: q.user_id,
      action: 'proactive.share_suppressed',
      reasonCode: blocked,
      outcome: 'denied',
      metadata: { ...baseMeta, shareKind, topicKey: 'research_share' },
      correlationId: event.correlation_id,
    });
    return { outcome: 'suppressed', reasonCode: blocked };
  }

  const duplicate = await client.query<{ id: string; state: string }>(
    `SELECT id, state FROM behavior_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact' AND dedupe_key=$4
     ORDER BY created_at ASC LIMIT 1`,
    [tenantId, q.agent_id, q.user_id, dedupeKey],
  );
  if (duplicate.rows[0]) {
    await auditShare(client, {
      tenantId,
      agentId: q.agent_id,
      userId: q.user_id,
      action: 'proactive.share_suppressed',
      reasonCode: 'DUPLICATE',
      outcome: 'denied',
      metadata: {
        ...baseMeta,
        shareKind,
        topicKey: 'research_share',
        candidateId: duplicate.rows[0].id,
        candidateState: duplicate.rows[0].state,
      },
      correlationId: event.correlation_id,
    });
    return { outcome: 'suppressed', reasonCode: 'DUPLICATE', candidateId: duplicate.rows[0].id };
  }

  // 任何进行中的 contact 候选（含 awaiting_user/dispatched）都不得被研究分享静默合并或绕过等待语义。
  // 但后台调度器生成的 proactive_schedule pending 候选只是周期性检查入口：若它抢在研究事件消费前落库，
  // 在同一锁事务内将其关闭（保留审计）并继续创建研究分享候选，避免真实的研究分享被瞬态调度候选永久抑制。
  const busy = await client.query<{
    id: string;
    state: string;
    contact_topic_key: string | null;
    trigger_type: string;
  }>(
    `SELECT id, state, contact_topic_key, trigger_type FROM behavior_candidates
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND purpose='contact'
       AND state IN ('pending','deferred','dispatched','awaiting_user')
     ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE`,
    [tenantId, q.agent_id, q.user_id],
  );
  if (busy.rows[0]) {
    const blocker = busy.rows[0];
    if (
      blocker.trigger_type === 'proactive_schedule' &&
      (blocker.state === 'pending' || blocker.state === 'deferred' || blocker.state === 'dispatched')
    ) {
      const supersededAt = clockNow();
      await client.query(
        `UPDATE behavior_candidates
         SET state='closed', reason_code='SUPERSEDED_BY_RESEARCH_SHARE', updated_at=$2, version=version+1
         WHERE id=$1 AND tenant_id=$3 AND state IN ('pending','deferred','dispatched')`,
        [blocker.id, supersededAt, tenantId],
      );
      await client.query(
        `UPDATE behavior_executions
         SET state='skipped', reason_code='SUPERSEDED_BY_RESEARCH_SHARE', updated_at=$2
         WHERE tenant_id=$1 AND candidate_id=$3 AND state IN ('queued','running','awaiting_user')`,
        [tenantId, supersededAt, blocker.id],
      );
      await client.query(
        `UPDATE behavior_reservations
         SET state='released', updated_at=$2
         WHERE tenant_id=$1 AND candidate_id=$3 AND state='reserved'`,
        [tenantId, supersededAt, blocker.id],
      );
      await client.query(
        `UPDATE jobs
         SET status='cancelled', locked_by=NULL, locked_until=NULL, updated_at=$2
         WHERE tenant_id=$1 AND status='pending'
           AND (
             (job_type='proactive.message' AND payload->>'behaviorDecisionId' IN (
               SELECT decision_id::text FROM behavior_executions WHERE tenant_id=$1 AND candidate_id=$3
             ))
             OR (job_type='behavior.decide' AND payload->>'candidateId'=$3::text)
           )`,
        [tenantId, supersededAt, blocker.id],
      );
      await auditShare(client, {
        tenantId,
        agentId: q.agent_id,
        userId: q.user_id,
        action: 'proactive.share_schedule_superseded',
        outcome: 'success',
        metadata: {
          ...baseMeta,
          shareKind,
          topicKey: 'research_share',
          supersededCandidateId: blocker.id,
          previousTriggerType: blocker.trigger_type,
        },
        correlationId: event.correlation_id,
      });
    } else {
      await auditShare(client, {
        tenantId,
        agentId: q.agent_id,
        userId: q.user_id,
        action: 'proactive.share_suppressed',
        reasonCode: 'CONTACT_BUSY',
        outcome: 'denied',
        metadata: {
          ...baseMeta,
          shareKind,
          topicKey: 'research_share',
          candidateId: blocker.id,
          candidateState: blocker.state,
        },
        correlationId: event.correlation_id,
      });
      return { outcome: 'suppressed', reasonCode: 'CONTACT_BUSY', candidateId: blocker.id };
    }
  }

  const now = clockNow();
  const intake = await intakeBehaviorCandidateInTx(client, {
    tenantId,
    agentId: q.agent_id,
    userId: q.user_id,
    visibilityScope: 'private',
    purpose: 'contact',
    triggerKind: 'event',
    triggerType: 'research_question_completed',
    triggerEventId: event.event_id,
    triggerRef: {
      researchQuestionId: q.id,
      version: q.version,
      state: q.state,
      shareKind,
    },
    subjectType: null,
    subjectId: null,
    goalId: null,
    contactTopicKey: 'research_share',
    dedupeKey,
    eventDepth: 0,
    expiresAt: new Date(now.getTime() + 48 * 60 * 60 * 1000),
    nextReviewAt: null,
    now,
  });
  if (intake.suppressed) {
    const reasonCode = intake.reasonCode ?? 'CONTACT_PAUSED';
    await auditShare(client, {
      tenantId,
      agentId: q.agent_id,
      userId: q.user_id,
      action: 'proactive.share_suppressed',
      reasonCode,
      outcome: 'denied',
      metadata: { ...baseMeta, shareKind, topicKey: 'research_share' },
      correlationId: event.correlation_id,
    });
    return { outcome: 'suppressed', reasonCode };
  }
  const candidateId = intake.candidate?.id ?? null;
  await auditShare(client, {
    tenantId,
    agentId: q.agent_id,
    userId: q.user_id,
    action: 'proactive.share_candidate_created',
    outcome: 'success',
    metadata: {
      ...baseMeta,
      shareKind,
      topicKey: 'research_share',
      candidateId,
      merged: intake.merged,
      reused: intake.reused,
    },
    correlationId: event.correlation_id,
  });
  return {
    outcome: intake.created ? 'candidate_created' : 'merged',
    candidateId,
  };
}