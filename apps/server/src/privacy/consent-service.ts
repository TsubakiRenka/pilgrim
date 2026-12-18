import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';

export interface ConsentView {
  id: string;
  scopes: string[];
  purpose: string;
  dataCategories: string[];
  processingLocation: string;
  providerId: string | null;
  retentionClass: string;
  version: number;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  active: boolean;
}

interface ConsentRow {
  id: string;
  scopes: string[];
  purpose: string;
  data_categories: string[];
  processing_location: string;
  provider_id?: string | null;
  retention_class: string;
  version: number;
  granted_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
}

function toView(r: ConsentRow): ConsentView {
  const now = Date.now();
  const active =
    !r.revoked_at && (!r.expires_at || new Date(r.expires_at).getTime() > now);
  return {
    id: r.id,
    scopes: r.scopes,
    purpose: r.purpose,
    dataCategories: r.data_categories ?? [],
    processingLocation: r.processing_location,
    providerId: r.provider_id ?? null,
    retentionClass: r.retention_class,
    version: r.version,
    grantedAt: r.granted_at.toISOString(),
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
    active,
  };
}

export async function listConsents(tenantId: string, userId: string): Promise<ConsentView[]> {
  const { rows } = await query<ConsentRow>(
    `SELECT * FROM consent_grants
     WHERE tenant_id=$1 AND user_id=$2 ORDER BY granted_at DESC`,
    [tenantId, userId],
  );
  return rows.map(toView);
}

