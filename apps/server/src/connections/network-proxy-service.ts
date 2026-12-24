/**
 * M15.5.2 FIX-032..040：网络代理管理、模型路由代理分配、旧连接代理迁移、兼容订阅导入与 Mihomo 可选控制。
 *
 * 安全约束：
 *  - 凭据/订阅 URL/完整订阅内容只以 AES-256-GCM 密文落库，任何 API 不返回密文或明文凭据；
 *  - 代理解析失败、凭据解密失败、分配指向已删除/禁用代理时 fail-closed（抛 PROXY_UNAVAILABLE），绝不静默直连；
 *  - 本地/私网模型连接（processingLocation=local_only 且 allowPrivateNetwork）禁止分配代理；
 *  - 订阅抓取走 safeFetch（https + SSRF 校验 + 体积上限 + 超时），失败不覆盖已生效的旧 revision；
 *  - 订阅只导入 HTTP/SOCKS5 节点；vmess/ss/trojan 等仅记录为不支持摘要，不执行、不转换；
 *  - Mihomo 仅作为可选控制器客户端：默认关闭；仅允许内网/本机控制器地址、仅允许在 allowedGroups 内切换节点；
 *    第一阶段不自动拉起容器（Docker 不可用/未授权时为 BLOCKED，不伪装已运行）。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { AppError } from '../lib/errors.js';
import { encryptSecret, decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../config.js';
import { isKnownMetadataAddress, isKnownMetadataHost } from '../policy/local-network.js';
import { safeFetch } from '../lib/safe-http.js';
import { enqueueJob } from '../jobs/queue.js';
import {
  resolveConnectionProxy,
  normalizeProxyUrlForStorage,
  type OutboundProxy,
} from '../connections/network-proxy.js';
import type { ConnectionRecord } from '../connections/connection-service.js';

const PROXY_COLUMNS = `id, name, protocol, host, port, has_credential, endpoint_label, status,
  last_test_at, last_test_ok, latency_ms, last_error_code, last_error_message, source,
  source_subscription_id, source_node_key, created_at, updated_at`;

export interface NetworkProxyView {
  id: string;
  name: string;
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  hasCredential: boolean;
  endpointLabel: string;
  status: string;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  latencyMs: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  source: string;
  sourceSubscriptionId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProxyRow {
  id: string;
  tenant_id?: string;
  name: string;
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  credential_encrypted: string | null;
  has_credential: boolean;
  endpoint_label: string;
  status: string;
  last_test_at: Date | null;
  last_test_ok: boolean | null;
  latency_ms: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  source: string;
  source_subscription_id: string | null;
  source_node_key: string | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function proxyCredentialAad(tenantId: string, proxyId: string): string {
  return `${tenantId}:network-proxy:${proxyId}`;
}
function subscriptionUrlAad(tenantId: string, subscriptionId: string): string {
  return `${tenantId}:proxy-subscription-url:${subscriptionId}`;
}
function subscriptionProfileAad(tenantId: string, subscriptionId: string, revision: number): string {
  return `${tenantId}:proxy-subscription-profile:${subscriptionId}:${revision}`;
}
function mihomoSecretAad(tenantId: string): string {
  return `${tenantId}:mihomo-secret`;
}
function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}
function truncate(input: unknown, max: number): string {
  const s = typeof input === 'string' ? input : String(input ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function toProxyView(r: Record<string, unknown>): NetworkProxyView {
  return {
    id: String(r.id),
    name: String(r.name),
    protocol: r.protocol === 'socks5' ? 'socks5' : 'http',
    host: String(r.host),
    port: Number(r.port),
    hasCredential: r.has_credential === true,
    endpointLabel: String(r.endpoint_label),
    status: String(r.status),
    lastTestAt: r.last_test_at ? new Date(r.last_test_at as string | Date).toISOString() : null,
    lastTestOk: r.last_test_ok === null || r.last_test_ok === undefined ? null : r.last_test_ok === true,
    latencyMs: r.latency_ms === null || r.latency_ms === undefined ? null : Number(r.latency_ms),
    lastErrorCode: r.last_error_code ? String(r.last_error_code) : null,
    lastErrorMessage: r.last_error_message ? String(r.last_error_message) : null,
    source: String(r.source ?? 'manual'),
    sourceSubscriptionId: r.source_subscription_id ? String(r.source_subscription_id) : null,
    createdAt: new Date(r.created_at as string | Date).toISOString(),
    updatedAt: new Date(r.updated_at as string | Date).toISOString(),
  };
}

function assertProxyName(name: unknown): string {
  const s = typeof name === 'string' ? name.trim() : '';
  if (!s || s.length > 80 || /[\u0000-\u001f]/.test(s)) throw AppError.validation('代理名称需为 1-80 个字符且不含控制字符');
  return s;
}

function encryptCredential(tenantId: string, proxyId: string, username?: string, password?: string): string | null {
  if (!username && !password) return null;
  return encryptSecret(
    getConfig().APP_MASTER_KEY,
    JSON.stringify({ username: username ?? '', password: password ?? '' }),
    proxyCredentialAad(tenantId, proxyId),
  );
}

function decryptCredential(row: Pick<ProxyRow, 'tenant_id' | 'id' | 'credential_encrypted' | 'has_credential'>): { username?: string; password?: string } {
  if (!row.has_credential) return {};
  if (!row.credential_encrypted) {
    throw new AppError('PROXY_UNAVAILABLE', '代理已声明需要凭据但密文缺失', { retryable: false });
  }
  try {
    const raw = decryptSecret(getConfig().APP_MASTER_KEY, row.credential_encrypted, proxyCredentialAad(String(row.tenant_id ?? ''), row.id));
    const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
    return {
      ...(typeof parsed.username === 'string' && parsed.username ? { username: parsed.username } : {}),
      ...(typeof parsed.password === 'string' && parsed.password ? { password: parsed.password } : {}),
    };
  } catch {
    throw new AppError('PROXY_UNAVAILABLE', '代理凭据无法解密，请重新保存代理配置', { retryable: false });
  }
}

function outboundFromProxyRow(row: ProxyRow): OutboundProxy {
  if (row.deleted_at || row.status === 'disabled') {
    throw new AppError('PROXY_UNAVAILABLE', '代理已删除或已停用，拒绝回退直连', { retryable: false });
  }
  const cred = decryptCredential(row);
  return {
    protocol: row.protocol,
    host: row.host,
    port: Number(row.port),
    ...(cred.username !== undefined ? { username: cred.username } : {}),
    ...(cred.password !== undefined ? { password: cred.password } : {}),
    endpointLabel: row.endpoint_label,
  };
}

/* ---------------- 代理 CRUD ---------------- */

export async function listNetworkProxies(tenantId: string): Promise<NetworkProxyView[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT ${PROXY_COLUMNS} FROM network_proxies WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC`,
    [tenantId],
  );
  return rows.map(toProxyView);
}

export async function getNetworkProxy(tenantId: string, id: string): Promise<NetworkProxyView> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT ${PROXY_COLUMNS} FROM network_proxies WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, id],
  );
  if (!rows[0]) throw AppError.notFound('代理不存在');
  return toProxyView(rows[0]);
}

export async function createNetworkProxy(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: { name: string; protocol: 'http' | 'socks5'; url: string },
): Promise<NetworkProxyView> {
  const name = assertProxyName(input.name);
  if (input.protocol !== 'http' && input.protocol !== 'socks5') throw AppError.validation('代理协议仅支持 http 或 socks5');
  const { parsed } = normalizeProxyUrlForStorage({ protocol: input.protocol, url: String(input.url ?? '').trim() });
  const id = newId();
  const encrypted = encryptCredential(tenantId, id, parsed.username, parsed.password);
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO network_proxies(
         id, tenant_id, name, protocol, host, port, credential_encrypted, has_credential, endpoint_label, status, source
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'unknown','manual')`,
      [id, tenantId, name, parsed.protocol, parsed.host, parsed.port, encrypted, encrypted !== null, parsed.endpointLabel],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.create',
      targetType: 'network_proxy',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { protocol: parsed.protocol, endpointLabel: parsed.endpointLabel, hasCredential: encrypted !== null, source: 'manual' },
    });
  });
  return getNetworkProxy(tenantId, id);
}

export async function updateNetworkProxy(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  id: string,
  input: { name?: string; protocol?: 'http' | 'socks5'; url?: string; disabled?: boolean },
): Promise<NetworkProxyView> {
  const existing = await query<ProxyRow>(`SELECT * FROM network_proxies WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, id]);
  const row = existing.rows[0];
  if (!row) throw AppError.notFound('代理不存在');
  const name = input.name !== undefined ? assertProxyName(input.name) : row.name;
  let protocol = row.protocol;
  let host = row.host;
  let port = row.port;
  let endpointLabel = row.endpoint_label;
  let credentialEncrypted = row.credential_encrypted;
  let hasCredential = row.has_credential;
  if (input.url !== undefined) {
    const proto = input.protocol ?? row.protocol;
    if (proto !== 'http' && proto !== 'socks5') throw AppError.validation('代理协议仅支持 http 或 socks5');
    const { parsed } = normalizeProxyUrlForStorage({ protocol: proto, url: String(input.url ?? '').trim() });
    protocol = parsed.protocol;
    host = parsed.host;
    port = parsed.port;
    endpointLabel = parsed.endpointLabel;
    credentialEncrypted = encryptCredential(tenantId, id, parsed.username, parsed.password);
    hasCredential = credentialEncrypted !== null;
  }
  const nextStatus = input.disabled === true ? 'disabled' : input.disabled === false && row.status === 'disabled' ? 'unknown' : row.status;
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE network_proxies SET name=$3, protocol=$4, host=$5, port=$6, credential_encrypted=$7, has_credential=$8,
         endpoint_label=$9, status=$10, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [tenantId, id, name, protocol, host, port, credentialEncrypted, hasCredential, endpointLabel, nextStatus],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.update',
      targetType: 'network_proxy',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        name, protocol, endpointLabel, hasCredential, status: nextStatus,
        urlChanged: input.url !== undefined,
      },
    });
  });
  return getNetworkProxy(tenantId, id);
}

export async function deleteNetworkProxy(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  id: string,
): Promise<{ ok: true; id: string }> {
  const existing = await query<ProxyRow>(`SELECT * FROM network_proxies WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, id]);
  if (!existing.rows[0]) throw AppError.notFound('代理不存在');
  const assigned = await query<{ target_type: string; target_id: string }>(
    `SELECT target_type, target_id FROM network_proxy_assignments WHERE tenant_id=$1 AND proxy_id=$2`,
    [tenantId, id],
  );
  if (assigned.rows.length > 0) {
    throw new AppError('VALIDATION_ERROR', '该代理仍被分配使用，请先解除或改派后再删除', {
      details: { assignments: assigned.rows.slice(0, 20) },
    });
  }
  await withTransaction(async (client) => {
    await client.query(`UPDATE network_proxies SET deleted_at=now(), status='disabled', updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.delete',
      targetType: 'network_proxy',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { softDelete: true },
    });
  });
  return { ok: true, id };
}

export async function testNetworkProxy(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  id: string,
): Promise<{ ok: boolean; proxy: NetworkProxyView; latencyMs: number | null; errorCode: string | null; message: string }> {
  const res = await query<ProxyRow>(`SELECT * FROM network_proxies WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, id]);
  const row = res.rows[0];
  if (!row) throw AppError.notFound('代理不存在');
  let outbound: OutboundProxy;
  try {
    if (row.status === 'disabled') throw new AppError('PROXY_UNAVAILABLE', '代理已停用，无法测试', { retryable: false });
    outbound = outboundFromProxyRow(row);
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'PROXY_UNAVAILABLE';
    const message = truncate(err instanceof Error ? err.message : '代理配置不可用', 200);
    await query(
      `UPDATE network_proxies SET status='unhealthy', last_test_at=now(), last_test_ok=false, last_error_code=$3,
         last_error_message=$4, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
      [tenantId, id, code, message],
    );
    return { ok: false, proxy: await getNetworkProxy(tenantId, id), latencyMs: null, errorCode: code, message };
  }
  const testUrl = process.env.PILGRIM_PROXY_TEST_URL?.trim() || 'https://www.gstatic.com/generate_204';
  const startedAt = Date.now();
  let ok = false;
  let errorCode: string | null = null;
  let message = '代理连通性验证成功';
  try {
    const response = await safeFetch(testUrl, {
      method: 'GET',
      proxy: outbound,
      timeoutMs: Number(process.env.PILGRIM_PROXY_TEST_TIMEOUT_MS ?? 8000),
      maxBytes: 4096,
      maxRedirects: 0,
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      errorCode = 'PROXY_TEST_HTTP_ERROR';
      message = `代理测试请求返回 HTTP ${response.status}`;
    } else {
      ok = true;
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'PROXY_UNAVAILABLE';
    errorCode = code || 'PROXY_UNAVAILABLE';
    message = truncate(err instanceof Error ? err.message : '代理连通性验证失败', 200);
    // 清理可能包含代理凭据的错误文本（不应出现，但防御式脱敏）
    if (outbound.username) message = message.split(outbound.username).join('***');
    if (outbound.password) message = message.split(outbound.password).join('***');
  }
  const latencyMs = Date.now() - startedAt;
  await query(
    `UPDATE network_proxies SET status=$3, last_test_at=now(), last_test_ok=$4, latency_ms=$5,
       last_error_code=$6, last_error_message=$7, updated_at=now()
     WHERE tenant_id=$1 AND id=$2`,
    [tenantId, id, ok ? 'healthy' : 'unhealthy', ok, latencyMs, errorCode, ok ? null : message],
  );
  await writeAudit({ query: async (sql: string, params?: unknown[]) => query(sql, params as never) } as never, {
    tenantId,
    actorType: 'user',
    actorId: actor.userId,
    action: 'network.proxy.test',
    targetType: 'network_proxy',
    targetId: id,
    outcome: ok ? 'success' : 'failure',
    reasonCode: errorCode,
    correlationId: actor.correlationId ?? null,
    metadata: { ok, latencyMs, errorCode },
  }).catch(() => undefined);
  return { ok, proxy: await getNetworkProxy(tenantId, id), latencyMs, errorCode, message };
}

/* ---------------- 分配（连接/模型路由）与运行时解析 ---------------- */

export type ProxyAssignmentTarget = 'connection' | 'model_route';

export interface ProxyAssignmentView {
  id: string;
  targetType: ProxyAssignmentTarget;
  targetId: string;
  mode: 'direct' | 'proxy';
  proxyId: string | null;
  proxyName: string | null;
  endpointLabel: string | null;
  updatedAt: string;
}

export async function listProxyAssignments(tenantId: string): Promise<ProxyAssignmentView[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT a.id, a.target_type, a.target_id, a.mode, a.proxy_id, p.name AS proxy_name, p.endpoint_label, a.updated_at
     FROM network_proxy_assignments a
     LEFT JOIN network_proxies p ON p.id=a.proxy_id AND p.tenant_id=a.tenant_id
     WHERE a.tenant_id=$1 ORDER BY a.updated_at DESC`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    targetType: r.target_type === 'model_route' ? 'model_route' : 'connection',
    targetId: String(r.target_id),
    mode: r.mode === 'proxy' ? 'proxy' : 'direct',
    proxyId: r.proxy_id ? String(r.proxy_id) : null,
    proxyName: r.proxy_name ? String(r.proxy_name) : null,
    endpointLabel: r.endpoint_label ? String(r.endpoint_label) : null,
    updatedAt: new Date(r.updated_at as string | Date).toISOString(),
  }));
}

