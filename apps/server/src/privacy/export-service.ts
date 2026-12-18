import { mkdir, writeFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { enqueueJob } from '../jobs/queue.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { getConfig } from '../config.js';

export const EXPORT_TYPES = [
  'profile',
  'identity',
  'memories',
  'conversations',
  'consents',
  'goals',
  'observations',
] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];

/** FIX-14/19：导出类型白名单与请求类型一一对应，不再无条件导出全部数据。 */
export function normalizeExportTypes(types: string[] | undefined): ExportType[] {
  if (!types || types.length === 0) return ['profile', 'memories', 'conversations'];
  const out: ExportType[] = [];
  for (const t of types) {
    if (!(EXPORT_TYPES as readonly string[]).includes(t)) {
      throw AppError.validation(`不支持的导出类型：${String(t).slice(0, 40)}`);
    }
    if (!out.includes(t as ExportType)) out.push(t as ExportType);
  }
  return out;
}

/** 纯函数：按请求的类型集合挑选导出分区（供单测验证只导出所请求的数据）。 */
export function selectExportSections(
  sections: Record<string, unknown>,
  types: ExportType[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const want = new Set(types);
  if (want.has('profile')) {
    out.user = sections.user ?? null;
    out.agents = sections.agents ?? [];
  }
  if (want.has('identity')) out.identity = sections.identity ?? [];
  if (want.has('memories')) out.memories = sections.memories ?? [];
  if (want.has('conversations')) {
    out.conversations = sections.conversations ?? [];
    out.messages = sections.messages ?? [];
  }
  if (want.has('consents')) out.consents = sections.consents ?? [];
  if (want.has('goals')) out.goals = sections.goals ?? [];
  if (want.has('observations')) out.observations = sections.observations ?? [];
  return out;
}

export async function requestExport(
  tenantId: string,
  userId: string,
  types: string[],
  correlationId?: string,
) {
  const cleanTypes = normalizeExportTypes(types);
  return withTransaction(async (client) => {
    const id = newId();
    await client.query(
      `INSERT INTO privacy_exports(id, tenant_id, user_id, types, status)
       VALUES ($1,$2,$3,$4,'pending')`,
      [id, tenantId, userId, cleanTypes],
    );
    await enqueueJob(client, {
      tenantId,
      jobType: 'data.export',
      idempotencyKey: `export:${id}`,
      payload: { exportId: id },
    });
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'privacy.export_requested',
      aggregateType: 'privacy_export',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `export-requested:${id}`,
      payload: { types: cleanTypes },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'privacy.export_requested',
      targetType: 'privacy_export',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { types: cleanTypes },
    });
    return { id, status: 'pending', types: cleanTypes };
  });
}

export async function listExports(tenantId: string, userId: string) {
  const { rows } = await query<{
    id: string;
    types: string[];
    status: string;
    bytes: number | null;
    error: string | null;
    requested_at: Date;
    completed_at: Date | null;
    expires_at: Date | null;
  }>(
    `SELECT id, types, status, bytes, error, requested_at, completed_at, expires_at
     FROM privacy_exports WHERE tenant_id=$1 AND user_id=$2
     ORDER BY requested_at DESC LIMIT 100`,
    [tenantId, userId],
  );
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    types: r.types,
    // 统一直出有效状态：succeeded 但已过期 → expired（FIX-14/19）。
    status:
      r.status === 'succeeded' && r.expires_at && new Date(r.expires_at).getTime() <= now
        ? 'expired'
        : r.status,
    bytes: r.bytes,
    error: r.error,
    requestedAt: r.requested_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
  }));
}

async function collectData(tenantId: string, userId: string, types: ExportType[]) {
  const want = new Set(types);
  const sections: Record<string, unknown> = {};

  const tasks: Promise<void>[] = [];
  if (want.has('profile')) {
    tasks.push(
      Promise.all([
        query(`SELECT id, username, role, created_at FROM users WHERE id=$1 AND tenant_id=$2`, [
          userId,
          tenantId,
        ]),
        query(`SELECT id, name, created_at FROM agents WHERE tenant_id=$1`, [tenantId]),
      ]).then(([user, agents]) => {
        sections.user = user.rows[0] ?? null;
        sections.agents = agents.rows;
      }),
    );
  }
  if (want.has('identity')) {
    tasks.push(
      query(
        `SELECT version, display_name, background, core_values, personality_traits,
                self_concept, invariants, created_at
         FROM identity_snapshots WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY version`,
        [tenantId],
      ).then((r) => {
        sections.identity = r.rows;
      }),
    );
  }
  if (want.has('memories')) {
    tasks.push(
      query(
        `SELECT memory_type, status, content, provenance_type, confidence, importance, created_at
         FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'`,
        [tenantId, userId],
      ).then((r) => {
        sections.memories = r.rows;
      }),
    );
  }
  if (want.has('conversations')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT id, title, created_at, updated_at FROM conversations
           WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
          [tenantId, userId],
        ),
        query(
          // FIX-14：导出的消息必须过滤软删消息与已删会话。
          `SELECT m.conversation_id, m.role, m.content, m.created_at
           FROM messages m JOIN conversations c ON c.id=m.conversation_id
           WHERE m.tenant_id=$1 AND c.user_id=$2
             AND m.deleted_at IS NULL AND c.deleted_at IS NULL
           ORDER BY m.created_at`,
          [tenantId, userId],
        ),
      ]).then(([convs, msgs]) => {
        sections.conversations = convs.rows;
        sections.messages = msgs.rows;
      }),
    );
  }
  if (want.has('consents')) {
    tasks.push(
      query(
        `SELECT scopes, purpose, processing_location, provider_id, retention_class, granted_at,
                expires_at, revoked_at
         FROM consent_grants WHERE tenant_id=$1 AND user_id=$2`,
        [tenantId, userId],
      ).then((r) => {
        sections.consents = r.rows;
      }),
    );
  }
  if (want.has('goals')) {
    tasks.push(
      query(
        `SELECT title, description, state, origin, priority, created_at
         FROM goals WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      ).then((r) => {
        sections.goals = r.rows;
      }),
    );
  }
  if (want.has('observations')) {
    tasks.push(
      query(
        `SELECT modality, observation_type, content, provenance_type, observed_at
         FROM observations WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      ).then((r) => {
        sections.observations = r.rows;
      }),
    );
  }
  await Promise.all(tasks);
  return {
    exportedAt: new Date().toISOString(),
    types,
    ...selectExportSections(sections, types),
  };
}

