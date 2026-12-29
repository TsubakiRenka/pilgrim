/**
 * M6-1/M6-4/M6-5：按租户扫描到期项并入队（只入队，不执行 Job）。
 * - 到期兴趣 → interest.review，key 带 next_review_at 时间戳（该次到期周期内幂等）；
 * - 到期 active Goal → goal.plan，key 带 COALESCE(next_plan_at, due_at) 时间戳；
 * - 主动设置 enabled=true 且关系 active、非静默时段、未达频控 → proactive.message，key 带本地日期+窗口。
 * worker.ts 的 schedulerTick 持有 session advisory lock 调用本函数；旧 scheduler.tick Job 也复用同一实现。
 */
import type pg from 'pg';
import { enqueueJob } from '../jobs/queue.js';
import { scanLifeDailyCandidates, enqueueLifeDailyCandidate } from './life-data-pipeline.js';
import { scanNetworkProxySchedules } from '../connections/network-proxy-service.js';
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
import { query as poolQuery, withTransaction } from '../db/pool.js';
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
import {
  localDateKeyFor,
  proactiveBehaviorDedupeKey,
  readBehaviorDedupeKey,
  urlRefHash,
} from './behavior-rules.js';
import {
  intakeBehaviorCandidate,
  releaseExpiredBehaviorReservationsForTenant,
  scanBehaviorCandidatesForTenant,
} from './behavior-service.js';

export type DbExecutor = pg.Pool | pg.PoolClient;

