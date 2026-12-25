/**
 * M15.5.2 收尾：生活数据自动闭环（FIX-013/022/024/025/028）。
 * - 接入现有 Worker、事件总线、调度器与认知预算；
 * - 每日日记自动走 L1 素材提炼 → L2 主体反思，失败才降级；
 * - 成长瞬间/共同经历仅在真实经历与有效交流存在时派生，不强制每日生成；
 * - 失败任务、技术日志、状态机事件不作为经历来源；
 * - 派生记录默认 private，保留来源、证据、可见域与不确定性。
 */
import type pg from 'pg';
import { query } from '../db/pool.js';
import { enqueueJob } from '../jobs/queue.js';
import { writeAudit } from '../lib/audit.js';
import { isUuid } from '../lib/ids.js';
import { localDateKey, zonedParts } from '../lib/time.js';
import { getProactiveSettings } from '../settings/proactive-service.js';
import { generateGrowthDayDiary } from './growth-day-service.js';
import { deriveGrowthMoments, deriveSharedExperiences } from './life-growth-service.js';

export const LIFE_DAILY_PIPELINE_JOB = 'life.daily.pipeline';
export const LIFE_GROWTH_DERIVE_JOB = 'life.growth.derive';
export const LIFE_SHARED_DERIVE_JOB = 'life.shared.derive';

/** 默认生产开启；测试进程需显式设置 LIFE_PIPELINE_ENABLED=true 才运行自动闭环任务。 */
export function lifePipelineEnabled(): boolean {
  const raw = process.env.LIFE_PIPELINE_ENABLED;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return process.env.NODE_ENV !== 'test';
}

export function lifePipelineHour(): number {
  const raw = Number(process.env.LIFE_PIPELINE_HOUR ?? '22');
  if (!Number.isFinite(raw) || raw < 0 || raw > 23) return 22;
  return Math.floor(raw);
}