/** Worker 执行：按请求类型生成 JSON 导出文件并更新状态。幂等。 */
export async function runExport(exportId: string): Promise<void> {
  const { rows } = await query<{
    id: string;
    tenant_id: string;
    user_id: string;
    types: string[];
    status: string;
  }>(`SELECT id, tenant_id, user_id, types, status FROM privacy_exports WHERE id=$1`, [exportId]);
  const row = rows[0];
  if (!row || row.status === 'succeeded' || row.status === 'expired') return;

  try {
    await query(`UPDATE privacy_exports SET status='running' WHERE id=$1`, [exportId]);
    const types = normalizeExportTypes(row.types);
    const data = await collectData(row.tenant_id, row.user_id, types);
    const dir = path.join(getConfig().DATA_DIR, 'exports');
    await mkdir(dir, { recursive: true });
    const fileName = `${exportId}.json`;
    const filePath = path.join(dir, fileName);
    const json = JSON.stringify(data, null, 2);
    await writeFile(filePath, json, 'utf8');
    const size = (await stat(filePath)).size;

    await query(
      `UPDATE privacy_exports
       SET status='succeeded', file_ref=$2, bytes=$3, error=NULL, completed_at=now(),
           expires_at=now() + interval '7 days'
       WHERE id=$1`,
      [exportId, fileName, size],
    );
  } catch (err) {
    await query(
      `UPDATE privacy_exports SET status='failed', error=$2, completed_at=now() WHERE id=$1`,
      [exportId, err instanceof Error ? err.message.slice(0, 500) : '导出失败'],
    );
    throw err;
  }
}

/** 鉴权后返回导出文件路径（仅允许本人、成功状态、未过期；过期即标 expired 并拒绝）。 */
export async function getExportFile(
  tenantId: string,
  userId: string,
  exportId: string,
): Promise<{ filePath: string; fileName: string }> {
  const { rows } = await query<{
    file_ref: string | null;
    status: string;
    expires_at: Date | null;
  }>(
    `SELECT file_ref, status, expires_at FROM privacy_exports
     WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [exportId, tenantId, userId],
  );
  const row = rows[0];
  if (!row) throw AppError.notFound('导出不存在');
  if (row.status === 'expired' || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
    await query(`UPDATE privacy_exports SET status='expired' WHERE id=$1 AND status <> 'expired'`, [
      exportId,
    ]);
    throw new AppError('EXPIRED', '导出文件已过期，请重新申请导出');
  }
  if (row.status !== 'succeeded' || !row.file_ref) {
    throw AppError.validation('导出尚未完成或已失败');
  }
  // file_ref 由服务端生成（uuid.json），仍做 basename 防穿越。
  const safeName = path.basename(row.file_ref);
  const filePath = path.join(getConfig().DATA_DIR, 'exports', safeName);
  try {
    await stat(filePath);
  } catch {
    throw new AppError('EXPIRED', '导出文件已不存在，请重新申请导出');
  }
  return { filePath, fileName: `companion-export-${exportId}.json` };
}

/** FIX-22：清理过期导出：标记 expired、删除物理文件、写审计与事件。返回清理数量。 */
export async function cleanupExpiredExports(tenantId?: string): Promise<number> {
  const params: unknown[] = [];
  let where = `status IN ('succeeded','failed') AND expires_at IS NOT NULL AND expires_at <= now()`;
  if (tenantId) {
    params.push(tenantId);
    where += ` AND tenant_id=$1`;
  }
  const { rows } = await query<{ id: string; tenant_id: string; file_ref: string | null }>(
    `SELECT id, tenant_id, file_ref FROM privacy_exports WHERE ${where} LIMIT 500`,
    params,
  );
  if (rows.length === 0) return 0;
  const dir = path.join(getConfig().DATA_DIR, 'exports');
  for (const r of rows) {
    if (r.file_ref) {
      await unlink(path.join(dir, path.basename(r.file_ref))).catch(() => undefined);
    }
  }
  const ids = rows.map((r) => r.id);
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE privacy_exports SET status='expired' WHERE id = ANY($1::uuid[]) AND status <> 'expired'`,
      [ids],
    );
    await writeAudit(client, {
      tenantId: rows[0]!.tenant_id,
      actorType: 'system',
      actorId: 'worker',
      action: 'privacy.export_cleanup',
      targetType: 'privacy_export',
      targetId: null,
      outcome: 'success',
      metadata: { count: ids.length },
    });
    await appendEvent(client, {
      tenantId: rows[0]!.tenant_id,
      eventType: 'privacy.export_cleaned',
      aggregateType: 'privacy_export',
      aggregateId: rows[0]!.id,
      aggregateVersion: 1,
      idempotencyKey: `export-cleanup:${ids[0]}:${ids.length}`,
      payload: { count: ids.length },
    });
  });
  return ids.length;
}