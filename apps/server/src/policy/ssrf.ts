import net from 'node:net';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { AppError } from '../lib/errors.js';
import { getConfig } from '../config.js';
import { query } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';

/**
 * SSRF 防护（文档 13.4 / FIX-04 / FIX-30）。
 * 地址判定一律先把 IP 归一化为整数（IPv4 32 位 / IPv6 128 位），再按 CIDR 网段比较，
 * 不使用字符串前缀或正则匹配，避免 `::ffff:7f00:1` 等表示法绕过。
 */

export function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

export function parseIpv6ToBigInt(raw: string): bigint | null {
  let ip = raw.trim().toLowerCase();
  if (!ip) return null;
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  if (!ip.includes(':')) return null;

  // 末尾内嵌 IPv4（如 ::ffff:127.0.0.1）先转换为两组十六进制。
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4ToBigInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >> 16n) & 0xffffn).toString(16);
    const lo = (v4 & 0xffffn).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups = s.split(':');
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      nums.push(parseInt(g, 16));
    }
    return nums;
  };
  const left = parseGroups(halves[0]!);
  const right = halves.length === 2 ? parseGroups(halves[1]!) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) {
    if (left.length !== 8) return null;
  } else if (left.length + right.length >= 8) {
    return null;
  }
  const groups = [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(g);
  return out;
}

/** 把任意地址字面量解析为 { family, value }；非法返回 null。 */
export function normalizeIp(raw: string): { family: 4 | 6; value: bigint } | null {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const bare = ip.includes('%') ? ip.slice(0, ip.indexOf('%')) : ip;
  if (net.isIP(bare) === 4) {
    const v = parseIpv4ToBigInt(bare);
    return v === null ? null : { family: 4, value: v };
  }
  if (net.isIP(bare) === 6) {
    const v = parseIpv6ToBigInt(bare);
    return v === null ? null : { family: 6, value: v };
  }
  return null;
}

function inPrefix(value: bigint, network: bigint, prefix: number, bits: number): boolean {
  const shift = BigInt(bits - prefix);
  return value >> shift === network >> shift;
}

function cidr4(a: number, b: number, c: number, d: number, prefix: number): [bigint, number, number] {
  const value = (BigInt(a) << 24n) | (BigInt(b) << 16n) | (BigInt(c) << 8n) | BigInt(d);
  return [value, prefix, 32];
}

// FIX-04：IPv4 保留/私有/组播/文档段完整列表。
const BLOCKED_V4: [bigint, number, number][] = [
  cidr4(0, 0, 0, 0, 8), // 0.0.0.0/8
  cidr4(10, 0, 0, 0, 8), // 10/8
  cidr4(100, 64, 0, 0, 10), // CGNAT 100.64/10
  cidr4(127, 0, 0, 0, 8), // 环回
  cidr4(169, 254, 0, 0, 16), // 链路本地 + 云元数据 169.254.169.254
  cidr4(172, 16, 0, 0, 12), // 172.16/12
  cidr4(192, 0, 0, 0, 24), // IETF 协议分配 192.0.0.0/24
  cidr4(192, 0, 2, 0, 24), // TEST-NET-1 192.0.2.0/24
  cidr4(192, 88, 99, 0, 24), // 6to4 中继 192.88.99.0/24
  cidr4(192, 168, 0, 0, 16), // 192.168/16
  cidr4(198, 18, 0, 0, 15), // 基准测试 198.18/15
  cidr4(198, 51, 100, 0, 24), // TEST-NET-2
  cidr4(203, 0, 113, 0, 24), // TEST-NET-3
  cidr4(224, 0, 0, 0, 4), // 组播 224/4
  cidr4(240, 0, 0, 0, 4), // 保留 240/4
];

/** 从左（高位）对齐的 8 组 IPv6 值，右侧补 0。例如 ::ffff:0:0 → [0,0,0,0,0,0xffff,0,0]。 */
function v6Groups(groups: (number | string)[]): bigint {
  let out = 0n;
  for (let i = 0; i < 8; i++) {
    const raw = i < groups.length ? groups[i]! : 0;
    const g = typeof raw === 'string' ? parseInt(raw, 16) : raw;
    out = (out << 16n) | BigInt(g);
  }
  return out;
}

