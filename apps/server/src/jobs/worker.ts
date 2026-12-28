import { isForegroundJobType } from './job-priority.js';
import os from 'node:os';
import { getPool, withTransaction } from '../db/pool.js';
import { getConfig } from '../config.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { enqueueJob, backoffMs } from './queue.js';
import { reconcileStaleExecutingActions } from '../actions/gateway.js';
import { now as clockNow } from '../lib/clock.js';
import { scanSchedulesForTenant, recordSchedulerError } from '../domain/scheduler-service.js';
import { resumeDueGrowthActivities } from '../domain/growth-day-service.js';
import { sweepMediaSessions } from '../media/media-session-service.js';
import { isSleepMode } from '../settings/cognitive-policy-service.js';
import { runWithJobContext } from './job-execution-context.js';

const activeJobControllers = new Map<string, { controller: AbortController; workerId: string; leaseToken: string }>();

export interface JobRow {
  id: string;
  tenant_id: string;
  job_type: string;
  aggregate_id: string | null;
  partition_key?: string | null;
  idempotency_key: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  max_attempts: number;
  lease_token?: string | null;
  lease_generation?: number;
  external_outcome_state?: string;
  terminated_reason?: string | null;
  correlation_id?: string | null;
  root_id?: string | null;
}

export interface JobContext {
  /** 续租；返回 false 表示租约已被回收（fencing 失败）或任务已被请求取消，调用方应停止工作。 */
  heartbeat: () => Promise<boolean>;
  isLeaseValid: () => boolean;
  signal: AbortSignal;
}

export type JobHandler = (job: JobRow, ctx: JobContext) => Promise<void>;

/** 不可重试错误（Schema/参数/权限类）：直接进入 dead，不做退避重试。 */
export class NonRetryableError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableError';
  }
}

const jobHandlers = new Map<string, JobHandler>();
export function registerJobHandler(jobType: string, handler: JobHandler): void {
  jobHandlers.set(jobType, handler);
}

/** 事件消费者：在 inbox 去重事务内处理，可写状态/输出事件。 */
export type EventConsumer = (
  client: Parameters<Parameters<typeof withTransaction>[0]>[0],
  event: EventRow,
) => Promise<void>;

export interface EventRow {
  event_id: string;
  event_type: string;
  tenant_id: string;
  agent_id: string | null;
  user_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  payload: Record<string, unknown>;
  correlation_id: string | null;
}

const eventConsumers: { name: string; match: (type: string) => boolean; fn: EventConsumer }[] = [];
export function registerEventConsumer(
  name: string,
  match: string | string[] | ((type: string) => boolean),
  fn: EventConsumer,
): void {
  const matcher =
    typeof match === 'function'
      ? match
      : Array.isArray(match)
        ? (t: string) => match.includes(t)
        : (t: string) => t === match;
  eventConsumers.push({ name, match: matcher, fn });
}

/** 测试用：查看已注册消费者，验证 worker 启动时已注册。 */
export function listEventConsumers(): string[] {
  return eventConsumers.map((c) => c.name);
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) return String((err as { code: unknown }).code);
  return err instanceof Error ? err.name : 'UNKNOWN';
}
function errorDetail(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // 截断，避免把可能含敏感内容的超长错误写入 dead_letters（文档 8.7）。
  return msg.slice(0, 1000);
}

