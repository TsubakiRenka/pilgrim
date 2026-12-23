import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { encryptSecret, decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { isBlockedIp, normalizeIp } from '../policy/ssrf.js';
import { findActiveConsent } from '../privacy/consent-service.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import {
  syncActiveProviderRoutes,
  syncLegacyProviderConnection,
} from '../connections/legacy-migration.js';

export interface ProviderView {
  id: string;
  providerId: string;
  displayName: string;
  kind: string;
  baseUrl: string | null;
  chatModel: string | null;
  embeddingModel: string | null;
  enabled: boolean;
  hasApiKey: boolean;
  keyHint: string | null;
  config: Record<string, unknown>;
  updatedAt: string;
}

interface ProviderRow {
  id: string;
  provider_id: string;
  display_name: string;
  kind: 'fake' | 'openai_compatible';
  base_url: string | null;
  chat_model: string | null;
  embedding_model: string | null;
  api_key_encrypted: string | null;
  api_key_hint: string | null;
  api_key_bound_base_url: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
  updated_at: Date;
}

function maskHint(plain: string): string {
  const tail = plain.slice(-4);
  const prefix = plain.slice(0, 3).replace(/[^A-Za-z]/g, '');
  return `${prefix || 'key'}…${tail}`;
}

/** 列表视图不再解密密钥（FIX-28）：仅使用保存时写入的不可逆掩码提示。 */
function toView(row: ProviderRow): ProviderView {
  return {
    id: row.id,
    providerId: row.provider_id,
    displayName: row.display_name,
    kind: row.kind,
    baseUrl: row.base_url,
    chatModel: row.chat_model,
    embeddingModel: row.embedding_model,
    enabled: row.enabled,
    hasApiKey: !!row.api_key_encrypted,
    keyHint: row.api_key_hint ?? (row.api_key_encrypted ? '已配置' : null),
    config: row.config ?? {},
    updatedAt: row.updated_at.toISOString(),
  };
}

function keyAad(tenantId: string, providerId: string, baseUrl: string | null): string {
  return `${tenantId}:${providerId}:${baseUrl ?? ''}`;
}

export async function listProviders(tenantId: string): Promise<ProviderView[]> {
  const { rows } = await query<ProviderRow>(
    `SELECT * FROM provider_configs WHERE tenant_id=$1 ORDER BY created_at`,
    [tenantId],
  );
  return rows.map(toView);
}

export interface UpsertProviderInput {
  displayName: string;
  kind: 'fake' | 'openai_compatible';
  baseUrl?: string;
  chatModel?: string;
  embeddingModel?: string;
  apiKey?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

/** FIX-16：Provider baseUrl 白名单校验：仅 https，禁止内网/回环/保留地址字面量与内部域名。 */
export function validateProviderBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw AppError.validation('Base URL 格式不正确');
  }
  if (url.protocol !== 'https:') {
    throw AppError.validation('Base URL 必须使用 https 协议');
  }
  if (url.username || url.password) {
    throw AppError.validation('Base URL 不允许包含凭据');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa')
  ) {
    throw new AppError('POLICY_DENIED', 'Base URL 禁止指向本机或内部域名');
  }
  if (normalizeIp(host)) {
    if (isBlockedIp(host)) {
      throw new AppError('POLICY_DENIED', 'Base URL 禁止指向私有/回环/保留 IP');
    }
  } else if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    throw AppError.validation('Base URL 主机名不合法');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

function assertComplete(row: {
  kind: string;
  base_url: string | null;
  chat_model: string | null;
  api_key_encrypted: string | null;
  config: Record<string, unknown> | null;
}): void {
  if (row.kind !== 'openai_compatible') return;
  if (!row.base_url) throw AppError.validation('openai_compatible 必须配置 Base URL');
  if (!row.chat_model) throw AppError.validation('openai_compatible 必须配置对话模型名');
  const allowNoAuth = row.config?.allowNoAuth === true;
  if (!row.api_key_encrypted && !allowNoAuth) {
    throw AppError.validation('openai_compatible 必须配置 API Key（或显式设置 config.allowNoAuth=true 豁免无鉴权端点）');
  }
}

