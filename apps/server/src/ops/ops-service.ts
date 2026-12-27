import { query, withTransaction } from '../db/pool.js';
import { camelRows } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { pageParams, slicePage } from '../lib/pagination.js';

/** 队列与任务统计（文档 11.4 / M1 验收）。 */
export async function getStats(tenantId: string) {
  const [outbox, jobs, dead, lag] = await Promise.all([
    query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM outbox WHERE tenant_id=$1 GROUP BY status`,
      [tenantId],
    ),
    query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM jobs WHERE tenant_id=$1 GROUP BY status`,
      [tenantId],
    ),
    query<{ n: number }>(
      `SELECT count(*)::int AS n FROM dead_letters WHERE tenant_id=$1 AND requeued_at IS NULL`,
      [tenantId],
    ),
    query<{ lag_ms: number | null }>(
      `SELECT COALESCE(EXTRACT(EPOCH FROM (now()-min(available_at)))*1000,0)::bigint AS lag_ms
       FROM jobs WHERE tenant_id=$1 AND status='pending'`,
      [tenantId],
    ),
  ]);

  const toMap = (rows: { status: string; n: number }[]) =>
    Object.fromEntries(rows.map((r) => [r.status, r.n]));

  return {
    outbox: toMap(outbox.rows),
    jobs: toMap(jobs.rows),
    deadLetters: dead.rows[0]?.n ?? 0,
    oldestPendingLagMs: Number(lag.rows[0]?.lag_ms ?? 0),
  };
}

