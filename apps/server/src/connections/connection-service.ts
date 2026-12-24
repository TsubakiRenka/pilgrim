import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { safeFetch } from '../lib/safe-http.js';
import { newId, isUuid } from '../lib/ids.js';
import { encryptSecret, decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { validateProviderBaseUrl } from '../settings/provider-service.js';
import { writeAudit } from '../lib/audit.js';
import net from 'node:net';
import { isExplicitLocalPrivateIp, isKnownMetadataAddress, isKnownMetadataHost } from '../policy/local-network.js';
import { localNetworkPolicyForUrl } from './model-network-policy.js';
import { normalizeProxyUrlForStorage, proxyAad, proxyViewMetadata } from './network-proxy.js';
import { resolveEffectiveProxyForConnection } from './network-proxy-service.js';
import { appendEvent } from '../events/outbox.js';
import {
  capabilityKeys,
  adapterCapabilities as contractAdapterCapabilities,
  adapterSupportsCapabilityContract,
  connectionPricingSchema,
  type CapabilityKey,
  type ConnectionPricing,
  type ConnectionDTO,
  type ConnectionTestResultDTO,
  type CreateConnectionRequest,
  type UpdateConnectionRequest,
} from '@pilgrim/contracts';

export type CapabilityAdapterId = 'fake' | 'openai_compatible' | 'http_operation' | 'platform_credential';

/** adapter 支持的能力白名单；扩展命名空间（op. 与 channel. 前缀）由契约函数统一判定。 */
export const ADAPTER_CAPABILITIES: Record<string, string[]> = Object.fromEntries(
  Object.entries(contractAdapterCapabilities).map(([k, v]) => [k, [...v] as string[]]),
);

export function adapterSupportsCapability(adapter: string, capabilityKey: string): boolean {
  return adapterSupportsCapabilityContract(adapter, capabilityKey);
}

export interface ConnectionRecord {
  id: string;
  tenant_id: string;
  connection_key: string;
  display_name: string;
  kind: string;
  adapter: string;
  base_url: string | null;
  auth_type: string;
  auth_config: Record<string, unknown>;
  secret_encrypted: string | null;
  secret_hint: string | null;
  secret_bound_base_url: string | null;
  network_proxy_encrypted: string | null;
  declared_capabilities: string[];
  config: Record<string, unknown>;
  data_policy: Record<string, unknown>;
  enabled: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export function maskSecretHint(plain: string): string {
  const tail = plain.slice(-4);
  const prefix = plain.slice(0, 3).replace(/[^A-Za-z]/g, '');
  return `${prefix || 'key'}…${tail}`;
}

function secretAad(tenantId: string, connectionKey: string, baseUrl: string | null): string {
  return `${tenantId}:${connectionKey}:${baseUrl ?? ''}`;
}

function normalizeCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const set = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    if ((capabilityKeys as readonly string[]).includes(item) || /^(op|tool|channel)\.[a-z0-9][a-z0-9_.-]{0,119}$/.test(item)) {
      set.add(item);
    }
  }
  return [...set];
}

