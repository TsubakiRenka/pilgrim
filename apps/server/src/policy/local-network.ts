import net from 'node:net';
import dns from 'node:dns/promises';
import { AppError } from '../lib/errors.js';
import { parseIpv4ToBigInt, parseIpv6ToBigInt } from './ssrf.js';

/**
 * 受控本地/私网出站授权（M15.4.2 closeout SEC01–SEC07）。
 *
 * 该策略只应由管理员显式配置的连接/模型适配器在数据策略为
 * `processingLocation='local_only' && allowPrivateNetwork=true` 时构造；
 * 它把放行范围绑定到规范化后的协议、主机、端口与精确 API 路径，而不是
 * 向通用 HTTP 工具扩散布尔放行开关。重定向由 safeFetch 在携带该策略时一律拒绝。
 */
export interface LocalNetworkPolicy {
  protocol: 'http:' | 'https:';
  /** 规范化小写主机名；IPv6 不带方括号。 */
  hostname: string;
  /** 生效端口（默认 80/443 显式化）。 */
  port: string;
  /** 规范化 origin（协议 + 主机 + 非默认端口）。 */
  origin: string;
  /** 仅允许的精确 pathname 集合（不含查询串）。 */
  allowedPaths: string[];
  /** 仅对确有查询模板的已配置操作/鉴权测试开启；模型推理默认不允许查询串。 */
  allowQuery: boolean;
}

const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

