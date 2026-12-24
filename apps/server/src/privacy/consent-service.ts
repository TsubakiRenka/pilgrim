import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { mediaRoot } from '../media/media-service.js';

export interface ConsentScopeInfo {
  scope: string;
  label: string;
  description: string;
  dataCategories: string[];
  revocable: boolean;
  revokeEffect: string;
}

export const CONSENT_SCOPE_CATALOG: ConsentScopeInfo[] = [
  { scope: 'cloud.llm', label: '云端模型对话', description: '允许把对话上下文发送给你指定的云端模型提供方进行生成。', dataCategories: ['conversation', 'memory'], revocable: true, revokeEffect: '立即停止新的云端模型调用，并取消未执行的模型相关待确认动作；本地规则与已有历史不删除。' },
  { scope: 'web.fetch', label: '只读网页访问', description: '允许伙伴为对话或探索只读获取公开网页内容，不执行表单、登录或写操作。', dataCategories: ['url', 'web_content'], revocable: true, revokeEffect: '停止新的只读网页抓取并取消未执行的抓取动作。' },
  { scope: 'media.image', label: '图片理解', description: '允许读取你上传的图片并生成图片描述观察。', dataCategories: ['image'], revocable: true, revokeEffect: '停止读取原图/缩略图和新的图片理解，不返回旧观察。' },
  { scope: 'media.audio', label: '音频转写', description: '允许读取你上传的音频并转写为文字观察。', dataCategories: ['audio'], revocable: true, revokeEffect: '停止读取音频和新的转写，不返回旧转写观察。' },
  { scope: 'media.video', label: '视频取帧与理解', description: '允许在非实时活动中对视频进行轻量取帧与画面理解。', dataCategories: ['video'], revocable: true, revokeEffect: '停止新的视频内容获取与理解。' },
  { scope: 'proactive.contact', label: '主动联系', description: '允许伙伴按你的偏好主动发起提醒或消息。', dataCategories: ['profile'], revocable: true, revokeEffect: '停止新的主动联系，已发送记录保留。' },
  { scope: 'social.publish', label: '外部平台发布', description: '允许在明确审批后向外部平台发布内容；仍需逐次确认。', dataCategories: ['content'], revocable: true, revokeEffect: '取消未执行的发布动作；不会自动删除已发布内容。' },
];

export interface ConsentView {
  id: string;
  scopes: string[];
  purpose: string;
  purposeLabel: string;
  scopeDetails: ConsentScopeInfo[];
  dataCategories: string[];
  processingLocation: string;
  processingLocationLabel: string;
  providerId: string | null;
  providerLabel: string | null;
  retentionClass: string;
  retentionLabel: string;
  version: number;
  grantedAt: string;
  expiresAt: string | null;
  durationLabel: string;
  revokedAt: string | null;
  active: boolean;
  status: 'active' | 'expired' | 'revoked';
  revocable: boolean;
  revokeEffect: string;
  note: string;
}

const LOCATION_LABEL: Record<string, string> = {
  local_only: '仅本地处理',
  approved_cloud: '指定云端提供方',
  either: '本地或指定云端',
};
const RETENTION_LABEL: Record<string, string> = {
  ephemeral: '临时（任务结束后尽快清理）',
  session: '会话期间保留',
  standard: '按标准期限保留',
  user_managed: '由你手动管理保留/删除',
};

function scopeInfo(scope: string): ConsentScopeInfo {
  return CONSENT_SCOPE_CATALOG.find((s) => s.scope === scope) ?? {
    scope, label: scope, description: '扩展能力授权范围；撤销后停止使用该范围的新调用。',
    dataCategories: [], revocable: true, revokeEffect: '停止使用该授权范围的新调用。',
  };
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

function toView(r: ConsentRow, providerLabel?: string | null): ConsentView {
  const now = Date.now();
  const expired = Boolean(r.expires_at && new Date(r.expires_at).getTime() <= now);
  const active = !r.revoked_at && !expired;
  const status = r.revoked_at ? 'revoked' : expired ? 'expired' : 'active';
  const scopeDetails = (r.scopes ?? []).map(scopeInfo);
  const durationLabel = r.expires_at
    ? `至 ${new Date(r.expires_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}${expired ? '（已过期）' : ''}`
    : '长期有效，直到你主动撤销';
  return {
    id: r.id,
    scopes: r.scopes,
    purpose: r.purpose,
    purposeLabel: r.purpose || '未填写用途说明',
    scopeDetails,
    dataCategories: r.data_categories ?? [],
    processingLocation: r.processing_location,
    processingLocationLabel: LOCATION_LABEL[r.processing_location] ?? r.processing_location,
    providerId: r.provider_id ?? null,
    providerLabel: providerLabel ?? (r.provider_id ? r.provider_id : null),
    retentionClass: r.retention_class,
    retentionLabel: RETENTION_LABEL[r.retention_class] ?? r.retention_class,
    version: r.version,
    grantedAt: r.granted_at.toISOString(),
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    durationLabel,
    revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
    active,
    status,
    revocable: active,
    revokeEffect: scopeDetails.map((s) => s.revokeEffect).join('；') || '停止对应范围的新调用。',
    note: '授权只能由你本人在此页面明确授予；撤销立即生效，不会删除已有历史记忆或对话。',
  };
}

export async function listConsents(tenantId: string, userId: string): Promise<ConsentView[]> {
  const { rows } = await query<ConsentRow>(
    `SELECT * FROM consent_grants
     WHERE tenant_id=$1 AND user_id=$2 ORDER BY granted_at DESC`,
    [tenantId, userId],
  );
  const providerIds = Array.from(new Set(rows.map((r) => r.provider_id).filter((v): v is string => Boolean(v))));
  const providers = new Map<string, string>();
  if (providerIds.length > 0) {
    const conns = await query<{ id: string; display_name: string }>(
      `SELECT id, display_name FROM connections WHERE tenant_id=$1 AND id::text = ANY($2::text[])`,
      [tenantId, providerIds],
    ).catch(() => ({ rows: [] as Array<{ id: string; display_name: string }> }));
    for (const c of conns.rows) providers.set(String(c.id), String(c.display_name));
  }
  return rows.map((r) => toView(r, r.provider_id ? providers.get(r.provider_id) ?? null : null));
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
    // 撤权后失效缩略图等派生缓存文件；展示接口也实时校验授权，双保险防旧缓存泄露。
    const media = await client.query<{ id: string }>(
      `SELECT id FROM media_objects WHERE tenant_id=$1 AND user_id=$2 AND consent_ref=$3`,
      [tenantId, userId, consentId],
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    for (const m of media.rows) {
      await unlink(join(mediaRoot(), '.thumbnails', tenantId, `${String(m.id)}.jpg`)).catch(() => undefined);
    }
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