/** 连接视图绝不返回密文/明文密钥，仅返回 hasSecret 与不可逆掩码提示。 */
export function extractPricing(config: Record<string, unknown> | null | undefined): ConnectionPricing | null {
  const raw = config && typeof config === 'object' ? (config as Record<string, unknown>).pricing : null;
  if (!raw || typeof raw !== 'object') return null;
  const parsed = connectionPricingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function toConnectionView(row: ConnectionRecord): ConnectionDTO {
  const dp = (row.data_policy ?? {}) as Record<string, unknown>;
  return {
    id: row.id,
    connectionKey: row.connection_key,
    displayName: row.display_name,
    kind: row.kind as ConnectionDTO['kind'],
    adapter: row.adapter,
    baseUrl: row.base_url,
    authType: row.auth_type as ConnectionDTO['authType'],
    authConfig: row.auth_config ?? {},
    hasSecret: !!row.secret_encrypted,
    secretHint: row.secret_hint ?? (row.secret_encrypted ? '已配置' : null),
    declaredCapabilities: normalizeCapabilities(row.declared_capabilities),
    pricing: extractPricing(row.config),
    networkProxy: (() => {
      const raw = ((row.config ?? {}) as Record<string, unknown>).networkProxy as Record<string, unknown> | undefined;
      const mode = raw?.mode === 'proxy' || raw?.mode === 'direct' ? raw.mode : 'inherit';
      if (mode !== 'proxy') return { mode };
      return {
        mode: 'proxy' as const,
        protocol: raw?.protocol === 'socks5' ? 'socks5' as const : 'http' as const,
        host: typeof raw?.host === 'string' ? raw.host : undefined,
        port: typeof raw?.port === 'number' ? raw.port : undefined,
        hasCredential: raw?.hasCredential === true,
        endpointLabel: typeof raw?.endpointLabel === 'string' ? raw.endpointLabel : undefined,
      };
    })(),
    config: row.config ?? {},
    dataPolicy: {
      processingLocation: String(dp.processingLocation ?? 'approved_cloud'),
      allowPrivateNetwork: dp.allowPrivateNetwork === true,
      ...(typeof dp.retention === 'string' ? { retention: dp.retention } : {}),
      ...(typeof dp.notes === 'string' ? { notes: dp.notes } : {}),
    },
    enabled: row.enabled,
    version: row.version,
    createdAt: row.created_at ? row.created_at.toISOString() : null,
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
  };
}

export async function listConnections(tenantId: string, kind?: string): Promise<ConnectionDTO[]> {
  const params: unknown[] = [tenantId];
  let sql = `SELECT * FROM connections WHERE tenant_id=$1 AND deleted_at IS NULL`;
  if (kind) {
    params.push(kind);
    sql += ` AND kind=$2`;
  }
  sql += ` ORDER BY created_at`;
  const { rows } = await query<ConnectionRecord>(sql, params);
  return rows.map(toConnectionView);
}

export async function getConnectionRow(tenantId: string, id: string): Promise<ConnectionRecord | null> {
  if (!isUuid(id)) return null;
  const { rows } = await query<ConnectionRecord>(
    `SELECT * FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, id],
  );
  return rows[0] ?? null;
}

export async function mustGetConnection(tenantId: string, id: string): Promise<ConnectionRecord> {
  const row = await getConnectionRow(tenantId, id);
  if (!row) throw new AppError('CONNECTION_NOT_FOUND', '连接不存在或已归档');
  return row;
}

/** 仅在实际发起调用/测试时解密 secret；调用方不得记录或返回该值。 */
export function decryptConnectionSecret(tenantId: string, row: ConnectionRecord): string | null {
  if (!row.secret_encrypted) return null;
  try {
    return decryptSecret(
      getConfig().APP_MASTER_KEY,
      row.secret_encrypted,
      secretAad(tenantId, row.connection_key, row.secret_bound_base_url ?? row.base_url),
    );
  } catch {
    throw new AppError(
      'CONNECTION_DISABLED',
      '连接密钥无法解密（主密钥可能已更换），请重新填写密钥',
    );
  }
}

/**
 * 连接 URL 校验：默认仅 https 公网地址；显式 `dataPolicy.allowPrivateNetwork=true` 且
 * `processingLocation='local_only'` 时允许 http/https 本地/局域网端点（禁止凭据）。
 */
export function validateConnectionBaseUrl(
  raw: string,
  dataPolicy: { allowPrivateNetwork?: boolean; processingLocation?: string },
): string {
  const allowPrivate =
    dataPolicy.allowPrivateNetwork === true && dataPolicy.processingLocation === 'local_only';
  if (allowPrivate) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw AppError.validation('Base URL 格式不正确');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw AppError.validation('Base URL 仅支持 http 或 https 协议');
    }
    if (url.username || url.password) {
      throw AppError.validation('Base URL 不允许包含凭据');
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host.endsWith('.') || host.includes('%')) {
      throw AppError.validation('Base URL 主机名格式不合法');
    }
    if (isKnownMetadataHost(host) || isKnownMetadataAddress(host)) {
      throw new AppError('POLICY_DENIED', 'Base URL 禁止指向云元数据/管理端点');
    }
    if (net.isIP(host) !== 0) {
      if (!isExplicitLocalPrivateIp(host) || isKnownMetadataAddress(host)) {
        throw new AppError('POLICY_DENIED', 'Base URL 禁止指向链路本地/元数据/CGNAT/公网 IP');
      }
    } else if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
      throw AppError.validation('Base URL 主机名不合法');
    }
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  }
  return validateProviderBaseUrl(raw);
}

function normalizeDataPolicy(
  input: Partial<{ processingLocation: string; allowPrivateNetwork: boolean; retention?: string; notes?: string }> | undefined,
  fallback?: Record<string, unknown>,
): { processingLocation: string; allowPrivateNetwork: boolean; retention?: string; notes?: string } {
  const base = (fallback ?? {}) as Record<string, unknown>;
  const processingLocation = input?.processingLocation ?? String(base.processingLocation ?? 'approved_cloud');
  const allowPrivateNetwork =
    input?.allowPrivateNetwork ?? (base.allowPrivateNetwork === true);
  const out: { processingLocation: string; allowPrivateNetwork: boolean; retention?: string; notes?: string } = {
    processingLocation,
    allowPrivateNetwork,
  };
  const retention = input?.retention ?? (typeof base.retention === 'string' ? base.retention : undefined);
  const notes = input?.notes ?? (typeof base.notes === 'string' ? base.notes : undefined);
  if (retention !== undefined) out.retention = retention;
  if (notes !== undefined) out.notes = notes;
  return out;
}

function assertAdapterAndCapabilities(adapter: string, declared: string[]): void {
  if (!(adapter in ADAPTER_CAPABILITIES)) {
    throw AppError.validation(`不支持的连接适配器：${adapter}`);
  }
  for (const cap of declared) {
    if (!adapterSupportsCapability(adapter, cap)) {
      throw AppError.validation(`适配器 ${adapter} 不支持能力 ${cap}`);
    }
  }
  if (declared.length === 0) {
    throw AppError.validation('至少声明一个可用能力');
  }
}

function assertUrlAndPrivatePolicy(
  adapter: string,
  baseUrl: string | null,
  dataPolicy: { allowPrivateNetwork?: boolean; processingLocation?: string },
): string | null {
  if (dataPolicy.allowPrivateNetwork === true && dataPolicy.processingLocation !== 'local_only') {
    throw AppError.validation('允许私有网络地址时必须将数据处理位置设为 local_only');
  }
  if (adapter === 'openai_compatible' || adapter === 'http_operation') {
    if (!baseUrl) throw AppError.validation(`${adapter} 必须配置 Base URL`);
    return validateConnectionBaseUrl(baseUrl, dataPolicy);
  }
  if (baseUrl) return validateConnectionBaseUrl(baseUrl, dataPolicy);
  return null;
}

function authNeedsSecret(authType: string, config: Record<string, unknown>): boolean {
  if (authType === 'none') return false;
  if (config.allowNoAuth === true && authType === 'bearer') return false;
  return true;
}


/** 校验并构建连接级网络代理密文与公开展示元数据。 */
function prepareNetworkProxy(
  tenantId: string,
  connectionKey: string,
  input: CreateConnectionRequest['networkProxy'] | UpdateConnectionRequest['networkProxy'] | undefined,
  dataPolicy: { processingLocation: string; allowPrivateNetwork: boolean },
  existing: { metadata?: unknown; encrypted?: string | null } = {},
): { metadata: Record<string, unknown>; encrypted: string | null } {
  if (input === undefined) {
    const metadata = (existing.metadata && typeof existing.metadata === 'object'
      ? existing.metadata
      : { mode: 'inherit' }) as Record<string, unknown>;
    return { metadata, encrypted: existing.encrypted ?? null };
  }
  if (input === null || input.mode === 'inherit' || input.mode === 'direct') {
    return { metadata: { mode: input?.mode === 'direct' ? 'direct' : 'inherit' }, encrypted: null };
  }
  if (dataPolicy.processingLocation === 'local_only') {
    throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止指定网络代理，避免私有数据经代理外送');
  }
  if (!input.protocol || !input.url) throw AppError.validation('指定模型代理时必须提供协议与 URL');
  const { parsed, canonicalUrl } = normalizeProxyUrlForStorage({ protocol: input.protocol, url: input.url });
  const encrypted = encryptSecret(getConfig().APP_MASTER_KEY, canonicalUrl, proxyAad(tenantId, connectionKey));
  return { metadata: proxyViewMetadata(parsed), encrypted };
}

export async function createConnection(
  tenantId: string,
  input: CreateConnectionRequest,
  actor: { userId: string; correlationId?: string },
): Promise<ConnectionDTO> {
  const declared = normalizeCapabilities(input.declaredCapabilities);
  assertAdapterAndCapabilities(input.adapter, declared);
  const dataPolicy = normalizeDataPolicy(input.dataPolicy);
  const baseUrl = assertUrlAndPrivatePolicy(input.adapter, input.baseUrl?.trim() || null, dataPolicy);
  const config: Record<string, unknown> = { ...(input.config ?? {}) };
  if (input.pricing) config.pricing = input.pricing;
  if (input.adapter === 'fake' && !config.pricing) {
    config.pricing = { version: 'fake-zero', currency: 'USD', inputPer1k: 0, outputPer1k: 0, perImage: 0, perAudioSecond: 0, perCharacter: 0 };
  }
  const secretPlain = input.secret?.trim() || '';
  if (authNeedsSecret(input.authType, config) && !secretPlain) {
    throw AppError.validation('当前鉴权方式必须提供密钥（或显式设置 config.allowNoAuth=true / authType=none）');
  }
  if (input.adapter === 'fake' && secretPlain) {
    throw AppError.validation('fake 适配器不需要密钥');
  }
  const masterKey = getConfig().APP_MASTER_KEY;
  const secretEncrypted = secretPlain
    ? encryptSecret(masterKey, secretPlain, secretAad(tenantId, input.connectionKey, baseUrl))
    : null;
  const secretHint = secretPlain ? maskSecretHint(secretPlain) : null;
  const proxy = prepareNetworkProxy(tenantId, input.connectionKey, input.networkProxy, dataPolicy);
  config.networkProxy = proxy.metadata;

  try {
    return await withTransaction(async (client) => {
      const id = newId();
      const { rows } = await client.query<ConnectionRecord>(
        `INSERT INTO connections(
           id, tenant_id, connection_key, display_name, kind, adapter, base_url,
           auth_type, auth_config, secret_encrypted, secret_hint, secret_bound_base_url,
           declared_capabilities, config, data_policy, enabled, network_proxy_encrypted, version, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1,now())
         RETURNING *`,
        [
          id,
          tenantId,
          input.connectionKey,
          input.displayName,
          input.kind ?? 'model_api',
          input.adapter,
          baseUrl,
          input.authType ?? 'none',
          JSON.stringify(input.authConfig ?? {}),
          secretEncrypted,
          secretHint,
          secretPlain ? baseUrl : null,
          JSON.stringify(declared),
          JSON.stringify(config),
          JSON.stringify(dataPolicy),
          input.enabled ?? true,
          proxy.encrypted,
        ],
      );
      const row = rows[0]!;
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'connection.create',
        targetType: 'connection',
        targetId: id,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: {
          connectionKey: row.connection_key,
          kind: row.kind,
          adapter: row.adapter,
          declaredCapabilities: declared,
          secretProvided: !!secretPlain,
        },
      });
      await appendEvent(client, {
        tenantId,
        userId: actor.userId,
        correlationId: actor.correlationId ?? null,
        eventType: 'connection.created',
        aggregateType: 'connection',
        aggregateId: id,
        aggregateVersion: 1,
        idempotencyKey: `connection-created:${id}`,
        payload: {
          connectionId: id,
          connectionKey: row.connection_key,
          kind: row.kind,
          adapter: row.adapter,
          declaredCapabilities: declared,
        },
      });
      return toConnectionView(row);
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw AppError.validation('连接 key 已存在，请更换 connectionKey');
    }
    throw err;
  }
}

export async function updateConnection(
  tenantId: string,
  id: string,
  input: UpdateConnectionRequest,
  actor: { userId: string; correlationId?: string },
): Promise<ConnectionDTO> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`connection:${tenantId}:${id}`]);
    const cur = await client.query<ConnectionRecord>(
      `SELECT * FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, id],
    );
    const existing = cur.rows[0];
    if (!existing) throw new AppError('CONNECTION_NOT_FOUND', '连接不存在或已归档');
    const adapter = input.adapter ?? existing.adapter;
    const declared =
      input.declaredCapabilities !== undefined
        ? normalizeCapabilities(input.declaredCapabilities)
        : normalizeCapabilities(existing.declared_capabilities);
    assertAdapterAndCapabilities(adapter, declared);
    const dataPolicy = normalizeDataPolicy(input.dataPolicy, existing.data_policy);
    const baseUrlInput = input.baseUrl !== undefined ? input.baseUrl.trim() || null : existing.base_url;
    const baseUrl = adapter === 'fake' ? null : assertUrlAndPrivatePolicy(adapter, baseUrlInput, dataPolicy);
    const config: Record<string, unknown> = { ...(input.config ?? existing.config ?? {}) };
    if (input.pricing === null) delete config.pricing;
    else if (input.pricing) config.pricing = input.pricing;
    if (adapter === 'fake' && !config.pricing) {
      config.pricing = { version: 'fake-zero', currency: 'USD', inputPer1k: 0, outputPer1k: 0, perImage: 0, perAudioSecond: 0, perCharacter: 0 };
    }
    const proxy = prepareNetworkProxy(tenantId, existing.connection_key, input.networkProxy, dataPolicy, {
      metadata: (existing.config ?? {}).networkProxy,
      encrypted: existing.network_proxy_encrypted,
    });
    if (adapter === 'fake') {
      config.networkProxy = { mode: 'inherit' };
    } else {
      config.networkProxy = proxy.metadata;
    }
    const proxyEncrypted = adapter === 'fake' ? null : proxy.encrypted;
    const authType = input.authType ?? existing.auth_type;
    const baseUrlChanged = (existing.base_url ?? null) !== (baseUrl ?? null);
    const newSecret = input.secret?.trim() || null;
    const clearSecret = input.clearSecret === true;
    const masterKey = getConfig().APP_MASTER_KEY;

    let encrypted = existing.secret_encrypted;
    let hint = existing.secret_hint;
    let boundBaseUrl = existing.secret_bound_base_url;
    if (clearSecret) {
      encrypted = null;
      hint = null;
      boundBaseUrl = null;
    }
    if (baseUrlChanged && encrypted && !newSecret && !clearSecret) {
      // 旧密钥绑定旧地址，不得把旧密钥发往新地址。
      throw AppError.validation('修改 Base URL 时必须重新填写密钥（或显式 clearSecret）');
    }
    if (newSecret) {
      encrypted = encryptSecret(masterKey, newSecret, secretAad(tenantId, existing.connection_key, baseUrl));
      hint = maskSecretHint(newSecret);
      boundBaseUrl = baseUrl;
    }
    if (adapter === 'fake') {
      if (newSecret) throw AppError.validation('fake 适配器不需要密钥');
      // 切换到 fake 时清除旧密钥，避免残留密文继续显示“已配置密钥”。
      encrypted = null;
      hint = null;
      boundBaseUrl = null;
    } else if (authNeedsSecret(authType, config) && !encrypted) {
      throw AppError.validation('当前鉴权方式必须提供密钥');
    }

    const nextDisplayName = input.displayName ?? existing.display_name;
    const nextKind = input.kind ?? existing.kind;
    const nextAuthConfig = input.authConfig ?? existing.auth_config ?? {};
    const nextEnabled = input.enabled ?? existing.enabled;

    const upd = await client.query<ConnectionRecord>(
      `UPDATE connections SET
         display_name=$3, kind=$4, adapter=$5, base_url=$6, auth_type=$7, auth_config=$8,
         secret_encrypted=$9, secret_hint=$10, secret_bound_base_url=$11,
         declared_capabilities=$12, config=$13, data_policy=$14, enabled=$15, network_proxy_encrypted=$16,
         version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND version=$17 AND deleted_at IS NULL
       RETURNING *`,
      [
        tenantId,
        id,
        nextDisplayName,
        nextKind,
        adapter,
        baseUrl,
        authType,
        JSON.stringify(nextAuthConfig),
        encrypted,
        hint,
        boundBaseUrl,
        JSON.stringify(declared),
        JSON.stringify(config),
        JSON.stringify(dataPolicy),
        nextEnabled,
        proxyEncrypted,
        input.expectedVersion,
      ],
    );
    const row = upd.rows[0];
    if (!row) throw new AppError('VERSION_CONFLICT', '连接已被其他操作修改，请刷新后重试');
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'connection.update',
      targetType: 'connection',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        connectionKey: row.connection_key,
        adapter,
        declaredCapabilities: declared,
        secretRotated: !!newSecret,
        secretCleared: clearSecret,
        baseUrlChanged,
        enabled: nextEnabled,
        version: row.version,
      },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'connection.updated',
      aggregateType: 'connection',
      aggregateId: id,
      aggregateVersion: row.version,
      idempotencyKey: `connection-updated:${id}:${row.version}`,
      payload: {
        connectionId: id,
        connectionKey: row.connection_key,
        adapter,
        declaredCapabilities: declared,
        baseUrlChanged,
        secretRotated: !!newSecret,
        enabled: nextEnabled,
      },
    });
    return toConnectionView(row);
  });
}