export async function setProxyAssignment(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: { targetType: ProxyAssignmentTarget; targetId: string; mode: 'direct' | 'proxy'; proxyId?: string | null },
): Promise<ProxyAssignmentView> {
  if (input.targetType !== 'connection' && input.targetType !== 'model_route') throw AppError.validation('targetType 仅支持 connection 或 model_route');
  if (input.mode !== 'direct' && input.mode !== 'proxy') throw AppError.validation('mode 仅支持 direct 或 proxy');
  if (input.mode === 'proxy' && !input.proxyId) throw AppError.validation('mode=proxy 必须提供 proxyId');
  if (input.mode === 'direct' && input.proxyId) throw AppError.validation('mode=direct 不允许提供 proxyId');

  let localOnlyBlocked = false;
  if (input.targetType === 'connection') {
    const c = await query<{ data_policy: Record<string, unknown> | null }>(
      `SELECT data_policy FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [tenantId, input.targetId],
    );
    if (!c.rows[0]) throw AppError.notFound('目标连接不存在');
    const dp = c.rows[0].data_policy ?? {};
    localOnlyBlocked = String(dp.processingLocation ?? '') === 'local_only' && dp.allowPrivateNetwork === true;
  } else {
    const r = await query<{ id: string }>(
      `SELECT r.id FROM capability_routes r WHERE r.tenant_id=$1 AND r.id=$2 AND r.deleted_at IS NULL`,
      [tenantId, input.targetId],
    );
    if (!r.rows[0]) throw AppError.notFound('目标模型路由不存在');
    const c = await query<{ data_policy: Record<string, unknown> | null }>(
      `SELECT c.data_policy FROM capability_routes r JOIN connections c ON c.id=r.primary_connection_id AND c.tenant_id=r.tenant_id
       WHERE r.tenant_id=$1 AND r.id=$2`,
      [tenantId, input.targetId],
    );
    const dp = c.rows[0]?.data_policy ?? {};
    localOnlyBlocked = String(dp.processingLocation ?? '') === 'local_only' && dp.allowPrivateNetwork === true;
  }
  if (input.mode === 'proxy' && localOnlyBlocked) {
    throw new AppError('POLICY_DENIED', '本地/私网模型连接或路由禁止分配网络代理，避免私有数据经代理外送');
  }
  if (input.mode === 'proxy' && input.proxyId) {
    const p = await query<{ id: string }>(
      `SELECT id FROM network_proxies WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL AND status <> 'disabled'`,
      [tenantId, input.proxyId],
    );
    if (!p.rows[0]) throw new AppError('VALIDATION_ERROR', '指定代理不存在、已删除或已停用');
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO network_proxy_assignments(id, tenant_id, target_type, target_id, mode, proxy_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now(),now())
       ON CONFLICT (tenant_id, target_type, target_id) DO UPDATE SET
         mode=EXCLUDED.mode, proxy_id=EXCLUDED.proxy_id, updated_at=now()`,
      [newId(), tenantId, input.targetType, input.targetId, input.mode, input.mode === 'proxy' ? input.proxyId : null],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.assignment.set',
      targetType: input.targetType === 'connection' ? 'connection' : 'capability_route',
      targetId: input.targetId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { mode: input.mode, proxyId: input.mode === 'proxy' ? input.proxyId : null },
    });
  });
  const all = await listProxyAssignments(tenantId);
  return all.find((a) => a.targetType === input.targetType && a.targetId === input.targetId)!;
}

export async function removeProxyAssignment(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  targetType: ProxyAssignmentTarget,
  targetId: string,
): Promise<{ ok: true; removed: number }> {
  let removed = 0;
  await withTransaction(async (client) => {
    const del = await client.query(
      `DELETE FROM network_proxy_assignments WHERE tenant_id=$1 AND target_type=$2 AND target_id=$3`,
      [tenantId, targetType, targetId],
    );
    removed = del.rowCount ?? 0;
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.assignment.remove',
      targetType: targetType === 'connection' ? 'connection' : 'capability_route',
      targetId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { removed },
    });
  });
  return { ok: true, removed };
}

export interface EffectiveProxyResolution {
  proxy: OutboundProxy | null;
  source: 'route_assignment' | 'connection_assignment' | 'legacy_connection' | 'inherit';
}

async function resolveAssignedProxy(tenantId: string, targetType: ProxyAssignmentTarget, targetId: string): Promise<
  | { mode: 'direct' }
  | { mode: 'proxy'; proxy: OutboundProxy; proxyId: string }
  | null
> {
  let rows: Array<Record<string, unknown>>;
  try {
    const res = await query<Record<string, unknown>>(
      `SELECT a.mode, a.proxy_id, p.id AS p_id, p.tenant_id AS p_tenant_id, p.name, p.protocol, p.host, p.port,
              p.credential_encrypted, p.has_credential, p.endpoint_label, p.status AS p_status, p.deleted_at AS p_deleted_at
       FROM network_proxy_assignments a
       LEFT JOIN network_proxies p ON p.id=a.proxy_id AND p.tenant_id=a.tenant_id
       WHERE a.tenant_id=$1 AND a.target_type=$2 AND a.target_id=$3`,
      [tenantId, targetType, targetId],
    );
    rows = res.rows;
  } catch (err) {
    // 迁移前旧库兼容：仅当表不存在时回退旧连接级解析；其他数据库错误 fail-closed。
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === '42P01') return null;
    throw new AppError('PROXY_UNAVAILABLE', '代理分配读取失败，拒绝直连回退', { retryable: false });
  }
  const a = rows[0];
  if (!a) return null;
  if (a.mode === 'direct') return { mode: 'direct' };
  if (!a.p_id || a.p_deleted_at) {
    throw new AppError('PROXY_UNAVAILABLE', '分配的网络代理不存在或已删除，拒绝回退直连', { retryable: false });
  }
  if (a.p_status === 'disabled') {
    throw new AppError('PROXY_UNAVAILABLE', '分配的网络代理已停用，拒绝回退直连', { retryable: false });
  }
  const proxyRow = {
    tenant_id: String(a.p_tenant_id),
    id: String(a.p_id),
    credential_encrypted: (a.credential_encrypted as string | null) ?? null,
    has_credential: a.has_credential === true,
  };
  const cred = decryptCredential(proxyRow as never);
  const proxy: OutboundProxy = {
    protocol: a.protocol === 'socks5' ? 'socks5' : 'http',
    host: String(a.host),
    port: Number(a.port),
    ...(cred.username !== undefined ? { username: cred.username } : {}),
    ...(cred.password !== undefined ? { password: cred.password } : {}),
    endpointLabel: String(a.endpoint_label),
  };
  return { mode: 'proxy', proxy, proxyId: String(a.p_id) };
}

/**
 * 生效代理解析（模型连接调用时使用）：
 * 1) 模型路由分配（model_route） > 2) 连接分配（connection） > 3) 旧连接级 networkProxy 配置 > 4) 部署默认/直连。
 * 任一已配置代理无法解析/解密/已停用均 fail-closed，不静默直连。
 */
export async function resolveEffectiveProxyForConnection(
  tenantId: string,
  conn: Pick<ConnectionRecord, 'id' | 'tenant_id' | 'connection_key' | 'config' | 'data_policy' | 'network_proxy_encrypted'>,
  routeId?: string | null,
): Promise<EffectiveProxyResolution> {
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  const localPrivate = String(dp.processingLocation ?? '') === 'local_only' && dp.allowPrivateNetwork === true;
  if (routeId) {
    const routeAssigned = await resolveAssignedProxy(tenantId, 'model_route', routeId);
    if (routeAssigned) {
      if (routeAssigned.mode === 'direct') return { proxy: null, source: 'route_assignment' };
      if (localPrivate) throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站', { retryable: false });
      return { proxy: routeAssigned.proxy, source: 'route_assignment' };
    }
  }
  const connAssigned = await resolveAssignedProxy(tenantId, 'connection', conn.id);
  if (connAssigned) {
    if (connAssigned.mode === 'direct') return { proxy: null, source: 'connection_assignment' };
    if (localPrivate) throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站', { retryable: false });
    return { proxy: connAssigned.proxy, source: 'connection_assignment' };
  }
  const legacy = resolveConnectionProxy(conn as never);
  return { proxy: legacy, source: legacy ? 'legacy_connection' : 'inherit' };
}

/* ---------------- 旧连接级代理配置迁移（增量、幂等、可回滚；不改旧列） ---------------- */

export async function previewLegacyProxyMigration(tenantId: string): Promise<{
  items: Array<{
    connectionId: string;
    displayName: string;
    connectionKey: string;
    legacyMode: string;
    legacyProtocol: string | null;
    legacyEndpointLabel: string | null;
    hasEncryptedCredential: boolean;
    alreadyMigrated: boolean;
    migrationStatus: string | null;
    migratable: boolean;
    skipReason: string | null;
  }>;
  summary: { total: number; migratable: number; alreadyMigrated: number; skipped: number };
}> {
  const { rows } = await query<{
    id: string; display_name: string; connection_key: string; config: Record<string, unknown> | null;
    network_proxy_encrypted: string | null; data_policy: Record<string, unknown> | null;
  }>(
    `SELECT id, display_name, connection_key, config, network_proxy_encrypted, data_policy
     FROM connections WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at ASC`,
    [tenantId],
  );
  const mig = await query<{ connection_id: string; status: string }>(
    `SELECT connection_id, status FROM network_proxy_migrations WHERE tenant_id=$1`,
    [tenantId],
  );
  const migMap = new Map(mig.rows.map((m) => [m.connection_id, m.status]));
  const items = rows.map((c) => {
    const proxyMeta = ((c.config ?? {}) as Record<string, unknown>).networkProxy as Record<string, unknown> | undefined;
    const legacyMode = typeof proxyMeta?.mode === 'string' ? proxyMeta.mode : 'inherit';
    const legacyProtocol = typeof proxyMeta?.protocol === 'string' ? proxyMeta.protocol : null;
    const legacyEndpointLabel = typeof proxyMeta?.endpointLabel === 'string' ? proxyMeta.endpointLabel : null;
    const hasEncryptedCredential = Boolean(c.network_proxy_encrypted);
    const status = migMap.get(c.id) ?? null;
    const dp = c.data_policy ?? {};
    const localPrivate = String(dp.processingLocation ?? '') === 'local_only' && dp.allowPrivateNetwork === true;
    let skipReason: string | null = null;
    if (migMap.has(c.id)) skipReason = `already_${status}`;
    else if (legacyMode !== 'proxy') skipReason = `legacy_mode_${legacyMode}`;
    else if (!c.network_proxy_encrypted) skipReason = 'missing_encrypted_proxy';
    else if (localPrivate) skipReason = 'local_private_connection_forbidden_proxy';
    return {
      connectionId: c.id,
      displayName: c.display_name,
      connectionKey: c.connection_key,
      legacyMode,
      legacyProtocol,
      legacyEndpointLabel,
      hasEncryptedCredential,
      alreadyMigrated: migMap.has(c.id),
      migrationStatus: status,
      migratable: skipReason === null,
      skipReason,
    };
  });
  return {
    items,
    summary: {
      total: items.length,
      migratable: items.filter((i) => i.migratable).length,
      alreadyMigrated: items.filter((i) => i.alreadyMigrated).length,
      skipped: items.filter((i) => !i.migratable && !i.alreadyMigrated).length,
    },
  };
}