export async function grantConsent(
  tenantId: string,
  userId: string,
  input: {
    scopes: string[];
    purpose: string;
    dataCategories?: string[];
    processingLocation: 'local_only' | 'approved_cloud' | 'either';
    retentionClass: string;
    providerId?: string;
    expiresAt?: string;
  },
  correlationId?: string,
): Promise<ConsentView> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ConsentRow>(
      `INSERT INTO consent_grants(
         id, tenant_id, user_id, scopes, purpose, data_categories,
         processing_location, provider_id, retention_class, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        newId(),
        tenantId,
        userId,
        input.scopes,
        input.purpose,
        input.dataCategories ?? [],
        input.processingLocation,
        input.providerId ?? null,
        input.retentionClass,
        input.expiresAt ? new Date(input.expiresAt) : null,
      ],
    );
    const view = toView(rows[0]!);
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'consent.granted',
      aggregateType: 'consent_grant',
      aggregateId: view.id,
      aggregateVersion: 1,
      payload: {
        scopes: view.scopes,
        processingLocation: view.processingLocation,
        providerId: view.providerId,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'consent.grant',
      targetType: 'consent_grant',
      targetId: view.id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        scopes: view.scopes,
        processingLocation: view.processingLocation,
        providerId: view.providerId,
      },
    });
    return view;
  });
}

/**
 * 撤销同意（FIX-15）：事务内失效未执行动作（proposed/authorized）并写事件与审计。
 * 流式生成中的请求在下一次分片复查时检测不到有效同意而立即取消。
 */
export async function revokeConsent(
  tenantId: string,
  userId: string,
  consentId: string,
  correlationId?: string,
): Promise<ConsentView> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ConsentRow>(
      `UPDATE consent_grants SET revoked_at=now(), version=version+1
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND revoked_at IS NULL
       RETURNING *`,
      [consentId, tenantId, userId],
    );
    if (!rows[0]) throw AppError.notFound('授权不存在或已撤销');
    const view = toView(rows[0]);

    // 取消依赖被撤销 scope 的未执行动作：网页抓取依赖 web.fetch，其余工具视为依赖 cloud.llm。
    const cancelled = await client.query<{ id: string }>(
      `UPDATE action_requests
       SET state='cancelled', version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND user_id=$2
         AND state IN ('proposed','authorized')
         AND (
           (tool_name = 'web.fetch_readonly' AND 'web.fetch' = ANY($3::text[]))
           OR (tool_name <> 'web.fetch_readonly' AND 'cloud.llm' = ANY($3::text[]))
         )
       RETURNING id`,
      [tenantId, userId, view.scopes],
    );
    for (const a of cancelled.rows) {
      await appendEvent(client, {
        tenantId,
        userId,
        correlationId: correlationId ?? null,
        eventType: 'action.cancelled',
        aggregateType: 'action_request',
        aggregateId: a.id,
        aggregateVersion: 1,
        payload: { reason: 'consent_revoked', consentId: view.id },
      });
    }

    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'consent.revoked',
      aggregateType: 'consent_grant',
      aggregateId: view.id,
      aggregateVersion: view.version,
      payload: { scopes: view.scopes, cancelledActions: cancelled.rowCount ?? 0 },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'consent.revoke',
      targetType: 'consent_grant',
      targetId: view.id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { scopes: view.scopes, cancelledActions: cancelled.rowCount ?? 0 },
    });
    return view;
  });
}

export interface ConsentRequirement {
  /** 仅接受 approved_cloud / either 的云端处理授权（FIX-15）。 */
  cloud?: boolean;
  providerId?: string | null;
  /** 调用涉及的数据类别；为空表示不限。授权的 data_categories 为空视为不限。 */
  dataCategories?: string[];
  /** 用途关键字匹配（可选）。 */
  purposeKeyword?: string;
}

/** 找到满足 scope + 位置 + Provider + 数据类别 + 用途 的有效授权行。 */
export async function findActiveConsent(
  tenantId: string,
  userId: string,
  scope: string,
  req: ConsentRequirement = {},
  client?: pg.PoolClient,
): Promise<ConsentRow | null> {
  const sql = `SELECT * FROM consent_grants
     WHERE tenant_id=$1 AND user_id=$2 AND $3 = ANY(scopes)
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY granted_at DESC`;
  const params = [tenantId, userId, scope];
  const { rows } = client
    ? await client.query<ConsentRow>(sql, params)
    : await query<ConsentRow>(sql, params);
  for (const row of rows) {
    if (req.cloud && !['approved_cloud', 'either'].includes(row.processing_location)) continue;
    if (req.providerId) {
      // 绑定到 Provider 的授权只对该 Provider 有效；未绑定的授权不自动覆盖其他 Provider（需显式 provider_id）。
      if (row.provider_id && row.provider_id !== req.providerId) continue;
    }
    if (req.dataCategories?.length) {
      const granted = row.data_categories ?? [];
      if (granted.length > 0 && !req.dataCategories.every((c) => granted.includes(c))) continue;
    }
    if (req.purposeKeyword && !row.purpose.toLowerCase().includes(req.purposeKeyword.toLowerCase())) {
      continue;
    }
    return row;
  }
  return null;
}

/** 是否存在某 scope 的有效授权（未撤销、未过期；云端 scope 要求非 local_only 位置）。 */
export async function hasActiveScope(
  tenantId: string,
  userId: string,
  scope: string,
  req: ConsentRequirement = {},
): Promise<boolean> {
  const effectiveReq: ConsentRequirement =
    scope === 'cloud.llm' ? { cloud: true, ...req } : req;
  return (await findActiveConsent(tenantId, userId, scope, effectiveReq)) !== null;
}

/**
 * 云端 LLM 调用前的同意闸门（文档 13.2 / FIX-15）。
 * fake 为进程内确定性模型，不进行外部处理，直接放行。
 */
export async function assertLlmConsent(
  tenantId: string,
  userId: string,
  provider: { kind: string; providerId?: string } | string,
): Promise<void> {
  const kind = typeof provider === 'string' ? provider : provider.kind;
  const providerId = typeof provider === 'string' ? undefined : provider.providerId;
  if (kind === 'fake') return;
  const row = await findActiveConsent(tenantId, userId, 'cloud.llm', {
    cloud: true,
    providerId,
    dataCategories: ['conversation'],
  });
  if (!row) {
    throw new AppError(
      'CONSENT_REQUIRED',
      '调用外部/云端模型前需要先授予「云端大模型」同意（处理位置需为已批准云端，且绑定当前 Provider），请前往授权页开启。',
    );
  }
}

/** 工具/动作执行前的 scope 同意检查（如网页抓取需要 web.fetch）。 */
export async function assertScopeConsent(
  tenantId: string,
  userId: string,
  scope: string,
  req: ConsentRequirement = {},
  client?: pg.PoolClient,
): Promise<void> {
  const row = await findActiveConsent(tenantId, userId, scope, req, client);
  if (!row) {
    throw new AppError('CONSENT_REQUIRED', `缺少有效授权：${scope}，请前往授权页开启。`);
  }
}