/** 若连接被任意未删除路由引用（主连接或回退链），DELETE 返回 409 CONNECTION_IN_USE。 */
export async function findRoutesReferencingConnection(
  tenantId: string,
  connectionId: string,
): Promise<{ id: string; routeName: string }[]> {
  const { rows } = await query<{
    id: string;
    route_name: string;
    primary_connection_id: string;
    fallback_chain: unknown;
  }>(
    `SELECT id, route_name, primary_connection_id, fallback_chain
     FROM capability_routes WHERE tenant_id=$1 AND deleted_at IS NULL`,
    [tenantId],
  );
  return rows
    .filter((r) => {
      if (r.primary_connection_id === connectionId) return true;
      const chain = Array.isArray(r.fallback_chain) ? r.fallback_chain : [];
      return chain.some(
        (x) => x && typeof x === 'object' && (x as Record<string, unknown>).connectionId === connectionId,
      );
    })
    .map((r) => ({ id: r.id, routeName: r.route_name }));
}

export async function deleteConnection(
  tenantId: string,
  id: string,
  actor: { userId: string; correlationId?: string },
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`connection:${tenantId}:${id}`]);
    const cur = await client.query<ConnectionRecord>(
      `SELECT * FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, id],
    );
    const existing = cur.rows[0];
    if (!existing) throw new AppError('CONNECTION_NOT_FOUND', '连接不存在或已归档');
    const refs = await findRoutesReferencingConnection(tenantId, id);
    if (refs.length > 0) {
      throw new AppError(
        'CONNECTION_IN_USE',
        `连接仍被路由引用（${refs.map((r) => r.routeName).join('、')}），请先修改或删除对应路由`,
      );
    }
    const upd = await client.query<ConnectionRecord>(
      `UPDATE connections SET deleted_at=now(), enabled=false, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [tenantId, id],
    );
    const row = upd.rows[0]!;
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'connection.archive',
      targetType: 'connection',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { connectionKey: existing.connection_key, adapter: existing.adapter },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'connection.archived',
      aggregateType: 'connection',
      aggregateId: id,
      aggregateVersion: row.version,
      idempotencyKey: `connection-archived:${id}`,
      payload: { connectionId: id, connectionKey: existing.connection_key },
    });
  });
}