const BLOCKED_V6: [bigint, number][] = [
  [v6Groups([]), 128], // ::/128 未指定
  [v6Groups([0, 0, 0, 0, 0, 0, 0, 1]), 128], // ::1/128 环回（值 1）
  [v6Groups([]), 96], // ::/96 IPv4-compatible（含 ::127.0.0.1）
  [v6Groups([0, 0, 0, 0, 0, 'ffff', 0, 0]), 96], // ::ffff:0:0/96 IPv4-mapped（含十六进制形式）
  [v6Groups([0, 0, 0, 0, 'ffff', 0, 0, 0]), 96], // ::ffff:0:0:0/96 IPv4-translated（RFC 2765）
  [v6Groups(['64', 'ff9b', 0, 0, 0, 0, 0, 0]), 96], // 64:ff9b::/96 NAT64 well-known
  [v6Groups(['64', 'ff9b', 1]), 48], // 64:ff9b:1::/48 NAT64 local-use
  [v6Groups(['100']), 64], // 100::/64 discard-only
  [v6Groups(['2001']), 32], // 2001::/32 Teredo
  [v6Groups(['2001', 'db8']), 32], // 2001:db8::/32 文档
  [v6Groups(['2002']), 16], // 2002::/16 6to4
  [v6Groups(['fc00']), 7], // fc00::/7 唯一本地
  [v6Groups(['fe80']), 10], // fe80::/10 链路本地
  [v6Groups(['ff00']), 8], // ff00::/8 组播
];

function isBlockedV4Value(v: bigint): boolean {
  return BLOCKED_V4.some(([net4, prefix, bits]) => inPrefix(v, net4, prefix, bits));
}

/** 返回拒绝原因码；null 表示放行。 */
export function classifyBlockedIp(rawIp: string): string | null {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return 'EMPTY_IP';
  const parsed = normalizeIp(ip);
  if (!parsed) return 'INVALID_IP';
  if (parsed.family === 4) {
    return isBlockedV4Value(parsed.value) ? 'BLOCKED_IPV4_RANGE' : null;
  }
  for (const [net6, prefix] of BLOCKED_V6) {
    if (inPrefix(parsed.value, net6, prefix, 128)) return 'BLOCKED_IPV6_RANGE';
  }
  return null;
}

/** 纯地址判定便于单元测试（GS-008）。非法字面量一律拒绝。 */
export function isBlockedIp(rawIp: string): boolean {
  return classifyBlockedIp(rawIp) !== null;
}

export interface ValidatedUrl {
  url: URL;
  addresses: string[];
  chosenIp: string;
}

export interface FetchAuditContext {
  tenantId?: string;
  userId?: string | null;
  agentId?: string | null;
  correlationId?: string | null;
  decisionId?: string | null;
  actionRequestId?: string | null;
}

export function sanitizeUrlForAudit(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 300);
  } catch {
    return String(raw).slice(0, 300);
  }
}

/** 拒绝点审计（FIX-04/FIX-30）：脱敏 URL、解析 IP、策略决策与关联 ID。best-effort。 */
async function auditFetchDenied(
  ctx: FetchAuditContext | undefined,
  rawUrl: string,
  reasonCode: string,
  message: string,
  resolvedIps: string[] = [],
): Promise<void> {
  if (!ctx?.tenantId) return;
  try {
    await writeAudit(
      { query } as unknown as Parameters<typeof writeAudit>[0],
      {
        tenantId: ctx.tenantId,
        actorType: 'agent_runtime',
        actorId: ctx.agentId ?? 'system',
        action: 'policy.web_fetch_denied',
        targetType: 'url',
        targetId: null,
        decisionId: ctx.decisionId ?? null,
        outcome: 'denied',
        reasonCode,
        correlationId: ctx.correlationId ?? null,
        metadata: {
          url: sanitizeUrlForAudit(rawUrl),
          resolvedIps: resolvedIps.slice(0, 8),
          decision: 'deny',
          message: message.slice(0, 200),
          policyVersion: 'ssrf-v2',
          actionRequestId: ctx.actionRequestId ?? null,
        },
      },
    );
  } catch {
    // 审计写入失败不能掩盖拒绝结果。
  }
}