async function decryptLegacyConnectionProxy(
  tenantId: string,
  connectionKey: string,
  encrypted: string,
  protocolHint: string | null,
): Promise<OutboundProxy> {
  const { proxyAad } = await import('../connections/network-proxy.js');
  const plain = decryptSecret(getConfig().APP_MASTER_KEY, encrypted, proxyAad(tenantId, connectionKey));
  const expected = protocolHint === 'socks5' ? 'socks5' : protocolHint === 'http' ? 'http' : undefined;
  // 复用统一解析：normalizeProxyUrlForStorage 要求 protocol；若旧明文未带协议则按 expected 尝试。
  let raw = plain;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (!expected) throw new Error('legacy proxy url missing protocol');
    raw = `${expected}://${raw}`;
  }
  const declared = expected ?? (raw.toLowerCase().startsWith('socks5://') ? 'socks5' : 'http');
  try {
    return normalizeProxyUrlForStorage({ protocol: declared, url: raw }).parsed;
  } catch (err) {
    if (err instanceof AppError) throw new AppError('PROXY_UNAVAILABLE', '旧代理配置 URL 无效，无法迁移', { retryable: false });
    throw err;
  }
}

export async function applyLegacyProxyMigration(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: { connectionIds?: string[]; confirm: boolean },
): Promise<{
  applied: Array<{ connectionId: string; migrationId: string; proxyId: string; endpointLabel: string }>;
  skipped: Array<{ connectionId: string; reason: string }>;
}> {
  if (input.confirm !== true) throw new AppError('CONFIRMATION_REQUIRED', '迁移旧连接代理需要显式 confirm=true');
  const preview = await previewLegacyProxyMigration(tenantId);
  const wanted = input.connectionIds && input.connectionIds.length > 0 ? new Set(input.connectionIds) : null;
  const applied: Array<{ connectionId: string; migrationId: string; proxyId: string; endpointLabel: string }> = [];
  const skipped: Array<{ connectionId: string; reason: string }> = [];
  for (const item of preview.items) {
    if (wanted && !wanted.has(item.connectionId)) continue;
    if (item.alreadyMigrated) {
      skipped.push({ connectionId: item.connectionId, reason: `already_${item.migrationStatus}` });
      continue;
    }
    if (!item.migratable) {
      skipped.push({ connectionId: item.connectionId, reason: item.skipReason ?? 'not_migratable' });
      continue;
    }
    const connRes = await query<{
      id: string; connection_key: string; display_name: string; config: Record<string, unknown> | null;
      network_proxy_encrypted: string | null; data_policy: Record<string, unknown> | null;
    }>(
      `SELECT id, connection_key, display_name, config, network_proxy_encrypted, data_policy
       FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [tenantId, item.connectionId],
    );
    const conn = connRes.rows[0];
    if (!conn || !conn.network_proxy_encrypted) {
      skipped.push({ connectionId: item.connectionId, reason: 'missing_encrypted_proxy' });
      continue;
    }
    const proxyMeta = ((conn.config ?? {}) as Record<string, unknown>).networkProxy as Record<string, unknown> | undefined;
    let parsed: OutboundProxy;
    try {
      parsed = await decryptLegacyConnectionProxy(
        tenantId,
        conn.connection_key,
        conn.network_proxy_encrypted,
        typeof proxyMeta?.protocol === 'string' ? proxyMeta.protocol : null,
      );
    } catch (err) {
      skipped.push({ connectionId: item.connectionId, reason: err instanceof Error ? err.message.slice(0, 80) : 'decrypt_failed' });
      continue;
    }
    try {
      const result = await withTransaction(async (client) => {
        const proxyId = newId();
        const encrypted = encryptCredential(tenantId, proxyId, parsed.username, parsed.password);
        await client.query(
          `INSERT INTO network_proxies(
             id, tenant_id, name, protocol, host, port, credential_encrypted, has_credential, endpoint_label, status, source
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'unknown','legacy_migration')`,
          [proxyId, tenantId, truncate(`迁移：${conn.display_name}`, 80), parsed.protocol, parsed.host, parsed.port, encrypted, encrypted !== null, parsed.endpointLabel],
        );
        await client.query(
          `INSERT INTO network_proxy_assignments(id, tenant_id, target_type, target_id, mode, proxy_id, created_at, updated_at)
           VALUES ($1,$2,'connection',$3,'proxy',$4,now(),now())
           ON CONFLICT (tenant_id, target_type, target_id) DO UPDATE SET mode='proxy', proxy_id=EXCLUDED.proxy_id, updated_at=now()`,
          [newId(), tenantId, conn.id, proxyId],
        );
        const migrationId = newId();
        await client.query(
          `INSERT INTO network_proxy_migrations(id, tenant_id, connection_id, proxy_id, legacy_metadata, status, reason, applied_at)
           VALUES ($1,$2,$3,$4,$5::jsonb,'applied',$6,now())
           ON CONFLICT (tenant_id, connection_id) DO UPDATE SET
             proxy_id=EXCLUDED.proxy_id, status='applied', reason=EXCLUDED.reason, applied_at=now(), rolled_back_at=NULL`,
          [
            migrationId, tenantId, conn.id, proxyId,
            JSON.stringify({
              legacyMode: proxyMeta?.mode ?? 'proxy',
              legacyProtocol: proxyMeta?.protocol ?? null,
              legacyEndpointLabel: proxyMeta?.endpointLabel ?? parsed.endpointLabel,
              legacyConfigRetained: true,
            }),
            'legacy connection proxy migrated to network_proxies + assignment; legacy column untouched for rollback',
          ],
        );
        await writeAudit(client, {
          tenantId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'network.proxy.legacy_migration.apply',
          targetType: 'connection',
          targetId: conn.id,
          outcome: 'success',
          correlationId: actor.correlationId ?? null,
          metadata: { migrationId, proxyId, endpointLabel: parsed.endpointLabel, legacyConfigRetained: true },
        });
        return { migrationId, proxyId };
      });
      applied.push({ connectionId: conn.id, migrationId: result.migrationId, proxyId: result.proxyId, endpointLabel: parsed.endpointLabel });
    } catch (err) {
      skipped.push({ connectionId: conn.id, reason: truncate(err instanceof Error ? err.message : 'migration_failed', 100) });
    }
  }
  return { applied, skipped };
}

export async function rollbackLegacyProxyMigration(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  migrationId: string,
): Promise<{ ok: true; migrationId: string; connectionId: string; restored: 'legacy_connection_proxy' }> {
  const res = await query<{ id: string; connection_id: string; proxy_id: string | null; status: string }>(
    `SELECT id, connection_id, proxy_id, status FROM network_proxy_migrations WHERE tenant_id=$1 AND id=$2`,
    [tenantId, migrationId],
  );
  const m = res.rows[0];
  if (!m) throw AppError.notFound('迁移记录不存在');
  if (m.status === 'rolled_back') {
    return { ok: true, migrationId: m.id, connectionId: m.connection_id, restored: 'legacy_connection_proxy' };
  }
  await withTransaction(async (client) => {
    await client.query(
      `DELETE FROM network_proxy_assignments WHERE tenant_id=$1 AND target_type='connection' AND target_id=$2`,
      [tenantId, m.connection_id],
    );
    await client.query(
      `UPDATE network_proxy_migrations SET status='rolled_back', rolled_back_at=now(), reason='rolled back; assignment removed; legacy connection proxy config retained'
       WHERE tenant_id=$1 AND id=$2`,
      [tenantId, migrationId],
    );
    if (m.proxy_id) {
      const refs = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM network_proxy_assignments WHERE tenant_id=$1 AND proxy_id=$2`,
        [tenantId, m.proxy_id],
      );
      if (Number(refs.rows[0]?.n ?? 0) === 0) {
        await client.query(
          `UPDATE network_proxies SET deleted_at=now(), status='disabled', updated_at=now()
           WHERE tenant_id=$1 AND id=$2 AND source='legacy_migration' AND deleted_at IS NULL`,
          [tenantId, m.proxy_id],
        );
      }
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.legacy_migration.rollback',
      targetType: 'connection',
      targetId: m.connection_id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { migrationId, restoredLegacyConnectionProxy: true },
    });
  });
  return { ok: true, migrationId: m.id, connectionId: m.connection_id, restored: 'legacy_connection_proxy' };
}

/* ---------------- 兼容订阅解析与导入 ---------------- */

export type SubscriptionNodeHandling = 'direct_proxy' | 'mihomo_node' | 'unsupported';

export interface ParsedSubscriptionNode {
  name: string;
  rawType: string;
  protocol: 'http' | 'socks5' | null;
  server: string | null;
  port: number | null;
  username?: string;
  password?: string;
  supported: boolean;
  unsupportedReason?: string;
  /** 区分 Pilgrim 直接导入的 HTTP/SOCKS5 与交给独立 Mihomo 处理的其他协议节点。 */
  handling?: SubscriptionNodeHandling;
  mihomoManaged?: boolean;
  directImportable?: boolean;
}

export interface ParsedSubscriptionContent {
  format: 'clash_yaml' | 'vmess_base64' | 'nodes_json';
  nodes: ParsedSubscriptionNode[];
  summary: {
    total: number;
    supported: number;
    unsupported: number;
    unsupportedTypes: Record<string, number>;
    directImportable: number;
    mihomoManaged: number;
    mihomoManagedTypes: Record<string, number>;
  };
}

function isForbiddenNodeHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (isKnownMetadataHost(h) || isKnownMetadataAddress(h)) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '0.0.0.0' || h === '::') return true;
  const family = net.isIP(h);
  if (family === 4) {
    const parts = h.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
    if (a === 0 || a !== undefined && a >= 224) return true;
  }
  if (family === 6) {
    const low = h.toLowerCase();
    if (low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:')) return true;
    if (low.startsWith('::ffff:')) return isForbiddenNodeHost(low.slice('::ffff:'.length));
  }
  return false;
}

function normalizeSupportedProtocol(raw: unknown): 'http' | 'socks5' | null {
  const t = String(raw ?? '').trim().toLowerCase();
  if (t === 'http' || t === 'https') return 'http';
  if (t === 'socks5' || t === 'socks' || t === 'socks5h') return 'socks5';
  return null;
}

function safeNodePort(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function parseProxyUrlNode(uri: string, index: number): ParsedSubscriptionNode {
  const rawType = (uri.split('://')[0] ?? 'unknown').toLowerCase();
  const protocol = normalizeSupportedProtocol(rawType);
  if (!protocol) {
    let name = `node-${index + 1}`;
    try {
      if (rawType === 'vmess') {
        const json = JSON.parse(Buffer.from(uri.slice('vmess://'.length), 'base64').toString('utf8')) as { ps?: string };
        if (json.ps) name = String(json.ps).slice(0, 80);
      }
    } catch { /* ignore */ }
    return { name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: `unsupported_protocol_${rawType}` };
  }
  try {
    const normalized = uri.replace(/^socks:\/\//i, 'socks5://').replace(/^socks5h:\/\//i, 'socks5://');
    const u = new URL(normalized);
    const server = u.hostname.replace(/^\[|\]$/g, '');
    const port = safeNodePort(u.port);
    const name = decodeURIComponent(u.hash.replace(/^#/, '')) || `node-${index + 1}`;
    if (!server || !port) {
      return { name: name.slice(0, 80), rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'invalid_endpoint' };
    }
    if (isForbiddenNodeHost(server)) {
      return { name: name.slice(0, 80), rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'forbidden_private_or_metadata_host' };
    }
    return {
      name: name.slice(0, 80), rawType, protocol, server, port,
      ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
      ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
      supported: true,
    };
  } catch {
    return { name: `node-${index + 1}`, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'invalid_uri' };
  }
}

function stripYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
  }
  const commentIdx = s.indexOf(' #');
  return (commentIdx >= 0 ? s.slice(0, commentIdx) : s).trim();
}

/** 轻量 Clash YAML proxies 解析器（不引入新依赖）：只读取顶层 proxies 列表的 http/socks5 字段。 */
function parseClashYamlProxies(content: string): ParsedSubscriptionNode[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const nodes: ParsedSubscriptionNode[] = [];
  let inProxies = false;
  let current: Record<string, string> | null = null;
  const flush = () => {
    if (!current) return;
    const rawType = (current.type ?? '').toLowerCase();
    const protocol = normalizeSupportedProtocol(rawType);
    const server = (current.server ?? '').replace(/^\[|\]$/g, '');
    const port = safeNodePort(current.port);
    const name = (current.name ?? `node-${nodes.length + 1}`).slice(0, 80);
    if (!protocol) {
      nodes.push({ name, rawType: rawType || 'unknown', protocol: null, server: null, port: null, supported: false, unsupportedReason: `unsupported_protocol_${rawType || 'unknown'}` });
    } else if (!server || !port) {
      nodes.push({ name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'invalid_endpoint' });
    } else if (isForbiddenNodeHost(server)) {
      nodes.push({ name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'forbidden_private_or_metadata_host' });
    } else {
      nodes.push({
        name, rawType, protocol, server, port, supported: true,
        ...(current.username ? { username: current.username } : {}),
        ...(current.password ? { password: current.password } : {}),
      });
    }
    current = null;
  };
  for (const line of lines) {
    if (!inProxies) {
      if (/^proxies:\s*$/.test(line) || /^Proxy:\s*$/.test(line)) inProxies = true;
      continue;
    }
    if (/^\S/.test(line) && !/^\s*-/.test(line)) {
      flush();
      break;
    }
    if (/^\s*-\s+/.test(line)) {
      flush();
      current = {};
      const rest = line.replace(/^\s*-\s+/, '');
      const m = rest.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) current[m[1]!] = stripYamlScalar(m[2] ?? '');
      else { current = null; }
      continue;
    }
    const kv = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv && current) current[kv[1]!] = stripYamlScalar(kv[2] ?? '');
  }
  flush();
  return nodes;
}

