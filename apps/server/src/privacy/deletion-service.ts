import { unlink } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { enqueueJob } from '../jobs/queue.js';
import { getConfig } from '../config.js';
import {
  tombstoneMemoryInTx,
  tombstoneAllMemoriesForUserInTx,
} from '../domain/memory-service.js';

const CATEGORIES = ['memory', 'conversation', 'observation', 'goal'] as const;
type Category = (typeof CATEGORIES)[number];

export interface DeletionScopeInput {
  types: string[];
  ids?: string[];
  all?: boolean;
}

interface NormalizedScope {
  types: Category[];
  ids: string[];
  bulk: boolean;
}

export function normalizeDeletionScope(scope: DeletionScopeInput): NormalizedScope {
  const rawTypes = Array.isArray(scope.types) ? scope.types : [];
  const hasAll = rawTypes.includes('all');
  const types = (hasAll ? [...CATEGORIES] : rawTypes.filter((t): t is Category => (CATEGORIES as readonly string[]).includes(t)));
  const ids = scope.ids ?? [];
  if (types.length === 0) {
    // A6：{all:true, types:[]} 不再静默成功；空范围明确拒绝。
    throw AppError.validation('删除范围不能为空：请指定至少一个删除类别');
  }
  const bulk = scope.all === true || hasAll || ids.length === 0;
  if (scope.all !== true && !hasAll && ids.length === 0) {
    throw AppError.validation('请指定要删除的对象 ids，或显式传 all=true（或 types 含 all）按类型全量删除');
  }
  return { types, ids, bulk };
}

export async function requestDeletion(
  tenantId: string,
  userId: string,
  scope: DeletionScopeInput,
  correlationId?: string,
) {
  const normalized = normalizeDeletionScope(scope);
  return withTransaction(async (client) => {
    const id = newId();
    const { rows } = await client.query(
      `INSERT INTO deletion_jobs(id, tenant_id, user_id, scope, status)
       VALUES ($1,$2,$3,$4,'pending')
       RETURNING id, status, scope, requested_at`,
      [id, tenantId, userId, JSON.stringify({ types: normalized.types, ids: normalized.ids, all: normalized.bulk })],
    );
    await enqueueJob(client, {
      tenantId,
      jobType: 'deletion.propagate',
      idempotencyKey: `deletion:${id}`,
      payload: { deletionJobId: id },
    });
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'privacy.deletion_requested',
      aggregateType: 'deletion_job',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `deletion-requested:${id}`,
      payload: { types: normalized.types, bulk: normalized.bulk, idCount: normalized.ids.length },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'privacy.deletion_requested',
      targetType: 'deletion_job',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { types: normalized.types, bulk: normalized.bulk, idCount: normalized.ids.length },
    });
    return {
      id: rows[0]!.id,
      status: rows[0]!.status,
      scope: normalized,
      requestedAt: (rows[0]!.requested_at as Date).toISOString(),
    };
  });
}

export async function listDeletions(tenantId: string, userId: string) {
  const { rows } = await query(
    `SELECT id, scope, status, attempts, receipt, requested_at, completed_at, updated_at
     FROM deletion_jobs WHERE tenant_id=$1 AND user_id=$2
     ORDER BY requested_at DESC LIMIT 100`,
    [tenantId, userId],
  );
  return camelRows(rows);
}