/** Phase 6：运维健康摘要（DB 可达、队列积压、失败/死信、近 24h 错误率与用量）。 */
export async function getHealthSummary(tenantId: string) {
  const started = Date.now();
  let dbOk = true;
  try {
    await query('SELECT 1');
  } catch {
    dbOk = false;
  }
  const dbLatencyMs = Date.now() - started;
  if (!dbOk) {
    return { dbOk: false, dbLatencyMs, status: 'degraded' as const };
  }
  const [stats, failed24h, usage24h, recentErrors] = await Promise.all([
    getStats(tenantId),
    query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jobs
       WHERE tenant_id=$1 AND status IN ('dead','failed') AND updated_at >= now() - interval '24 hours'`,
      [tenantId],
    ),
    query<{ n: number; cost: number }>(
      `SELECT count(*)::int AS n, COALESCE(sum(cost),0)::float AS cost FROM usage_records
       WHERE tenant_id=$1 AND created_at >= now() - interval '24 hours'`,
      [tenantId],
    ),
    query<{ n: number }>(
      `SELECT count(*)::int AS n FROM outbox
       WHERE tenant_id=$1 AND status IN ('dead','failed') AND created_at >= now() - interval '24 hours'`,
      [tenantId],
    ),
  ]);
  const pendingJobs = stats.jobs.pending ?? 0;
  const pendingOutbox = stats.outbox.pending ?? 0;
  const failed = failed24h.rows[0]?.n ?? 0;
  const outboxFailed = recentErrors.rows[0]?.n ?? 0;
  const status = stats.deadLetters > 0 || failed > 0 ? ('attention' as const) : ('ok' as const);
  return {
    dbOk: true,
    dbLatencyMs,
    status,
    stats,
    failedJobs24h: failed,
    failedOutbox24h: outboxFailed,
    pendingJobs,
    pendingOutbox,
    usage24h: { requests: usage24h.rows[0]?.n ?? 0, cost: usage24h.rows[0]?.cost ?? 0 },
    checkedAt: new Date().toISOString(),
  };
}

/** FIX-25：统一 limit（1..200，超限夹取）+ cursor 分页。 */
export async function listJobs(
  tenantId: string,
  opts: { state?: string; limit?: number; cursor?: string } = {},
) {
  const page = pageParams(opts.limit, opts.cursor, 50);
  const params: unknown[] = [tenantId];
  let where = '';
  if (opts.state) {
    where = 'AND status=$2';
    params.push(opts.state);
  }
  const { rows } = await query(
    `SELECT id, job_type, status, attempts, max_attempts, priority,
            available_at, locked_by, locked_until, last_error_code, created_at, updated_at
     FROM jobs WHERE tenant_id=$1 ${where}
     ORDER BY created_at DESC, id
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    params,
  );
  const sliced = slicePage(camelRows(rows), page.limit, page.offset, rows.length);
  return sliced;
}

/** M5.6：按 ID 查询单个 Job 状态（供前端轮询反思生成进度）。 */
export async function getJob(tenantId: string, jobId: string) {
  const { rows } = await query(
    `SELECT id, job_type, status, attempts, max_attempts, priority,
            available_at, locked_by, locked_until, last_error_code, created_at, updated_at
     FROM jobs WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
    [jobId, tenantId],
  );
  if (!rows[0]) throw AppError.notFound('任务不存在');
  return camelRows(rows)[0];
}

export async function listDeadLetters(
  tenantId: string,
  opts: { limit?: number; cursor?: string; includeRequeued?: boolean } = {},
) {
  const page = pageParams(opts.limit, opts.cursor, 50);
  const where = opts.includeRequeued ? '' : 'AND requeued_at IS NULL';
  const { rows } = await query(
    `SELECT id, job_id, event_id, consumer_name, error_code, error_detail,
            attempts, created_at, requeued_at
     FROM dead_letters WHERE tenant_id=$1 ${where}
     ORDER BY created_at DESC, id
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    [tenantId],
  );
  return slicePage(camelRows(rows), page.limit, page.offset, rows.length);
}

/**
 * 显式重放死信（FIX-09）：
 * - 校验 requeued_at IS NULL（不可重复重放）；
 * - 校验原 Job 处于 dead/failed 状态后才重置；缺失 Job 时回退重置对应 outbox 行；
 * - 写入审计与事件。
 */
export async function requeueDeadLetter(
  tenantId: string,
  userId: string,
  deadLetterId: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const dl = await client.query<{ job_id: string | null; event_id: string | null; requeued_at: Date | null }>(
      `SELECT job_id, event_id, requeued_at FROM dead_letters
       WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [deadLetterId, tenantId],
    );
    if (!dl.rows[0]) throw AppError.notFound('死信不存在');
    if (dl.rows[0].requeued_at) {
      throw AppError.conflict('VERSION_CONFLICT', '该死信已重放过，不能重复重放');
    }
    const jobId = dl.rows[0].job_id;
    const eventId = dl.rows[0].event_id;
    let target = 'outbox';

    if (jobId) {
      target = 'job';
      const job = await client.query<{ status: string }>(
        `SELECT status FROM jobs WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
        [jobId, tenantId],
      );
      if (!job.rows[0]) throw AppError.notFound('死信关联的 Job 不存在');
      if (!['dead', 'failed'].includes(job.rows[0].status)) {
        throw AppError.conflict('VERSION_CONFLICT', `Job 当前状态为 ${job.rows[0].status}，不允许重放`);
      }
      await client.query(
        `UPDATE jobs SET status='pending', attempts=0, available_at=now(),
                locked_by=NULL, locked_until=NULL, last_error_code=NULL,
                last_error_detail=NULL, terminated_reason=NULL, cancel_requested_at=NULL,
                updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [jobId, tenantId],
      );
    } else if (eventId) {
      const ob = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM outbox WHERE tenant_id=$1 AND event_id=$2 FOR UPDATE`,
        [tenantId, eventId],
      );
      if (!ob.rows[0]) throw AppError.notFound('死信关联的 outbox 记录不存在');
      await client.query(
        `UPDATE outbox SET status='pending', attempts=0, available_at=now(),
                last_error=NULL, last_error_code=NULL, updated_at=now()
         WHERE tenant_id=$1 AND event_id=$2`,
        [tenantId, eventId],
      );
    } else {
      throw AppError.validation('死信缺少关联的 Job 与事件');
    }

    await client.query(
      `UPDATE dead_letters SET requeued_at=now() WHERE id=$1 AND tenant_id=$2`,
      [deadLetterId, tenantId],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'ops.dead_letter_requeue',
      targetType: 'dead_letter',
      targetId: deadLetterId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { target, jobId, eventId },
    });
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'ops.dead_letter_requeued',
      aggregateType: 'dead_letter',
      aggregateId: deadLetterId,
      aggregateVersion: 2,
      payload: { target, jobId, eventId },
    });
    return { id: deadLetterId, jobId, eventId, target, requeued: true };
  });
}