export async function timeZoneForTenant(tenantId: string, db?: { query: typeof query }): Promise<string> {
  try {
    const settings = await getProactiveSettings(tenantId, (db ?? { query }) as never);
    return settings.quietHours.timezone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export interface LifeDailyCandidate {
  tenantId: string;
  agentId: string;
  userId: string;
  dateKey: string;
  timeZone: string;
  /** F025：区分当日晚间生成、22:00 后变化补偿与跨日（昨日）补齐。 */
  slotKey?: string;
}

export async function scanLifeDailyCandidates(
  db: { query: typeof query },
  tenantId: string,
  now: Date,
): Promise<LifeDailyCandidate[]> {
  if (!lifePipelineEnabled()) return [];
  const tz = await timeZoneForTenant(tenantId, db);
  const parts = zonedParts(now, tz);
  const dateKey = localDateKey(now, tz);
  const yesterdayKey = localDateKey(new Date(now.getTime() - 24 * 3600 * 1000), tz);
  const { rows } = await db.query(
    `SELECT r.agent_id, r.user_id
     FROM relationship_states r
     JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
       AND a.archived_at IS NULL AND a.deleted_at IS NULL
     JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id AND u.disabled_at IS NULL
     WHERE r.tenant_id=$1 AND r.status IN ('active','repair_pending')
     ORDER BY r.updated_at DESC, r.id ASC
     LIMIT 200`,
    [tenantId],
  );
  const out: LifeDailyCandidate[] = [];
  const targetHour = lifePipelineHour();
  for (const r of rows) {
    const agentId = String(r.agent_id);
    const userId = String(r.user_id);
    // F025：1) 跨日昨日补偿——若昨日尚未生成日记或昨日晚间有新消息且昨日日记未分享/未发布，则补齐昨日；已分享/发布版本不覆盖。
    const yJournal = await db.query<{ visibility: string | null; shared_at: string | null; published_at: string | null; created_at: string | null }>(
      `SELECT visibility, shared_at, published_at, created_at FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4 AND state='generated'
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, yesterdayKey],
    ).catch(() => ({ rows: [] as Array<{ visibility: string | null; shared_at: string | null; published_at: string | null; created_at: string | null }> }));
    const yRow = yJournal.rows[0];
    const yLocked = Boolean(yRow && (yRow.shared_at || yRow.published_at || (yRow.visibility && yRow.visibility !== 'private')));
    if (!yLocked) {
      if (!yRow) {
        out.push({ tenantId, agentId, userId, dateKey: yesterdayKey, timeZone: tz, slotKey: 'catchup' });
      } else if (parts.hour < 4) {
        // 跨日后凌晨时段：补跑昨日 22:00 之后产生的新变化（输入指纹无变化时 generateGrowthDayDiary 将 0 次模型调用直接返回）。
        out.push({ tenantId, agentId, userId, dateKey: yesterdayKey, timeZone: tz, slotKey: 'post22_close' });
      }
    }
    // F025：2) 当日达到目标小时后触发，并在 22:00 后每小时检查一次变化（指纹去重确保无变化时不消耗模型）。
    if (parts.hour >= targetHour) {
      const slotKey = parts.hour === targetHour ? 'primary' : `h${parts.hour}`;
      out.push({ tenantId, agentId, userId, dateKey, timeZone: tz, slotKey });
    }
  }
  return out;
}

export async function enqueueLifeDailyCandidate(c: LifeDailyCandidate): Promise<boolean> {
  const slot = c.slotKey && c.slotKey !== 'primary' ? `:${c.slotKey}` : '';
  return enqueueJob({ query } as never, {
    tenantId: c.tenantId,
    jobType: LIFE_DAILY_PIPELINE_JOB,
    idempotencyKey: `life.daily.pipeline:${c.tenantId}:${c.agentId}:${c.userId}:${c.dateKey}${slot}`,
    aggregateId: c.agentId,
    partitionKey: `${c.tenantId}:${c.agentId}`,
    priority: 70,
    maxAttempts: 5,
    payload: { agentId: c.agentId, userId: c.userId, dateKey: c.dateKey, timeZone: c.timeZone, trigger: c.slotKey === 'catchup' ? 'catchup' : 'schedule' },
  });
}

async function assertActiveRelationship(tenantId: string, agentId: string, userId: string): Promise<boolean> {
  const res = await query(
    `SELECT 1 FROM relationship_states r
     JOIN agents a ON a.id=r.agent_id AND a.tenant_id=r.tenant_id
       AND a.archived_at IS NULL AND a.deleted_at IS NULL
     JOIN users u ON u.id=r.user_id AND u.tenant_id=r.tenant_id AND u.disabled_at IS NULL
     WHERE r.tenant_id=$1 AND r.agent_id=$2 AND r.user_id=$3 AND r.status IN ('active','repair_pending')
     LIMIT 1`,
    [tenantId, agentId, userId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function runLifeDailyPipeline(
  tenantId: string,
  input: { agentId: string; userId: string; dateKey: string; timeZone?: string; trigger?: string; now?: Date; correlationId?: string | null },
): Promise<Record<string, unknown>> {
  const { agentId, userId, dateKey } = input;
  const tz = input.timeZone || await timeZoneForTenant(tenantId);
  const now = input.now ?? new Date();
  if (!(await assertActiveRelationship(tenantId, agentId, userId))) {
    return { skipped: true, reason: 'RELATIONSHIP_NOT_ACTIVE' };
  }
  const diary = await generateGrowthDayDiary(tenantId, agentId, userId, dateKey, tz, {
    now, useModel: true, modelTier: 'L2',
  });
  const growth = await deriveGrowthMoments(tenantId, agentId, userId, {
    sinceDays: 14, timeZone: tz, useModel: true, now, correlationId: input.correlationId ?? null,
  });
  const shared = await deriveSharedExperiences(tenantId, agentId, userId, {
    sinceDays: 14, timeZone: tz, useModel: true, now, correlationId: input.correlationId ?? null,
  });
  const summary = {
    skipped: false,
    trigger: input.trigger ?? 'schedule',
    dateKey,
    timeZone: tz,
    diary: {
      id: diary.diary?.id ?? null, status: diary.diaryStatus, tier: diary.diary?.tier ?? null,
      generationStatus: diary.diary?.generationStatus ?? null, degradedReason: diary.diary?.degradedReason ?? null,
      emptyReason: diary.diary?.emptyReason ?? null, modelCalls: diary.diary?.modelCalls ?? 0,
    },
    growth: {
      scanned: growth.scanned, createdCount: growth.createdCount, mergedCount: growth.mergedCount,
      modelUsed: growth.modelUsed, modelDegradedReason: growth.modelDegradedReason,
    },
    shared: {
      scanned: shared.scanned, createdCount: shared.createdCount, mergedCount: shared.mergedCount,
      modelUsed: shared.modelUsed, modelDegradedReason: shared.modelDegradedReason,
    },
  };
  await writeAudit({ query } as never, {
    tenantId,
    actorType: 'system',
    actorId: 'life.daily.pipeline',
    action: 'life.data.daily_pipeline',
    targetType: 'agent',
    targetId: agentId,
    outcome: 'success',
    correlationId: isUuid(input.correlationId ?? null) ? input.correlationId! : null,
    metadata: summary,
  }).catch(() => undefined);
  return summary;
}

export async function runLifeGrowthDerive(
  tenantId: string,
  input: { agentId: string; userId: string; sinceDays?: number; timeZone?: string; correlationId?: string | null; now?: Date },
): Promise<Record<string, unknown>> {
  if (!isUuid(tenantId) || !isUuid(input.agentId) || !isUuid(input.userId)) return { skipped: true, reason: 'INVALID_INPUT' };
  if (!(await assertActiveRelationship(tenantId, input.agentId, input.userId))) return { skipped: true, reason: 'RELATIONSHIP_NOT_ACTIVE' };
  const tz = input.timeZone || await timeZoneForTenant(tenantId);
  return deriveGrowthMoments(tenantId, input.agentId, input.userId, {
    sinceDays: Math.max(1, Math.min(90, input.sinceDays ?? 14)),
    timeZone: tz,
    useModel: true,
    now: input.now ?? new Date(),
    correlationId: input.correlationId ?? null,
  });
}

export async function runLifeSharedDerive(
  tenantId: string,
  input: { agentId: string; userId: string; sinceDays?: number; timeZone?: string; correlationId?: string | null; now?: Date },
): Promise<Record<string, unknown>> {
  if (!isUuid(tenantId) || !isUuid(input.agentId) || !isUuid(input.userId)) return { skipped: true, reason: 'INVALID_INPUT' };
  if (!(await assertActiveRelationship(tenantId, input.agentId, input.userId))) return { skipped: true, reason: 'RELATIONSHIP_NOT_ACTIVE' };
  const tz = input.timeZone || await timeZoneForTenant(tenantId);
  return deriveSharedExperiences(tenantId, input.agentId, input.userId, {
    sinceDays: Math.max(1, Math.min(90, input.sinceDays ?? 14)),
    timeZone: tz,
    useModel: true,
    now: input.now ?? new Date(),
    correlationId: input.correlationId ?? null,
  });
}

/** 事件总线消费者入队辅助（在 event.process 事务内调用）。 */
export async function enqueueLifeEventFollowups(
  client: pg.PoolClient,
  event: { event_type: string; tenant_id: string; agent_id: string | null; user_id: string | null; aggregate_id: string; aggregate_version: number; correlation_id: string | null },
  now: Date = new Date(),
): Promise<number> {
  if (!lifePipelineEnabled()) return 0;
  if (!event.agent_id || !event.user_id || !isUuid(event.tenant_id) || !isUuid(event.agent_id) || !isUuid(event.user_id)) return 0;
  const tz = await timeZoneForTenant(event.tenant_id, client as never);
  const dateKey = localDateKey(now, tz);
  let enqueued = 0;
  const push = async (jobType: string, idempotencyKey: string, payload: Record<string, unknown>) => {
    const ok = await enqueueJob(client, {
      tenantId: event.tenant_id,
      jobType,
      idempotencyKey,
      aggregateId: event.agent_id!,
      partitionKey: `${event.tenant_id}:${event.agent_id}`,
      priority: 70,
      maxAttempts: 5,
      correlationId: isUuid(event.correlation_id) ? event.correlation_id : undefined,
      payload: { agentId: event.agent_id, userId: event.user_id, timeZone: tz, trigger: event.event_type, correlationId: event.correlation_id ?? null, ...payload },
    });
    if (ok) enqueued += 1;
  };
  if (event.event_type === 'chat.assistant_message') {
    // F025：按小时窗口支持晚间 22:00 后新增互动继续触发增量派生（而不仅限每日首条回复）。
    const parts = zonedParts(now, tz);
    const windowTag = parts.hour >= lifePipelineHour() ? `${dateKey}:h${parts.hour}` : dateKey;
    await push(LIFE_SHARED_DERIVE_JOB, `life.shared.derive:${event.tenant_id}:${event.agent_id}:${event.user_id}:${windowTag}`, { sinceDays: 14 });
    await push(LIFE_GROWTH_DERIVE_JOB, `life.growth.derive:${event.tenant_id}:${event.agent_id}:${event.user_id}:${windowTag}`, { sinceDays: 14 });
  } else if (event.event_type === 'goal.completed') {
    await push(LIFE_GROWTH_DERIVE_JOB, `life.growth.derive:goal:${event.tenant_id}:${event.aggregate_id}:${event.aggregate_version}`, { sinceDays: 14 });
  } else if (event.event_type === 'knowledge.supported' || event.event_type === 'knowledge.validated') {
    await push(LIFE_GROWTH_DERIVE_JOB, `life.growth.derive:knowledge:${event.tenant_id}:${event.aggregate_id}:${event.aggregate_version}`, { sinceDays: 14 });
  }
  return enqueued;
}
