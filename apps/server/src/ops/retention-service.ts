/**
 * Phase 6：Retention Worker（到期清理）与保留期规则。
 * - 规则可按环境变量覆盖天数（默认值见 DEFAULT_RETENTION_RULES）；
 * - 所有表名/时间列来自静态白名单，禁止外部输入拼接 SQL；
 * - 每次执行写 retention_runs 回执 + 审计（dry-run 只统计不删除）；
 * - 注意：审计/对话/知识/来源的保留期删除是不可逆数据操作，生产使用前必须先在隔离库演练。
 */
import { stat } from 'node:fs/promises';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { purgeMediaObject, resolveStoragePath } from '../media/media-service.js';

export type RetentionRuleId =
  | 'usage_records'
  | 'audit_records'
  | 'privacy_exports'
  | 'dead_letters'
  | 'jobs_finished'
  | 'outbox_delivered'
  | 'context_packages'
  | 'messages'
  | 'observations'
  | 'external_sources_expired'
  | 'knowledge_archived'
  | 'media_unmanaged';

export interface RetentionRule {
  id: RetentionRuleId;
  label: string;
  defaultDays: number;
  /** 该列用于比较截止时间（来自静态 SQL，不暴露给 API）。 */
  timeColumn: string;
}

export const DEFAULT_RETENTION_RULES: RetentionRule[] = [
  { id: 'usage_records', label: '用量记录', defaultDays: 180, timeColumn: 'created_at' },
  { id: 'audit_records', label: '审计记录', defaultDays: 365, timeColumn: 'created_at' },
  { id: 'privacy_exports', label: '导出文件记录', defaultDays: 7, timeColumn: 'created_at' },
  { id: 'dead_letters', label: '已处理死信', defaultDays: 30, timeColumn: 'created_at' },
  { id: 'jobs_finished', label: '已结束任务', defaultDays: 30, timeColumn: 'created_at' },
  { id: 'outbox_delivered', label: '已投递事件', defaultDays: 30, timeColumn: 'created_at' },
  { id: 'context_packages', label: '上下文包（派生）', defaultDays: 14, timeColumn: 'created_at' },
  { id: 'messages', label: '历史消息', defaultDays: 3650, timeColumn: 'created_at' }, // lead 决策：长期对话是核心资产，默认 10 年而非 365 天
  { id: 'observations', label: '感知观察（非用户管理）', defaultDays: 180, timeColumn: 'created_at' },
  { id: 'external_sources_expired', label: '临时/会话来源', defaultDays: 90, timeColumn: 'fetched_at' },
  { id: 'knowledge_archived', label: '已归档知识', defaultDays: 180, timeColumn: 'updated_at' },
  { id: 'media_unmanaged', label: '临时/会话媒体', defaultDays: 30, timeColumn: 'created_at' },
];

type SqlSpec = {
  table: string;
  timeColumn: string;
  predicate: string;
  idColumn: string;
};

/** 静态白名单 SQL；每个 predicate 只允许固定文本。 */
const SQL_SPECS: Record<RetentionRuleId, SqlSpec> = {
  usage_records: { table: 'usage_records', timeColumn: 'created_at', predicate: '', idColumn: 'id' },
  audit_records: { table: 'audit_records', timeColumn: 'created_at', predicate: '', idColumn: 'id' },
  privacy_exports: {
    table: 'privacy_exports',
    timeColumn: 'created_at',
    predicate: `AND status IN ('succeeded','failed','expired')`,
    idColumn: 'id',
  },
  dead_letters: {
    table: 'dead_letters',
    timeColumn: 'created_at',
    predicate: 'AND requeued_at IS NOT NULL',
    idColumn: 'id',
  },
  jobs_finished: {
    table: 'jobs',
    timeColumn: 'created_at',
    predicate: `AND status IN ('succeeded','dead','failed','cancelled')`,
    idColumn: 'id',
  },
  outbox_delivered: {
    table: 'outbox',
    timeColumn: 'created_at',
    predicate: `AND status IN ('published','dead')`,
    idColumn: 'id',
  },
  context_packages: {
    table: 'context_packages',
    timeColumn: 'created_at',
    predicate: '',
    idColumn: 'id',
  },
  messages: {
    table: 'messages',
    timeColumn: 'created_at',
    predicate: `AND (meta->>'proactive') IS DISTINCT FROM 'true'`,
    idColumn: 'id',
  },
  observations: {
    table: 'observations',
    timeColumn: 'created_at',
    predicate: `AND retention_class <> 'user_managed'`,
    idColumn: 'id',
  },
  external_sources_expired: {
    table: 'external_sources',
    timeColumn: 'fetched_at',
    predicate: `AND retention_class IN ('ephemeral','session') AND deleted_at IS NULL AND source_status <> 'deleted'`,
    idColumn: 'id',
  },
  knowledge_archived: {
    table: 'knowledge_items',
    timeColumn: 'updated_at',
    predicate: `AND epistemic_status = 'archived' AND deleted_at IS NULL`,
    idColumn: 'id',
  },
  media_unmanaged: {
    table: 'media_objects',
    timeColumn: 'created_at',
    predicate: `AND retention_class IN ('ephemeral','session') AND deleted_at IS NULL`,
    idColumn: 'id',
  },
};

