/**
 * M15.5 收尾：本地模型独立资源治理。
 * 本地模型免云端货币预算 ≠ 无限计算资源：按连接限制并发、单次时长、每日调用次数。
 * 槽位保存在 PostgreSQL，跨 API/Worker 进程生效；完成/失败后释放，过期槽位自动回收。
 */
import { withTransaction, query } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import type { ConnectionRecord } from '../connections/connection-service.js';

export interface LocalModelLimits {
  maxConcurrent: number;
  maxDurationMs: number;
  maxDailyCalls: number | null;
}

export interface AcquiredLocalSlot {
  id: string;
  attemptId: string;
  maxDurationMs: number;
}

export function isLocalOnlyConnection(conn: Pick<ConnectionRecord, 'data_policy'>): boolean {
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  return dp.processingLocation === 'local_only';
}

export function resolveLocalModelLimits(conn: Pick<ConnectionRecord, 'config'>): LocalModelLimits {
  const cfg = (conn.config ?? {}) as Record<string, unknown>;
  const raw = cfg.localLimits && typeof cfg.localLimits === 'object' ? (cfg.localLimits as Record<string, unknown>) : {};
  const bounded = (v: unknown, def: number, min: number, max: number): number => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
  };
  const dailyRaw = raw.maxDailyCalls;
  const dailyNum = typeof dailyRaw === 'number' ? dailyRaw : Number(dailyRaw);
  return {
    maxConcurrent: bounded(raw.maxConcurrent, 2, 1, 32),
    maxDurationMs: bounded(raw.maxDurationMs, 60_000, 1_000, 600_000),
    maxDailyCalls: Number.isFinite(dailyNum) && dailyNum > 0 ? Math.min(100_000, Math.floor(dailyNum)) : null,
  };
}

export async function acquireLocalModelSlot(input: {
  tenantId: string;
  connectionId: string;
  attemptId: string;
  limits: LocalModelLimits;
}): Promise<AcquiredLocalSlot> {
  const { tenantId, connectionId, attemptId, limits } = input;
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `local-model-slot:${tenantId}:${connectionId}`,
    ]);
    if (limits.maxDailyCalls != null) {
      const used = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_records
          WHERE tenant_id=$1 AND connection_id=$2
            AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [tenantId, connectionId],
      );
      if ((used.rows[0]?.n ?? 0) >= limits.maxDailyCalls) {
        throw new AppError('RESOURCE_BUDGET_EXCEEDED', '本地模型今日调用次数已达上限，请稍后再试或调整本地资源限制', {
          retryable: true,
          details: { reason: 'LOCAL_MODEL_DAILY_LIMIT', limit: limits.maxDailyCalls },
        });
      }
    }
    // 只清理已过期槽位；不得删除同连接仍在进行中的有效槽位，否则并发上限失效。
    await client.query(
      `DELETE FROM local_model_inflight WHERE tenant_id=$1 AND expires_at < now()`,
      [tenantId],
    );
    const active = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM local_model_inflight
        WHERE tenant_id=$1 AND connection_id=$2 AND expires_at > now()`,
      [tenantId, connectionId],
    );
    if ((active.rows[0]?.n ?? 0) >= limits.maxConcurrent) {
      throw new AppError('RESOURCE_BUDGET_EXCEEDED', '本地模型并发已达上限，请等待当前任务完成', {
        retryable: true,
        details: { reason: 'LOCAL_MODEL_CONCURRENCY', limit: limits.maxConcurrent },
      });
    }
    const id = newId();
    await client.query(
      `INSERT INTO local_model_inflight(id, tenant_id, connection_id, attempt_id, expires_at)
       VALUES ($1,$2,$3,$4, now() + ($5::double precision * interval '1 millisecond'))`,
      [id, tenantId, connectionId, attemptId, limits.maxDurationMs + 5_000],
    );
    return { id, attemptId, maxDurationMs: limits.maxDurationMs };
  });
}

export async function releaseLocalModelSlot(input: { tenantId: string; attemptId: string }): Promise<void> {
  await query(`DELETE FROM local_model_inflight WHERE tenant_id=$1 AND attempt_id=$2`, [
    input.tenantId,
    input.attemptId,
  ]).catch(() => undefined);
}

export async function countLocalModelInflight(tenantId: string, connectionId: string): Promise<number> {
  const res = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM local_model_inflight WHERE tenant_id=$1 AND connection_id=$2 AND expires_at > now()`,
    [tenantId, connectionId],
  );
  return res.rows[0]?.n ?? 0;
}