function parseNodesJson(content: string): ParsedSubscriptionNode[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  let list: unknown[] = [];
  if (Array.isArray(parsed)) list = parsed;
  else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.nodes)) list = obj.nodes;
    else if (Array.isArray(obj.proxies)) list = obj.proxies;
    else return [];
  } else return [];
  const nodes: ParsedSubscriptionNode[] = [];
  for (let i = 0; i < list.length && i < 500; i++) {
    const item = list[i];
    if (typeof item === 'string') {
      nodes.push(parseProxyUrlNode(item, i));
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const rawType = String(o.type ?? o.protocol ?? o.rawType ?? 'unknown').toLowerCase();
    const protocol = normalizeSupportedProtocol(rawType);
    const server = String(o.server ?? o.host ?? o.address ?? '').trim().replace(/^\[|\]$/g, '');
    const port = safeNodePort(o.port);
    const name = String(o.name ?? o.ps ?? `node-${i + 1}`).slice(0, 80);
    if (!protocol) {
      nodes.push({ name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: `unsupported_protocol_${rawType}` });
    } else if (!server || !port) {
      nodes.push({ name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'invalid_endpoint' });
    } else if (isForbiddenNodeHost(server)) {
      nodes.push({ name, rawType, protocol: null, server: null, port: null, supported: false, unsupportedReason: 'forbidden_private_or_metadata_host' });
    } else {
      nodes.push({
        name, rawType, protocol, server, port, supported: true,
        ...(typeof o.username === 'string' && o.username ? { username: o.username } : {}),
        ...(typeof o.password === 'string' && o.password ? { password: o.password } : {}),
      });
    }
  }
  return nodes;
}

const MIHOMO_NATIVE_PROTOCOLS = new Set([
  'vmess', 'vless', 'trojan', 'ss', 'ssr', 'hysteria', 'hysteria2', 'hy2', 'tuic',
  'wireguard', 'snell', 'ssh', 'anytls', 'mieru', 'naive', 'juicity',
]);

function classifySubscriptionNode(n: ParsedSubscriptionNode): ParsedSubscriptionNode {
  if (n.supported && n.protocol) {
    return { ...n, handling: 'direct_proxy', directImportable: true, mihomoManaged: false };
  }
  const reason = String(n.unsupportedReason ?? '');
  const rawType = String(n.rawType ?? '').toLowerCase();
  if (reason.startsWith('unsupported_protocol_') && MIHOMO_NATIVE_PROTOCOLS.has(rawType)) {
    return {
      ...n,
      handling: 'mihomo_node',
      directImportable: false,
      mihomoManaged: true,
    };
  }
  return { ...n, handling: 'unsupported', directImportable: false, mihomoManaged: false };
}

function summarizeNodes(format: ParsedSubscriptionContent['format'], rawNodes: ParsedSubscriptionNode[]): ParsedSubscriptionContent {
  const nodes = rawNodes.map(classifySubscriptionNode);
  const unsupportedTypes: Record<string, number> = {};
  const mihomoManagedTypes: Record<string, number> = {};
  for (const n of nodes) {
    if (!n.supported) unsupportedTypes[n.rawType] = (unsupportedTypes[n.rawType] ?? 0) + 1;
    if (n.mihomoManaged) mihomoManagedTypes[n.rawType] = (mihomoManagedTypes[n.rawType] ?? 0) + 1;
  }
  return {
    format,
    nodes,
    summary: {
      total: nodes.length,
      supported: nodes.filter((n) => n.supported).length,
      unsupported: nodes.filter((n) => !n.supported).length,
      unsupportedTypes,
      directImportable: nodes.filter((n) => n.directImportable === true).length,
      mihomoManaged: nodes.filter((n) => n.mihomoManaged === true).length,
      mihomoManagedTypes,
    },
  };
}

/** 纯函数解析器（可离线单测）：支持 auto / clash_yaml / vmess_base64 / nodes_json。 */
export function parseSubscriptionContent(
  rawContent: string,
  declared: 'auto' | ParsedSubscriptionContent['format'] = 'auto',
): ParsedSubscriptionContent {
  const content = String(rawContent ?? '').replace(/^\uFEFF/, '').trim();
  if (!content) throw new AppError('VALIDATION_ERROR', '订阅内容为空');
  if (content.length > 2_000_000) throw new AppError('VALIDATION_ERROR', '订阅内容超过 2MB 上限');
  const tryJson = () => parseNodesJson(content);
  const tryYaml = () => {
    if (!/^proxies:\s*$/m.test(content) && !/^Proxy:\s*$/m.test(content)) return null;
    return parseClashYamlProxies(content);
  };
  const tryBase64 = () => {
    const compact = content.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) || compact.length < 8) return null;
    try {
      const decoded = Buffer.from(compact.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8').trim();
      if (!decoded) return null;
      const lines = decoded.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (!lines.some((l) => /^[a-z0-9+.-]+:\/\//i.test(l))) return null;
      return lines.slice(0, 500).map((l, i) => parseProxyUrlNode(l, i));
    } catch {
      return null;
    }
  };
  if (declared === 'nodes_json') {
    const nodes = tryJson();
    if (!nodes) throw new AppError('VALIDATION_ERROR', 'nodes_json 订阅内容不是合法 JSON');
    return summarizeNodes('nodes_json', nodes);
  }
  if (declared === 'clash_yaml') {
    return summarizeNodes('clash_yaml', parseClashYamlProxies(content));
  }
  if (declared === 'vmess_base64') {
    const nodes = tryBase64();
    if (!nodes) throw new AppError('VALIDATION_ERROR', 'vmess_base64 内容无法解码为节点链接');
    return summarizeNodes('vmess_base64', nodes);
  }
  // auto
  if (content.startsWith('{') || content.startsWith('[')) {
    const json = tryJson();
    if (json) return summarizeNodes('nodes_json', json);
  }
  const yaml = tryYaml();
  if (yaml) return summarizeNodes('clash_yaml', yaml);
  const b64 = tryBase64();
  if (b64) return summarizeNodes('vmess_base64', b64);
  throw new AppError('VALIDATION_ERROR', '无法识别订阅格式（支持 clash_yaml / vmess_base64 / nodes_json）');
}

function subscriptionUrlHint(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return 'https://invalid/…';
  }
}

function assertSubscriptionUrl(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw AppError.validation('订阅 URL 格式不正确');
  }
  if (u.protocol !== 'https:') throw new AppError('POLICY_DENIED', '订阅 URL 仅允许 https');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isKnownMetadataHost(host) || isKnownMetadataAddress(host)) throw new AppError('POLICY_DENIED', '订阅 URL 禁止指向元数据/管理地址');
  if (isForbiddenNodeHost(host)) throw new AppError('POLICY_DENIED', '订阅 URL 禁止指向本机/私网/链路本地地址');
  return u.toString();
}