function envDays(env: NodeJS.ProcessEnv, id: RetentionRuleId, fallback: number): number {
  const key = `RETENTION_DAYS_${id.toUpperCase()}`;
  const raw = env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 3650 ? Math.floor(n) : fallback;
}

/** 计算生效规则（环境变量覆盖，非法值回落默认）。 */
export function resolveRetentionRules(env: NodeJS.ProcessEnv = process.env): (RetentionRule & { days: number })[] {
  return DEFAULT_RETENTION_RULES.map((r) => ({
    ...r,
    days: envDays(env, r.id, r.defaultDays),
  }));
}

export function computeCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

export interface RetentionDbResult {
  ruleId: RetentionRuleId;
  days: number;
  cutoff: string;
  matched: number;
  deleted: number;
  dryRun: boolean;
}

export interface RetentionMediaCleanup {
  attempted: number;
  purged: number;
  failed: number;
  errors: { mediaId: string; error: string }[];
}

export interface RetentionReport {
  tenantId: string;
  dryRun: boolean;
  ranAt: string;
  results: RetentionDbResult[];
  totalDeleted: number;
  runId: string | null;
  mediaCleanup?: RetentionMediaCleanup;
}

/**
 * 执行（或演练）到期清理。
 * dry-run 只统计不删除；apply 删除并写 retention_runs 回执/审计；异常整体回滚。
 */
