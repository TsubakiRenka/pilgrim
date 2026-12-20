/**
 * M6-1/M6-4/M6-5：按租户扫描到期项并入队（只入队，不执行 Job）。
 * - 到期兴趣 → interest.review，key 带 next_review_at 时间戳（该次到期周期内幂等）；
 * - 到期 active Goal → goal.plan，key 带 COALESCE(next_plan_at, due_at) 时间戳；
 * - 主动设置 enabled=true 且关系 active、非静默时段、未达频控 → proactive.message，key 带本地日期+窗口。
 * worker.ts 的 schedulerTick 持有 session advisory lock 调用本函数；旧 scheduler.tick Job 也复用同一实现。
 */
import type pg from 'pg';
import { enqueueJob } from '../jobs/queue.js';
import {
  getProactiveSettings,
} from '../settings/proactive-service.js';
import type { ProactiveSettings } from '@pilgrim/contracts';
import {
  isQuietHours,
  localDateKey,
  localDayRangeUtc,
} from '../lib/time.js';
import { computeProactiveWindow } from './proactive-service.js';
import { query as poolQuery } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { memoryDecaySchedule } from './memory-decay-service.js';
import { extractExplorationUrl } from '../autonomy/exploration-service.js';
import { INTERNAL_STATE_REVIEW_JOB } from './internal-state-service.js';
import {
  MOTIVATION_EVALUATE_JOB,
  MOTIVATION_REVIEW_JOB,
} from './motivation-service.js';
import {
  isDueWithinCommitmentWindow,
  parseActiveCommitments,
} from './motivation-rules.js';

export type DbExecutor = pg.Pool | pg.PoolClient;