/** 创建或更新 Provider；apiKey 为空时保留原密钥，但 baseUrl 变化时强制重新提供密钥（FIX-16）。 */
export async function upsertProvider(
  tenantId: string,
  providerId: string,
  input: UpsertProviderInput,
  actor: { userId: string; correlationId?: string },
): Promise<ProviderView> {
  const masterKey = getConfig().APP_MASTER_KEY;
  const kind = input.kind;
  let baseUrl: string | null = null;
  let chatModel: string | null = null;
  let embeddingModel: string | null = null;
  if (kind === 'openai_compatible') {
    if (!input.baseUrl) throw AppError.validation('openai_compatible 必须配置 Base URL');
    baseUrl = validateProviderBaseUrl(input.baseUrl);
    chatModel = input.chatModel?.trim() || null;
    embeddingModel = input.embeddingModel?.trim() || null;
  }

  return withTransaction(async (client) => {
    const cur = await client.query<ProviderRow>(
      `SELECT * FROM provider_configs WHERE tenant_id=$1 AND provider_id=$2 FOR UPDATE`,
      [tenantId, providerId],
    );
    const existing = cur.rows[0] ?? null;
    const config = input.config ?? {};
    const allowNoAuth = config.allowNoAuth === true;

    let encrypted: string | null = existing?.api_key_encrypted ?? null;
    let hint: string | null = existing?.api_key_hint ?? null;
    let boundBaseUrl: string | null = existing?.api_key_bound_base_url ?? null;
    const newKey = input.apiKey?.trim() || null;

    const baseUrlChanged = kind === 'openai_compatible' && existing
      ? (existing.base_url ?? null) !== baseUrl || (existing.kind !== 'openai_compatible')
      : false;

    if (kind === 'fake') {
      encrypted = null;
      hint = null;
      boundBaseUrl = null;
    } else {
      if (baseUrlChanged && !newKey && encrypted) {
        // 旧 Key 与旧 baseUrl 绑定，绝不把旧 Key 发往新地址：强制重新提供或清空。
        throw AppError.validation('修改 Base URL 时必须重新提供 API Key，旧密钥不会发送到新地址');
      }
      if (baseUrlChanged && !newKey) {
        encrypted = null;
        hint = null;
        boundBaseUrl = null;
      }
      if (newKey) {
        encrypted = encryptSecret(masterKey, newKey, keyAad(tenantId, providerId, baseUrl));
        hint = maskHint(newKey);
        boundBaseUrl = baseUrl;
      }
      if (!encrypted && !allowNoAuth) {
        throw AppError.validation('openai_compatible 必须提供 API Key（或显式设置 config.allowNoAuth=true）');
      }
      if (!chatModel) throw AppError.validation('openai_compatible 必须配置对话模型名');
    }

    const { rows } = await client.query<ProviderRow>(
      `INSERT INTO provider_configs(
         id, tenant_id, provider_id, display_name, kind, base_url, chat_model,
         embedding_model, api_key_encrypted, api_key_hint, api_key_bound_base_url,
         config, enabled, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
       ON CONFLICT (tenant_id, provider_id) DO UPDATE SET
         display_name=EXCLUDED.display_name,
         kind=EXCLUDED.kind,
         base_url=EXCLUDED.base_url,
         chat_model=EXCLUDED.chat_model,
         embedding_model=EXCLUDED.embedding_model,
         api_key_encrypted=EXCLUDED.api_key_encrypted,
         api_key_hint=EXCLUDED.api_key_hint,
         api_key_bound_base_url=EXCLUDED.api_key_bound_base_url,
         config=EXCLUDED.config,
         enabled=EXCLUDED.enabled,
         updated_at=now()
       RETURNING *`,
      [
        newId(),
        tenantId,
        providerId,
        input.displayName,
        kind,
        baseUrl,
        chatModel,
        embeddingModel,
        encrypted,
        hint,
        boundBaseUrl,
        JSON.stringify(config),
        input.enabled ?? false,
      ],
    );

    // 旧 API 兼容层：同步镜像到连接中心；若当前 Provider 正是激活 Provider，同时更新默认路由。
    await syncLegacyProviderConnection(client, tenantId, rows[0]!);
    const activeRes = await client.query<{ value: unknown }>(
      `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='active_provider_id'`,
      [tenantId],
    );
    const av = activeRes.rows[0]?.value;
    const activeKey =
      typeof av === 'string'
        ? av
        : av && typeof av === 'object' && 'providerId' in (av as Record<string, unknown>)
          ? String((av as Record<string, unknown>).providerId)
          : getConfig().DEFAULT_PROVIDER_ID;
    if (activeKey === providerId) {
      await syncActiveProviderRoutes(client, tenantId, providerId);
    }

    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'provider.update',
      targetType: 'provider_config',
      targetId: providerId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        kind,
        baseUrlChanged,
        keyUpdated: !!newKey,
        enabled: input.enabled ?? false,
      },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'provider.updated',
      aggregateType: 'provider_config',
      aggregateId: rows[0]!.id,
      aggregateVersion: 1,
      payload: { providerId, kind, baseUrlChanged, keyUpdated: !!newKey },
    });
    return toView(rows[0]!);
  });
}

/**
 * 切换当前 Provider（FIX-15/16）：校验配置完整性；云端 Provider 需要绑定该 Provider 的
 * cloud.llm 同意；写审计。
 */