export async function listAudit(
  tenantId: string,
  filter: { action?: string; limit?: number; cursor?: string },
) {
  const page = pageParams(filter.limit, filter.cursor, 50);
  const params: unknown[] = [tenantId];
  let where = '';
  if (filter.action) {
    where = 'AND action=$2';
    params.push(filter.action);
  }
  const { rows } = await query(
    `SELECT id, actor_type, actor_id, action, target_type, target_id,
            outcome, reason_code, correlation_id, created_at, metadata_redacted
     FROM audit_records WHERE tenant_id=$1 ${where}
     ORDER BY created_at DESC, id
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    params,
  );
  return slicePage(camelRows(rows), page.limit, page.offset, rows.length);
}

/** 用量汇总（文档 11.4 / M5）；days 夹取 1..366。 */
export async function getUsage(tenantId: string, days = 30) {
  const safeDays = Math.min(366, Math.max(1, Number.isFinite(days) ? Math.floor(days) : 30));
  const { rows } = await query(
    `SELECT
       COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
       COALESCE(sum(output_tokens),0)::bigint AS output_tokens,
       COALESCE(sum(total_tokens),0)::bigint AS total_tokens,
       COALESCE(sum(COALESCE(cost, estimated_cost, 0)),0)::numeric AS estimated_cost,
       COALESCE(sum(COALESCE(cost, estimated_cost, 0)) FILTER (WHERE usage_estimated=true),0)::numeric AS estimated_cost_only,
       COALESCE(sum(COALESCE(cost, estimated_cost, 0)) FILTER (WHERE usage_estimated=false),0)::numeric AS provider_actual_cost,
       count(*)::int AS calls,
       date_trunc('day', created_at) AS day
     FROM usage_records
     WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2)
     GROUP BY day ORDER BY day`,
    [tenantId, safeDays],
  );
  const breakdownRes = await query(
    `SELECT capability_key, task_type, correlation_id, usage_estimated,
            count(*)::int AS calls,
            COALESCE(sum(input_tokens),0)::bigint AS input_tokens,
            COALESCE(sum(output_tokens),0)::bigint AS output_tokens,
            COALESCE(sum(total_tokens),0)::bigint AS total_tokens,
            COALESCE(sum(COALESCE(cost, estimated_cost, 0)),0)::numeric AS cost
       FROM usage_records
      WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2)
      GROUP BY capability_key, task_type, correlation_id, usage_estimated
      ORDER BY calls DESC LIMIT 200`,
    [tenantId, safeDays],
  );
  const extraRes = await query(
    `SELECT
       (SELECT count(*)::int FROM usage_records
         WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2) AND cost_known=false) AS unknown_cost_calls,
       (SELECT count(*)::int FROM usage_records
         WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2) AND result_status='pending_reconcile') AS pending_reconcile_calls,
       (SELECT COALESCE(sum(reserved_usd),0)::float8 FROM usage_budget_reservations
         WHERE tenant_id=$1 AND status='reserved') AS reserved_usd,
       (SELECT COALESCE(sum(reserved_usd),0)::float8 FROM usage_budget_reservations
         WHERE tenant_id=$1 AND status='pending_reconcile') AS pending_reconcile_usd,
       (SELECT count(*)::int FROM usage_records
         WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2) AND cache_input_tokens IS NOT NULL) AS cached_calls`,
    [tenantId, safeDays],
  );
  const modelRes = await query(
    `SELECT model, capability_key, count(*)::int AS calls,
            COALESCE(sum(COALESCE(cost, estimated_cost, 0)),0)::float8 AS cost,
            count(*) FILTER (WHERE cost_known=false)::int AS unknown_cost_calls
       FROM usage_records
      WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2)
      GROUP BY model, capability_key ORDER BY calls DESC LIMIT 50`,
    [tenantId, safeDays],
  );
  const agentRes = await query(
    `SELECT agent_id, count(*)::int AS calls,
            COALESCE(sum(COALESCE(cost, estimated_cost, 0)),0)::float8 AS cost,
            count(*) FILTER (WHERE cost_known=false)::int AS unknown_cost_calls
       FROM usage_records
      WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2)
      GROUP BY agent_id ORDER BY calls DESC LIMIT 50`,
    [tenantId, safeDays],
  );
  const pluginRes = await query(
    `SELECT plugin_instance_id, count(*)::int AS calls,
            COALESCE(sum(COALESCE(cost, estimated_cost, 0)),0)::float8 AS cost,
            count(*) FILTER (WHERE cost_known=false)::int AS unknown_cost_calls
       FROM usage_records
      WHERE tenant_id=$1 AND created_at >= now() - make_interval(days => $2) AND plugin_instance_id IS NOT NULL
      GROUP BY plugin_instance_id ORDER BY calls DESC LIMIT 50`,
    [tenantId, safeDays],
  );
  const incidentRes = await query(
    `SELECT id, reservation_id, attempt_id, kind, details, created_at
       FROM usage_budget_incidents WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 30`,
    [tenantId],
  );
  const extra = extraRes.rows[0] ?? {};
  const total = rows.reduce(
    (acc, r) => {
      acc.inputTokens += Number(r.input_tokens);
      acc.outputTokens += Number(r.output_tokens);
      acc.totalTokens += Number(r.total_tokens);
      acc.calls += Number(r.calls);
      acc.estimatedCost += Number(r.estimated_cost ?? 0);
      acc.estimatedCostOnly += Number(r.estimated_cost_only ?? 0);
      acc.providerActualCost += Number(r.provider_actual_cost ?? 0);
      return acc;
    },
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, estimatedCost: 0, estimatedCostOnly: 0, providerActualCost: 0 },
  );
  return {
    total: {
      ...total,
      unknownCostCalls: Number(extra.unknown_cost_calls ?? 0),
      pendingReconcileCalls: Number(extra.pending_reconcile_calls ?? 0),
      reservedUsd: Number(extra.reserved_usd ?? 0),
      pendingReconcileUsd: Number(extra.pending_reconcile_usd ?? 0),
      cachedCalls: Number(extra.cached_calls ?? 0),
    },
    daily: rows.map((r) => ({
      day: (r.day as Date).toISOString().slice(0, 10),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      totalTokens: Number(r.total_tokens),
      calls: Number(r.calls),
      estimatedCost: Number(r.estimated_cost ?? 0),
    })),
    byModel: modelRes.rows.map((r) => ({
      model: r.model ?? 'unknown',
      capabilityKey: r.capability_key ?? 'unknown',
      calls: Number(r.calls),
      cost: Number(r.cost ?? 0),
      unknownCostCalls: Number(r.unknown_cost_calls ?? 0),
    })),
    byAgent: agentRes.rows.map((r) => ({
      agentId: r.agent_id ?? null,
      calls: Number(r.calls),
      cost: Number(r.cost ?? 0),
      unknownCostCalls: Number(r.unknown_cost_calls ?? 0),
    })),
    byPluginInstance: pluginRes.rows.map((r) => ({
      pluginInstanceId: r.plugin_instance_id,
      calls: Number(r.calls),
      cost: Number(r.cost ?? 0),
      unknownCostCalls: Number(r.unknown_cost_calls ?? 0),
    })),
    incidents: incidentRes.rows.map((r) => ({
      id: r.id,
      reservationId: r.reservation_id ?? null,
      attemptId: r.attempt_id ?? null,
      kind: r.kind,
      details: r.details ?? {},
      createdAt: r.created_at,
    })),
    breakdown: breakdownRes.rows.map((r) => ({
      capabilityKey: r.capability_key ?? 'unknown',
      taskType: r.task_type ?? 'unknown',
      correlationId: r.correlation_id ?? null,
      usageEstimated: r.usage_estimated !== false,
      calls: Number(r.calls),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      totalTokens: Number(r.total_tokens),
      cost: Number(r.cost ?? 0),
    })),
  };
}