function assertUrlHostAllowed(url: URL): string {
  if (url.username || url.password) {
    throw new AppError('POLICY_DENIED', 'URL 不允许包含凭据', {
      details: { reasonCode: 'URL_CREDENTIALS' },
    });
  }
  const rawHost = url.hostname.toLowerCase();
  const hostname = rawHost.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new AppError('POLICY_DENIED', '缺少主机名', { details: { reasonCode: 'EMPTY_HOST' } });
  }
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.home.arpa') ||
    hostname === 'metadata.google.internal'
  ) {
    throw new AppError('POLICY_DENIED', '禁止访问本机或内部域名', {
      details: { reasonCode: 'BLOCKED_HOSTNAME' },
    });
  }
  return hostname;
}

/** 校验 scheme/主机名/DNS 解析结果；所有 A/AAAA 都验证，任一命中保留段即拒绝。 */
export async function validateFetchUrl(input: string): Promise<ValidatedUrl> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('POLICY_DENIED', '仅允许 http/https 协议', {
      details: { reasonCode: 'BLOCKED_PROTOCOL' },
    });
  }
  url.hash = '';
  const hostname = assertUrlHostAllowed(url);

  let addresses: string[] = [];
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    // 形如 2130706433 / 0x7f000001 的整数主机名：WHATWG URL 已归一化为点分 IPv4，
    // 若仍残留纯数字/十六进制主机名则直接拒绝，避免绕过 DNS 校验。
    if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) {
      throw new AppError('POLICY_DENIED', '不支持的数值主机名', {
        details: { reasonCode: 'NUMERIC_HOSTNAME' },
      });
    }
    try {
      const [v4, v6] = await Promise.all([
        dns.resolve4(hostname).catch(() => [] as string[]),
        dns.resolve6(hostname).catch(() => [] as string[]),
      ]);
      addresses = [...v4, ...v6];
    } catch {
      addresses = [];
    }
    if (addresses.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', '域名解析失败', {
        details: { reasonCode: 'DNS_FAILED', hostname },
      });
    }
  }

  // 全部解析结果逐一校验：任一 A/AAAA 落入保留段即整体拒绝（防 DNS Rebinding / 多记录混入）。
  const blockedReasons = addresses.map((ip) => classifyBlockedIp(ip));
  if (blockedReasons.some((r) => r !== null)) {
    throw new AppError('POLICY_DENIED', '目标解析到私有/保留地址，已拒绝', {
      details: { reasonCode: 'BLOCKED_RESOLVED_IP', addresses },
    });
  }
  const chosenIp = addresses[0]!;
  return { url, addresses, chosenIp };
}

const ALLOWED_CONTENT_TYPES = [
  'text/html',
  'text/plain',
  'application/json',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
];

export interface FetchTextResult {
  finalUrl: string;
  status: number;
  contentType: string;
  text: string;
  bytes: number;
}

// ---- 出站并发与速率限制（FIX-30）：按租户+用户维度 ----
const activeFetches = new Map<string, number>();
const fetchWindows = new Map<string, number[]>();

export function parseRateWindow(raw: string | undefined, fallbackMs = 60_000, fallbackMax = 10): { max: number; windowMs: number } {
  if (!raw) return { max: fallbackMax, windowMs: fallbackMs };
  const m = /^\s*(\d+)\s*\/\s*(\d+)\s*([smhd])\s*$/i.exec(raw);
  if (!m) return { max: fallbackMax, windowMs: fallbackMs };
  const max = Number(m[1]);
  const n = Number(m[2]);
  const unit = m[3]!.toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  if (max < 1 || n < 1) return { max: fallbackMax, windowMs: fallbackMs };
  return { max, windowMs: n * mult };
}

function safeCfg() {
  try {
    return getConfig();
  } catch {
    return null;
  }
}

