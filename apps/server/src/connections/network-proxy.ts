import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from '../lib/errors.js';
import { decryptSecret } from '../lib/crypto.js';
import { getConfig } from '../config.js';
import { isKnownMetadataAddress, isKnownMetadataHost } from '../policy/local-network.js';
import type { ConnectionRecord } from './connection-service.js';

/** 模型连接级代理运行态；凭据只存在于内存，绝不记录或回传。 */
export interface OutboundProxy {
  protocol: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
  endpointLabel: string;
}

function proxyAad(tenantId: string, connectionKey: string): string {
  return `${tenantId}:${connectionKey}:network-proxy`;
}

function parseProxyUrl(raw: string, expected?: 'http' | 'socks5'): OutboundProxy {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('PROXY_UNAVAILABLE', '模型代理 URL 无效', { retryable: false });
  }
  const protocol = url.protocol === 'http:' ? 'http' : url.protocol === 'socks5:' ? 'socks5' : null;
  if (!protocol || (expected && protocol !== expected)) {
    throw new AppError('PROXY_UNAVAILABLE', '模型代理协议仅支持 HTTP 或 SOCKS5', { retryable: false });
  }
  if (!url.hostname || !url.port) {
    throw new AppError('PROXY_UNAVAILABLE', '模型代理缺少主机或端口', { retryable: false });
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isKnownMetadataHost(host) || isKnownMetadataAddress(host)) {
    throw new AppError('POLICY_DENIED', '模型代理端点禁止指向云元数据/管理地址', { retryable: false });
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError('PROXY_UNAVAILABLE', '模型代理端口无效', { retryable: false });
  }
  return {
    protocol,
    host,
    port,
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    endpointLabel: `${protocol}://${host.includes(':') ? `[${host}]` : host}:${port}`,
  };
}

/** 校验并解析需加密保存的代理 URL；返回脱敏元数据与规范化 URL。 */
export function normalizeProxyUrlForStorage(
  input: { protocol: 'http' | 'socks5'; url: string },
): { parsed: OutboundProxy; canonicalUrl: string } {
  const parsed = parseProxyUrl(input.url, input.protocol);
  const u = new URL(input.url);
  const canonicalUrl = `${u.protocol}//${u.username ? `${encodeURIComponent(u.username)}${u.password ? `:${encodeURIComponent(u.password)}` : ''}@` : ''}${u.hostname.includes(':') && !u.hostname.startsWith('[') ? `[${u.hostname}]` : u.hostname}:${u.port}`;
  return { parsed, canonicalUrl };
}

export function proxyViewMetadata(parsed: OutboundProxy): Record<string, unknown> {
  return {
    mode: 'proxy',
    protocol: parsed.protocol,
    host: parsed.host,
    port: parsed.port,
    hasCredential: !!(parsed.username || parsed.password),
    endpointLabel: parsed.endpointLabel,
  };
}

/**
 * 解析连接生效代理：
 * - inherit：使用部署默认 `PILGRIM_MODEL_PROXY_URL`；未配置则不启用代理（保持升级前行为）。
 * - direct：显式直连，忽略部署默认。
 * - proxy：解密连接专属密文；缺失或无法解密时 fail-closed，绝不静默直连。
 */
export function resolveConnectionProxy(
  conn: Pick<ConnectionRecord, 'tenant_id' | 'connection_key' | 'config' | 'data_policy' | 'network_proxy_encrypted'>,
): OutboundProxy | null {
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  if (dp.processingLocation === 'local_only' && dp.allowPrivateNetwork === true) {
    const proxyCfg = (conn.config ?? {}) as Record<string, unknown>;
    const mode = (proxyCfg.networkProxy as { mode?: string } | undefined)?.mode;
    if (mode === 'proxy') {
      throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站', { retryable: false });
    }
  }
  const proxyCfg = ((conn.config ?? {}) as Record<string, unknown>).networkProxy as
    | { mode?: string; protocol?: string }
    | undefined;
  const mode = proxyCfg?.mode ?? 'inherit';
  if (mode === 'direct') return null;
  if (mode === 'proxy') {
    if (!conn.network_proxy_encrypted) {
      throw new AppError('PROXY_UNAVAILABLE', '已指定模型代理但未保存代理配置', { retryable: false });
    }
    let plain: string;
    try {
      plain = decryptSecret(getConfig().APP_MASTER_KEY, conn.network_proxy_encrypted, proxyAad(conn.tenant_id, conn.connection_key));
    } catch {
      throw new AppError('PROXY_UNAVAILABLE', '模型代理凭据无法解密，请重新填写代理配置', { retryable: false });
    }
    const expected = proxyCfg?.protocol === 'socks5' ? 'socks5' : proxyCfg?.protocol === 'http' ? 'http' : undefined;
    return parseProxyUrl(plain, expected);
  }
  const defaults = process.env.PILGRIM_MODEL_PROXY_URL?.trim();
  return defaults ? parseProxyUrl(defaults) : null;
}

/** 解析并验证代理端点 IP（阻止 DNS 指向元数据地址）；返回绑定 IP 供 TCP 连接。 */
export async function resolveProxyEndpointIp(proxy: OutboundProxy): Promise<{ ip: string; family: 4 | 6 }> {
  let addresses: string[];
  if (net.isIP(proxy.host) !== 0) {
    addresses = [proxy.host];
  } else {
    try {
      addresses = (await dns.lookup(proxy.host, { all: true, verbatim: true })).map((r) => r.address);
    } catch {
      throw new AppError('PROXY_UNAVAILABLE', '无法解析模型代理地址', { retryable: false });
    }
  }
  if (!addresses.length) throw new AppError('PROXY_UNAVAILABLE', '无法解析模型代理地址', { retryable: false });
  for (const ip of addresses) {
    if (isKnownMetadataAddress(ip)) {
      throw new AppError('POLICY_DENIED', '模型代理端点禁止指向云元数据/管理地址', { retryable: false });
    }
  }
  const chosen = addresses[0]!;
  return { ip: chosen, family: net.isIP(chosen) === 6 ? 6 : 4 };
}

export { proxyAad };