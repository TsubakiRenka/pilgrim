import os from 'node:os';
import { query } from '../db/pool.js';
import { getPool } from '../db/pool.js';
import { buildConnectionAuthRequest, decryptConnectionSecret, getConnectionRow } from '../connections/connection-service.js';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';

export type OneBotAction = 'get_login_info' | 'get_friend_list' | 'get_group_list';

export interface OneBotFriend {
  userId: string;
  nickname: string;
  remark: string;
}

export interface OneBotGroup {
  groupId: string;
  groupName: string;
  memberCount: number | null;
  maxMemberCount: number | null;
}

export interface OneBotCallResult {
  ok: boolean;
  status: 'success' | 'not_configured' | 'auth_failed' | 'timeout' | 'unreachable' | 'failed';
  data?: unknown;
  errorCode?: string;
  message?: string;
}

interface QqInstanceRow {
  id: string;
  enabled: boolean;
  config: Record<string, unknown> | null;
  platform_binding: Record<string, unknown> | null;
}

async function getQqInstanceRow(tenantId: string, instanceId: string): Promise<QqInstanceRow> {
  const res = await query<QqInstanceRow>(
    `SELECT i.id, i.enabled, i.config, i.platform_binding
     FROM plugin_instances i
     JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
     WHERE i.tenant_id=$1 AND i.id=$2 AND p.plugin_id='qq-onebot' AND p.trust_level='first_party' AND p.deleted_at IS NULL`,
    [tenantId, instanceId],
  );
  const row = res.rows[0];
  if (!row) throw new AppError('PLUGIN_NOT_FOUND', 'QQ 插件实例不存在');
  return row;
}

function sanitizeText(value: unknown, max = 120): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}

function toCount(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function sanitizeOneBotFriends(raw: unknown): OneBotFriend[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: OneBotFriend[] = [];
  for (const item of raw.slice(0, 1000)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const userId = String(row.user_id ?? '').trim();
    if (!/^\d{3,20}$/.test(userId) || seen.has(userId)) continue;
    seen.add(userId);
    out.push({
      userId,
      nickname: sanitizeText(row.nickname, 80) || `QQ ${userId}`,
      remark: sanitizeText(row.remark, 80),
    });
    if (out.length >= 500) break;
  }
  return out.sort((a, b) => (a.remark || a.nickname).localeCompare(b.remark || b.nickname, 'zh-CN'));
}

export function sanitizeOneBotGroups(raw: unknown): OneBotGroup[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: OneBotGroup[] = [];
  for (const item of raw.slice(0, 1000)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const groupId = String(row.group_id ?? '').trim();
    if (!/^\d{5,20}$/.test(groupId) || seen.has(groupId)) continue;
    seen.add(groupId);
    out.push({
      groupId,
      groupName: sanitizeText(row.group_name, 100),
      memberCount: toCount(row.member_count),
      maxMemberCount: toCount(row.max_member_count),
    });
    if (out.length >= 500) break;
  }
  return out.sort((a, b) => (a.groupName || a.groupId).localeCompare(b.groupName || b.groupId, 'zh-CN'));
}

/** 调用当前实例绑定的 OneBot HTTP API；只允许只读目录/登录信息动作，不提供发送或写接口。 */
export async function callQqOneBot(
  tenantId: string,
  instanceId: string,
  action: OneBotAction,
  params: Record<string, unknown> = {},
): Promise<OneBotCallResult> {
  const inst = await getQqInstanceRow(tenantId, instanceId);
  const connectionId = typeof inst.platform_binding?.connectionId === 'string' ? inst.platform_binding.connectionId : '';
  if (!connectionId) {
    return { ok: false, status: 'not_configured', errorCode: 'ONEBOT_CONNECTION_NOT_CONFIGURED', message: '请先保存 OneBot 连接地址与访问令牌' };
  }
  const conn = await getConnectionRow(tenantId, connectionId);
  if (!conn || !conn.enabled) {
    return { ok: false, status: 'not_configured', errorCode: 'ONEBOT_CONNECTION_NOT_READY', message: 'OneBot 连接不存在或已停用' };
  }
  if (!conn.base_url || !/^https?:\/\//i.test(conn.base_url)) {
    return { ok: false, status: 'not_configured', errorCode: 'ONEBOT_HTTP_NOT_CONFIGURED', message: '请先填写 OneBot HTTP 地址' };
  }
  const base = conn.base_url.replace(/\/+$/, '');
  const target = `${base}/${action}`;
  let secret: string | null = null;
  try {
    secret = decryptConnectionSecret(tenantId, conn);
  } catch {
    return { ok: false, status: 'auth_failed', errorCode: 'ONEBOT_TOKEN_DECRYPT_FAILED', message: '访问令牌无法解密，请重新保存连接凭据' };
  }
  const { url, headers } = buildConnectionAuthRequest(conn, secret, target);
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  const allowPrivate = dp.allowPrivateNetwork === true && dp.processingLocation === 'local_only';
  const localPolicy = allowPrivate
    ? buildLocalNetworkPolicy(url, { allowedPaths: [new URL(url).pathname], allowQuery: new URL(url).search.length > 0 })
    : undefined;
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      timeoutMs: 8000,
      maxBytes: 2 * 1024 * 1024,
      maxRedirects: 0,
      ...(localPolicy ? { localNetworkPolicy: localPolicy } : {}),
      allowAuthorization: true,
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'auth_failed', errorCode: 'ONEBOT_AUTH_FAILED', message: 'OneBot 拒绝了访问令牌（401/403）' };
    }
    if (!res.ok) {
      return { ok: false, status: res.status >= 500 || res.status === 429 ? 'unreachable' : 'failed', errorCode: `ONEBOT_HTTP_${res.status}`, message: 'OneBot HTTP 请求未成功' };
    }
    const text = await res.text().catch(() => '');
    let json: Record<string, unknown> | null = null;
    try { json = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { json = null; }
    if (!json || typeof json !== 'object') {
      return { ok: false, status: 'failed', errorCode: 'ONEBOT_RESPONSE_INVALID', message: 'OneBot 返回的不是 JSON 对象' };
    }
    const retcode = json.retcode;
    const state = typeof json.status === 'string' ? json.status : '';
    if ((retcode !== undefined && Number(retcode) !== 0) || (state && state !== 'ok' && state !== 'async')) {
      return { ok: false, status: 'failed', errorCode: `ONEBOT_RETCODE_${String(retcode ?? state).slice(0, 24)}`, message: 'OneBot 返回失败状态' };
    }
    return { ok: true, status: 'success', data: json.data };
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    const message = err instanceof Error ? err.message : '';
    if (name === 'AbortError' || name === 'TimeoutError' || /timeout|abort/i.test(message)) {
      return { ok: false, status: 'timeout', errorCode: 'ONEBOT_TIMEOUT', message: '连接 OneBot 超时，请检查地址、端口和网络' };
    }
    if (/POLICY_DENIED|HOST_NOT_ALLOWED|BLOCKED_IP|BLOCKED_PROTOCOL/i.test(message)) {
      return { ok: false, status: 'failed', errorCode: 'ONEBOT_POLICY_DENIED', message: '当前连接策略不允许访问该地址' };
    }
    return { ok: false, status: 'unreachable', errorCode: 'ONEBOT_UNREACHABLE', message: '无法连接 OneBot HTTP，请检查地址和网络' };
  }
}

