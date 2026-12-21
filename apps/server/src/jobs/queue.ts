import type pg from 'pg';
import { newId } from '../lib/ids.js';

export type DbExecutor = pg.Pool | pg.PoolClient;

export interface EnqueueJobInput {
  tenantId: string;
  jobType: string;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  aggregateId?: string | null;
  partitionKey?: string | null;
  priority?: number;
  maxAttempts?: number;
  availableAt?: Date;
  expiresAt?: Date | null;
  /** B1：关联根（用户操作或事件 correlation）；缺省取 payload.correlationId，再缺省使用任务自身 id 作为独立根。 */
  correlationId?: string | null;
  rootId?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && UUID_RE.test(value) ? value : null;
}

/**
 * 幂等入队。同一 (tenant_id, idempotency_key) 已存在时不重复创建。
 * 可在业务事务内传入 client，实现“状态 + Job”原子提交。
 */
export async function enqueueJob(db: DbExecutor, input: EnqueueJobInput): Promise<boolean> {
  const id = newId();
  const payload = input.payload ?? {};
  const correlationId = uuidOrNull(input.correlationId) ?? uuidOrNull(payload.correlationId) ?? id;
  const rootId = uuidOrNull(input.rootId) ?? uuidOrNull(payload.rootId) ?? correlationId;
  const result = await db.query(
    `INSERT INTO jobs(
       id, tenant_id, job_type, aggregate_id, partition_key, idempotency_key,
       payload, priority, max_attempts, available_at, expires_at, correlation_id, root_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
    [
      id,
      input.tenantId,
      input.jobType,
      input.aggregateId ?? null,
      input.partitionKey ?? null,
      input.idempotencyKey,
      JSON.stringify(payload),
      input.priority ?? 100,
      input.maxAttempts ?? 8,
      input.availableAt ?? new Date(),
      input.expiresAt ?? null,
      correlationId,
      rootId,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

/** 指数退避 + 全抖动：min(60s, 1s*2^(attempt-1)) * (0.5~1.5)。 */
export function backoffMs(attempt: number): number {
  const exp = Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp * (0.5 + Math.random()));
}