export function acquireFetchPermit(key: string): () => void {
  const cfg = safeCfg();
  const maxConcurrency = cfg?.WEB_FETCH_MAX_CONCURRENCY ?? 2;
  const rule = parseRateWindow(cfg?.WEB_FETCH_RATE_LIMIT ?? '10/1m', 60_000, 10);
  const now = Date.now();
  const active = activeFetches.get(key) ?? 0;
  if (active >= maxConcurrency) {
    throw new AppError('RESOURCE_BUDGET_EXCEEDED', '出站抓取并发已达上限，请稍后重试', {
      retryable: true,
    });
  }
  const window = (fetchWindows.get(key) ?? []).filter((t) => now - t < rule.windowMs);
  if (window.length >= rule.max) {
    throw new AppError('RESOURCE_BUDGET_EXCEEDED', '出站抓取过于频繁，请稍后重试', {
      retryable: true,
      details: { retryAfterSec: Math.ceil((window[0]! + rule.windowMs - now) / 1000) },
    });
  }
  activeFetches.set(key, active + 1);
  window.push(now);
  fetchWindows.set(key, window);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = activeFetches.get(key) ?? 1;
    if (cur <= 1) activeFetches.delete(key);
    else activeFetches.set(key, cur - 1);
  };
}

interface HopResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestHop(
  url: URL,
  chosenIp: string,
  overallSignal: AbortSignal,
  remainingMs: number,
  maxBytes: number,
): Promise<HopResult> {
  return new Promise<HopResult>((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const hostnameNoBracket = url.hostname.replace(/^\[|\]$/g, '');
    const family = net.isIP(chosenIp) === 6 ? 6 : 4;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = lib.request(
      {
        method: 'GET',
        host: chosenIp,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        servername: net.isIP(hostnameNoBracket) ? undefined : hostnameNoBracket,
        path: `${url.pathname}${url.search}`,
        headers: {
          Host: url.host,
          'User-Agent': 'CompanionAI-Fetch/1.0 (+readonly)',
          Accept: 'text/html,text/plain,application/json',
        },
        timeout: Math.max(1, remainingMs),
        lookup: (_h: string, _o: unknown, cb: (err: Error | null, addr: string, fam: number) => void) => {
          cb(null, chosenIp, family);
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            finish(() => reject(new AppError('VALIDATION_ERROR', '响应体超过大小限制')));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        res.on('error', (err) => finish(() => reject(err)));
      },
    );
    const onAbort = () => {
      req.destroy(new AppError('PROVIDER_TIMEOUT', '抓取总时长超时', { retryable: true }));
    };
    if (overallSignal.aborted) {
      onAbort();
      return;
    }
    overallSignal.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new AppError('PROVIDER_TIMEOUT', '抓取超时', { retryable: true })));
    req.on('error', (err) => {
      overallSignal.removeEventListener('abort', onAbort);
      finish(() => {
        if (err instanceof AppError) reject(err);
        else if (overallSignal.aborted) reject(new AppError('PROVIDER_TIMEOUT', '抓取总时长超时', { retryable: true }));
        else reject(new AppError('PROVIDER_UNAVAILABLE', '无法连接目标地址', { retryable: true, cause: err }));
      });
    });
    req.on('close', () => overallSignal.removeEventListener('abort', onAbort));
    req.end();
  });
}

/**
 * 安全抓取只读文本：绑定已验证 IP（防 DNS Rebinding）、逐跳重定向重验、
 * 总时长/体积/Content-Type 限制、按用户出站并发与速率限制、拒绝点审计（FIX-04/30）。
 */