export async function getDeletion(tenantId: string, userId: string, deletionId: string) {
  const { rows } = await query(
    `SELECT id, scope, status, attempts, receipt, requested_at, completed_at, updated_at
     FROM deletion_jobs WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [deletionId, tenantId, userId],
  );
  if (!rows[0]) throw AppError.notFound('删除任务不存在');
  return camelRow(rows[0]);
}

interface Counts {
  memories: number;
  observations: number;
  messages: number;
  conversations: number;
  goals: number;
  contextPackages: number;
  exports: number;
}

/**
 * 删除传播（FIX-05/06）：
 * - 从 deletion_jobs.scope 读取真实范围（targeted ids 或显式全量），不忽略 scope；
 * - 记忆：tombstone（带 user_id 过滤、写 deleted_at、按 memory_id 清理本人 embedding）；
 * - 会话：软删会话 + 其中全部 messages + 关联 observations；
 * - 目标/观察：按范围软删并清空内容；派生上下文包脱敏、受影响的导出作废并删除文件；
 * - 统计真实命中数，完成前校验无遗漏（remaining=0），否则抛错回滚重试；
 * - 已 completed 的任务幂等返回原回执。
 */
export async function propagateDeletion(deletionJobId: string): Promise<Record<string, unknown>> {
  let filesToUnlink: string[] = [];
  let receipt: Record<string, unknown> = {};
  try {
    receipt = await withTransaction(async (client) => {
      const jobRes = await client.query<{
        id: string;
        tenant_id: string;
        user_id: string | null;
        scope: { types?: string[]; ids?: string[]; all?: boolean };
        status: string;
        receipt: Record<string, unknown>;
      }>(`SELECT * FROM deletion_jobs WHERE id=$1 FOR UPDATE`, [deletionJobId]);
      const job = jobRes.rows[0];
      if (!job) throw new Error('删除任务不存在');
      if (job.status === 'completed') return job.receipt ?? { id: job.id, status: 'completed' };
      if (!job.user_id) throw new Error('删除任务缺少 user_id');

      await client.query(
        `UPDATE deletion_jobs SET status='running', attempts=attempts+1, updated_at=now() WHERE id=$1`,
        [deletionJobId],
      );

      const tenantId = job.tenant_id;
      const userId = job.user_id;
      const rawTypes = Array.isArray(job.scope?.types) ? job.scope.types : [];
      const hasAll = rawTypes.includes('all');
      const types = (hasAll ? [...CATEGORIES] : rawTypes.filter((t): t is Category => (CATEGORIES as readonly string[]).includes(t))) as Category[];
      const ids = Array.isArray(job.scope?.ids) ? job.scope.ids : [];
      const bulk = job.scope?.all === true || hasAll || ids.length === 0;
      if (types.length === 0) throw new Error('删除范围不能为空');

      const counts: Counts = {
        memories: 0,
        observations: 0,
        messages: 0,
        conversations: 0,
        goals: 0,
        contextPackages: 0,
        exports: 0,
      };
      const exportFiles: string[] = [];
      const nowIso = new Date().toISOString();
      const deletedObservationIds = new Set<string>();

      // ---- 1) 记忆 ----
      if (types.includes('memory')) {
        if (bulk) {
          counts.memories = await tombstoneAllMemoriesForUserInTx(client, tenantId, userId);
        } else {
          for (const id of ids) {
            if (await tombstoneMemoryInTx(client, tenantId, userId, id)) counts.memories++;
          }
        }
      }

      // ---- 2) 会话（消息 + 关联观察 + 上下文包）----
      if (types.includes('conversation')) {
        let convIds: string[];
        if (bulk) {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM conversations
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
            [tenantId, userId],
          );
          convIds = owned.rows.map((r) => r.id);
        } else {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM conversations
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL FOR UPDATE`,
            [tenantId, userId, ids],
          );
          convIds = owned.rows.map((r) => r.id);
        }
        if (convIds.length > 0) {
          const msgs = await client.query(
            `UPDATE messages SET content='', meta='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
            [tenantId, convIds],
          );
          counts.messages += msgs.rowCount ?? 0;

          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND session_id = ANY($3::uuid[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId, convIds],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);

          const convs = await client.query(
            `UPDATE conversations SET title='[已删除]', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
            [tenantId, userId, convIds],
          );
          counts.conversations += convs.rowCount ?? 0;
        }
      }

      // ---- 3) 观察（独立请求时）----
      if (types.includes('observation')) {
        if (bulk) {
          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);
        } else {
          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId, ids],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);
        }
      }

      // ---- 4) 目标 ----
      if (types.includes('goal')) {
        if (bulk) {
          const goals = await client.query(
            `UPDATE goals SET title='[已删除]', description='', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
            [tenantId, userId],
          );
          counts.goals += goals.rowCount ?? 0;
        } else {
          const goals = await client.query(
            `UPDATE goals SET title='[已删除]', description='', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
            [tenantId, userId, ids],
          );
          counts.goals += goals.rowCount ?? 0;
        }
      }

      // ---- 4.5) 删除观察时保守撤回仅以这些观察为来源的记忆（A6 补充）----
      if (deletedObservationIds.size > 0) {
        const obsIds = [...deletedObservationIds];
        const candidates = await client.query<{ id: string; version: number; source_refs: unknown }>(
          `SELECT id, version, source_refs FROM memory_records
           WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
             AND status NOT IN ('tombstoned','retracted')
             AND source_refs ?| $3::text[]`,
          [tenantId, userId, obsIds],
        );
        for (const m of candidates.rows) {
          const refs = Array.isArray(m.source_refs)
            ? m.source_refs.filter((x): x is string => typeof x === 'string')
            : [];
          if (refs.length === 0 || refs.some((r) => !deletedObservationIds.has(r))) continue;
          await client.query(
            `UPDATE memory_records SET status='retracted', version=version+1, updated_at=now()
             WHERE id=$1 AND tenant_id=$2 AND version=$3`,
            [m.id, tenantId, m.version],
          );
          await appendEvent(client, {
            tenantId,
            userId,
            eventType: 'memory.retracted',
            aggregateType: 'memory',
            aggregateId: m.id,
            aggregateVersion: m.version + 1,
            payload: { reason: 'source_observation_deleted' },
          });
        }
      }

      // ---- 5) 派生数据：上下文包与导出 ----
      const touchesDerived =
        types.includes('conversation') || types.includes('memory') || types.includes('observation');
      if (touchesDerived) {
        // A6：定向/按类删除同样会让上下文包保留被删记录的引用，统一脱敏该用户全部未脱敏的上下文包。
        const packs = await client.query(
          `UPDATE context_packages
           SET package = jsonb_build_object('redacted', true, 'reason', 'user_data_deleted')
           WHERE tenant_id=$1 AND user_id=$2 AND COALESCE((package->>'redacted')::boolean,false)=false`,
          [tenantId, userId],
        );
        counts.contextPackages += packs.rowCount ?? 0;
        const exportCats = new Set<string>();
        if (types.includes('memory') || bulk) exportCats.add('memories');
        if (types.includes('conversation') || bulk) exportCats.add('conversations');
        if (types.includes('observation') || bulk) exportCats.add('observations');
        if (bulk && hasAll) {
          for (const c of ['profile', 'identity', 'memories', 'conversations', 'consents', 'goals', 'observations']) {
            exportCats.add(c);
          }
        }
        const ex = await client.query<{ id: string; file_ref: string | null }>(
          `UPDATE privacy_exports
           SET status='expired', completed_at=COALESCE(completed_at, now())
           WHERE tenant_id=$1 AND user_id=$2
             AND status IN ('pending','running','succeeded')
             AND types && $3::text[]
           RETURNING id, file_ref`,
          [tenantId, userId, [...exportCats]],
        );
        counts.exports = ex.rowCount ?? 0;
        for (const r of ex.rows) if (r.file_ref) exportFiles.push(r.file_ref);
      }

      // ---- 6) 完成前校验：范围内无遗漏（FIX-06）----
      const remaining = await verifyNoRemaining(client, tenantId, userId, types, ids, bulk);
      if (remaining > 0) {
        throw new Error(`删除未完全生效，仍有 ${remaining} 条记录残留，任务回滚待重试`);
      }

      const receipt = {
        deletionJobId,
        scope: { types, ids, bulk },
        counts,
        remaining: 0,
        completedAt: nowIso,
        notes: [
          '目标记录已墓碑化/软删除并清空正文；数据库备份介质中的历史副本依备份保留周期自然过期',
          'memory_embeddings 中属于被删除记忆的向量已同步清除',
          '受影响的导出文件已作废并删除',
        ],
      };
      const updated = await client.query(
        `UPDATE deletion_jobs
         SET status='completed', receipt=$2, completed_at=now(), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [deletionJobId, JSON.stringify(receipt)],
      );
      await appendEvent(client, {
        tenantId,
        userId,
        eventType: 'privacy.deletion_completed',
        aggregateType: 'deletion_job',
        aggregateId: deletionJobId,
        aggregateVersion: 2,
        idempotencyKey: `deletion-completed:${deletionJobId}`,
        payload: { counts, bulk },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'worker',
        action: 'privacy.deletion_completed',
        targetType: 'deletion_job',
        targetId: deletionJobId,
        outcome: 'success',
        metadata: { counts, bulk },
      });

      // A6：导出文件物理删除移到事务提交后（见函数末尾），避免“DB 回滚但文件已删”。
      filesToUnlink = [...exportFiles];
      return camelRow(updated.rows[0] as Record<string, unknown>).receipt as Record<string, unknown>;
    });
  } catch (err) {
    await query(
      `UPDATE deletion_jobs SET status='failed', updated_at=now()
       WHERE id=$1 AND status <> 'completed'`,
      [deletionJobId],
    ).catch(() => undefined);
    throw err;
  }

  // 事务已提交：best-effort 删除导出文件；失败仅记录日志（不影响已提交的删除回执）。
  const dir = path.join(getConfig().DATA_DIR, 'exports');
  for (const ref of filesToUnlink) {
    const safe = path.basename(ref);
    await unlink(path.join(dir, safe)).catch((err) => {
      console.warn('[deletion] 删除导出文件失败', safe, (err as Error).message);
    });
  }
  return receipt;
}

async function verifyNoRemaining(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  types: Category[],
  ids: string[],
  bulk: boolean,
): Promise<number> {
  let remaining = 0;
  const count = async (sql: string, params: unknown[]) => {
    const r = await client.query<{ n: number }>(sql, params);
    remaining += Number(r.rows[0]?.n ?? 0);
  };
  if (types.includes('memory')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND status <> 'tombstoned' AND deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND status <> 'tombstoned'`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_embeddings e
         JOIN memory_records m ON m.id = e.memory_id
         WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.id = ANY($3::uuid[])`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('conversation')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM conversations
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.user_id=$2 AND m.deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM conversations
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.user_id=$2 AND m.conversation_id = ANY($3::uuid[]) AND m.deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('observation')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM observations
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM observations
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('goal')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
    }
  }
  return remaining;
}