async function writeDeadLetter(
  db: import('pg').Pool | import('pg').PoolClient,
  row: { tenantId: string; jobId: string | null; eventId: string | null; consumerName: string; code: string; detail: string; attempts: number },
): Promise<void> {
  await db.query(
    `INSERT INTO dead_letters(id, tenant_id, job_id, event_id, consumer_name, error_code, error_detail, attempts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [newId(), row.tenantId, row.jobId, row.eventId, row.consumerName, row.code, row.detail, row.attempts],
  );
}

/**
 * Outbox Dispatcher（FIX-08/09）：
 * - SELECT 带出 attempts，更新/失败处理全部带 `status='pending'` 条件；
 * - 达到 max_attempts 时置 dead 并写 dead_letters（含 event_id），不再无限换回 pending。
 */
async function dispatchOutbox(workerId: string): Promise<void> {
  const cfg = getConfig();
  const pool = getPool();
  for (let i = 0; i < 20; i++) {
    const client = await pool.connect();
    let row:
      | { id: string; tenant_id: string; event_id: string; topic: string; attempts: number; correlation_id: string | null }
      | undefined;
    try {
      await client.query('BEGIN');
      const res = await client.query<{ id: string; tenant_id: string; event_id: string; topic: string; attempts: number; correlation_id: string | null }>(
        `SELECT o.id, o.tenant_id, o.event_id, o.topic, o.attempts, e.correlation_id
           FROM outbox o JOIN events e ON e.event_id = o.event_id
          WHERE o.status='pending' AND o.available_at <= now()
          ORDER BY o.available_at
          FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      row = res.rows[0];
      if (!row) {
        await client.query('COMMIT');
        break;
      }
      const enqueued = await enqueueJob(client, {
        tenantId: row.tenant_id,
        jobType: 'event.process',
        idempotencyKey: `event:default:${row.event_id as string}`,
        payload: { eventId: row.event_id, consumerName: 'default' },
        correlationId: row.correlation_id ?? null,
      });
      const upd = await client.query(
        `UPDATE outbox SET status='published', published_at=now(),
                attempts=attempts+1, locked_by=$2, locked_until=NULL, last_error=NULL, last_error_code=NULL
         WHERE id=$1 AND status='pending'`,
        [row.id, workerId],
      );
      if ((upd.rowCount ?? 0) === 0) {
        await client.query('COMMIT');
        continue;
      }
      if (!enqueued) {
        // Job 已存在（可能已成功/在跑）：事件视为已分发；仅首次入队才需要处理。
        logger.debug('outbox 事件已有对应 Job，标记 published', { eventId: row.event_id });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (row) {
        const attempts = Number(row.attempts ?? 0) + 1;
        const maxAttempts = cfg.JOB_MAX_ATTEMPTS;
        const dead = attempts >= maxAttempts;
        const code = errorCode(err);
        const detail = errorDetail(err);
        try {
          if (dead) {
            const deadUpd = await pool.query(
              `UPDATE outbox SET attempts=$2, last_error_code=$3, last_error=$4,
                      status='dead', locked_until=NULL, updated_at=now()
               WHERE id=$1 AND status='pending'`,
              [row.id, attempts, code, detail],
            );
            if ((deadUpd.rowCount ?? 0) > 0) {
              await writeDeadLetter(pool, {
                tenantId: row.tenant_id,
                jobId: null,
                eventId: row.event_id,
                consumerName: 'outbox',
                code,
                detail,
                attempts,
              });
            }
          } else {
            await pool.query(
              `UPDATE outbox SET attempts=$2, last_error_code=$3, last_error=$4,
                      available_at=now() + make_interval(secs => $5), updated_at=now()
               WHERE id=$1 AND status='pending'`,
              [row.id, attempts, code, detail, backoffMs(attempts) / 1000],
            );
          }
        } catch {
          // ignore secondary failure
        }
      }
      logger.warn('outbox 分发失败', { error: errorDetail(err) });
      break;
    } finally {
      client.release();
    }
  }
}

/**
 * F052 / F055：陈旧失租 running 任务对账清扫（不删除历史记录）。
 * 崩溃残留的过期/已取消/耗尽 running 任务必须显式收敛到终态，释放其分区互斥位，避免同分区永久死锁。
 */