const METADATA_V4 = new Set(['169.254.169.254', '100.100.100.200', '192.0.0.192']);
const METADATA_V6 = new Set(['fd00:ec2::254']);

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function canonicalHostname(raw: string): string {
  return stripBrackets(raw.trim().toLowerCase());
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function normalizeAuthorizedPath(input: string): string {
  if (!input.startsWith('/') || input.startsWith('//') || /[?#]/.test(input) || input.includes('\\')) {
    throw AppError.validation('授权路径必须是以 / 开头的精确路径');
  }
  let parsed: URL;
  try {
    parsed = new URL(input, 'http://local-policy.invalid');
  } catch {
    throw AppError.validation('授权路径格式不正确');
  }
  if (parsed.pathname !== input) {
    throw AppError.validation('授权路径必须规范化，不能包含点段或重复斜杠');
  }
  return parsed.pathname;
}

/** 与 safe-http 历史导出一致；只接受显式私网/环回（RFC1918、127/8、fc00::/7、::1）。 */
export function isExplicitLocalPrivateIp(ip: string): boolean {
  const v4 = parseIpv4ToBigInt(stripBrackets(ip.trim()));
  if (v4 !== null) {
    const inNet = (netNum: bigint, prefix: number) => (v4 >> BigInt(32 - prefix)) === (netNum >> BigInt(32 - prefix));
    return (
      inNet(0x0a000000n, 8) ||
      inNet(0xac100000n, 12) ||
      inNet(0xc0a80000n, 16) ||
      inNet(0x7f000000n, 8)
    );
  }
  const v6 = parseIpv6ToBigInt(stripBrackets(ip.trim()));
  if (v6 !== null) {
    // fc00::/7（ULA）与 ::1（本机回环）。IPv4 映射/兼容、链路本地、组播等一律拒绝。
    return (v6 >> 121n) === 0x7en || v6 === 1n;
  }
  return false;
}

/** 明确拒绝已知云元数据/管理端点地址，即使它落在 ULA 等放行网段内。 */
export function isKnownMetadataAddress(ip: string): boolean {
  const bare = stripBrackets(ip.trim()).toLowerCase().replace(/%.*$/, '');
  if (METADATA_V4.has(bare) || METADATA_V6.has(bare)) return true;
  const parsed6 = parseIpv6ToBigInt(bare);
  if (parsed6 !== null) {
    for (const addr of METADATA_V6) {
      if (parseIpv6ToBigInt(addr) === parsed6) return true;
    }
  }
  return false;
}

export function isKnownMetadataHost(hostname: string): boolean {
  const h = stripBrackets(hostname.trim().toLowerCase()).replace(/\.$/, '');
  return METADATA_HOSTS.has(h);
}

/**
 * 校验解析得到的全部 A/AAAA：任一地址不在显式本机/私网范围或命中云元数据即拒绝。
 * 调用方必须在连接时锁定已校验 IP（防 DNS Rebinding），不能只校验第一个地址。
 */
export function validateExplicitLocalAddresses(addresses: string[]): string[] {
  if (!addresses.length) {
    throw new AppError('PROVIDER_UNAVAILABLE', '域名解析失败', { retryable: true, details: { reasonCode: 'DNS_FAILED' } });
  }
  for (const ip of addresses) {
    if (isKnownMetadataAddress(ip)) {
      throw new AppError('POLICY_DENIED', '已拦截云元数据/管理端点地址', {
        details: { reasonCode: 'BLOCKED_METADATA_ADDRESS' },
      });
    }
    if (!isExplicitLocalPrivateIp(ip)) {
      throw new AppError('POLICY_DENIED', 'local_only 出站仅允许解析到显式私网/本机环回地址，已拦截链路本地/元数据/CGNAT/公网地址', {
        details: { reasonCode: 'BLOCKED_IP' },
      });
    }
  }
  return addresses;
}

/** 由最终请求 URL 构造绑定协议/主机/端口/精确路径的受控本地策略。 */
export function buildLocalNetworkPolicy(
  rawUrl: string,
  opts: { allowedPaths?: string[]; allowQuery?: boolean } = {},
): LocalNetworkPolicy {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('POLICY_DENIED', '仅允许 http/https 协议', { details: { reasonCode: 'BLOCKED_PROTOCOL' } });
  }
  if (url.username || url.password) {
    throw new AppError('POLICY_DENIED', 'URL 不允许包含凭据', { details: { reasonCode: 'URL_CREDENTIALS' } });
  }
  const hostname = canonicalHostname(url.hostname);
  if (!hostname || hostname.includes('%') || hostname.endsWith('.')) {
    throw new AppError('POLICY_DENIED', '授权主机名格式不合法', { details: { reasonCode: 'INVALID_LOCAL_HOST' } });
  }
  if (isKnownMetadataHost(hostname) || isKnownMetadataAddress(hostname)) {
    throw new AppError('POLICY_DENIED', '默认拒绝云元数据/管理端点', { details: { reasonCode: 'BLOCKED_METADATA_HOST' } });
  }
  if (net.isIP(hostname) === 0 && /^(?:0x[0-9a-f]+|\d+)$/i.test(hostname)) {
    throw new AppError('POLICY_DENIED', '不支持的数值主机名', { details: { reasonCode: 'NUMERIC_HOSTNAME' } });
  }
  const allowQuery = opts.allowQuery === true;
  if (!allowQuery && url.search) {
    throw new AppError('POLICY_DENIED', '本地授权端点不允许查询串', { details: { reasonCode: 'LOCAL_QUERY_NOT_ALLOWED' } });
  }
  const targetPath = normalizeAuthorizedPath(url.pathname);
  const requested = opts.allowedPaths?.length ? opts.allowedPaths : [targetPath];
  const allowedPaths = [...new Set(requested.map(normalizeAuthorizedPath))];
  if (!allowedPaths.includes(targetPath)) {
    throw AppError.validation('请求路径不在本地授权路径白名单中');
  }
  const port = effectivePort(url);
  const hostForOrigin = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  const origin = `${url.protocol}//${hostForOrigin}${port === defaultPort ? '' : `:${port}`}`;
  return {
    protocol: url.protocol,
    hostname,
    port,
    origin,
    allowedPaths,
    allowQuery,
  };
}

/** 在每一跳请求前断言目标仍完全落在已授权端点（协议、主机、端口、路径、查询串）。 */
export function assertLocalNetworkTarget(url: URL, policy: LocalNetworkPolicy): void {
  if (url.username || url.password) {
    throw new AppError('POLICY_DENIED', 'URL 不允许包含凭据', { details: { reasonCode: 'URL_CREDENTIALS' } });
  }
  if (url.protocol !== policy.protocol) {
    throw new AppError('POLICY_DENIED', '本地授权端点协议不匹配', { details: { reasonCode: 'LOCAL_PROTOCOL_MISMATCH' } });
  }
  const hostname = canonicalHostname(url.hostname);
  if (hostname !== policy.hostname || effectivePort(url) !== policy.port) {
    throw new AppError('POLICY_DENIED', '目标不在已授权的本地模型端点范围内', {
      details: { reasonCode: 'LOCAL_ORIGIN_MISMATCH' },
    });
  }
  const expectedOrigin = `${url.protocol}//${net.isIP(hostname) === 6 ? `[${hostname}]` : hostname}${
    policy.port === (url.protocol === 'https:' ? '443' : '80') ? '' : `:${policy.port}`
  }`;
  if (expectedOrigin !== policy.origin || url.origin !== policy.origin) {
    throw new AppError('POLICY_DENIED', '目标不在已授权的本地模型端点范围内', {
      details: { reasonCode: 'LOCAL_ORIGIN_MISMATCH' },
    });
  }
  if (!policy.allowQuery && url.search) {
    throw new AppError('POLICY_DENIED', '本地授权端点不允许查询串', { details: { reasonCode: 'LOCAL_QUERY_NOT_ALLOWED' } });
  }
  if (!policy.allowedPaths.includes(url.pathname)) {
    throw new AppError('POLICY_DENIED', '请求路径不在已授权本地端点路径白名单中', {
      details: { reasonCode: 'LOCAL_PATH_NOT_ALLOWED', path: url.pathname.slice(0, 120) },
    });
  }
}

/**
 * 解析显式授权本地主机的地址；只做地址校验，不发起连接。
 * DNS 结果可能同时含 IPv4/IPv6，全部通过校验后优先 IPv4（本机服务更常见），
 * 并在连接层锁定 chosenIp，避免二次解析导致 DNS Rebinding。
 */
export async function resolveLocalAuthorizedAddresses(hostname: string): Promise<string[]> {
  const bare = canonicalHostname(hostname);
  if (net.isIP(bare)) {
    const addresses = [bare];
    validateExplicitLocalAddresses(addresses);
    return addresses;
  }
  const [v4, v6] = await Promise.all([
    dns.resolve4(bare).catch(() => [] as string[]),
    dns.resolve6(bare).catch(() => [] as string[]),
  ]);
  let addresses = [...v4, ...v6];
  if (addresses.length === 0) {
    // 兼容 /etc/hosts 中的 localhost/本地主机名；仍校验全部解析结果。
    const looked = await dns.lookup(bare, { all: true, verbatim: true }).catch(() => []);
    addresses = looked.map((x) => x.address);
  }
  validateExplicitLocalAddresses(addresses);
  return addresses;
}