export interface SubscriptionView {
  id: string;
  name: string;
  urlHint: string;
  format: string;
  status: string;
  activeRevisionId: string | null;
  activeRevision: number | null;
  nodeCount: number;
  supportedNodeCount: number;
  unsupportedNodeCount: number;
  directImportableNodeCount: number;
  mihomoManagedNodeCount: number;
  unsupportedTypes: Record<string, number>;
  mihomoManagedTypes: Record<string, number>;
  handlingSummary: { directImportable: number; mihomoManaged: number; unsupported: number };
  nodes: Array<{ name: string; type: string; supported: boolean; protocol: string | null; server: string | null; port: number | null; unsupportedReason?: string; handling?: SubscriptionNodeHandling; mihomoManaged?: boolean; directImportable?: boolean }>;
  refreshIntervalMinutes: number;
  nextRefreshAt: string | null;
  consecutiveFailures: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  etag: string | null;
  lastModified: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listSubscriptions(tenantId: string): Promise<SubscriptionView[]> {
  const subs = await query<Record<string, unknown>>(
    `SELECT s.*, r.revision AS active_revision
     FROM network_proxy_subscriptions s
     LEFT JOIN network_proxy_subscription_revisions r ON r.id=s.active_revision_id AND r.tenant_id=s.tenant_id
     WHERE s.tenant_id=$1 AND s.deleted_at IS NULL ORDER BY s.created_at DESC`,
    [tenantId],
  );
  const out: SubscriptionView[] = [];
  for (const s of subs.rows) {
    let summary: Record<string, unknown> = {};
    let nodes: SubscriptionView['nodes'] = [];
    if (s.active_revision_id) {
      const rev = await query<{ node_summaries: unknown; summary: unknown }>(
        `SELECT node_summaries, summary FROM network_proxy_subscription_revisions WHERE tenant_id=$1 AND id=$2`,
        [tenantId, s.active_revision_id],
      );
      const rawNodes = rev.rows[0]?.node_summaries;
      nodes = Array.isArray(rawNodes)
        ? (rawNodes as Array<Record<string, unknown>>).map((n) => {
            const existingHandling = n.handling === 'direct_proxy' || n.handling === 'mihomo_node' || n.handling === 'unsupported'
              ? n.handling as SubscriptionNodeHandling : null;
            const rawType = String(n.type ?? '');
            const handling: SubscriptionNodeHandling = existingHandling ?? (n.supported === true
              ? 'direct_proxy'
              : (String(n.unsupportedReason ?? '').startsWith('unsupported_protocol_') && MIHOMO_NATIVE_PROTOCOLS.has(rawType.toLowerCase())
                ? 'mihomo_node' : 'unsupported'));
            return {
              name: String(n.name ?? ''), type: rawType, supported: n.supported === true,
              protocol: n.protocol ? String(n.protocol) : null,
              server: n.server ? String(n.server) : null,
              port: n.port === null || n.port === undefined ? null : Number(n.port),
              ...(n.unsupportedReason ? { unsupportedReason: String(n.unsupportedReason) } : {}),
              handling,
              mihomoManaged: handling === 'mihomo_node',
              directImportable: handling === 'direct_proxy',
            };
          })
        : [];
      summary = (rev.rows[0]?.summary && typeof rev.rows[0]!.summary === 'object' ? rev.rows[0]!.summary : {}) as Record<string, unknown>;
    }
    out.push({
      id: String(s.id),
      name: String(s.name),
      urlHint: String(s.url_hint),
      format: String(s.format),
      status: String(s.status),
      activeRevisionId: s.active_revision_id ? String(s.active_revision_id) : null,
      activeRevision: s.active_revision === null || s.active_revision === undefined ? null : Number(s.active_revision),
      nodeCount: Number(s.node_count ?? 0),
      supportedNodeCount: Number(summary.supported ?? 0),
      unsupportedNodeCount: Number(summary.unsupported ?? 0),
      directImportableNodeCount: Number(summary.directImportable ?? summary.supported ?? nodes.filter((n) => n.handling === 'direct_proxy').length),
      mihomoManagedNodeCount: Number(summary.mihomoManaged ?? nodes.filter((n) => n.handling === 'mihomo_node').length),
      unsupportedTypes: (summary.unsupportedTypes && typeof summary.unsupportedTypes === 'object' ? summary.unsupportedTypes : {}) as Record<string, number>,
      mihomoManagedTypes: (summary.mihomoManagedTypes && typeof summary.mihomoManagedTypes === 'object' ? summary.mihomoManagedTypes : {}) as Record<string, number>,
      handlingSummary: {
        directImportable: Number(summary.directImportable ?? summary.supported ?? nodes.filter((n) => n.handling === 'direct_proxy').length),
        mihomoManaged: Number(summary.mihomoManaged ?? nodes.filter((n) => n.handling === 'mihomo_node').length),
        unsupported: nodes.filter((n) => n.handling === 'unsupported').length,
      },
      refreshIntervalMinutes: Number(s.refresh_interval_minutes ?? 360),
      nextRefreshAt: s.next_refresh_at ? new Date(s.next_refresh_at as string | Date).toISOString() : null,
      consecutiveFailures: Number(s.consecutive_failures ?? 0),
      nodes: nodes.slice(0, 100),
      lastAttemptAt: s.last_attempt_at ? new Date(s.last_attempt_at as string | Date).toISOString() : null,
      lastSuccessAt: s.last_success_at ? new Date(s.last_success_at as string | Date).toISOString() : null,
      lastErrorCode: s.last_error_code ? String(s.last_error_code) : null,
      lastErrorMessage: s.last_error_message ? String(s.last_error_message) : null,
      etag: s.etag ? String(s.etag) : null,
      lastModified: s.last_modified ? String(s.last_modified) : null,
      createdAt: new Date(s.created_at as string | Date).toISOString(),
      updatedAt: new Date(s.updated_at as string | Date).toISOString(),
    });
  }
  return out;
}

export async function createSubscription(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: { name: string; url: string; format?: 'auto' | 'clash_yaml' | 'vmess_base64' | 'nodes_json'; refreshIntervalMinutes?: number },
): Promise<SubscriptionView> {
  const name = assertProxyName(input.name);
  const url = assertSubscriptionUrl(input.url);
  const format = input.format && ['auto', 'clash_yaml', 'vmess_base64', 'nodes_json'].includes(input.format) ? input.format : 'auto';
  const refreshIntervalMinutes = input.refreshIntervalMinutes !== undefined
    ? Math.max(5, Math.min(10080, Math.floor(Number(input.refreshIntervalMinutes) || 360)))
    : 360;
  const id = newId();
  const encrypted = encryptSecret(getConfig().APP_MASTER_KEY, url, subscriptionUrlAad(tenantId, id));
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO network_proxy_subscriptions(id, tenant_id, name, url_encrypted, url_hint, format, status, refresh_interval_minutes, next_refresh_at)
       VALUES ($1,$2,$3,$4,$5,$6,'never_updated',$7, now() + ($7::int * interval '1 minute'))`,
      [id, tenantId, name, encrypted, subscriptionUrlHint(url), format, refreshIntervalMinutes],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.subscription.create',
      targetType: 'network_proxy_subscription',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { name, format, urlHint: subscriptionUrlHint(url) },
    });
  });
  const list = await listSubscriptions(tenantId);
  return list.find((s) => s.id === id)!;
}

export async function refreshSubscription(
  tenantId: string,
  actor: { userId: string | null; actorType?: 'user' | 'system'; correlationId?: string | null },
  id: string,
): Promise<{ subscription: SubscriptionView; changed: boolean; revision: number | null; importedProxies: number; disabledProxies: number; summary: ParsedSubscriptionContent['summary'] | null }> {
  const res = await query<{
    id: string; name: string; url_encrypted: string; format: string; etag: string | null; last_modified: string | null;
    active_revision_id: string | null; refresh_interval_minutes: number;
  }>(`SELECT id, name, url_encrypted, format, etag, last_modified, active_revision_id, refresh_interval_minutes FROM network_proxy_subscriptions WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, id]);
  const sub = res.rows[0];
  if (!sub) throw AppError.notFound('订阅不存在');
  let url: string;
  try {
    url = decryptSecret(getConfig().APP_MASTER_KEY, sub.url_encrypted, subscriptionUrlAad(tenantId, id));
  } catch {
    await markSubscriptionFailure(tenantId, id, 'SUBSCRIPTION_URL_DECRYPT_FAILED', '订阅 URL 无法解密，请重新创建订阅');
    throw new AppError('PROXY_UNAVAILABLE', '订阅 URL 无法解密，请重新创建订阅', { retryable: false });
  }
  let response: Response;
  try {
    response = await safeFetch(url, {
      method: 'GET',
      timeoutMs: Number(process.env.PILGRIM_SUBSCRIPTION_TIMEOUT_MS ?? 15_000),
      maxBytes: 2_000_000,
      maxRedirects: 3,
      headers: {
        Accept: 'application/yaml, text/yaml, text/plain, application/json, */*',
        ...(sub.etag ? { 'If-None-Match': sub.etag } : {}),
        ...(sub.last_modified ? { 'If-Modified-Since': sub.last_modified } : {}),
      },
    });
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'SUBSCRIPTION_FETCH_FAILED';
    const message = truncate(err instanceof Error ? err.message : '订阅抓取失败', 200);
    await markSubscriptionFailure(tenantId, id, code || 'SUBSCRIPTION_FETCH_FAILED', message);
    throw new AppError('SUBSCRIPTION_FETCH_FAILED', `订阅更新失败：${message}`, { retryable: true });
  }
  if (response.status === 304) {
    await markSubscriptionSuccess(tenantId, id, true);
    await writeAudit({ query: async (sql: string, params?: unknown[]) => query(sql, params as never) } as never, {
      tenantId,
      actorType: actor.actorType ?? 'user',
      actorId: actor.userId ?? 'network.subscription.scheduler',
      action: 'network.proxy.subscription.refresh',
      targetType: 'network_proxy_subscription',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { unchangedNotModified: true },
    }).catch(() => undefined);
    const list = await listSubscriptions(tenantId);
    const view = list.find((s) => s.id === id)!;
    return { subscription: view, changed: false, revision: view.activeRevision, importedProxies: 0, disabledProxies: 0, summary: null };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    await markSubscriptionFailure(tenantId, id, 'SUBSCRIPTION_HTTP_ERROR', `订阅服务器返回 HTTP ${response.status}`);
    throw new AppError('SUBSCRIPTION_FETCH_FAILED', `订阅服务器返回 HTTP ${response.status}`, { retryable: response.status === 429 || response.status >= 500 });
  }
  const raw = await response.text();
  if (raw.length > 2_000_000) {
    await markSubscriptionFailure(tenantId, id, 'SUBSCRIPTION_TOO_LARGE', '订阅内容超过 2MB 上限');
    throw new AppError('SUBSCRIPTION_FETCH_FAILED', '订阅内容超过 2MB 上限', { retryable: false });
  }
  let parsed: ParsedSubscriptionContent;
  try {
    parsed = parseSubscriptionContent(raw, (sub.format as 'auto' | ParsedSubscriptionContent['format']) ?? 'auto');
  } catch (err) {
    const message = truncate(err instanceof Error ? err.message : '订阅格式无法解析', 200);
    await markSubscriptionFailure(tenantId, id, 'SUBSCRIPTION_PARSE_FAILED', message);
    throw new AppError('SUBSCRIPTION_PARSE_FAILED', `订阅格式无法解析：${message}`, { retryable: false });
  }
  const contentHash = sha256(raw);
  const etag = response.headers.get('etag');
  const lastModified = response.headers.get('last-modified');
  let changed = false;
  let revision: number | null = null;
  let importedProxies = 0;
  let disabledProxies = 0;
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`m1552-subscription:${tenantId}:${id}`]);
    const active = await client.query<{ id: string; revision: number; content_hash: string }>(
      `SELECT id, revision, content_hash FROM network_proxy_subscription_revisions WHERE tenant_id=$1 AND id=$2`,
      [tenantId, sub.active_revision_id],
    );
    if (active.rows[0]?.content_hash === contentHash) {
      revision = active.rows[0].revision;
      await client.query(
        `UPDATE network_proxy_subscriptions SET status='ok', last_attempt_at=now(), last_success_at=now(),
           last_error_code=NULL, last_error_message=NULL, consecutive_failures=0,
           next_refresh_at=now() + (refresh_interval_minutes::int * interval '1 minute'),
           etag=COALESCE($3, etag), last_modified=COALESCE($4, last_modified), updated_at=now()
         WHERE tenant_id=$1 AND id=$2`,
        [tenantId, id, etag, lastModified],
      );
      return;
    }
    const maxRev = await client.query<{ max: number | null }>(
      `SELECT max(revision) AS max FROM network_proxy_subscription_revisions WHERE tenant_id=$1 AND subscription_id=$2`,
      [tenantId, id],
    );
    const nextRev = Number(maxRev.rows[0]?.max ?? 0) + 1;
    const revId = newId();
    const profileEncrypted = encryptSecret(getConfig().APP_MASTER_KEY, raw, subscriptionProfileAad(tenantId, id, nextRev));
    const nodeSummaries = parsed.nodes.slice(0, 500).map((n) => ({
      name: n.name, type: n.rawType, supported: n.supported, protocol: n.protocol, server: n.server, port: n.port,
      ...(n.unsupportedReason ? { unsupportedReason: n.unsupportedReason } : {}),
      handling: n.handling ?? (n.supported ? 'direct_proxy' : 'unsupported'),
      mihomoManaged: n.mihomoManaged === true,
      directImportable: n.directImportable === true,
    }));
    await client.query(
      `INSERT INTO network_proxy_subscription_revisions(
         id, tenant_id, subscription_id, revision, content_hash, format, node_summaries, profile_encrypted, summary
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb)`,
      [revId, tenantId, id, nextRev, contentHash, parsed.format, JSON.stringify(nodeSummaries), profileEncrypted, JSON.stringify(parsed.summary)],
    );
    await client.query(
      `UPDATE network_proxy_subscriptions SET status='ok', active_revision_id=$3, format=$4, node_count=$5,
         last_attempt_at=now(), last_success_at=now(), last_error_code=NULL, last_error_message=NULL,
         consecutive_failures=0, next_refresh_at=now() + (refresh_interval_minutes::int * interval '1 minute'),
         etag=$6, last_modified=$7, updated_at=now()
       WHERE tenant_id=$1 AND id=$2`,
      [tenantId, id, revId, parsed.format, parsed.summary.total, etag, lastModified],
    );
    // 仅把受支持的 HTTP/SOCKS5 节点物化为可分配代理；按 source_node_key 幂等 upsert，不触碰手工/其他订阅代理。
    const activeKeys: string[] = [];
    for (const n of parsed.nodes) {
      if (!n.supported || !n.protocol || !n.server || !n.port) continue;
      const nodeKey = sha256(`${n.protocol}:${n.server}:${n.port}:${n.username ?? ''}`).slice(0, 40);
      activeKeys.push(nodeKey);
      const existing = await client.query<{ id: string; has_credential: boolean; status: string }>(
        `SELECT id, has_credential, status FROM network_proxies
         WHERE tenant_id=$1 AND source_subscription_id=$2 AND source_node_key=$3 AND deleted_at IS NULL FOR UPDATE`,
        [tenantId, id, nodeKey],
      );
      const existingRow = existing.rows[0];
      const proxyId = existingRow?.id ?? newId();
      const encrypted = encryptCredential(tenantId, proxyId, n.username, n.password);
      const endpointLabel = `${n.protocol}://${n.server.includes(':') ? `[${n.server}]` : n.server}:${n.port}`;
      if (existingRow) {
        await client.query(
          `UPDATE network_proxies SET name=$4, protocol=$5, host=$6, port=$7, credential_encrypted=$8, has_credential=$9,
             endpoint_label=$10, status=CASE WHEN status='disabled' THEN 'unknown' ELSE status END, updated_at=now()
           WHERE tenant_id=$1 AND id=$2 AND source_subscription_id=$3`,
          [tenantId, existingRow.id, id, truncate(n.name, 80), n.protocol, n.server, n.port, encrypted, encrypted !== null, endpointLabel],
        );
      } else {
        await client.query(
          `INSERT INTO network_proxies(
             id, tenant_id, name, protocol, host, port, credential_encrypted, has_credential, endpoint_label, status,
             source, source_subscription_id, source_node_key
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'unknown','subscription',$10,$11)`,
          [proxyId, tenantId, truncate(n.name, 80), n.protocol, n.server, n.port, encrypted, encrypted !== null, endpointLabel, id, nodeKey],
        );
      }
      importedProxies++;
    }
    const keep = activeKeys.length > 0 ? activeKeys : ['__none__'];
    const disabled = await client.query(
      `UPDATE network_proxies SET status='disabled', updated_at=now()
       WHERE tenant_id=$1 AND source_subscription_id=$2 AND deleted_at IS NULL AND NOT (source_node_key = ANY($3::text[]))`,
      [tenantId, id, keep],
    );
    disabledProxies = disabled.rowCount ?? 0;
    await writeAudit(client, {
      tenantId,
      actorType: actor.actorType ?? 'user',
      actorId: actor.userId ?? 'network.subscription.scheduler',
      action: 'network.proxy.subscription.refresh',
      targetType: 'network_proxy_subscription',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        revision: nextRev, format: parsed.format, total: parsed.summary.total,
        supported: parsed.summary.supported, unsupported: parsed.summary.unsupported,
        unsupportedTypes: parsed.summary.unsupportedTypes, importedProxies, disabledProxies,
      },
    });
    changed = true;
    revision = nextRev;
  });
  const list = await listSubscriptions(tenantId);
  return { subscription: list.find((s) => s.id === id)!, changed, revision, importedProxies, disabledProxies, summary: parsed.summary };
}

async function markSubscriptionSuccess(tenantId: string, id: string, updateLastSuccess = false): Promise<void> {
  await query(
    `UPDATE network_proxy_subscriptions
     SET status='ok', last_attempt_at=now(),
         last_success_at=CASE WHEN $3 THEN now() ELSE last_success_at END,
         last_error_code=NULL, last_error_message=NULL, consecutive_failures=0,
         next_refresh_at=now() + (refresh_interval_minutes::int * interval '1 minute'), updated_at=now()
     WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, id, updateLastSuccess],
  ).catch(() => undefined);
}

async function markSubscriptionFailure(tenantId: string, id: string, code: string, message: string): Promise<void> {
  // 失败只更新状态与退避时间，绝不覆盖 active_revision_id 或旧节点；连续失败指数退避（上限 24h）。
  await query(
    `UPDATE network_proxy_subscriptions
     SET status='failed', last_attempt_at=now(), last_error_code=$3, last_error_message=$4,
         consecutive_failures=consecutive_failures + 1,
         next_refresh_at=now() + (LEAST(refresh_interval_minutes * POWER(2, LEAST(consecutive_failures, 4)), 1440)::int * interval '1 minute'),
         updated_at=now()
     WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, id, code.slice(0, 80), truncate(message, 300)],
  ).catch(() => undefined);
}