export interface SchedulerScanResult {
  dueInterests: number;
  dueGoals: number;
  dueInternalStates: number;
  dueMotivationCandidates: number;
  dueCommitments: number;
  dueResearchQuestions: number;
  proactiveCandidates: number;
  explorationCandidates: number;
  memoryDecayCandidates: number;
  behaviorExpired: number;
  behaviorDue: number;
  bilibiliActivities: number;
  lifeDailyCandidates: number;
  subscriptionRefreshes: number;
  mihomoFailovers: number;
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
    dueResearchQuestions: 0,
    proactiveCandidates: 0,
    explorationCandidates: 0,
    memoryDecayCandidates: 0,
    behaviorExpired: 0,
    behaviorDue: 0,
    bilibiliActivities: 0,
    lifeDailyCandidates: 0,
    subscriptionRefreshes: 0,
    mihomoFailovers: 0,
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
  // M15.2 A2：显式“只记录”(record) 即使有 due_at 也不进入调度；单次目标完成/失败后 next_plan_at 为空即不再自动触发；
  // 旧客户端 legacy 缺省保留 COALESCE(next_plan_at, due_at) 行为。
  const goals = await db.query<{ id: string; trigger_at: Date; planning_mode: string; plan_version: number }>(
    `SELECT g.id, g.planning_mode, g.plan_version,
            COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) AS trigger_at
     FROM goals g
     WHERE g.tenant_id=$1
       AND g.state='active' AND g.deleted_at IS NULL
       AND g.planning_mode <> 'record'
       AND COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) IS NOT NULL
       AND COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) <= $2
       AND (g.user_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM relationship_states r
         WHERE r.tenant_id=g.tenant_id AND r.agent_id=g.agent_id AND r.user_id=g.user_id
           AND r.status IN ('ended_by_user','archived')
       ))
     ORDER BY COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) ASC
     LIMIT 100`,
    [tenantId, now],
  );
  result.dueGoals = goals.rows.length;
  for (const row of goals.rows) {
    const triggerAt = new Date(row.trigger_at);
    const planVersion = Number(row.plan_version ?? 1);
    // 旧客户端/自动复审 legacy 目标保留原幂等键格式；显式单次规划目标带计划版本与触发时刻。
    const keyBase = row.planning_mode === 'legacy'
      ? `goal.plan:${row.id}:${triggerAt.getTime()}`
      : `goal.plan:${row.id}:${planVersion}:${triggerAt.getTime()}`;
    const ok = await enqueueJob(db, {
      tenantId,
      jobType: 'goal.plan',
      idempotencyKey: keyBase,
      payload: {
        goalId: row.id,
        planVersion,
        triggerAt: triggerAt.toISOString(),
        attempt: 0,
      },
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

  // 3) M11 主动联系/只读探索：只创建行为候选并原子入队 behavior.decide；
  //    静默/限额/间隔/同意等由行为决策门禁给出 idle/defer/contact/read。
  const settings: ProactiveSettings = await getProactiveSettings(tenantId, db as never);
  if (settings.enabled) {
    const range = localDayRangeUtc(now, settings.quietHours.timezone);
    const dateKey = localDateKeyFor(now, settings.quietHours.timezone);
    try {
      const pairs = await db.query<{
        agent_id: string;
        user_id: string;
        status: string;
        trigger_goal_id: string | null;
        trigger_interest_id: string | null;
      }>(
        `SELECT r.agent_id, r.user_id, r.status,
                (SELECT g.id FROM goals g
                  WHERE g.tenant_id=r.tenant_id AND g.agent_id=r.agent_id AND g.user_id=r.user_id
                    AND g.state='active' AND g.deleted_at IS NULL
                    AND g.planning_mode <> 'record'
                  ORDER BY g.priority DESC, g.updated_at DESC, g.id ASC LIMIT 1) AS trigger_goal_id,
                (SELECT i.id FROM interest_profiles i
                  WHERE i.tenant_id=r.tenant_id AND i.agent_id=r.agent_id AND i.user_id=r.user_id
                    AND i.state NOT IN ('dormant','archived')
                  ORDER BY i.updated_at DESC, i.id ASC LIMIT 1) AS trigger_interest_id
         FROM relationship_states r
         JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
           AND a.archived_at IS NULL AND a.deleted_at IS NULL
         JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id AND u.disabled_at IS NULL
         WHERE r.tenant_id=$1 AND r.status='active'
         ORDER BY r.updated_at DESC, r.id ASC
         LIMIT 200`,
        [tenantId],
      );
      result.proactiveCandidates = pairs.rows.length;
      for (const p of pairs.rows) {
        try {
          const window = computeProactiveWindow(now.getTime(), settings.minIntervalMinutes);
          const dedupeKey = proactiveBehaviorDedupeKey(p.agent_id, p.user_id, dateKey, window);
          const triggerRef: Record<string, unknown> = {};
          if (p.trigger_goal_id) triggerRef.goal_id = p.trigger_goal_id;
          if (p.trigger_interest_id) triggerRef.interest_id = p.trigger_interest_id;
          const intake = await intakeBehaviorCandidate({
            tenantId,
            agentId: p.agent_id,
            userId: p.user_id,
            visibilityScope: 'private',
            purpose: 'contact',
            triggerKind: 'schedule',
            triggerType: 'proactive_schedule',
            triggerRef,
            subjectType: p.trigger_goal_id ? 'goal' : p.trigger_interest_id ? 'interest' : 'none',
            subjectId: p.trigger_goal_id ?? p.trigger_interest_id ?? null,
            goalId: null,
            dedupeKey,
            eventDepth: 0,
            expiresAt: range.end,
            nextReviewAt: null,
            now,
          });
          if (intake.jobEnqueued) result.enqueued += 1;
        } catch (err) {
          logger.warn('定时联系候选创建失败', {
            tenantId,
            agentId: p.agent_id,
            userId: p.user_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      logger.warn('定时联系候选扫描失败', {
        tenantId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 定时只读探索候选：仅 active URL 目标 + active 关系 + proactive 开启；
    // 不直接入队 exploration.readonly，由 behavior.decide 决定是否 read。
    try {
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
         JOIN agents a ON a.id=g.agent_id AND a.tenant_id=g.tenant_id
           AND a.archived_at IS NULL AND a.deleted_at IS NULL
         JOIN users u ON u.id=g.user_id AND u.tenant_id=g.tenant_id AND u.disabled_at IS NULL
         WHERE g.tenant_id=$1 AND g.state='active' AND g.deleted_at IS NULL AND g.user_id IS NOT NULL
           AND g.planning_mode <> 'record'
           AND g.description ILIKE '%http%'
         ORDER BY COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END, g.updated_at) ASC, g.id ASC
         LIMIT 30`,
        [tenantId],
      );
      result.explorationCandidates = exploreGoals.rows.length;
      for (const g of exploreGoals.rows) {
        const url = extractExplorationUrl(g.description);
        if (!url) continue;
        try {
          const hash = urlRefHash(url);
          let path = '';
          try {
            path = new URL(url).pathname.slice(0, 200);
          } catch {
            path = '';
          }
          const dedupeKey = readBehaviorDedupeKey(g.id, hash, dateKey);
          const intake = await intakeBehaviorCandidate({
            tenantId,
            agentId: g.agent_id,
            userId: g.user_id,
            visibilityScope: 'private',
            purpose: 'read',
            triggerKind: 'schedule',
            triggerType: 'exploration_schedule',
            triggerRef: { url_hash: hash, url_path: path, goal_id: g.id },
            subjectType: 'goal',
            subjectId: g.id,
            goalId: g.id,
            dedupeKey,
            eventDepth: 0,
            expiresAt: range.end,
            nextReviewAt: null,
            now,
            triggerInput: { url },
          });
          if (intake.jobEnqueued) result.enqueued += 1;
        } catch (err) {
          logger.warn('定时只读候选创建失败', {
            tenantId,
            goalId: g.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      logger.warn('定时只读候选扫描失败', {
        tenantId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3.5) M11 到期候选清理与复审入队（各分支内部隔离异常）。
  try {
    const behaviorScan = await scanBehaviorCandidatesForTenant(db, tenantId, now);
    result.behaviorExpired = behaviorScan.expired;
    result.behaviorDue = behaviorScan.due;
    result.enqueued += behaviorScan.enqueued;
    await releaseExpiredBehaviorReservationsForTenant(db, tenantId, now);
  } catch (err) {
    logger.warn('behavior 候选扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 3.8) M15.5.1 B站自主活动：可配置唤醒桶只负责唤醒；已有未终止活动通过幂等 resume 任务恢复，避免并行选片。
  try {
    const biliInstances = await db.query<{ id: string; agent_id: string | null; config: Record<string, unknown> | null }>(
      `SELECT i.id, i.config, (
         SELECT b.agent_id FROM channel_agent_bindings b
         WHERE b.tenant_id=i.tenant_id AND b.plugin_instance_id=i.id AND b.enabled=true
         ORDER BY b.created_at ASC LIMIT 1
       ) AS agent_id
       FROM plugin_instances i
       JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
       WHERE i.tenant_id=$1 AND i.enabled=true AND p.deleted_at IS NULL AND p.plugin_id='bilibili'
         AND COALESCE(i.config->>'activityMode','manual')='autonomous'
       LIMIT 50`,
      [tenantId],
    );
    for (const row of biliInstances.rows) {
      if (!row.agent_id) continue;
      const cfg = (row.config ?? {}) as Record<string, unknown>;
      const intervalMinutes = Math.min(1440, Math.max(5, Math.floor(Number(cfg.wakeIntervalMinutes) || 30)));
      const bucket = Math.floor(now.getTime() / (intervalMinutes * 60_000));
      const active = await db.query<{ id: string; activity_generation: number }>(
        `SELECT id, activity_generation FROM growth_activities
         WHERE tenant_id=$1 AND plugin_instance_id=$2 AND kind='video_watch' AND state='active'
           AND COALESCE(lifecycle_state,'selected') IN ('selected','queued','acquiring','interpreting','reflecting','waiting_retry')
         ORDER BY created_at ASC LIMIT 5`,
        [tenantId, row.id],
      );
      if (active.rows.length > 0) {
        for (const act of active.rows) {
          const gen = Number(act.activity_generation ?? 1);
          const ok = await enqueueJob(db, {
            tenantId,
            jobType: 'bilibili.activity',
            idempotencyKey: `bilibili.activity.resume:${act.id}:g${gen}`,
            payload: { tenantId, pluginInstanceId: row.id, activityId: act.id, generation: gen, triggerSource: 'scheduler_resume', mode: 'resume' },
            aggregateId: row.id,
            partitionKey: `bilibili:${row.id}`,
            availableAt: now,
          });
          if (ok) { result.bilibiliActivities += 1; result.enqueued += 1; }
        }
        continue;
      }
      const configuredModes = Array.isArray(cfg.discoveryModes)
        ? (cfg.discoveryModes as unknown[]).map(String).filter((m) => ['popular','search','following','recommend'].includes(m))
        : [];
      const mode = configuredModes.length ? configuredModes[bucket % configuredModes.length]! : 'popular';
      const ok = await enqueueJob(db, {
        tenantId,
        jobType: 'bilibili.activity',
        idempotencyKey: `bilibili.activity:${row.id}:${bucket}:${mode}`,
        payload: { tenantId, pluginInstanceId: row.id, triggerSource: 'scheduler', mode },
        aggregateId: row.id,
        partitionKey: `bilibili:${row.id}`,
        availableAt: now,
      });
      if (ok) { result.bilibiliActivities += 1; result.enqueued += 1; }
    }
  } catch (err) {
    logger.warn('B站自主活动扫描失败', { tenantId, error: err instanceof Error ? err.message : String(err) });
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

  // 4.6) M15.1 到期研究问题复审：按 next_review_at 扫描，重开问题、重置本轮预算/期限并入队 research.run。
  //      幂等键包含旧的 next_review_at 时间戳，同一到期周期只入队一次。
  try {
    const dueResearch = await db.query<{
      id: string;
      state: string;
      reason_code: string | null;
      next_review_at: Date;
    }>(
      `SELECT rq.id, rq.state, rq.reason_code, rq.next_review_at
         FROM research_questions rq
        WHERE rq.tenant_id=$1
          AND rq.state IN ('answered','conflicted','insufficient')
          AND rq.next_review_at IS NOT NULL AND rq.next_review_at <= $2
          AND EXISTS (
            SELECT 1 FROM agents a
             WHERE a.id=rq.agent_id AND a.tenant_id=rq.tenant_id
               AND a.archived_at IS NULL AND a.deleted_at IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM users u
             WHERE u.id=rq.user_id AND u.tenant_id=rq.tenant_id AND u.disabled_at IS NULL
          )
        ORDER BY rq.next_review_at ASC, rq.id ASC
        LIMIT 100`,
      [tenantId, now],
    );
    result.dueResearchQuestions = dueResearch.rows.length;
    for (const row of dueResearch.rows) {
      const triggerMs = new Date(row.next_review_at).getTime();
      const idempotencyKey = `research.review:${row.id}:${triggerMs}`;
      const deadlineAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      try {
        // 重开问题与入队必须在同一事务：enqueueJob 返回 false 或抛错时整体回滚，
        // 问题保持原终态与 next_review_at，下一轮 tick 仍会被扫描并重试。
        const outcome = await withTransaction(async (client) => {
          const reopened = await client.query<{ id: string }>(
            `UPDATE research_questions
                SET state='open', rounds_used=0, model_calls_used=0,
                    deadline_at=$3, next_review_at=NULL, reason_code='scheduled_review', updated_at=$2
              WHERE id=$1 AND tenant_id=$4
                AND state IN ('answered','conflicted','insufficient')
                AND next_review_at = $5
              RETURNING id`,
            [row.id, now, deadlineAt, tenantId, row.next_review_at],
          );
          if (!reopened.rows[0]) return { enqueued: false, skipped: true };
          const ok = await enqueueJob(client, {
            tenantId,
            jobType: 'research.run',
            idempotencyKey,
            payload: { questionId: row.id },
            aggregateId: row.id,
            partitionKey: `research:${row.id}`,
            availableAt: now,
          });
          if (!ok) {
            throw new Error(`research review job idempotency conflict: ${idempotencyKey}`);
          }
          return { enqueued: true, skipped: false };
        });
        if (outcome.enqueued) result.enqueued += 1;
      } catch (err) {
        logger.warn('研究复审重开/入队失败，事务已回滚，等待下一轮登记重试', {
          tenantId,
          questionId: row.id,
          idempotencyKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    logger.warn('到期研究问题复审扫描失败', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 4.5) M15.5.2 收尾：生活数据每日自动闭环（不强制生成内容；无候选时仅空日记/零增长）。
  try {
    const lifeCandidates = await scanLifeDailyCandidates(db as never, tenantId, now);
    result.lifeDailyCandidates = lifeCandidates.length;
    for (const c of lifeCandidates) {
      try {
        if (await enqueueLifeDailyCandidate(c)) result.enqueued += 1;
      } catch (err) {
        logger.warn('生活数据每日流水线入队失败', { tenantId, agentId: c.agentId, error: err instanceof Error ? err.message : String(err) });
      }
    }
  } catch (err) {
    logger.warn('生活数据每日流水线扫描失败', { tenantId, error: err instanceof Error ? err.message : String(err) });
  }

  // 4.6) M15.5.2 收尾：订阅自动刷新 + 可选 Mihomo 节点故障巡检（仅已显式启用的配置）。
  try {
    const net = await scanNetworkProxySchedules(db as never, tenantId, now);
    result.subscriptionRefreshes = net.subscriptionRefreshes;
    result.mihomoFailovers = net.mihomoFailovers;
    result.enqueued += net.enqueued;
  } catch (err) {
    logger.warn('网络代理调度扫描失败', { tenantId, error: err instanceof Error ? err.message : String(err) });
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
    dueResearchQuestions: number;
    dueBehaviorCandidates: number;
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
             AND g.planning_mode <> 'record'
             AND COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) IS NOT NULL
             AND COALESCE(g.next_plan_at, CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END) <= $2) AS due_goals,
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
             )) AS due_motivation_candidates,
         (SELECT count(*)::int FROM research_questions rq
           WHERE rq.tenant_id=$1 AND rq.state IN ('answered','conflicted','insufficient')
             AND rq.next_review_at IS NOT NULL AND rq.next_review_at <= $2
             AND EXISTS (
               SELECT 1 FROM agents a
               WHERE a.id=rq.agent_id AND a.tenant_id=rq.tenant_id
                 AND a.archived_at IS NULL AND a.deleted_at IS NULL
             )
             AND EXISTS (
               SELECT 1 FROM users u
               WHERE u.id=rq.user_id AND u.tenant_id=rq.tenant_id AND u.disabled_at IS NULL
             )) AS due_research_questions,
         (SELECT count(*)::int FROM behavior_candidates c
           WHERE c.tenant_id=$1 AND c.state IN ('pending','deferred')
             AND c.expires_at > $2
             AND (c.next_review_at IS NULL OR c.next_review_at <= $2)
             AND EXISTS (
               SELECT 1 FROM agents a
               WHERE a.id=c.agent_id AND a.tenant_id=c.tenant_id
                 AND a.archived_at IS NULL AND a.deleted_at IS NULL
             )
             AND EXISTS (
               SELECT 1 FROM users u
               WHERE u.id=c.user_id AND u.tenant_id=c.tenant_id AND u.disabled_at IS NULL
             )) AS due_behavior_candidates`,
      [tenantId, now],
    ),
    exec.query(
      `SELECT MIN(t) AS next_due FROM (
         SELECT next_review_at AS t FROM interest_profiles
          WHERE tenant_id=$1 AND state NOT IN ('archived','dormant') AND next_review_at IS NOT NULL
         UNION ALL
         SELECT COALESCE(next_plan_at, CASE WHEN planning_mode='legacy' THEN due_at ELSE NULL END) AS t FROM goals
          WHERE tenant_id=$1 AND state='active' AND deleted_at IS NULL
            AND planning_mode <> 'record'
            AND COALESCE(next_plan_at, CASE WHEN planning_mode='legacy' THEN due_at ELSE NULL END) IS NOT NULL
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
         UNION ALL
         SELECT rq.next_review_at AS t FROM research_questions rq
          WHERE rq.tenant_id=$1 AND rq.state IN ('answered','conflicted','insufficient')
            AND rq.next_review_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM agents a
              WHERE a.id=rq.agent_id AND a.tenant_id=rq.tenant_id
                AND a.archived_at IS NULL AND a.deleted_at IS NULL
            )
            AND EXISTS (
              SELECT 1 FROM users u
              WHERE u.id=rq.user_id AND u.tenant_id=rq.tenant_id AND u.disabled_at IS NULL
            )
         UNION ALL
         SELECT COALESCE(c.next_review_at, c.created_at) AS t FROM behavior_candidates c
          WHERE c.tenant_id=$1 AND c.state IN ('pending','deferred')
            AND c.expires_at > $2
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
      [tenantId, now],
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
    due_research_questions?: number;
    due_behavior_candidates?: number;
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
      dueResearchQuestions: Number(counts?.due_research_questions ?? 0),
      dueBehaviorCandidates: Number(counts?.due_behavior_candidates ?? 0),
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