export async function sweepStaleRunningJobs(
  db: import('pg').Pool | import('pg').PoolClient = getPool(),
  now: Date = clockNow(),
): Promise<{ expired: number; cancelled: number; dead: number }> {
  const cfg = getConfig();
  const expiredRes = await db.query(
    `UPDATE jobs
        SET status = 'expired',
            locked_by = NULL,
            locked_until = NULL,
            lease_token = NULL,
            external_outcome_state = CASE WHEN external_outcome_state = 'none' THEN 'unknown' ELSE external_outcome_state END,
            terminated_reason = COALESCE(terminated_reason, 'stale_running_expired'),
            updated_at = now()
      WHERE status = 'running'
        AND locked_until IS NOT NULL
        AND locked_until < $1
        AND expires_at IS NOT NULL
        AND expires_at <= $1`,
    [now],
  );
  const cancelledRes = await db.query(
    `UPDATE jobs
        SET status = 'cancelled',
            locked_by = NULL,
            locked_until = NULL,
            lease_token = NULL,
            external_outcome_state = CASE WHEN external_outcome_state = 'none' THEN 'unknown' ELSE external_outcome_state END,
            terminated_reason = COALESCE(terminated_reason, 'stale_running_cancelled'),
            updated_at = now()
      WHERE status = 'running'
        AND locked_until IS NOT NULL
        AND locked_until < $1
        AND cancel_requested_at IS NOT NULL`,
    [now],
  );
  const deadRes = await db.query<{ id: string; tenant_id: string; job_type: string; attempts: number }>(
    `UPDATE jobs
        SET status = 'dead',
            locked_by = NULL,
            locked_until = NULL,
            lease_token = NULL,
            external_outcome_state = CASE WHEN external_outcome_state = 'none' THEN 'unknown' ELSE external_outcome_state END,
            last_error_code = COALESCE(last_error_code, 'LEASE_EXHAUSTED'),
            last_error_detail = COALESCE(last_error_detail, '任务租约多次过期，已超过最大尝试次数'),
            terminated_reason = COALESCE(terminated_reason, 'stale_running_exhausted'),
            updated_at = now()
      WHERE status = 'running'
        AND locked_until IS NOT NULL
        AND locked_until < $1
        AND attempts >= COALESCE(NULLIF(max_attempts, 0), $2)
      RETURNING id, tenant_id, job_type, attempts`,
    [now, cfg.JOB_MAX_ATTEMPTS],
  );
  for (const d of deadRes.rows) {
    await writeDeadLetter(db, {
      tenantId: d.tenant_id,
      jobId: d.id,
      eventId: null,
      consumerName: d.job_type,
      code: 'LEASE_EXHAUSTED',
      detail: '任务租约多次过期，已超过最大尝试次数',
      attempts: d.attempts,
    }).catch(() => undefined);
  }
  return {
    expired: expiredRes.rowCount ?? 0,
    cancelled: cancelledRes.rowCount ?? 0,
    dead: deadRes.rowCount ?? 0,
  };
}

/**
 * 强原子领取单个可执行 Job（F052/F054/F055）：
 * - 先对账失租终态任务，避免过期/已取消 running 永久死锁分区；
 * - 事务内对候选分区执行非阻塞 pg_try_advisory_xact_lock（争用分区立即跳过，不阻塞其他分区或无分区任务）；
 * - 数据库层由 0062 部分唯一索引 jobs_active_partition_uq 兜底，遇到 23505/40P01/40001 自动有界重试；
 * - 每次成功领取签发全新 lease_token 并递增 lease_generation，供后续心跳/成功/失败/取消全量围栏校验。
 */