function configuredSelfId(config: Record<string, unknown> | null): string {
  return String(config?.selfId ?? '').trim();
}

export async function testQqOneBotConnection(
  tenantId: string,
  instanceId: string,
  actor: { userId: string; correlationId?: string | null },
) {
  const inst = await getQqInstanceRow(tenantId, instanceId);
  const configured = configuredSelfId(inst.config);
  const res = await callQqOneBot(tenantId, instanceId, 'get_login_info');
  let result: Record<string, unknown>;
  if (!res.ok) {
    result = {
      ok: false, status: res.status, errorCode: res.errorCode ?? 'ONEBOT_FAILED',
      message: res.message ?? '连接测试失败', configuredSelfId: configured || null,
    };
  } else {
    const data = (res.data ?? {}) as Record<string, unknown>;
    const userId = String(data.user_id ?? '').trim();
    const nickname = sanitizeText(data.nickname, 80);
    if (!/^\d{3,20}$/.test(userId)) {
      result = { ok: false, status: 'failed', errorCode: 'ONEBOT_LOGIN_INFO_INVALID', configuredSelfId: configured || null };
    } else {
      result = {
        ok: true, status: 'success', bot: { userId, nickname },
        configuredSelfId: configured || null,
        selfIdMatches: configured ? configured === userId : null,
      };
    }
  }
  await writeAudit(getPool(), {
    tenantId, actorType: 'user', actorId: actor.userId, action: 'qq.onebot.connection_test',
    targetType: 'plugin_instance', targetId: instanceId, outcome: result.ok ? 'success' : 'failure',
    correlationId: actor.correlationId ?? null, metadata: { status: result.status, errorCode: result.errorCode ?? null },
  });
  return result;
}