export async function setActiveProvider(
  tenantId: string,
  providerId: string,
  actor: { userId: string; correlationId?: string },
): Promise<void> {
  let row: ProviderRow | null = null;
  if (providerId !== 'fake') {
    const res = await query<ProviderRow>(
      `SELECT * FROM provider_configs WHERE tenant_id=$1 AND provider_id=$2 AND enabled=true`,
      [tenantId, providerId],
    );
    row = res.rows[0] ?? null;
    if (!row) throw AppError.validation('该 Provider 不存在或未启用');
    assertComplete(row);
    const consent = await findActiveConsent(tenantId, actor.userId, 'cloud.llm', {
      cloud: true,
      providerId,
      dataCategories: ['conversation'],
    });
    if (!consent) {
      throw new AppError(
        'CONSENT_REQUIRED',
        '切换到云端 Provider 前，需要先授予绑定该 Provider 的「云端大模型」同意（处理位置为已批准云端）。',
      );
    }
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO app_settings(tenant_id, key, value, updated_at)
       VALUES ($1,'active_provider_id',$2,now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [tenantId, JSON.stringify(providerId)],
    );
    if (providerId === 'fake') {
      await client.query(
        `INSERT INTO provider_configs(id, tenant_id, provider_id, display_name, kind, enabled, config)
         VALUES ($1,$2,'fake','内置演示模型（离线）','fake',true,'{}')
         ON CONFLICT (tenant_id, provider_id) DO NOTHING`,
        [newId(), tenantId],
      );
    }
    await syncActiveProviderRoutes(client, tenantId, providerId);
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'provider.set_active',
      targetType: 'provider_config',
      targetId: providerId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { kind: row?.kind ?? 'fake' },
    });
  });
}

export async function getActiveProviderId(tenantId: string): Promise<string> {
  const { rows } = await query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='active_provider_id'`,
    [tenantId],
  );
  const v = rows[0]?.value;
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && 'providerId' in (v as Record<string, unknown>)) {
    return String((v as Record<string, unknown>).providerId);
  }
  return getConfig().DEFAULT_PROVIDER_ID;
}

export interface ResolvedProvider {
  /** 连接级解析后的运行态代理（凭据仅内存）；null 表示直连/未启用。 */
  proxy?: import('../connections/network-proxy.js').OutboundProxy | null;
  providerId: string;
  kind: 'fake' | 'openai_compatible';
  baseUrl: string | null;
  chatModel: string | null;
  embeddingModel: string | null;
  apiKey: string | null;
  config: Record<string, unknown>;
  /** 连接级数据处理策略；仅 local_only + allowPrivateNetwork 时允许模型请求访问显式私网/本机端点。 */
  dataPolicy?: Record<string, unknown>;
}

/** 仅在实际调用模型的瞬间解密 API Key；调用方不得记录/返回该值。 */
export async function resolveActiveProvider(tenantId: string): Promise<ResolvedProvider> {
  const providerId = await getActiveProviderId(tenantId);
  if (providerId === 'fake') {
    return {
      providerId: 'fake',
      kind: 'fake',
      baseUrl: null,
      chatModel: 'fake-deterministic',
      embeddingModel: null,
      apiKey: null,
      config: {},
    };
  }
  const { rows } = await query<ProviderRow>(
    `SELECT * FROM provider_configs WHERE tenant_id=$1 AND provider_id=$2`,
    [tenantId, providerId],
  );
  const row = rows[0];
  if (!row || !row.enabled) {
    throw new AppError('PROVIDER_UNAVAILABLE', '当前 Provider 未配置或已停用，请在设置中检查');
  }
  assertComplete(row);
  let apiKey: string | null = null;
  if (row.api_key_encrypted) {
    try {
      apiKey = decryptSecret(
        getConfig().APP_MASTER_KEY,
        row.api_key_encrypted,
        keyAad(tenantId, row.provider_id, row.api_key_bound_base_url ?? row.base_url),
      );
    } catch {
      throw new AppError('PROVIDER_UNAVAILABLE', 'Provider 密钥无法解密（主密钥可能已更换），请重新配置 API Key');
    }
  }
  return {
    providerId: row.provider_id,
    kind: row.kind,
    baseUrl: row.base_url,
    chatModel: row.chat_model,
    embeddingModel: row.embedding_model,
    apiKey,
    config: row.config ?? {},
  };
}

/** M2 迁移后为租户写入默认 fake Provider 行（便于设置页展示）。 */
export async function ensureDefaultProvider(tenantId: string): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO provider_configs(
         id, tenant_id, provider_id, display_name, kind, enabled, config
       ) VALUES ($1,$2,'fake','内置演示模型（离线）','fake',true,'{}')
       ON CONFLICT (tenant_id, provider_id) DO NOTHING`,
      [newId(), tenantId],
    );
    await syncActiveProviderRoutes(client, tenantId, getConfig().DEFAULT_PROVIDER_ID);
  });
}