export function buildConnectionAuthRequest(
  connection: Pick<ConnectionRecord, 'auth_type' | 'auth_config'>,
  secret: string | null,
  rawUrl: string,
): { url: string; headers: Record<string, string> } {
  const headers: Record<string, string> = { Accept: 'application/json' };
  let urlStr = rawUrl;
  const authConfig = connection.auth_config ?? {};
  if (connection.auth_type === 'bearer' && secret) {
    headers.Authorization = `Bearer ${secret}`;
  } else if (connection.auth_type === 'api_key_header' && secret) {
    const name = typeof authConfig.headerName === 'string' && authConfig.headerName ? authConfig.headerName : 'X-API-Key';
    headers[name] = secret;
  } else if (connection.auth_type === 'api_key_query' && secret) {
    const name = typeof authConfig.queryParam === 'string' && authConfig.queryParam ? authConfig.queryParam : 'api_key';
    const u = new URL(rawUrl);
    u.searchParams.set(name, secret);
    urlStr = u.toString();
  } else if (connection.auth_type === 'basic' && secret) {
    headers.Authorization = `Basic ${Buffer.from(secret, 'utf8').toString('base64')}`;
  }
  return { url: urlStr, headers };
}

export async function testConnection(
  tenantId: string,
  id: string,
  input: { capabilityKey?: string; model?: string },
  actor?: { userId: string; correlationId?: string },
): Promise<ConnectionTestResultDTO> {
  const row = await mustGetConnection(tenantId, id);
  const declared = normalizeCapabilities(row.declared_capabilities);
  if (input.capabilityKey) {
    if (!declared.includes(input.capabilityKey) || !adapterSupportsCapability(row.adapter, input.capabilityKey)) {
      throw new AppError('CAPABILITY_NOT_FOUND', '该连接未声明或不支持指定能力');
    }
  }
  const started = Date.now();
  let result: ConnectionTestResultDTO;
  if (row.adapter === 'fake') {
    result = { ok: true, latencyMs: Math.max(1, Date.now() - started) };
  } else {
    let secret: string | null = null;
    try {
      secret = decryptConnectionSecret(tenantId, row);
      if (authNeedsSecret(row.auth_type, row.config ?? {}) && !secret) {
        result = { ok: false, latencyMs: Date.now() - started, errorCode: 'VALIDATION_ERROR' };
      } else if (!row.base_url) {
        result = { ok: false, latencyMs: Date.now() - started, errorCode: 'VALIDATION_ERROR' };
      } else {
        const base = row.base_url.replace(/\/+$/, '');
        const target = row.adapter === 'openai_compatible' ? `${base}/models` : base;
        const { url, headers } = buildConnectionAuthRequest(row, secret, target);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const dp = (row.data_policy ?? {}) as Record<string, unknown>;
          const localPolicy = localNetworkPolicyForUrl(url, dp, { allowQuery: new URL(url).search.length > 0 });
          // 与模型调用一致：优先使用连接分配代理，旧连接代理仅作回退；解析失败/已停用代理 fail-closed。
          const effective = await resolveEffectiveProxyForConnection(tenantId, row, null);
          const proxy = effective.proxy;
          const res = await safeFetch(url, {
            method: 'GET',
            headers,
            signal: controller.signal,
            timeoutMs: 5000,
            maxRedirects: 0,
            ...(localPolicy ? { localNetworkPolicy: localPolicy } : {}),
            proxy,
            allowAuthorization: true,
          });
          // 不读取/返回上游响应体。
          void res.body?.cancel().catch(() => undefined);
          if (res.status >= 200 && res.status < 400) {
            result = { ok: true, latencyMs: Date.now() - started };
          } else {
            const errorCode =
              res.status === 429 ? 'RATE_LIMITED' : res.status === 401 || res.status === 403 ? 'CONNECTION_DISABLED' : 'PROVIDER_UNAVAILABLE';
            result = { ok: false, latencyMs: Date.now() - started, errorCode };
          }
        } catch (err) {
          const aborted = err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted);
          result = {
            ok: false,
            latencyMs: Date.now() - started,
            errorCode: err instanceof AppError && (err.code === 'POLICY_DENIED' || err.code === 'PROXY_UNAVAILABLE')
              ? err.code
              : aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
          };
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (err) {
      result = {
        ok: false,
        latencyMs: Date.now() - started,
        errorCode: err instanceof AppError ? err.code : 'PROVIDER_UNAVAILABLE',
      };
    }
  }
  if (actor) {
    await writeAudit(queryPool(), {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'connection.test',
      targetType: 'connection',
      targetId: id,
      outcome: result.ok ? 'success' : 'failure',
      reasonCode: result.ok ? null : (result.errorCode ?? 'PROVIDER_UNAVAILABLE'),
      correlationId: actor.correlationId ?? null,
      metadata: {
        connectionKey: row.connection_key,
        adapter: row.adapter,
        capabilityKey: input.capabilityKey ?? null,
        ok: result.ok,
        latencyMs: result.latencyMs,
      },
    });
  }
  return result;
}

function queryPool(): Pick<pg.Pool, 'query'> {
  return { query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] };
}