export async function safeFetchText(
  rawUrl: string,
  opts: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    audit?: FetchAuditContext;
    /** 测试注入：替换 DNS 解析（验证 DNS Rebinding 场景）。 */
    resolveHost?: (hostname: string) => Promise<string[]>;
  } = {},
): Promise<FetchTextResult> {
  const cfg = safeCfg();
  const timeoutMs = opts.timeoutMs ?? cfg?.WEB_FETCH_TIMEOUT_MS ?? 10_000;
  const maxBytes = opts.maxBytes ?? cfg?.WEB_FETCH_MAX_BYTES ?? 2 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 3;
  const audit = opts.audit;

  const permitKey = `${audit?.tenantId ?? 'local'}:${audit?.userId ?? 'anonymous'}`;
  let release: (() => void) | null = null;
  try {
    release = acquireFetchPermit(permitKey);
  } catch (err) {
    await auditFetchDenied(audit, rawUrl, err instanceof AppError ? err.code : 'RATE_LIMITED', err instanceof Error ? err.message : '出站预算超限');
    throw err;
  }

  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let current = rawUrl;
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let validated: ValidatedUrl;
      try {
        if (opts.resolveHost) {
          // 测试注入解析器：仍走完整网段判定逻辑。
          validated = await validateWithResolver(current, opts.resolveHost);
        } else {
          validated = await validateFetchUrl(current);
        }
      } catch (err) {
        const code = err instanceof AppError ? err.code : 'POLICY_DENIED';
        const details = err instanceof AppError ? (err.details as { reasonCode?: string; addresses?: string[] } | undefined) : undefined;
        await auditFetchDenied(
          audit,
          current,
          details?.reasonCode ?? code,
          err instanceof Error ? err.message : 'URL 校验失败',
          details?.addresses,
        );
        throw err;
      }
      const { url, chosenIp } = validated;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new AppError('PROVIDER_TIMEOUT', '抓取总时长超时', { retryable: true });
        await auditFetchDenied(audit, current, 'FETCH_TIMEOUT', err.message, [chosenIp]);
        throw err;
      }

      let result: HopResult;
      try {
        result = await requestHop(url, chosenIp, controller.signal, remaining, maxBytes);
      } catch (err) {
        if (err instanceof AppError && err.code === 'VALIDATION_ERROR') {
          await auditFetchDenied(audit, current, 'BODY_TOO_LARGE', err.message, [chosenIp]);
        } else if (err instanceof AppError && err.code === 'PROVIDER_TIMEOUT') {
          await auditFetchDenied(audit, current, 'FETCH_TIMEOUT', err.message, [chosenIp]);
        }
        throw err;
      }

      if (result.status >= 300 && result.status < 400 && result.headers.location) {
        if (hop === maxRedirects) {
          const err = AppError.validation('重定向次数过多');
          await auditFetchDenied(audit, current, 'TOO_MANY_REDIRECTS', err.message, [chosenIp]);
          throw err;
        }
        current = new URL(result.headers.location, url).toString();
        continue;
      }

      const contentType = String(result.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      // FIX-30：Content-Type 必须存在且属于文本白名单。
      if (!contentType || !ALLOWED_CONTENT_TYPES.some((c) => contentType === c || contentType.startsWith(`${c}+`))) {
        const err = AppError.validation(
          contentType ? `不支持的内容类型：${contentType}（仅文本类）` : '响应缺少 Content-Type，已拒绝',
        );
        await auditFetchDenied(audit, current, 'CONTENT_TYPE_REJECTED', err.message, [chosenIp]);
        throw err;
      }
      // 魔数/二进制嗅探：前 512 字节含 NUL 视为二进制拒绝。
      if (result.body.subarray(0, 512).includes(0)) {
        const err = AppError.validation('响应体疑似二进制内容，已拒绝');
        await auditFetchDenied(audit, current, 'BINARY_BODY_REJECTED', err.message, [chosenIp]);
        throw err;
      }
      if (result.status < 200 || result.status >= 300) {
        const err = new AppError('PROVIDER_UNAVAILABLE', `目标返回 HTTP ${result.status}`);
        await auditFetchDenied(audit, current, 'HTTP_ERROR', err.message, [chosenIp]);
        throw err;
      }

      return {
        finalUrl: current,
        status: result.status,
        contentType,
        text: result.body.toString('utf8').slice(0, maxBytes),
        bytes: result.body.length,
      };
    }
    throw AppError.validation('抓取失败');
  } finally {
    clearTimeout(timer);
    release?.();
  }
}

/** 与 validateFetchUrl 等价，但使用注入的解析器（仅测试用，仍按全部 A/AAAA 校验）。 */
async function validateWithResolver(
  input: string,
  resolveHost: (hostname: string) => Promise<string[]>,
): Promise<ValidatedUrl> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('POLICY_DENIED', '仅允许 http/https 协议', {
      details: { reasonCode: 'BLOCKED_PROTOCOL' },
    });
  }
  url.hash = '';
  const hostname = assertUrlHostAllowed(url);
  let addresses: string[];
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    addresses = await resolveHost(hostname);
    if (addresses.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', '域名解析失败', {
        details: { reasonCode: 'DNS_FAILED', hostname },
      });
    }
  }
  if (addresses.some((ip) => isBlockedIp(ip))) {
    throw new AppError('POLICY_DENIED', '目标解析到私有/保留地址，已拒绝', {
      details: { reasonCode: 'BLOCKED_RESOLVED_IP', addresses },
    });
  }
  return { url, addresses, chosenIp: addresses[0]! };
}