async function claimNextJob(
  workerId: string,
): Promise<(JobRow & { cancel_requested_at?: Date | null; lease_token: string; lease_generation: number }) | null> {
  const cfg = getConfig();
  const pool = getPool();

  // 快速清理已失租的过期/取消/耗尽任务，释放分区位（走 jobs_running_lease_idx 极轻量）。
  await sweepStaleRunningJobs(pool, new Date()).catch(() => undefined);

  const maxClaimAttempts = 3;
  for (let attempt = 0; attempt < maxClaimAttempts; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const candidates = await client.query<{ id: string; tenant_id: string; partition_key: string | null }>(
        `SELECT id, tenant_id, partition_key FROM jobs
         WHERE (
           (status='pending' AND available_at <= now() AND cancel_requested_at IS NULL
             AND (expires_at IS NULL OR expires_at > now()))
           OR (status='running' AND locked_until IS NOT NULL AND locked_until < now()
             AND cancel_requested_at IS NULL AND (expires_at IS NULL OR expires_at > now()))
         )
         -- F055：分区内串行契约——带 partition_key 的任务，同分区同时仅允许一个 running；
         -- 不同分区并行、无 partition_key 任务全并发，不将所有任务全局串行化。
         AND (
           partition_key IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM jobs j2
             WHERE j2.tenant_id = jobs.tenant_id AND j2.partition_key = jobs.partition_key
               AND j2.status = 'running' AND j2.id <> jobs.id
           )
         )
         -- 低优先级任务随等待时间获得老化提升（每等 10 秒提升 1 优先级，最多 1000），防止持续高优先级流量造成永久饥饿。
         ORDER BY GREATEST(0, priority - LEAST(1000, FLOOR(EXTRACT(EPOCH FROM (now() - available_at)) / 10))) ASC, available_at ASC
         LIMIT 16`,
      );
      let claimed: (JobRow & { cancel_requested_at?: Date | null; lease_token: string; lease_generation: number }) | null = null;
      for (const cand of candidates.rows) {
        if (cand.partition_key !== null) {
          const lockKey = `job-part:${cand.tenant_id}:${cand.partition_key}`;
          const lk = await client.query<{ ok: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok`,
            [lockKey],
          );
          if (!lk.rows[0]?.ok) continue;
        }
        const leaseToken = newId();
        const upd = await client.query<JobRow & { cancel_requested_at?: Date | null; lease_token: string; lease_generation: number }>(
          `UPDATE jobs SET status='running', locked_by=$1,
                  locked_until=now() + make_interval(secs => $2),
                  lease_token=$3::uuid,
                  lease_generation=COALESCE(lease_generation, 0) + 1,
                  attempts=attempts+1, updated_at=now()
           WHERE id = (
             SELECT id FROM jobs
             WHERE id = $4
               AND (
                 (status='pending' AND available_at <= now() AND cancel_requested_at IS NULL
                   AND (expires_at IS NULL OR expires_at > now()))
                 OR (status='running' AND locked_until IS NOT NULL AND locked_until < now()
                   AND cancel_requested_at IS NULL AND (expires_at IS NULL OR expires_at > now()))
               )
               AND (
                 partition_key IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM jobs j2
                   WHERE j2.tenant_id = jobs.tenant_id AND j2.partition_key = jobs.partition_key
                     AND j2.status = 'running' AND j2.id <> jobs.id
                 )
               )
             FOR UPDATE SKIP LOCKED
           )
           RETURNING *`,
          [workerId, cfg.JOB_LEASE_SECONDS, leaseToken, cand.id],
        );
        if (upd.rows[0]) {
          claimed = upd.rows[0];
          break;
        }
      }
      await client.query('COMMIT');
      return claimed;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const pgCode = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
      if ((pgCode === '23505' || pgCode === '40P01' || pgCode === '40001') && attempt + 1 < maxClaimAttempts) {
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
  return null;
}

/**
 * 领取并执行一个 Job（FIX-07/08，F052/F053/F054/F055）。
 * - 领取条件同时覆盖 pending 到期任务与 running 但租约已过期（locked_until < now）的崩溃恢复任务；
 * - 心跳、休眠重入队、成功、重试/死亡、取消写回全部带 `locked_by + lease_token + status='running'` 围栏；
 * - catch 失败写回带 `cancel_requested_at IS NULL` 围栏，禁止把已取消任务复活回 pending；
 * - 重试耗尽写 dead_letters。
 */
export async function processOneJob(workerId: string): Promise<boolean> {
  const cfg = getConfig();
  const pool = getPool();

  const job = await claimNextJob(workerId);
  if (!job) return false;
  const leaseToken = job.lease_token;

  const maxAttempts = job.max_attempts || cfg.JOB_MAX_ATTEMPTS;
  // 崩溃恢复领取后若尝试次数已超上限，直接进入死信，不再执行。
  if (job.attempts > maxAttempts) {
    const code = 'LEASE_EXHAUSTED';
    const detail = '任务租约多次过期，已超过最大尝试次数';
    const dead = await pool.query(
      `UPDATE jobs SET status='dead', locked_by=NULL, locked_until=NULL, lease_token=NULL,
              last_error_code=$3, last_error_detail=$4, terminated_reason='lease_exhausted', updated_at=now()
       WHERE id=$1 AND locked_by=$2 AND status='running' AND lease_token=$5::uuid`,
      [job.id, workerId, code, detail, leaseToken],
    );
    if ((dead.rowCount ?? 0) > 0) {
      await writeDeadLetter(pool, {
        tenantId: job.tenant_id,
        jobId: job.id,
        eventId: null,
        consumerName: job.job_type,
        code,
        detail,
        attempts: job.attempts,
      });
    }
    return true;
  }

  if (job.cancel_requested_at) {
    await pool.query(
      `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, lease_token=NULL,
              terminated_reason='cancelled_before_start', updated_at=now()
       WHERE id=$1 AND locked_by=$2 AND status='running' AND lease_token=$3::uuid`,
      [job.id, workerId, leaseToken],
    );
    return true;
  }

  // 休眠模式：后台认知/主动任务延后，不消耗模型调用；主人实时对话（channel.reply/deliver）不受影响。
  if (!isForegroundJobType(job.job_type) && job.job_type !== 'sleep.probe') {
    // F053：休眠策略读取失败安全降级为"暂停后台任务"（fail-closed），不得在状态未知时继续消耗模型/外部操作。
    // 仅影响后台任务；主人实时对话为 foreground job（isForegroundJobType），不进入此分支，不受影响。
    const sleeping = await isSleepMode(job.tenant_id).catch(() => true);
    if (sleeping) {
      await pool.query(
        `UPDATE jobs SET status='pending', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                available_at=now() + interval '60 seconds',
                attempts=GREATEST(attempts-1, 0), updated_at=now()
         WHERE id=$1 AND locked_by=$2 AND status='running' AND lease_token=$3::uuid AND locked_until > now() AND cancel_requested_at IS NULL`,
        [job.id, workerId, leaseToken],
      ).catch(() => undefined);
      return true;
    }
  }

  let leaseValid = true;
  const abortController = new AbortController();
  activeJobControllers.set(job.id, { controller: abortController, workerId, leaseToken });
  const heartbeat = async (): Promise<boolean> => {
    const res = await pool
      .query(
        `UPDATE jobs SET locked_until=now() + make_interval(secs => $3), updated_at=now()
         WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NULL AND lease_token=$4::uuid AND locked_until > now()`,
        [job.id, workerId, cfg.JOB_LEASE_SECONDS, leaseToken],
      )
      .catch(() => null);
    if (!res || (res.rowCount ?? 0) === 0) {
      leaseValid = false;
      if (!abortController.signal.aborted) abortController.abort('cancelled');
      return false;
    }
    return true;
  };
  const heartbeatTimer = setInterval(() => {
    void heartbeat();
  }, cfg.JOB_HEARTBEAT_SECONDS * 1000);

  try {
    const handler = jobHandlers.get(job.job_type);
    if (!handler) throw new NonRetryableError(`未注册的任务类型: ${job.job_type}`);
    // 旧任务/显式 payload 关联：持久化根优先，缺省使用任务自身 id，重启接续保持一致。
    const payloadCorr = typeof job.payload?.correlationId === 'string' ? job.payload.correlationId : null;
    if (!job.correlation_id) job.correlation_id = payloadCorr ?? job.id;
    await runWithJobContext(
      { jobId: job.id, signal: abortController.signal, isCancelled: () => !leaseValid || abortController.signal.aborted },
      () => handler(job, { heartbeat, isLeaseValid: () => leaseValid, signal: abortController.signal }),
    );
    if (!leaseValid) {
      logger.warn('job 租约已丢失或已取消，跳过成功写回（fencing）', { jobId: job.id, type: job.job_type });
      // 仅在仍持有同一 lease_token 且已请求取消时收敛为 cancelled 并如实标注可能已发生的外部副作用。
      await pool.query(
        `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                external_outcome_state='confirmed_after_cancel', terminated_reason='cancelled_during_execution', updated_at=now()
         WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NOT NULL AND lease_token=$3::uuid`,
        [job.id, workerId, leaseToken],
      ).catch(() => undefined);
      return true;
    }
    // F054：成功写回必须带取消与租约代次原子围栏——执行期间取消或租约过期接管时绝不得覆盖为成功（AT-19）。
    const done = await pool.query(
      `UPDATE jobs SET status='succeeded', locked_by=NULL, locked_until=NULL, lease_token=NULL, updated_at=now()
       WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NULL AND lease_token=$3::uuid AND locked_until > now()`,
      [job.id, workerId, leaseToken],
    );
    if ((done.rowCount ?? 0) === 0) {
      // 被 fencing 拒绝：可能已被取消或由其他 worker 接管。仅当仍为本租约且已取消时收敛为 cancelled，绝不覆盖新租约。
      logger.warn('job 成功写回被 fencing 拒绝（已取消或由其他 worker 接管）', { jobId: job.id });
      await pool.query(
        `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                external_outcome_state='confirmed_after_cancel', terminated_reason='cancelled_before_commit', updated_at=now()
         WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NOT NULL AND lease_token=$3::uuid`,
        [job.id, workerId, leaseToken],
      ).catch(() => undefined);
    }
  } catch (err) {
    if (!leaseValid) {
      logger.warn('job 失败但租约已丢失或已取消，不覆盖当前持有者状态', { jobId: job.id });
      await pool.query(
        `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                external_outcome_state='unknown', terminated_reason='cancelled_on_error', updated_at=now()
         WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NOT NULL AND lease_token=$3::uuid`,
        [job.id, workerId, leaseToken],
      ).catch(() => undefined);
      return true;
    }
    const nonRetryable =
      err instanceof NonRetryableError ||
      (err instanceof AppError && err.retryable === false);
    const attempts = job.attempts; // 领取时已 +1
    const willRetry = !nonRetryable && attempts < maxAttempts;
    const code = errorCode(err);
    const detail = errorDetail(err);

    try {
      let transitioned = 0;
      if (willRetry) {
        // F054：catch 写回同样受 cancel_requested_at IS NULL + lease_token + locked_until 围栏保护，绝不把已取消任务复活回 pending。
        const upd = await pool.query(
          `UPDATE jobs SET status='pending', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                  available_at=now() + make_interval(secs => $2),
                  last_error_code=$3, last_error_detail=$4, updated_at=now()
           WHERE id=$1 AND locked_by=$5 AND status='running' AND cancel_requested_at IS NULL AND lease_token=$6::uuid AND locked_until > now()`,
          [job.id, backoffMs(attempts) / 1000, code, detail, workerId, leaseToken],
        );
        transitioned = upd.rowCount ?? 0;
      } else {
        // 原子事务：死信状态写回与 dead_letters 落库同事务提交，消除状态已 dead 但死信表尚未可见的竞态窗口。
        transitioned = await withTransaction(async (client) => {
          const dead = await client.query(
            `UPDATE jobs SET status='dead', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                    last_error_code=$2, last_error_detail=$3, terminated_reason='max_attempts_or_non_retryable', updated_at=now()
             WHERE id=$1 AND locked_by=$4 AND status='running' AND cancel_requested_at IS NULL AND lease_token=$5::uuid AND locked_until > now()`,
            [job.id, code, detail, workerId, leaseToken],
          );
          const count = dead.rowCount ?? 0;
          if (count > 0) {
            await writeDeadLetter(client, {
              tenantId: job.tenant_id,
              jobId: job.id,
              eventId: null,
              consumerName: job.job_type,
              code,
              detail,
              attempts,
            });
          }
          return count;
        });
      }
      if (transitioned === 0) {
        await pool.query(
          `UPDATE jobs SET status='cancelled', locked_by=NULL, locked_until=NULL, lease_token=NULL,
                  external_outcome_state='unknown', terminated_reason='cancelled_on_error', updated_at=now()
           WHERE id=$1 AND locked_by=$2 AND status='running' AND cancel_requested_at IS NOT NULL AND lease_token=$3::uuid`,
          [job.id, workerId, leaseToken],
        ).catch(() => undefined);
      }
    } catch (updateErr) {
      logger.error('job 失败状态写回异常', { jobId: job.id, error: errorDetail(updateErr) });
    }
    logger.warn('job 执行失败', { jobId: job.id, type: job.job_type, attempts, willRetry, code });
  } finally {
    clearInterval(heartbeatTimer);
    activeJobControllers.delete(job.id);
  }
  return true;
}

/**
 * Scheduler（FIX-07）：同一连接上获取/释放 session 级 advisory lock；
 * 每次 tick 为租户创建幂等 tick、每日导出清理任务，并过期超时待办、对账卡死的 executing 动作。
 */
async function schedulerTick(): Promise<void> {
  const cfg = getConfig();
  const pool = getPool();
  const client = await pool.connect();
  let acquired = false;
  try {
    const lock = await client.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext('companion-scheduler')) AS acquired`,
    );
    acquired = lock.rows[0]?.acquired === true;
    if (!acquired) return;

    // M6-1：统一使用可注入时钟（FAKE_NOW/测试）；到期扫描并入队（只入队），不再双路径入队 scheduler.tick。
    const now = clockNow();
    const nowMs = now.getTime();
    const day = now.toISOString().slice(0, 10);
    const tenants = await client.query<{ id: string }>(`SELECT id FROM tenants`);
    for (const t of tenants.rows) {
      try {
        await scanSchedulesForTenant(client, t.id, now);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn('租户到期扫描失败', { tenantId: t.id, error: errorDetail(err) });
        await recordSchedulerError(t.id, msg, now).catch(() => undefined);
      }
      if (process.env.PILGRIM_QZONE_INSTANCE_ID) {
        try {
          const { queueSpaceWatches } = await import('../connections/qzone-watch.js');
          await queueSpaceWatches(client, t.id, now);
        } catch { logger.warn('空间阅读任务暂时无法入队', { tenantId: t.id }); }
      }
      // FIX-22：每日一次过期导出清理。
      await enqueueJob(client, {
        tenantId: t.id,
        jobType: 'privacy.export_cleanup',
        idempotencyKey: `export-cleanup:${t.id}:${day}`,
        payload: { tenantId: t.id },
      });
      // FIX-02：executing 超时对账，避免动作永久卡死。
      await reconcileStaleExecutingActions(t.id, cfg.ACTION_EXECUTING_TIMEOUT_SECONDS).catch((err) =>
        logger.warn('executing 动作对账失败', { tenantId: t.id, error: errorDetail(err) }),
      );
      // M15：媒体会话空闲断线/暂停超时/断线宽限/最大时长到期扫描。
      await sweepMediaSessions(now, t.id).catch((err) =>
        logger.warn('媒体会话扫描失败', { tenantId: t.id, error: errorDetail(err) }),
      );
      // M15.3 S2：到期暂停的兴趣活动续接（目标取消不补跑、过期媒体只提示重选）。
      await resumeDueGrowthActivities(t.id, now).catch((err) =>
        logger.warn('成长活动恢复扫描失败', { tenantId: t.id, error: errorDetail(err) }),
      );
    }
    await client.query(
      `UPDATE jobs SET status='expired', updated_at=now()
       WHERE status='pending' AND expires_at IS NOT NULL AND expires_at <= $1`,
      [now],
    );
    await sweepStaleRunningJobs(client, now);
  } finally {
    if (acquired) {
      // 必须在同一个连接上释放，否则锁会泄漏在连接池里。
      await client
        .query(`SELECT pg_advisory_unlock(hashtext('companion-scheduler'))`)
        .catch(() => undefined);
    }
    client.release();
  }
}

/** 注册 M1 内置事件处理：inbox 幂等 + 分发给事件消费者。 */
function registerCoreHandlers(): void {
  registerJobHandler('scheduler.tick', async (job) => {
    // M6-1：旧版 tick Job 兼容入口；新调度不再入队 scheduler.tick，避免双路径重复。
    await withTransaction(async (client) => {
      await scanSchedulesForTenant(client, job.tenant_id, clockNow());
    });
  });

  registerJobHandler('event.process', async (job) => {
    const eventId = String(job.payload.eventId ?? '');
    const consumerName = String(job.payload.consumerName ?? 'default');
    if (!eventId) throw new NonRetryableError('event.process 缺少 eventId');

    await withTransaction(async (client) => {
      // 先确认事件存在，再写 inbox：不存在的事件不应被标记为已消费。
      const ev = await client.query<EventRow>(
        `SELECT event_id, event_type, tenant_id, agent_id, user_id,
                aggregate_type, aggregate_id, aggregate_version, payload, correlation_id
         FROM events WHERE event_id=$1 AND tenant_id=$2`,
        [eventId, job.tenant_id],
      );
      const event = ev.rows[0];
      if (!event) throw new NonRetryableError(`事件不存在: ${eventId}`);

      let inboxInserted = true;
      for (const consumer of eventConsumers) {
        if (!consumer.match(event.event_type)) continue;
        const inbox = await client.query(
          `INSERT INTO inbox(consumer_name, event_id, tenant_id)
           VALUES ($1,$2,$3) ON CONFLICT (consumer_name, event_id) DO NOTHING`,
          [`${consumerName}:${consumer.name}`, eventId, job.tenant_id],
        );
        if ((inbox.rowCount ?? 0) === 0) continue; // 该消费者已处理过（GS-003）
        inboxInserted = true;
        await consumer.fn(client, event);
      }
      if (!inboxInserted) return;
    });
  });
}

export interface WorkerStopResult {
  drained: boolean;
  remainingTasks: number;
  abortedJobs: number;
}

export interface WorkerHandle {
  stop: (opts?: { graceTimeoutMs?: number }) => Promise<WorkerStopResult>;
}

export async function startWorker(): Promise<WorkerHandle> {
  const cfg = getConfig();
  const workerId = `worker-${os.hostname()}-${process.pid}-${newId().slice(0, 8)}`;
  registerCoreHandlers();

  let stopped = false;
  let loopRunning = false;
  let schedulerRunning = false;
  let loopTimer: NodeJS.Timeout | null = null;
  const inFlightTasks = new Set<Promise<void>>();

  const trackTask = (fn: () => Promise<void>): Promise<void> => {
    const p = fn().finally(() => {
      inFlightTasks.delete(p);
    });
    inFlightTasks.add(p);
    return p;
  };

  const loop = async () => {
    if (stopped || loopRunning) return;
    loopRunning = true;
    let processed = 0;
    try {
      await dispatchOutbox(workerId);
      // 每轮最多处理 10 个 job，避免长时间独占；若满载说明仍有积压，短间隔续跑以快速追平。
      for (let i = 0; i < 10; i++) {
        if (stopped) break;
        const got = await processOneJob(workerId);
        if (!got) break;
        processed += 1;
      }
    } catch (err) {
      logger.error('worker 循环异常', { error: errorDetail(err) });
    } finally {
      loopRunning = false;
      if (!stopped) loopTimer = setTimeout(runLoop, processed >= 10 ? 50 : 1000);
    }
  };

  const runLoop = () => {
    if (stopped || loopRunning) return;
    void trackTask(loop);
  };

  // R1-F01：防止 schedulerTick 并发重入，并将在途任务统一纳入 inFlightTasks 追踪。
  const runScheduler = () => {
    if (stopped || schedulerRunning) return;
    schedulerRunning = true;
    void trackTask(async () => {
      try {
        await schedulerTick();
      } catch (err) {
        logger.warn('scheduler 异常', { error: errorDetail(err) });
      } finally {
        schedulerRunning = false;
      }
    });
  };

  const schedulerTimer = setInterval(runScheduler, cfg.SCHEDULER_TICK_SECONDS * 1000);

  runLoop();
  runScheduler();
  logger.info('worker 已启动', { workerId });

  return {
    // R1-F02：优雅停机等待全部在途任务完成；若超时则触发 activeJobControllers.abort 并缩短租约以便重启快速接管。
    stop: async (opts?: { graceTimeoutMs?: number }): Promise<WorkerStopResult> => {
      stopped = true;
      if (loopTimer) clearTimeout(loopTimer);
      clearInterval(schedulerTimer);
      const graceMs = Math.max(50, opts?.graceTimeoutMs ?? 15_000);
      let timedOut = false;
      if (inFlightTasks.size > 0) {
        let timer: NodeJS.Timeout | null = null;
        await Promise.race([
          Promise.allSettled([...inFlightTasks]),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, graceMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      let abortedJobs = 0;
      if (timedOut && activeJobControllers.size > 0) {
        const pool = getPool();
        for (const [jobId, entry] of [...activeJobControllers.entries()]) {
          if (entry.workerId !== workerId) continue;
          abortedJobs += 1;
          if (!entry.controller.signal.aborted) {
            entry.controller.abort('worker_shutdown_timeout');
          }
          // 将尚未完成的租约到期时间收紧至当前时刻，使新容器启动时 sweepStaleRunningJobs 能立即安全接管，同时保留 lease_token 围栏防旧进程晚写。
          await pool
            .query(
              `UPDATE jobs SET locked_until=now(), updated_at=now()
               WHERE id=$1 AND locked_by=$2 AND status='running' AND lease_token=$3::uuid`,
              [jobId, entry.workerId, entry.leaseToken],
            )
            .catch(() => undefined);
        }
      }
      return {
        drained: !timedOut && inFlightTasks.size === 0,
        remainingTasks: inFlightTasks.size,
        abortedJobs,
      };
    },
  };
}