export async function listQqOneBotFriends(
  tenantId: string,
  instanceId: string,
): Promise<{ ok: boolean; status: OneBotCallResult['status']; items: OneBotFriend[]; errorCode?: string; message?: string }> {
  const res = await callQqOneBot(tenantId, instanceId, 'get_friend_list');
  if (!res.ok) return { ok: false, status: res.status, items: [], errorCode: res.errorCode, message: res.message };
  return { ok: true, status: 'success', items: sanitizeOneBotFriends(res.data) };
}

export async function listQqOneBotGroups(
  tenantId: string,
  instanceId: string,
): Promise<{ ok: boolean; status: OneBotCallResult['status']; items: OneBotGroup[]; errorCode?: string; message?: string }> {
  const res = await callQqOneBot(tenantId, instanceId, 'get_group_list');
  if (!res.ok) return { ok: false, status: res.status, items: [], errorCode: res.errorCode, message: res.message };
  return { ok: true, status: 'success', items: sanitizeOneBotGroups(res.data) };
}

export interface QqConnectionGuide {
  direction: 'reverse_websocket';
  listenHost: string;
  listenPort: number;
  wsPath: string;
  candidates: Array<{ label: string; url: string; scope: 'loopback' | 'lan' | 'configured' | 'public' }>;
  publicUrl: string | null;
  tls: { direct: 'none'; reverseProxyWss: boolean; note: string };
  tokenRequired: boolean;
  tokenConfigured: boolean;
  note: string;
}

/** 生成可复制的反向 WS 地址，明确区分仅本机、局域网与显式配置的公网地址，不虚构公网可达性。 */
export function buildQqConnectionGuide(
  config: Record<string, unknown> | null,
  opts: { publicWsUrl?: string | null; tokenConfigured?: boolean; interfaces?: ReturnType<typeof os.networkInterfaces> } = {},
): QqConnectionGuide {
  const listenHost = sanitizeText(config?.listenHost, 120) || '127.0.0.1';
  const port = Number(config?.listenPort) || 8090;
  const rawPath = sanitizeText(config?.wsPath, 200) || '/onebot/v11/ws';
  const wsPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const wildcard = ['0.0.0.0', '::', ''].includes(listenHost);
  const loopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(listenHost);
  const candidates: QqConnectionGuide['candidates'] = [];
  const add = (label: string, host: string, scope: QqConnectionGuide['candidates'][number]['scope']) => {
    if (!host) return;
    const target = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const url = `ws://${target}:${port}${wsPath}`;
    if (!candidates.some((c) => c.url === url)) candidates.push({ label, url, scope });
  };
  if (loopbackHost) add('仅本机', listenHost, 'loopback');
  if (wildcard) {
    add('本机回环', '127.0.0.1', 'loopback');
    const ifaces = opts.interfaces ?? os.networkInterfaces();
    for (const [name, list] of Object.entries(ifaces)) {
      for (const info of list ?? []) {
        if (info.family === 'IPv4' && !info.internal) add(`局域网 · ${name}`, info.address, 'lan');
      }
    }
  } else if (!loopbackHost) {
    add('已配置监听地址', listenHost, 'configured');
  }
  const envPublic = sanitizeText(opts.publicWsUrl ?? process.env.PILGRIM_PUBLIC_WS_URL, 500);
  let publicUrl: string | null = null;
  if (envPublic && /^wss?:\/\//i.test(envPublic)) {
    publicUrl = envPublic;
    if (!candidates.some((c) => c.url === envPublic)) candidates.push({ label: envPublic.startsWith('wss://') ? '公网/隧道（wss）' : '公网/隧道（ws）', url: envPublic, scope: 'public' });
  }
  return {
    direction: 'reverse_websocket',
    listenHost,
    listenPort: port,
    wsPath,
    candidates,
    publicUrl,
    tls: {
      direct: 'none',
      reverseProxyWss: Boolean(publicUrl?.startsWith('wss://')),
      note: '插件直接监听 ws://，不自行终止 TLS；公网使用 wss:// 时必须由反向代理/隧道转发到该端口，并保留访问令牌鉴权。',
    },
    tokenRequired: true,
    tokenConfigured: opts.tokenConfigured === true,
    note: loopbackHost
      ? '当前仅监听本机回环地址；如果 OneBot 与 pilgrim 不在同一网络命名空间，请在高级配置改为容器内可达地址（通常 0.0.0.0）并确保端口已发布。'
      : '请确认该端口已发布到 OneBot 所在网络，或通过反向代理/隧道转发；不要把无令牌端口暴露到公网。',
  };
}