export async function deleteSubscription(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  id: string,
): Promise<{ ok: true; id: string }> {
  const res = await query<{ id: string }>(`SELECT id FROM network_proxy_subscriptions WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`, [tenantId, id]);
  if (!res.rows[0]) throw AppError.notFound('订阅不存在');
  await withTransaction(async (client) => {
    await client.query(`UPDATE network_proxy_subscriptions SET deleted_at=now(), status='disabled', updated_at=now() WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    await client.query(
      `UPDATE network_proxies SET status='disabled', updated_at=now()
       WHERE tenant_id=$1 AND source_subscription_id=$2 AND deleted_at IS NULL`,
      [tenantId, id],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'network.proxy.subscription.delete',
      targetType: 'network_proxy_subscription',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { softDelete: true, importedProxiesDisabled: true },
    });
  });
  return { ok: true, id };
}

/* ---------------- Mihomo 可选控制器（仅客户端；不自动拉起容器） ---------------- */

function isLocalOrPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isKnownMetadataHost(h) || isKnownMetadataAddress(h)) return false;
  if (h === 'localhost' || h === 'mihomo' || h === 'host.docker.internal') return true;
  if (h === '::1') return true;
  const fam = net.isIP(h);
  if (fam === 4) {
    const [a, b] = h.split('.').map(Number);
    if (a === 127 || a === 10) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  if (fam === 6 && (h.startsWith('fc') || h.startsWith('fd'))) return true;
  return false;
}

function validateMihomoControllerUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    throw AppError.validation('Mihomo 控制器地址格式不正确');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new AppError('POLICY_DENIED', 'Mihomo 控制器仅支持 http/https');
  if (!isLocalOrPrivateHost(u.hostname)) {
    throw new AppError('POLICY_DENIED', 'Mihomo 控制器仅允许本机/内网地址（mihomo、localhost、私网 IP），禁止公网或元数据地址');
  }
  if (u.username || u.password) throw new AppError('VALIDATION_ERROR', 'Mihomo 控制器地址不要内嵌凭据，请使用 secret 字段');
  return u.toString().replace(/\/+$/, '');
}

export interface MihomoConfigView {
  enabled: boolean;
  controllerUrl: string;
  hasSecret: boolean;
  allowedGroups: string[];
  autoFailover: boolean;
  failoverIntervalSec: number;
  lastStatus: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastCheckedAt: string | null;
  updatedAt: string | null;
  container: {
    optional: true;
    managed: false;
    dockerSocketPresent: boolean;
    canStart: false;
    reason: string;
  };
}

function mihomoView(row?: Record<string, unknown>): MihomoConfigView {
  const allowed = row?.allowed_groups;
  return {
    enabled: row?.enabled === true,
    controllerUrl: row?.controller_url ? String(row.controller_url) : 'http://mihomo:9090',
    hasSecret: Boolean(row?.secret_encrypted),
    allowedGroups: Array.isArray(allowed) ? allowed.map(String) : [],
    autoFailover: row?.auto_failover === true,
    failoverIntervalSec: row?.failover_interval_sec ? Number(row.failover_interval_sec) : 60,
    lastStatus: row?.last_status ? String(row.last_status) : 'unknown',
    lastErrorCode: row?.last_error_code ? String(row.last_error_code) : null,
    lastErrorMessage: row?.last_error_message ? String(row.last_error_message) : null,
    lastCheckedAt: row?.last_checked_at ? new Date(row.last_checked_at as string | Date).toISOString() : null,
    updatedAt: row?.updated_at ? new Date(row.updated_at as string | Date).toISOString() : null,
    container: mihomoContainerStatus(),
  };
}

export function mihomoContainerStatus(): MihomoConfigView['container'] {
  const dockerSocketPresent = fs.existsSync('/var/run/docker.sock');
  return {
    optional: true,
    managed: false,
    dockerSocketPresent,
    canStart: false,
    reason: dockerSocketPresent
      ? '检测到宿主 Docker socket，但本阶段不自动创建/启动容器；容器部署需单独基础设施步骤与显式授权'
      : '当前环境无可用 Docker/Podman socket：Mihomo 仅提供可选控制器客户端与配置，不自动拉起容器（BLOCKED_EXTERNAL_RUNTIME）',
  };
}

export async function getMihomoConfig(tenantId: string): Promise<MihomoConfigView> {
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  return mihomoView(rows[0]);
}

function mihomoRequest(
  controllerUrl: string,
  secret: string | null,
  method: 'GET' | 'PUT',
  path: string,
  body?: Record<string, unknown>,
  timeoutOverrideMs?: number,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(`${controllerUrl}${path}`);
    } catch {
      reject(new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 控制器地址无效'));
      return;
    }
    if (!isLocalOrPrivateHost(u.hostname)) {
      reject(new AppError('POLICY_DENIED', 'Mihomo 控制器地址不在允许的本机/内网范围'));
      return;
    }
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      u,
      {
        method,
        timeout: timeoutOverrideMs ?? Number(process.env.PILGRIM_MIHOMO_TIMEOUT_MS ?? 3500),
        headers: {
          Accept: 'application/json',
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 512_000) {
            req.destroy(new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 响应超过 512KB 上限'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          if (text.trim()) {
            try { json = JSON.parse(text); } catch { json = null; }
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 控制器请求超时')));
    req.on('error', (err) => reject(err instanceof AppError ? err : new AppError('MIHOMO_UNAVAILABLE', `Mihomo 控制器不可达：${truncate(err.message, 120)}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function probeMihomo(tenantId: string, controllerUrl: string, secret: string | null): Promise<{ reachable: boolean; version: string | null; errorCode: string | null; errorMessage: string | null }> {
  try {
    const res = await mihomoRequest(controllerUrl, secret, 'GET', '/version');
    if (res.status < 200 || res.status >= 300) {
      return { reachable: false, version: null, errorCode: 'MIHOMO_CONTROLLER_ERROR', errorMessage: `控制器返回 HTTP ${res.status}` };
    }
    const version = res.json && typeof res.json === 'object' && 'version' in res.json ? String((res.json as { version?: unknown }).version ?? '') : null;
    await query(
      `UPDATE mihomo_configs SET last_status='reachable', last_error_code=NULL, last_error_message=NULL, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId],
    ).catch(() => undefined);
    return { reachable: true, version, errorCode: null, errorMessage: null };
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'MIHOMO_UNAVAILABLE';
    const message = truncate(err instanceof Error ? err.message : '控制器不可达', 200);
    await query(
      `UPDATE mihomo_configs SET last_status='unavailable', last_error_code=$2, last_error_message=$3, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId, code, message],
    ).catch(() => undefined);
    return { reachable: false, version: null, errorCode: code, errorMessage: message };
  }
}

export async function updateMihomoConfig(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: {
    enabled: boolean;
    controllerUrl?: string;
    secret?: string | null;
    clearSecret?: boolean;
    allowedGroups?: string[];
    autoFailover?: boolean;
    failoverIntervalSec?: number;
  },
): Promise<MihomoConfigView> {
  const existingRes = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const existing = existingRes.rows[0];
  const controllerUrl = input.controllerUrl !== undefined ? validateMihomoControllerUrl(input.controllerUrl) : (existing?.controller_url ? String(existing.controller_url) : 'http://mihomo:9090');
  if (input.failoverIntervalSec !== undefined && (!Number.isInteger(input.failoverIntervalSec) || input.failoverIntervalSec < 10 || input.failoverIntervalSec > 3600)) {
    throw AppError.validation('failoverIntervalSec 需为 10-3600 的整数');
  }
  let allowedGroups = Array.isArray(existing?.allowed_groups) ? (existing!.allowed_groups as string[]) : [];
  if (input.allowedGroups !== undefined) {
    if (!Array.isArray(input.allowedGroups) || input.allowedGroups.length > 50) throw AppError.validation('allowedGroups 最多 50 项');
    allowedGroups = Array.from(new Set(input.allowedGroups.map((g) => String(g).trim()).filter(Boolean)));
    if (allowedGroups.some((g) => g.length > 80 || /[\u0000-\u001f/]/.test(g))) throw AppError.validation('allowedGroups 名称不合法');
  }
  const autoFailover = input.autoFailover ?? existing?.auto_failover === true;
  const interval = input.failoverIntervalSec ?? (existing?.failover_interval_sec ? Number(existing.failover_interval_sec) : 60);
  let secretEncrypted = (existing?.secret_encrypted as string | null) ?? null;
  if (input.clearSecret === true) secretEncrypted = null;
  else if (typeof input.secret === 'string' && input.secret.trim()) {
    secretEncrypted = encryptSecret(getConfig().APP_MASTER_KEY, input.secret.trim(), mihomoSecretAad(tenantId));
  }
  let secretPlain: string | null = null;
  if (secretEncrypted) {
    try { secretPlain = decryptSecret(getConfig().APP_MASTER_KEY, secretEncrypted, mihomoSecretAad(tenantId)); } catch { secretPlain = null; }
  }
  let enabled = input.enabled === true;
  let probe: { reachable: boolean; version: string | null; errorCode: string | null; errorMessage: string | null } | null = null;
  if (enabled) {
    probe = await probeMihomo(tenantId, controllerUrl, secretPlain);
    if (!probe.reachable) {
      enabled = false;
      const failedProbe = probe;
      // 保存配置但强制关闭，避免在控制器不可达时伪装已启用。
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO mihomo_configs(tenant_id, enabled, controller_url, secret_encrypted, allowed_groups, auto_failover, failover_interval_sec,
             last_status, last_error_code, last_error_message, last_checked_at, updated_at)
           VALUES ($1,false,$2,$3,$4::jsonb,$5,$6,'unavailable',$7,$8,now(),now())
           ON CONFLICT (tenant_id) DO UPDATE SET enabled=false, controller_url=EXCLUDED.controller_url, secret_encrypted=EXCLUDED.secret_encrypted,
             allowed_groups=EXCLUDED.allowed_groups, auto_failover=EXCLUDED.auto_failover, failover_interval_sec=EXCLUDED.failover_interval_sec,
             last_status='unavailable', last_error_code=EXCLUDED.last_error_code, last_error_message=EXCLUDED.last_error_message,
             last_checked_at=now(), updated_at=now()`,
          [tenantId, controllerUrl, secretEncrypted, JSON.stringify(allowedGroups), autoFailover, interval, failedProbe.errorCode, failedProbe.errorMessage],
        );
        await writeAudit(client, {
          tenantId, actorType: 'user', actorId: actor.userId, action: 'network.mihomo.update',
          targetType: 'mihomo_config', targetId: tenantId, outcome: 'failure', reasonCode: failedProbe.errorCode,
          correlationId: actor.correlationId ?? null,
          metadata: { enabledRequested: true, enabledPersisted: false, controllerUrl, allowedGroupsCount: allowedGroups.length },
        });
      });
      throw new AppError('MIHOMO_UNAVAILABLE', `Mihomo 控制器不可达，已保持禁用：${failedProbe.errorMessage ?? 'unknown'}`, {
        details: { enabled: false, controllerUrl, errorCode: failedProbe.errorCode },
      });
    }
  }
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO mihomo_configs(tenant_id, enabled, controller_url, secret_encrypted, allowed_groups, auto_failover, failover_interval_sec,
         last_status, last_error_code, last_error_message, last_checked_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,now(),now())
       ON CONFLICT (tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled, controller_url=EXCLUDED.controller_url,
         secret_encrypted=EXCLUDED.secret_encrypted, allowed_groups=EXCLUDED.allowed_groups, auto_failover=EXCLUDED.auto_failover,
         failover_interval_sec=EXCLUDED.failover_interval_sec, last_status=EXCLUDED.last_status,
         last_error_code=EXCLUDED.last_error_code, last_error_message=EXCLUDED.last_error_message, last_checked_at=now(), updated_at=now()`,
      [
        tenantId, enabled, controllerUrl, secretEncrypted, JSON.stringify(allowedGroups), autoFailover, interval,
        enabled ? 'reachable' : 'unknown', null, null,
      ],
    );
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: actor.userId, action: 'network.mihomo.update',
      targetType: 'mihomo_config', targetId: tenantId, outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { enabled, controllerUrl, hasSecret: Boolean(secretEncrypted), allowedGroupsCount: allowedGroups.length, autoFailover, interval },
    });
  });
  return getMihomoConfig(tenantId);
}