export async function runRetention(
  tenantId: string,
  opts: { dryRun?: boolean; now?: Date; rules?: { id: string; days?: number }[]; actorId?: string; correlationId?: string | null } = {},
): Promise<RetentionReport> {
  const dryRun = opts.dryRun !== false;
  const now = opts.now ?? new Date();
  const effective = resolveRetentionRules();
  const selectedAll = effective.map((r) => {
    const override = opts.rules?.find((x) => x.id === r.id);
    return { ...r, days: override?.days ?? r.days };
  });
  const selected = opts.rules?.length ? selectedAll.filter((r) => opts.rules!.some((x) => x.id === r.id)) : selectedAll;
  if (opts.rules?.length && selected.length !== opts.rules.length) {
    throw AppError.validation('包含未知的保留期规则 ID');
  }
  const results: RetentionDbResult[] = [];
  let runId: string | null = null;
  let totalDeleted = 0;
  const mediaIdsToUnlink: string[] = [];

  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`retention:${tenantId}`]);
    for (const rule of selected) {
      const spec = SQL_SPECS[rule.id];
      const days = rule.days && Number.isFinite(rule.days) && rule.days >= 1 ? Math.floor(rule.days) : rule.days ?? 0;
      if (!days) throw AppError.validation('保留天数必须 >= 1');
      const cutoff = computeCutoff(now, days);
      const countRes = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${spec.table} WHERE tenant_id=$1 AND ${spec.timeColumn} < $2 ${spec.predicate}`,
        [tenantId, cutoff],
      );
      const matched = countRes.rows[0]?.n ?? 0;
      let deleted = 0;
      if (!dryRun && matched > 0) {
        if (rule.id === 'external_sources_expired') {
          // external_sources 被 knowledge_evidence 外键引用：不物理 DELETE，改为软删+清空正文/摘要/excerpt。
          const upd = await client.query(
            `UPDATE external_sources
             SET title='[已清理]', canonical_url=NULL, summary=NULL, permitted_excerpt=NULL,
                 raw_object_ref=NULL, content_hash=NULL, last_error=NULL,
                 source_status='deleted', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND ${spec.timeColumn} < $2 ${spec.predicate}`,
            [tenantId, cutoff],
          );
          deleted = upd.rowCount ?? 0;
        } else if (rule.id === 'media_unmanaged') {
          const picked = await client.query<{ id: string }>(
            `UPDATE media_objects SET deleted_at=now()
             WHERE tenant_id=$1 AND ${spec.timeColumn} < $2 ${spec.predicate}
             RETURNING id`,
            [tenantId, cutoff],
          );
          deleted = picked.rowCount ?? 0;
          for (const r of picked.rows) mediaIdsToUnlink.push(r.id);
        } else {
          const del = await client.query(
            `DELETE FROM ${spec.table} WHERE tenant_id=$1 AND ${spec.timeColumn} < $2 ${spec.predicate}`,
            [tenantId, cutoff],
          );
          deleted = del.rowCount ?? 0;
        }
        totalDeleted += deleted;
      }
      results.push({ ruleId: rule.id, days, cutoff: cutoff.toISOString(), matched, deleted, dryRun });
    }
    if (!dryRun) {
      runId = newId();
      await client.query(
        `INSERT INTO retention_runs(id, tenant_id, dry_run, rules, counts, total_deleted)
         VALUES ($1,$2,false,$3::jsonb,$4::jsonb,$5)`,
        [runId, tenantId, JSON.stringify(effective), JSON.stringify(results), totalDeleted],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: opts.actorId ?? 'system',
        action: 'ops.retention_run',
        targetType: 'retention_run',
        targetId: runId,
        outcome: 'success',
        correlationId: opts.correlationId ?? null,
        metadata: { dryRun: false, totalDeleted, rules: results.map((r) => ({ ruleId: r.ruleId, deleted: r.deleted })) },
      });
    }
  });
  // 事务提交后清理媒体文件；失败不再吞掉，记录到报告并写 media_objects.metadata.purgeStatus，
  // 由对账（soft_deleted_media_pending_cleanup / media_purge_failures_recorded）与 media.cleanup 重试兜底。
  let mediaCleanup: RetentionMediaCleanup | undefined;
  if (mediaIdsToUnlink.length > 0) {
    mediaCleanup = { attempted: mediaIdsToUnlink.length, purged: 0, failed: 0, errors: [] };
    for (const id of mediaIdsToUnlink) {
      try {
        const result = await purgeMediaObject(tenantId, id);
        if (result.found && result.purged) {
          mediaCleanup.purged++;
        } else if (result.found) {
          mediaCleanup.failed++;
          mediaCleanup.errors.push({ mediaId: id, error: result.error ?? 'PURGE_FAILED' });
          logger.error('保留期媒体文件清理失败', { tenantId, mediaId: id, error: result.error ?? 'PURGE_FAILED' });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
        mediaCleanup.failed++;
        mediaCleanup.errors.push({ mediaId: id, error: message });
        logger.error('保留期媒体文件清理异常', { tenantId, mediaId: id, error: message });
      }
    }
  }

  return {
    tenantId,
    dryRun,
    ranAt: now.toISOString(),
    results,
    totalDeleted: dryRun ? 0 : totalDeleted,
    runId,
    ...(mediaCleanup ? { mediaCleanup } : {}),
  };
}

export async function listRetentionRuns(tenantId: string, limit = 20) {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit || 20)));
  const { rows } = await query(
    `SELECT id, dry_run, rules, counts, total_deleted, created_at
     FROM retention_runs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT ${safeLimit}`,
    [tenantId],
  );
  return rows;
}

export async function getRetentionOverview(tenantId: string) {
  const rules = resolveRetentionRules().map((r) => ({
    id: r.id,
    label: r.label,
    days: r.days,
    defaultDays: r.defaultDays,
  }));
  const runs = await listRetentionRuns(tenantId, 10);
  return { rules, runs };
}

/** 仅用于测试/脚本的 dry-run 统计入口（不写回执）。 */
export async function previewRetention(tenantId: string, now = new Date()): Promise<RetentionReport> {
  return runRetention(tenantId, { dryRun: true, now, rules: resolveRetentionRules() });
}

export type ReconcileFindingSeverity = 'residual' | 'info';

export interface ReconcileFinding {
  id: string;
  count: number;
  severity: ReconcileFindingSeverity;
}

/** 仅统计真实残留；info 项（设计上保留的血缘证据、已记录的清理失败）不计入 residualCount。 */
export function sumReconcileResidualCount(findings: ReconcileFinding[]): number {
  return findings.reduce((acc, f) => acc + (f.severity === 'info' ? 0 : f.count), 0);
}

/**
 * 可观测性：删除对账（不修改数据）。
 * 口径：
 * - 来源证据：excerpt_ref/hash/locator 等仅血缘元数据按保留期设计保留，单独计入 info
 *   `deleted_sources_lineage_evidence`；只有正文/摘要/URL 等字段未清空才计入 residual
 *   `deleted_source_content_residuals`；
 * - 媒体：不再统计软删墓碑总数。仅当对象仍未被标记 purgeStatus='purged' 且文件仍存在
 *   （或无法 stat）时计入 `soft_deleted_media_pending_cleanup`；已记录失败的另计 info
 *   `media_purge_failures_recorded`。
 */
export async function reconcileDeletionResiduals(tenantId: string) {
  const [jobs, deletedKnowledgeWithEvidence, deletedKnowledgeWithEmbeddings, deletedSourceContent, deletedSourceLineage, softDeletedMedia] =
    await Promise.all([
      query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM deletion_jobs WHERE tenant_id=$1 GROUP BY status`,
        [tenantId],
      ),
      query<{ n: number }>(
        `SELECT count(*)::int AS n FROM knowledge_evidence e
         JOIN knowledge_items k ON k.id=e.knowledge_item_id AND k.tenant_id=e.tenant_id
         WHERE e.tenant_id=$1 AND k.deleted_at IS NOT NULL`,
        [tenantId],
      ),
      query<{ n: number }>(
        `SELECT count(*)::int AS n FROM knowledge_embeddings e
         JOIN knowledge_items k ON k.id=e.knowledge_item_id AND k.tenant_id=e.tenant_id
         WHERE e.tenant_id=$1 AND k.deleted_at IS NOT NULL`,
        [tenantId],
      ),
      query<{ n: number }>(
        `SELECT count(*)::int AS n FROM external_sources s
         WHERE s.tenant_id=$1 AND s.deleted_at IS NOT NULL AND s.source_status='deleted'
           AND (s.canonical_url IS NOT NULL OR s.summary IS NOT NULL OR s.permitted_excerpt IS NOT NULL
                OR s.raw_object_ref IS NOT NULL OR s.content_hash IS NOT NULL OR s.last_error IS NOT NULL
                OR COALESCE(s.title,'') NOT IN ('[已清理]','[已删除]'))`,
        [tenantId],
      ),
      query<{ n: number }>(
        `SELECT count(*)::int AS n FROM knowledge_evidence e
         JOIN external_sources s ON s.id=e.external_source_id AND s.tenant_id=e.tenant_id
         WHERE e.tenant_id=$1 AND s.source_status='deleted' AND s.deleted_at IS NOT NULL`,
        [tenantId],
      ),
      query<{ id: string; storage_path: string; metadata: Record<string, unknown> | null }>(
        `SELECT m.id, m.storage_path, m.metadata FROM media_objects m
         WHERE m.tenant_id=$1 AND m.deleted_at IS NOT NULL`,
        [tenantId],
      ),
    ]);

  let pendingMedia = 0;
  let purgeFailures = 0;
  let statErrors = 0;
  for (const row of softDeletedMedia.rows) {
    const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
    if (meta.purgeStatus === 'failed') purgeFailures++;
    if (meta.purgeStatus === 'purged') continue;
    try {
      await stat(resolveStoragePath(String(row.storage_path)));
      pendingMedia++;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      // 权限/IO 错误无法确认文件已删，保守计为待清理并记录统计。
      statErrors++;
      pendingMedia++;
    }
  }

  const findings: ReconcileFinding[] = [
    { id: 'knowledge_candidates_with_deleted_evidence', count: deletedKnowledgeWithEvidence.rows[0]?.n ?? 0, severity: 'residual' },
    { id: 'deleted_knowledge_with_embeddings', count: deletedKnowledgeWithEmbeddings.rows[0]?.n ?? 0, severity: 'residual' },
    { id: 'deleted_source_content_residuals', count: deletedSourceContent.rows[0]?.n ?? 0, severity: 'residual' },
    { id: 'deleted_sources_lineage_evidence', count: deletedSourceLineage.rows[0]?.n ?? 0, severity: 'info' },
    { id: 'soft_deleted_media_pending_cleanup', count: pendingMedia, severity: 'residual' },
    { id: 'media_purge_failures_recorded', count: purgeFailures, severity: 'info' },
  ];
  return {
    tenantId,
    checkedAt: new Date().toISOString(),
    deletionJobs: Object.fromEntries(jobs.rows.map((r) => [r.status, r.n])),
    findings,
    residualCount: sumReconcileResidualCount(findings),
    mediaStatErrors: statErrors,
  };
}

/** 兜底导出：供 Worker/脚本调用（不改变 pool 单例）。 */
export function retentionPool() {
  return getPool();
}