export interface SchedulerScanResult {
  dueInterests: number;
  dueGoals: number;
  dueInternalStates: number;
  dueMotivationCandidates: number;
  dueCommitments: number;
  proactiveCandidates: number;
  explorationCandidates: number;
  memoryDecayCandidates: number;
  enqueued: number;
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export interface ProactiveEligibility {
  dateKey: string;
  window: number;
  dayCount: number;
  lastCreatedAt: Date | null;
}

/** 判断某用户/Agent 当前是否可入队主动消息（与执行时门控同源，执行时仍会复检）。 */
export function proactiveEnqueueDecision(
  now: Date,
  settings: ProactiveSettings,
  status: string,
  dayCount: number,
  lastCreatedAt: Date | null,
): { eligible: boolean; reason: string | null; dateKey: string; window: number } {
  const dateKey = localDateKey(now, settings.quietHours.timezone);
  const window = computeProactiveWindow(now.getTime(), settings.minIntervalMinutes);
  if (!settings.enabled) return { eligible: false, reason: 'DISABLED', dateKey, window };
  if (status !== 'active') return { eligible: false, reason: 'RELATIONSHIP_NOT_ACTIVE', dateKey, window };
  if (isQuietHours(now, settings.quietHours)) return { eligible: false, reason: 'QUIET_HOURS', dateKey, window };
  if (dayCount >= settings.dailyLimit) return { eligible: false, reason: 'DAILY_LIMIT', dateKey, window };
  if (
    settings.minIntervalMinutes > 0 &&
    lastCreatedAt &&
    now.getTime() - lastCreatedAt.getTime() < settings.minIntervalMinutes * 60_000
  ) {
    return { eligible: false, reason: 'MIN_INTERVAL', dateKey, window };
  }
  return { eligible: true, reason: null, dateKey, window };
}

export async function scanSchedulesForTenant(
  db: DbExecutor,
  tenantId: string,
  now: Date,
): Promise<SchedulerScanResult> {
  const result: SchedulerScanResult = {
    dueInterests: 0,
    dueGoals: 0,
    dueInternalStates: 0,
    dueMotivationCandidates: 0,
    dueCommitments: 0,
    proactiveCandidates: 0,
    explorationCandidates: 0,
    memoryDecayCandidates: 0,
    enqueued: 0,
  };

  // 1) 到期兴趣（关系已结束/归档不再入队）。
  const interests = await db.query<{ id: string; next_review_at: Date }>(
    `SELECT i.id, i.next_review_at
     FROM interest_profiles i
     WHERE i.tenant_id=$1
       AND i.state NOT IN ('archived','dormant')
       AND i.next_review_at IS NOT NULL AND i.next_review_at <= $2
       AND (i.user_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM relationship_states r
         WHERE r.tenant_id=i.tenant_id AND r.agent_id=i.agent_id AND r.user_id=i.user_id
           AND r.status IN ('ended_by_user','archived')
       ))
     ORDER BY i.next_review_at ASC
     LIMIT 100`,
    [tenantId, now],
  );
  result.dueInterests = interests.rows.length;
  for (const row of interests.rows) {
    const triggerMs = new Date(row.next_review_at).getTime();
    const ok = await enqueueJob(db, {
      tenantId,
      jobType: 'interest.review',
      idempotencyKey: `interest.review:${row.id}:${triggerMs}`,
      payload: { interestId: row.id },
      aggregateId: row.id,
      partitionKey: `interest:${row.id}`,
      availableAt: now,
    });
    if (ok) result.enqueued += 1;
  }

  // 2) 到期 active 目标。
  const goals = await db.query<{ id: string; trigger_at: Date }>(
    `SELECT g.id, COALESCE(g.next_plan_at, g.due_at) AS trigger_at
     FROM goals g
     WHERE g.tenant_id=$1
       AND g.state='active' AND g.deleted_at IS NULL
       AND COALESCE(g.next_plan_at, g.due_at) IS NOT NULL
       AND COALESCE(g.next_plan_at, g.due_at) <= $2
       AND (g.user_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM relationship_states r
         WHERE r.tenant_id=g.tenant_id AND r.agent_id=g.agent_id AND r.user_id=g.user_id
           AND r.status IN ('ended_by_user','archived')
       ))
     ORDER BY COALESCE(g.next_plan_at, g.due_at) ASC
     LIMIT 100`,
    [tenantId, now],
  );
  result.dueGoals = goals.rows.length;
  for (const row of goals.rows) {
    const triggerMs = new Date(row.trigger_at).getTime();
    const ok = await enqueueJob(db, {
      tenantId,
      jobType: 'goal.plan',
      idempotencyKey: `goal.plan:${row.id}:${triggerMs}`,
      payload: { goalId: row.id },
      aggregateId: row.id,
      partitionKey: `goal:${row.id}`,
      availableAt: now,
    });
    if (ok) result.enqueued += 1;
  }

  // 2.5) M9：到期内部状态复审（未归档伙伴/未停用用户；key 带 next_review_at 时间戳，该周期幂等）。
  try {
    const internalStates = await db.query<{ id: string; next_review_at: Date }>(
      `SELECT s.id, s.next_review_at
       FROM internal_states s
       WHERE s.tenant_id=$1
         AND s.next_review_at IS NOT NULL
         AND s.next_review_at <= $2
         AND EXISTS (
           SELECT 1 FROM agents a
           WHERE a.id=s.agent_id AND a.tenant_id=s.tenant_id
             AND a.archived_at IS NULL AND a.deleted_at IS NULL
         )
         AND EXISTS (
           SELECT 1 FROM users u
           WHERE u.id=s.user_id AND u.tenant_id=s.tenant_id AND u.disabled_at IS NULL
         )
       ORDER BY s.next_review_at ASC
       LIMIT 100`,
      [tenantId, now],
    );
    result.dueInternalStates = internalStates.rows.length;
    for (const row of internalStates.rows) {
      const triggerMs = new Date(row.next_review_at).getTime();
      const ok = await enqueueJob(db, {
        tenantId,
        jobType: INTERNAL_STATE_REVIEW_JOB,
        idempotencyKey: `internal_state.review:${row.id}:${triggerMs}`,
        payload: { stateId: row.id },
        aggregateId: row.id,
        partitionKey: `internal-state:${row.id}`,
        availableAt: now,
      });
      if (ok) result.enqueued += 1;
    }
  } catch (err) {
    // 单个扫描节失败不使整租户扫描崩溃；记录结构化错误供 scheduler 错误观测。
    logger.warn('internal_state.review 扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 2.6) M10：到期动机候选复审（过滤已归档/删除伙伴与停用用户；key 带 next_review_at 时间戳）。
  try {
    const dueCandidates = await db.query<{ id: string; next_review_at: Date }>(
      `SELECT c.id, c.next_review_at
       FROM motivation_candidates c
       WHERE c.tenant_id=$1
         AND c.state IN ('candidate','deferred','linked')
         AND c.next_review_at IS NOT NULL AND c.next_review_at <= $2
         AND EXISTS (
           SELECT 1 FROM agents a
           WHERE a.id=c.agent_id AND a.tenant_id=c.tenant_id
             AND a.archived_at IS NULL AND a.deleted_at IS NULL
         )
         AND EXISTS (
           SELECT 1 FROM users u
           WHERE u.id=c.user_id AND u.tenant_id=c.tenant_id AND u.disabled_at IS NULL
         )
       ORDER BY c.next_review_at ASC
       LIMIT 100`,
      [tenantId, now],
    );
    result.dueMotivationCandidates = dueCandidates.rows.length;
    for (const row of dueCandidates.rows) {
      const triggerMs = new Date(row.next_review_at).getTime();
      const ok = await enqueueJob(db, {
        tenantId,
        jobType: MOTIVATION_REVIEW_JOB,
        idempotencyKey: `${MOTIVATION_REVIEW_JOB}:${row.id}:${triggerMs}`,
        payload: { candidateId: row.id },
        aggregateId: row.id,
        partitionKey: `motivation:${row.id}`,
        availableAt: now,
      });
      if (ok) result.enqueued += 1;
    }
  } catch (err) {
    logger.warn('motivation.review 扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 2.7) M10：扫描 active 关系中 24h 内到期的结构化约定（对象条目；旧字符串忽略）。
  try {
    const rels = await db.query<{ id: string; commitments: unknown }>(
      `SELECT r.id, r.commitments
       FROM relationship_states r
       JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
         AND a.archived_at IS NULL AND a.deleted_at IS NULL
       JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id AND u.disabled_at IS NULL
       WHERE r.tenant_id=$1 AND r.status='active'
         AND jsonb_typeof(r.commitments)='array' AND jsonb_array_length(r.commitments) > 0
       ORDER BY r.updated_at DESC
       LIMIT 500`,
      [tenantId],
    );
    for (const rel of rels.rows) {
      for (const commitment of parseActiveCommitments(rel.commitments)) {
        if (!isDueWithinCommitmentWindow(commitment.dueAt, now)) continue;
        result.dueCommitments += 1;
        const dueIso = commitment.dueAt.toISOString();
        const ok = await enqueueJob(db, {
          tenantId,
          jobType: MOTIVATION_EVALUATE_JOB,
          idempotencyKey: `${MOTIVATION_EVALUATE_JOB}:${rel.id}:${commitment.id}:${commitment.dueAt.getTime()}`,
          payload: { relationshipId: rel.id, commitmentId: commitment.id, dueAt: dueIso },
          aggregateId: rel.id,
          partitionKey: `motivation-rel:${rel.id}`,
          availableAt: now,
        });
        if (ok) result.enqueued += 1;
      }
    }
  } catch (err) {
    logger.warn('motivation.evaluate 扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 3) 主动消息：设置 enabled=true，按活跃关系逐用户扫描（执行时复检）。
  const settings: ProactiveSettings = await getProactiveSettings(tenantId, db as never);
  if (settings.enabled && !isQuietHours(now, settings.quietHours)) {
    const range = localDayRangeUtc(now, settings.quietHours.timezone);
    const pairs = await db.query<{
      agent_id: string;
      user_id: string;
      status: string;
      day_count: number;
      last_created_at: Date | null;
      trigger_goal_id: string | null;
      trigger_interest_id: string | null;
    }>(
      `SELECT r.agent_id, r.user_id, r.status,
              (SELECT count(*)::int FROM events e
                WHERE e.tenant_id=r.tenant_id AND e.agent_id=r.agent_id AND e.user_id=r.user_id
                  AND e.event_type='proactive.message.created'
                  AND e.occurred_at >= $2 AND e.occurred_at < $3) AS day_count,
              (SELECT max(e.occurred_at) FROM events e
                WHERE e.tenant_id=r.tenant_id AND e.agent_id=r.agent_id AND e.user_id=r.user_id
                  AND e.event_type='proactive.message.created') AS last_created_at,
              (SELECT g.id FROM goals g
                WHERE g.tenant_id=r.tenant_id AND g.agent_id=r.agent_id AND g.user_id=r.user_id
                  AND g.state='active' AND g.deleted_at IS NULL
                ORDER BY g.priority DESC, g.updated_at DESC, g.id ASC LIMIT 1) AS trigger_goal_id,
              (SELECT i.id FROM interest_profiles i
                WHERE i.tenant_id=r.tenant_id AND i.agent_id=r.agent_id AND i.user_id=r.user_id
                  AND i.state NOT IN ('dormant','archived')
                ORDER BY i.updated_at DESC, i.id ASC LIMIT 1) AS trigger_interest_id
       FROM relationship_states r
       JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id AND a.archived_at IS NULL
       JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id AND u.disabled_at IS NULL
       WHERE r.tenant_id=$1 AND r.status='active'
       ORDER BY r.updated_at DESC
       LIMIT 200`,
      [tenantId, range.start, range.end],
    );
    result.proactiveCandidates = pairs.rows.length;
    for (const p of pairs.rows) {
      const decision = proactiveEnqueueDecision(
        now,
        settings,
        p.status,
        Number(p.day_count ?? 0),
        p.last_created_at ? new Date(p.last_created_at) : null,
      );
      if (!decision.eligible) continue;
      const ok = await enqueueJob(db, {
        tenantId,
        jobType: 'proactive.message',
        idempotencyKey: `proactive.message:${p.agent_id}:${p.user_id}:${decision.dateKey}:${decision.window}`,
        payload: {
          agentId: p.agent_id,
          userId: p.user_id,
          ...(p.trigger_goal_id
            ? { goalId: p.trigger_goal_id }
            : p.trigger_interest_id
              ? { interestId: p.trigger_interest_id }
              : {}),
        },
        aggregateId: p.user_id,
        partitionKey: `proactive:${p.user_id}`,
        availableAt: now,
      });
      if (ok) result.enqueued += 1;
    }

    // Phase 6：自主只读探索候选——仅 owner 开启主动设置且非静默时段，扫描含公开 URL 的 active 目标；
    // 真正执行前 exploration-service 会再次校验关系/同意/每日预算/Policy，且只走 web.fetch_readonly (R0)。
    const exploreGoals = await db.query<{
      id: string;
      agent_id: string;
      user_id: string;
      description: string | null;
    }>(
      `SELECT g.id, g.agent_id, g.user_id, g.description
       FROM goals g
       JOIN relationship_states r
         ON r.tenant_id=g.tenant_id AND r.agent_id=g.agent_id AND r.user_id=g.user_id AND r.status='active'
       WHERE g.tenant_id=$1 AND g.state='active' AND g.deleted_at IS NULL AND g.user_id IS NOT NULL
         AND g.description ILIKE '%http%'
       ORDER BY COALESCE(g.next_plan_at, g.due_at, g.updated_at) ASC
       LIMIT 30`,
      [tenantId],
    );
    result.explorationCandidates = exploreGoals.rows.length;
    const exploreDateKey = localDateKey(now, settings.quietHours.timezone);
    for (const g of exploreGoals.rows) {
      const url = extractExplorationUrl(g.description);
      if (!url) continue;
      const ok = await enqueueJob(db, {
        tenantId,
        jobType: 'exploration.readonly',
        idempotencyKey: `exploration.readonly:${g.id}:${exploreDateKey}`,
        payload: { agentId: g.agent_id, userId: g.user_id, goalId: g.id, url },
        aggregateId: g.id,
        partitionKey: `exploration:${g.agent_id}`,
        availableAt: now,
      });
      if (ok) result.enqueued += 1;
    }
  }

  // 4) 每日记忆衰减维护 Job：按 (tenant, agent, user) 与用户时区（默认 03:00，settings.memoryDecayHour）
  //    扫描仍有未遗忘记忆的活跃伙伴；幂等键含本地日期，同日重复 tick 不会重复入队。
  const decayPairs = await db.query<{
    agent_id: string;
    user_id: string;
    settings: Record<string, unknown> | null;
  }>(
    `SELECT DISTINCT m.agent_id, m.user_id, COALESCE(p.settings, '{}'::jsonb) AS settings
     FROM memory_records m
     JOIN agents a ON a.id=m.agent_id AND a.tenant_id=m.tenant_id
       AND a.archived_at IS NULL AND a.deleted_at IS NULL
     JOIN users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.disabled_at IS NULL
     LEFT JOIN user_agent_preferences p ON p.tenant_id=m.tenant_id AND p.user_id=m.user_id
     WHERE m.tenant_id=$1 AND m.user_id IS NOT NULL AND m.deleted_at IS NULL
       AND m.status IN ('active','validated','conflicted','candidate')
       AND m.clarity <> 'forgotten'
     ORDER BY m.agent_id, m.user_id
     LIMIT 500`,
    [tenantId],
  );
  for (const p of decayPairs.rows) {
    const settings = (p.settings ?? {}) as Record<string, unknown>;
    const sched = memoryDecaySchedule(settings, now);
    if (!sched.due) continue;
    if (settings[`memoryDecayDate:${p.agent_id}`] === sched.date) continue;
    result.memoryDecayCandidates += 1;
    const ok = await enqueueJob(db, {
      tenantId,
      jobType: 'memory.decay.daily',
      idempotencyKey: `memory.decay.daily:${p.agent_id}:${p.user_id}:${sched.date}`,
      payload: { agentId: p.agent_id, userId: p.user_id, now: now.toISOString() },
      aggregateId: p.agent_id,
      partitionKey: `memory-decay:${p.agent_id}:${p.user_id}`,
      availableAt: now,
    });
    if (ok) result.enqueued += 1;
  }

  // 4.5) 每日维护清理入口：过期媒体文件、过期导出文件、保留期 dry-run（绝不自动 apply 删除）。
  {
    const dayKey = localDateKey(now, settings.quietHours.timezone);
    for (const jobType of ['media.cleanup', 'privacy.export_cleanup', 'ops.retention.dry_run']) {
      const ok = await enqueueJob(db, {
        tenantId,
        jobType,
        idempotencyKey: `${jobType}:${tenantId}:${dayKey}`,
        payload: { tenantId, dryRun: true },
        aggregateId: null,
        partitionKey: 'maintenance',
        availableAt: now,
      });
      if (ok) result.enqueued += 1;
    }
  }

  await db.query(
    `INSERT INTO scheduler_state(tenant_id, last_tick_at, last_error, updated_at)
     VALUES ($1,$2,NULL,$2)
     ON CONFLICT (tenant_id) DO UPDATE SET last_tick_at=EXCLUDED.last_tick_at, last_error=NULL, updated_at=EXCLUDED.updated_at`,
    [tenantId, now],
  );
  return result;
}

export async function recordSchedulerError(tenantId: string, message: string, now: Date): Promise<void> {
  await poolQuery(
    `INSERT INTO scheduler_state(tenant_id, last_error, updated_at)
     VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id) DO UPDATE SET last_error=EXCLUDED.last_error, updated_at=EXCLUDED.updated_at`,
    [tenantId, message.slice(0, 500), now],
  );
}

export interface SchedulerStatus {
  lastTickAt: string | null;
  lastError: string | null;
  nextDue: string | null;
  counts: {
    dueInterests: number;
    dueGoals: number;
    dueInternalStates: number;
    dueMotivationCandidates: number;
    proactiveEnabled: boolean;
    pendingJobs: number;
  };
}

/** GET /api/ops/scheduler：调度状态、下次到期项与计数（全部按当前 tenant 隔离）。 */
export async function getSchedulerStatus(
  tenantId: string,
  now: Date,
  db?: Queryable,
): Promise<SchedulerStatus> {
  const exec: Queryable = db ?? {
    query: async (text: string, params?: unknown[]) => {
      const r = await poolQuery(text, params);
      return { rows: r.rows as Record<string, unknown>[] };
    },
  };
  const [stateRes, countsRes, nextRes, settings] = await Promise.all([
    exec.query(
      `SELECT last_tick_at, last_error FROM scheduler_state WHERE tenant_id=$1 LIMIT 1`,
      [tenantId],
    ),
    exec.query(
      `SELECT
         (SELECT count(*)::int FROM interest_profiles i
           WHERE i.tenant_id=$1 AND i.state NOT IN ('archived','dormant')
             AND i.next_review_at IS NOT NULL AND i.next_review_at <= $2) AS due_interests,
         (SELECT count(*)::int FROM goals g
           WHERE g.tenant_id=$1 AND g.state='active' AND g.deleted_at IS NULL
             AND COALESCE(g.next_plan_at, g.due_at) IS NOT NULL
             AND COALESCE(g.next_plan_at, g.due_at) <= $2) AS due_goals,
         (SELECT count(*)::int FROM internal_states s
           WHERE s.tenant_id=$1 AND s.next_review_at IS NOT NULL AND s.next_review_at <= $2
             AND EXISTS (
               SELECT 1 FROM agents a
               WHERE a.id=s.agent_id AND a.tenant_id=s.tenant_id
                 AND a.archived_at IS NULL AND a.deleted_at IS NULL
             )
             AND EXISTS (
               SELECT 1 FROM users u
               WHERE u.id=s.user_id AND u.tenant_id=s.tenant_id AND u.disabled_at IS NULL
             )) AS due_internal_states,
         (SELECT count(*)::int FROM motivation_candidates c
           WHERE c.tenant_id=$1 AND c.state IN ('candidate','deferred','linked')
             AND c.next_review_at IS NOT NULL AND c.next_review_at <= $2
             AND EXISTS (
               SELECT 1 FROM agents a
               WHERE a.id=c.agent_id AND a.tenant_id=c.tenant_id
                 AND a.archived_at IS NULL AND a.deleted_at IS NULL
             )
             AND EXISTS (
               SELECT 1 FROM users u
               WHERE u.id=c.user_id AND u.tenant_id=c.tenant_id AND u.disabled_at IS NULL
             )) AS due_motivation_candidates`,
      [tenantId, now],
    ),
    exec.query(
      `SELECT MIN(t) AS next_due FROM (
         SELECT next_review_at AS t FROM interest_profiles
          WHERE tenant_id=$1 AND state NOT IN ('archived','dormant') AND next_review_at IS NOT NULL
         UNION ALL
         SELECT COALESCE(next_plan_at, due_at) AS t FROM goals
          WHERE tenant_id=$1 AND state='active' AND deleted_at IS NULL
            AND COALESCE(next_plan_at, due_at) IS NOT NULL
         UNION ALL
         SELECT next_review_at AS t FROM internal_states s
          WHERE s.tenant_id=$1 AND s.next_review_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM agents a
              WHERE a.id=s.agent_id AND a.tenant_id=s.tenant_id
                AND a.archived_at IS NULL AND a.deleted_at IS NULL
            )
            AND EXISTS (
              SELECT 1 FROM users u
              WHERE u.id=s.user_id AND u.tenant_id=s.tenant_id AND u.disabled_at IS NULL
            )
         UNION ALL
         SELECT c.next_review_at AS t FROM motivation_candidates c
          WHERE c.tenant_id=$1 AND c.state IN ('candidate','deferred','linked')
            AND c.next_review_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM agents a
              WHERE a.id=c.agent_id AND a.tenant_id=c.tenant_id
                AND a.archived_at IS NULL AND a.deleted_at IS NULL
            )
            AND EXISTS (
              SELECT 1 FROM users u
              WHERE u.id=c.user_id AND u.tenant_id=c.tenant_id AND u.disabled_at IS NULL
            )
       ) x`,
      [tenantId],
    ),
    getProactiveSettings(tenantId, exec as never),
  ]);
  const pendingRes = await exec.query(
    `SELECT count(*)::int AS cnt FROM jobs WHERE tenant_id=$1 AND status='pending'`,
    [tenantId],
  );
  const state = stateRes.rows[0] as { last_tick_at?: Date | string | null; last_error?: string | null } | undefined;
  const counts = countsRes.rows[0] as {
    due_interests?: number;
    due_goals?: number;
    due_internal_states?: number;
    due_motivation_candidates?: number;
  } | undefined;
  const nextRow = nextRes.rows[0] as { next_due?: Date | string | null } | undefined;
  const pending = pendingRes.rows[0] as { cnt?: number } | undefined;
  const toIso = (v: unknown): string | null => {
    if (!v) return null;
    const d = new Date(v as string | Date);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  return {
    lastTickAt: toIso(state?.last_tick_at),
    lastError: state?.last_error ?? null,
    nextDue: toIso(nextRow?.next_due),
    counts: {
      dueInterests: Number(counts?.due_interests ?? 0),
      dueGoals: Number(counts?.due_goals ?? 0),
      dueInternalStates: Number(counts?.due_internal_states ?? 0),
      dueMotivationCandidates: Number(counts?.due_motivation_candidates ?? 0),
      proactiveEnabled: settings.enabled,
      pendingJobs: Number(pending?.cnt ?? 0),
    },
  };
}

/** 判定单条 proactive job 窗口是否已创建（辅助导出，供测试）。 */
export function proactiveJobWindowKey(
  tenantId: string,
  agentId: string,
  userId: string,
  dateKey: string,
  window: number,
): string {
  return `proactive.message:${agentId}:${userId}:${dateKey}:${window}`;
}