export async function testMihomoController(tenantId: string): Promise<{ reachable: boolean; version: string | null; errorCode: string | null; errorMessage: string | null; config: MihomoConfigView }> {
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const row = rows[0];
  if (!row) throw new AppError('MIHOMO_NOT_CONFIGURED', '尚未保存 Mihomo 配置');
  let secret: string | null = null;
  if (row.secret_encrypted) {
    try { secret = decryptSecret(getConfig().APP_MASTER_KEY, String(row.secret_encrypted), mihomoSecretAad(tenantId)); } catch {
      return { reachable: false, version: null, errorCode: 'MIHOMO_SECRET_DECRYPT_FAILED', errorMessage: 'Mihomo secret 无法解密', config: await getMihomoConfig(tenantId) };
    }
  }
  const probe = await probeMihomo(tenantId, String(row.controller_url), secret);
  return { ...probe, config: await getMihomoConfig(tenantId) };
}

export interface MihomoNodeHealthView {
  group: string;
  node: string;
  status: 'healthy' | 'unhealthy' | 'unknown';
  latencyMs: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  lastCheckedAt: string;
  lastOkAt: string | null;
}

export async function getMihomoProxies(tenantId: string): Promise<{
  enabled: boolean;
  groups: Array<{ name: string; type: string | null; now: string | null; options: string[]; health: MihomoNodeHealthView[] }>;
  nodeHealth: MihomoNodeHealthView[];
  note: string;
}> {
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const row = rows[0];
  if (!row || row.enabled !== true) {
    return { enabled: false, groups: [], nodeHealth: [], note: 'Mihomo 未启用；不返回任何节点信息' };
  }
  if (row.last_status !== 'reachable' && row.last_status !== 'degraded') {
    throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 上次检查不可达，请先在设置中测试控制器');
  }
  const allowed = Array.isArray(row.allowed_groups) ? (row.allowed_groups as string[]) : [];
  let secret: string | null = null;
  if (row.secret_encrypted) {
    try { secret = decryptSecret(getConfig().APP_MASTER_KEY, String(row.secret_encrypted), mihomoSecretAad(tenantId)); } catch {
      throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo secret 无法解密');
    }
  }
  let res: { status: number; json: unknown };
  try {
    res = await mihomoRequest(String(row.controller_url), secret, 'GET', '/proxies');
  } catch (err) {
    await query(
      `UPDATE mihomo_configs SET last_status='unavailable', last_error_code=$2, last_error_message=$3, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId, err instanceof AppError ? err.code : 'MIHOMO_UNAVAILABLE', truncate(err instanceof Error ? err.message : '控制器不可达', 200)],
    ).catch(() => undefined);
    throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 控制器不可达');
  }
  if (res.status < 200 || res.status >= 300 || !res.json || typeof res.json !== 'object') {
    throw new AppError('MIHOMO_UNAVAILABLE', `Mihomo 控制器返回 HTTP ${res.status}`);
  }
  const proxies = ((res.json as Record<string, unknown>).proxies ?? {}) as Record<string, Record<string, unknown>>;
  const healthRows = await query<Record<string, unknown>>(
    `SELECT group_name, node_name, status, latency_ms, last_error_code, last_error_message,
            consecutive_failures, last_checked_at, last_ok_at
     FROM mihomo_node_health WHERE tenant_id=$1 ORDER BY group_name ASC, node_name ASC`,
    [tenantId],
  ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  const nodeHealth: MihomoNodeHealthView[] = healthRows.rows.map((h) => ({
    group: String(h.group_name), node: String(h.node_name),
    status: h.status === 'healthy' || h.status === 'unhealthy' ? h.status : 'unknown',
    latencyMs: h.latency_ms === null || h.latency_ms === undefined ? null : Number(h.latency_ms),
    lastErrorCode: h.last_error_code ? String(h.last_error_code) : null,
    lastErrorMessage: h.last_error_message ? String(h.last_error_message) : null,
    consecutiveFailures: Number(h.consecutive_failures ?? 0),
    lastCheckedAt: new Date(String(h.last_checked_at)).toISOString(),
    lastOkAt: h.last_ok_at ? new Date(String(h.last_ok_at)).toISOString() : null,
  }));
  const groups = Object.entries(proxies)
    .filter(([name, p]) => allowed.includes(name) && p && typeof p === 'object' && Array.isArray(p.all))
    .map(([name, p]) => ({
      name,
      type: typeof p.type === 'string' ? p.type : null,
      now: typeof p.now === 'string' ? p.now : null,
      options: (p.all as unknown[]).map(String).slice(0, 200),
      health: nodeHealth.filter((h) => h.group === name),
    }));
  return {
    enabled: true,
    groups,
    nodeHealth,
    note: allowed.length === 0 ? 'allowedGroups 为空：不允许读取或切换任何 Mihomo 节点' : '仅返回 allowedGroups 内分组；节点切换只影响该分组，不修改全局模式',
  };
}

export async function selectMihomoNode(
  tenantId: string,
  actor: { userId: string; correlationId?: string | null },
  input: { group: string; node: string },
): Promise<{ ok: true; group: string; node: string; previousNode: string | null }> {
  const group = String(input.group ?? '').trim();
  const node = String(input.node ?? '').trim();
  if (!group || group.length > 80 || /[\u0000-\u001f/]/.test(group)) throw AppError.validation('分组名称不合法');
  if (!node || node.length > 120 || /[\u0000-\u001f]/.test(node)) throw AppError.validation('节点名称不合法');
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const row = rows[0];
  if (!row || row.enabled !== true || (row.last_status !== 'reachable' && row.last_status !== 'degraded')) {
    throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 未启用或控制器不可达，禁止切换节点');
  }
  const allowed = Array.isArray(row.allowed_groups) ? (row.allowed_groups as string[]) : [];
  if (!allowed.includes(group)) throw new AppError('POLICY_DENIED', `分组 ${group} 不在 allowedGroups 白名单中`);
  let secret: string | null = null;
  if (row.secret_encrypted) {
    try { secret = decryptSecret(getConfig().APP_MASTER_KEY, String(row.secret_encrypted), mihomoSecretAad(tenantId)); } catch {
      throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo secret 无法解密');
    }
  }
  const controllerUrl = String(row.controller_url);
  // 仅允许选择该分组当前真实存在的候选节点，不接受任意字符串。
  const current = await mihomoRequest(controllerUrl, secret, 'GET', '/proxies');
  const proxies = current.status >= 200 && current.status < 300 && current.json && typeof current.json === 'object'
    ? (((current.json as Record<string, unknown>).proxies ?? {}) as Record<string, Record<string, unknown>>)
    : {};
  const groupInfo = proxies[group];
  const options = groupInfo && Array.isArray(groupInfo.all) ? groupInfo.all.map(String) : [];
  if (!options.includes(node)) {
    throw new AppError('VALIDATION_ERROR', `节点 ${node} 不在分组 ${group} 当前候选中`);
  }
  const previousNode = typeof groupInfo?.now === 'string' ? groupInfo.now : null;
  const put = await mihomoRequest(controllerUrl, secret, 'PUT', `/proxies/${encodeURIComponent(group)}`, { name: node });
  if (put.status < 200 || put.status >= 300) {
    throw new AppError('MIHOMO_UNAVAILABLE', `Mihomo 切换节点失败：HTTP ${put.status}`);
  }
  await writeAudit({ query: async (sql: string, params?: unknown[]) => query(sql, params as never) } as never, {
    tenantId,
    actorType: 'user',
    actorId: actor.userId,
    action: 'network.mihomo.select_node',
    targetType: 'mihomo_group',
    targetId: group,
    outcome: 'success',
    correlationId: actor.correlationId ?? null,
    metadata: { group, node, previousNode },
  }).catch(() => undefined);
  return { ok: true, group, node, previousNode };
}
/* ---------------- M15.5.2 收尾：Mihomo 延迟检测、故障状态、自动故障转移与订阅调度 ---------------- */

const MIHOMO_DELAY_TEST_URL = 'https://www.gstatic.com/generate_204';

function parseControllerRow(row: Record<string, unknown> | undefined): { row: Record<string, unknown>; secret: string | null; allowed: string[]; controllerUrl: string } {
  if (!row || row.enabled !== true) throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 未启用');
  if (row.last_status !== 'reachable' && row.last_status !== 'degraded') {
    throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 控制器不可达，请先测试控制器');
  }
  let secret: string | null = null;
  if (row.secret_encrypted) {
    try { secret = decryptSecret(getConfig().APP_MASTER_KEY, String(row.secret_encrypted), mihomoSecretAad(String(row.tenant_id))); } catch {
      throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo secret 无法解密');
    }
  }
  return {
    row,
    secret,
    allowed: Array.isArray(row.allowed_groups) ? (row.allowed_groups as unknown[]).map(String) : [],
    controllerUrl: String(row.controller_url),
  };
}

async function upsertMihomoNodeHealth(
  tenantId: string,
  group: string,
  node: string,
  r: { status: 'healthy' | 'unhealthy'; latencyMs: number | null; errorCode: string | null; errorMessage: string | null },
): Promise<void> {
  await query(
    `INSERT INTO mihomo_node_health(
       tenant_id, group_name, node_name, status, latency_ms, last_error_code, last_error_message,
       consecutive_failures, last_checked_at, last_ok_at, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),CASE WHEN $4='healthy' THEN now() ELSE NULL END,now())
     ON CONFLICT (tenant_id, group_name, node_name) DO UPDATE SET
       status=EXCLUDED.status,
       latency_ms=EXCLUDED.latency_ms,
       last_error_code=EXCLUDED.last_error_code,
       last_error_message=EXCLUDED.last_error_message,
       consecutive_failures=CASE WHEN EXCLUDED.status='healthy' THEN 0 ELSE mihomo_node_health.consecutive_failures + 1 END,
       last_checked_at=now(),
       last_ok_at=CASE WHEN EXCLUDED.status='healthy' THEN now() ELSE mihomo_node_health.last_ok_at END,
       updated_at=now()`,
    [tenantId, group, node, r.status, r.latencyMs, r.errorCode, truncate(r.errorMessage, 300), r.status === 'healthy' ? 0 : 1],
  ).catch(() => undefined);
}

async function testMihomoNodeDelay(
  controllerUrl: string,
  secret: string | null,
  node: string,
  timeoutMs: number,
): Promise<{ status: 'healthy' | 'unhealthy'; latencyMs: number | null; errorCode: string | null; errorMessage: string | null }> {
  try {
    const path = `/proxies/${encodeURIComponent(node)}/delay?timeout=${timeoutMs}&url=${encodeURIComponent(MIHOMO_DELAY_TEST_URL)}`;
    const res = await mihomoRequest(controllerUrl, secret, 'GET', path, undefined, timeoutMs + 1000);
    if (res.status >= 200 && res.status < 300 && res.json && typeof res.json === 'object') {
      const delay = Number((res.json as Record<string, unknown>).delay);
      if (Number.isFinite(delay) && delay >= 0) {
        return { status: 'healthy', latencyMs: Math.round(delay), errorCode: null, errorMessage: null };
      }
    }
    const msg = res.json && typeof res.json === 'object'
      ? String((res.json as Record<string, unknown>).message ?? `HTTP ${res.status}`)
      : `HTTP ${res.status}`;
    return { status: 'unhealthy', latencyMs: null, errorCode: 'MIHOMO_NODE_DELAY_FAILED', errorMessage: truncate(msg, 200) };
  } catch (err) {
    return {
      status: 'unhealthy',
      latencyMs: null,
      errorCode: err instanceof AppError ? err.code : 'MIHOMO_NODE_DELAY_FAILED',
      errorMessage: truncate(err instanceof Error ? err.message : '节点延迟检测失败', 200),
    };
  }
}

export interface MihomoLatencyTestResult {
  group: string;
  currentNode: string | null;
  testedCount: number;
  healthyCount: number;
  bestNode: string | null;
  bestLatencyMs: number | null;
  degraded: boolean;
  tests: Array<{ group: string; node: string; status: 'healthy' | 'unhealthy'; latencyMs: number | null; errorCode: string | null; errorMessage: string | null; checkedAt: string }>;
}

export async function testMihomoNodeLatency(
  tenantId: string,
  actor: { userId: string | null; actorType?: 'user' | 'system'; correlationId?: string | null },
  input: { group: string; node?: string; timeoutMs?: number },
): Promise<MihomoLatencyTestResult> {
  const group = String(input.group ?? '').trim();
  const requestedNode = input.node !== undefined ? String(input.node ?? '').trim() : '';
  if (!group || group.length > 80 || /[\u0000-\u001f/]/.test(group)) throw AppError.validation('分组名称不合法');
  if (requestedNode && (requestedNode.length > 120 || /[\u0000-\u001f]/.test(requestedNode))) throw AppError.validation('节点名称不合法');
  const timeoutMs = Math.max(1000, Math.min(10000, Math.floor(Number(input.timeoutMs ?? 3000) || 3000)));
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const ctl = parseControllerRow(rows[0]);
  if (!ctl.allowed.includes(group)) throw new AppError('POLICY_DENIED', `分组 ${group} 不在 allowedGroups 白名单中`);
  let proxiesRes: { status: number; json: unknown };
  try {
    proxiesRes = await mihomoRequest(ctl.controllerUrl, ctl.secret, 'GET', '/proxies');
  } catch (err) {
    await query(
      `UPDATE mihomo_configs SET last_status='unavailable', last_error_code=$2, last_error_message=$3, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId, err instanceof AppError ? err.code : 'MIHOMO_UNAVAILABLE', truncate(err instanceof Error ? err.message : '控制器不可达', 200)],
    ).catch(() => undefined);
    throw new AppError('MIHOMO_UNAVAILABLE', 'Mihomo 控制器不可达');
  }
  if (proxiesRes.status < 200 || proxiesRes.status >= 300 || !proxiesRes.json || typeof proxiesRes.json !== 'object') {
    throw new AppError('MIHOMO_UNAVAILABLE', `Mihomo 控制器返回 HTTP ${proxiesRes.status}`);
  }
  const proxies = ((proxiesRes.json as Record<string, unknown>).proxies ?? {}) as Record<string, Record<string, unknown>>;
  const groupInfo = proxies[group];
  const options = groupInfo && Array.isArray(groupInfo.all) ? (groupInfo.all as unknown[]).map(String) : [];
  if (options.length === 0) throw new AppError('VALIDATION_ERROR', `分组 ${group} 不存在或没有可用候选节点`);
  const currentNode = typeof groupInfo?.now === 'string' ? groupInfo.now : null;
  let targets: string[];
  if (requestedNode) {
    if (!options.includes(requestedNode)) throw new AppError('VALIDATION_ERROR', `节点 ${requestedNode} 不在分组 ${group} 当前候选中`);
    targets = [requestedNode];
  } else {
    const preferred = [currentNode, ...options].filter((v): v is string => Boolean(v));
    targets = Array.from(new Set(preferred)).slice(0, 8);
  }
  const tests: MihomoLatencyTestResult['tests'] = [];
  for (const node of targets) {
    const tr = await testMihomoNodeDelay(ctl.controllerUrl, ctl.secret, node, timeoutMs);
    const checkedAt = new Date().toISOString();
    await upsertMihomoNodeHealth(tenantId, group, node, tr);
    tests.push({ group, node, ...tr, checkedAt });
  }
  const healthy = tests.filter((t) => t.status === 'healthy' && t.latencyMs !== null);
  healthy.sort((a, b) => Number(a.latencyMs) - Number(b.latencyMs));
  const best = healthy[0] ?? null;
  const degraded = healthy.length === 0;
  await query(
    `UPDATE mihomo_configs SET last_status=$2, last_error_code=$3, last_error_message=$4, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
    [
      tenantId,
      degraded ? 'degraded' : 'reachable',
      degraded ? 'MIHOMO_NODE_UNHEALTHY' : null,
      degraded ? `分组 ${group} 延迟检测全部失败` : null,
    ],
  );
  await writeAudit({ query: async (sql: string, params?: unknown[]) => query(sql, params as never) } as never, {
    tenantId,
    actorType: actor.actorType ?? 'user',
    actorId: actor.userId ?? 'network.mihomo.scheduler',
    action: 'network.mihomo.delay_test',
    targetType: 'mihomo_group',
    targetId: group,
    outcome: 'success',
    correlationId: actor.correlationId ?? null,
    metadata: { group, currentNode, testedCount: tests.length, healthyCount: healthy.length, bestNode: best?.node ?? null, bestLatencyMs: best?.latencyMs ?? null, degraded },
  }).catch(() => undefined);
  return {
    group, currentNode, testedCount: tests.length, healthyCount: healthy.length,
    bestNode: best?.node ?? null, bestLatencyMs: best?.latencyMs ?? null, degraded, tests,
  };
}

export interface MihomoFailoverGroupResult {
  group: string;
  from: string | null;
  to: string | null;
  switched: boolean;
  reason: string;
  currentLatencyMs: number | null;
  bestLatencyMs: number | null;
  testedCount: number;
}

export async function runMihomoFailover(
  tenantId: string,
  opts: { actorUserId?: string | null; actorType?: 'user' | 'system'; correlationId?: string | null; now?: Date } = {},
): Promise<{ skipped: boolean; reason?: string; groups: MihomoFailoverGroupResult[]; switchedCount: number; degraded: boolean }> {
  const { rows } = await query<Record<string, unknown>>(`SELECT * FROM mihomo_configs WHERE tenant_id=$1`, [tenantId]);
  const row = rows[0];
  if (!row || row.enabled !== true) return { skipped: true, reason: 'MIHOMO_NOT_ENABLED', groups: [], switchedCount: 0, degraded: false };
  if (row.last_status !== 'reachable' && row.last_status !== 'degraded') return { skipped: true, reason: 'MIHOMO_UNAVAILABLE', groups: [], switchedCount: 0, degraded: true };
  const ctl = parseControllerRow(row);
  if (ctl.allowed.length === 0) {
    await query(`UPDATE mihomo_configs SET last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`, [tenantId]);
    return { skipped: true, reason: 'ALLOWED_GROUPS_EMPTY', groups: [], switchedCount: 0, degraded: false };
  }
  let proxiesRes: { status: number; json: unknown };
  try {
    proxiesRes = await mihomoRequest(ctl.controllerUrl, ctl.secret, 'GET', '/proxies');
  } catch (err) {
    await query(
      `UPDATE mihomo_configs SET last_status='unavailable', last_error_code=$2, last_error_message=$3, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId, err instanceof AppError ? err.code : 'MIHOMO_UNAVAILABLE', truncate(err instanceof Error ? err.message : '控制器不可达', 200)],
    ).catch(() => undefined);
    return { skipped: false, reason: 'MIHOMO_UNAVAILABLE', groups: [], switchedCount: 0, degraded: true };
  }
  if (proxiesRes.status < 200 || proxiesRes.status >= 300 || !proxiesRes.json || typeof proxiesRes.json !== 'object') {
    await query(
      `UPDATE mihomo_configs SET last_status='unavailable', last_error_code='MIHOMO_CONTROLLER_ERROR', last_error_message=$2, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
      [tenantId, `HTTP ${proxiesRes.status}`],
    ).catch(() => undefined);
    return { skipped: false, reason: 'MIHOMO_CONTROLLER_ERROR', groups: [], switchedCount: 0, degraded: true };
  }
  const proxies = ((proxiesRes.json as Record<string, unknown>).proxies ?? {}) as Record<string, Record<string, unknown>>;
  const groupTypes = new Set(['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay']);
  const results: MihomoFailoverGroupResult[] = [];
  const timeoutMs = 3000;
  for (const group of ctl.allowed.slice(0, 10)) {
    const groupInfo = proxies[group];
    if (!groupInfo || !Array.isArray(groupInfo.all)) continue;
    const options = (groupInfo.all as unknown[]).map(String);
    if (options.length === 0) continue;
    const currentNode = typeof groupInfo.now === 'string' ? groupInfo.now : null;
    if (!currentNode) continue;
    const currentTest = await testMihomoNodeDelay(ctl.controllerUrl, ctl.secret, currentNode, timeoutMs);
    await upsertMihomoNodeHealth(tenantId, group, currentNode, currentTest);
    if (currentTest.status === 'healthy') {
      results.push({
        group, from: currentNode, to: currentNode, switched: false, reason: 'current_healthy',
        currentLatencyMs: currentTest.latencyMs, bestLatencyMs: currentTest.latencyMs, testedCount: 1,
      });
      continue;
    }
    const candidates = options
      .filter((n) => n !== currentNode && n !== 'REJECT' && !(proxies[n] && groupTypes.has(String(proxies[n]?.type ?? ''))))
      .slice(0, 5);
    let best: { node: string; latencyMs: number } | null = null;
    let testedCount = 1;
    for (const candidate of candidates) {
      const tr = await testMihomoNodeDelay(ctl.controllerUrl, ctl.secret, candidate, timeoutMs);
      testedCount += 1;
      await upsertMihomoNodeHealth(tenantId, group, candidate, tr);
      if (tr.status === 'healthy' && tr.latencyMs !== null && (!best || tr.latencyMs < best.latencyMs)) {
        best = { node: candidate, latencyMs: tr.latencyMs };
      }
    }
    if (!best) {
      results.push({
        group, from: currentNode, to: currentNode, switched: false, reason: 'no_healthy_candidate',
        currentLatencyMs: null, bestLatencyMs: null, testedCount,
      });
      continue;
    }
    try {
      const put = await mihomoRequest(ctl.controllerUrl, ctl.secret, 'PUT', `/proxies/${encodeURIComponent(group)}`, { name: best.node });
      if (put.status < 200 || put.status >= 300) throw new AppError('MIHOMO_UNAVAILABLE', `HTTP ${put.status}`);
      results.push({
        group, from: currentNode, to: best.node, switched: true, reason: 'failover_to_healthy_node',
        currentLatencyMs: null, bestLatencyMs: best.latencyMs, testedCount,
      });
    } catch (err) {
      results.push({
        group, from: currentNode, to: null, switched: false, reason: `switch_failed:${truncate(err instanceof Error ? err.message : 'error', 80)}`,
        currentLatencyMs: null, bestLatencyMs: best.latencyMs, testedCount,
      });
    }
  }
  const switchedCount = results.filter((r) => r.switched).length;
  const degraded = results.length > 0 && !results.some((r) => r.reason === 'current_healthy' || r.switched);
  await query(
    `UPDATE mihomo_configs SET last_status=$2, last_error_code=$3, last_error_message=$4, last_checked_at=now(), updated_at=now() WHERE tenant_id=$1`,
    [tenantId, degraded ? 'degraded' : 'reachable', degraded ? 'MIHOMO_NO_HEALTHY_NODE' : null, degraded ? 'Mihomo 分组均无健康节点，保持故障状态但绝不回退直连' : null],
  );
  await writeAudit({ query: async (sql: string, params?: unknown[]) => query(sql, params as never) } as never, {
    tenantId,
    actorType: opts.actorType ?? (opts.actorUserId ? 'user' : 'system'),
    actorId: opts.actorUserId ?? 'network.mihomo.scheduler',
    action: 'network.mihomo.failover',
    targetType: 'mihomo_config',
    targetId: tenantId,
    outcome: degraded ? 'failure' : 'success',
    reasonCode: degraded ? 'MIHOMO_NO_HEALTHY_NODE' : null,
    correlationId: opts.correlationId ?? null,
    metadata: { groups: results, switchedCount, degraded },
  }).catch(() => undefined);
  return { skipped: false, groups: results, switchedCount, degraded };
}

/** 调度器扫描：自动刷新到期订阅与自动故障巡检（仅已显式配置项；不绕过预算/授权）。 */
export async function scanNetworkProxySchedules(
  db: { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
  tenantId: string,
  now: Date,
): Promise<{ subscriptionRefreshes: number; mihomoFailovers: number; enqueued: number }> {
  let subscriptionRefreshes = 0;
  let mihomoFailovers = 0;
  let enqueued = 0;
  try {
    const dueSubs = await db.query(
      `SELECT id,
              COALESCE(next_refresh_at, updated_at + (refresh_interval_minutes::int * interval '1 minute')) AS due_at
         FROM network_proxy_subscriptions
        WHERE tenant_id=$1 AND deleted_at IS NULL
          AND COALESCE(next_refresh_at, updated_at + (refresh_interval_minutes::int * interval '1 minute')) <= $2
        ORDER BY COALESCE(next_refresh_at, updated_at) ASC, id ASC
        LIMIT 50`,
      [tenantId, now],
    );
    subscriptionRefreshes = dueSubs.rows.length;
    for (const r of dueSubs.rows) {
      const id = String(r.id);
      const dueAt = new Date(String(r.due_at)).getTime();
      const ok = await enqueueJob(db as never, {
        tenantId,
        jobType: 'network.subscription.refresh',
        idempotencyKey: `network.subscription.refresh:${tenantId}:${id}:${Math.floor(dueAt / 1000)}`,
        aggregateId: id,
        partitionKey: `network:${tenantId}`,
        priority: 80,
        maxAttempts: 5,
        availableAt: now,
        payload: { subscriptionId: id, trigger: 'scheduler' },
      });
      if (ok) enqueued += 1;
    }
  } catch {
    /* 表不存在/旧库迁移未执行时不影响调度器其他扫描 */
  }
  try {
    const dueMihomo = await db.query(
      `SELECT tenant_id, failover_interval_sec
         FROM mihomo_configs
        WHERE tenant_id=$1 AND enabled=true AND auto_failover=true
          AND (last_checked_at IS NULL OR last_checked_at + (failover_interval_sec::int * interval '1 second') <= $2)
        LIMIT 5`,
      [tenantId, now],
    );
    mihomoFailovers = dueMihomo.rows.length;
    for (const r of dueMihomo.rows) {
      const interval = Math.max(10, Number(r.failover_interval_sec ?? 60));
      const bucket = Math.floor(now.getTime() / (interval * 1000));
      const ok = await enqueueJob(db as never, {
        tenantId,
        jobType: 'mihomo.failover',
        idempotencyKey: `mihomo.failover:${tenantId}:${interval}:${bucket}`,
        aggregateId: tenantId,
        partitionKey: `network:${tenantId}`,
        priority: 80,
        maxAttempts: 3,
        availableAt: now,
        payload: { trigger: 'scheduler' },
      });
      if (ok) enqueued += 1;
    }
  } catch {
    /* 表不存在/未配置时跳过 */
  }
  return { subscriptionRefreshes, mihomoFailovers, enqueued };
}
