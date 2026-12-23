import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { AppError } from './errors.js';
import { classifyBlockedIp, validateFetchUrl, type ValidatedUrl } from '../policy/ssrf.js';
import { parseIpv4ToBigInt, parseIpv6ToBigInt } from '../policy/ssrf.js';

/**
 * R-03：统一安全出站 HTTP（禁止业务代码裸 fetch）。
 * - 默认仅 https 公网地址；仅显式 allowPrivateNetwork+allowHttp（local_only）允许私网/HTTP。
 * - DNS 全量 A/AAAA 校验后把验证过的 IP 作为 lookup 结果绑定到本次连接（防 DNS Rebinding）。
 * - 逐跳重定向重新校验；http.request 不读取 HTTP_PROXY 环境变量（禁代理环境变量）。
 * - 禁止 Cookie / Proxy-Authorization；Authorization 仅 allowAuthorization=true 时可显式传入。
 * - 总超时 + AbortSignal + 响应体大小上限。
 */
export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowPrivateNetwork?: boolean;
  allowHttp?: boolean;
  allowAuthorization?: boolean;
  /** 仅受信第一方平台适配器：配合非空 allowedHosts 发送平台 Cookie；默认禁止。禁止随跨域重定向转发。 */
  allowPlatformCookie?: boolean;
  /** 可选：每一跳重定向后都要求目标主机仍在此白名单内（操作能力必须传入 allowedHosts）。 */
  allowedHosts?: string[];
}

/**
 * local_only 显式模式（allowPrivateNetwork+allowHttp，仅管理员配置的本地连接）放行：
 * RFC1918、IPv4/IPv6 环回、IPv6 ULA；链路本地/元数据(169.254/fe80)/CGNAT/组播等仍拒绝。
 */
export function isExplicitLocalPrivateIp(ip: string): boolean {
  const v4 = parseIpv4ToBigInt(ip);
  if (v4 !== null) {
    const inNet = (netNum: bigint, prefix: number) => (v4 >> BigInt(32 - prefix)) === (netNum >> BigInt(32 - prefix));
    return (
      inNet(0x0a000000n, 8) ||
      inNet(0xac100000n, 12) ||
      inNet(0xc0a80000n, 16) ||
      inNet(0x7f000000n, 8)
    );
  }
  const v6 = parseIpv6ToBigInt(ip);
  if (v6 !== null) {
    // fc00::/7（ULA）与 ::1（本机回环）。其余 IPv6 链路本地/映射地址一律拒绝。
    return (v6 >> 121n) === 0x7en || v6 === 1n;
  }
  return false;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_REQUEST_HEADERS = new Set(['cookie', 'proxy-authorization', 'proxy-authorization', 'connection', 'host', 'content-length']);

function sanitizeHeaders(input: Record<string, string> | undefined, allowAuthorization: boolean, allowCookie = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(input ?? {})) {
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(key)) {
      if (key === 'host' || key === 'content-length') continue; // 由 http.request 重新生成
      if (key === 'cookie' && allowCookie) {
        out[rawKey] = value;
        continue;
      }
      throw new AppError('POLICY_DENIED', `不允许的出站请求头：${key}`, { details: { reasonCode: 'FORBIDDEN_HEADER' } });
    }
    if (key === 'authorization' && !allowAuthorization) {
      throw new AppError('POLICY_DENIED', '默认禁止显式 Authorization 请求头', {
        details: { reasonCode: 'FORBIDDEN_HEADER' },
      });
    }
    out[rawKey] = value;
  }
  return out;
}

async function validateOutbound(rawUrl: string, init: SafeFetchInit): Promise<ValidatedUrl & { skipPrivateCheck: boolean }> {
  const allowPrivate = init.allowPrivateNetwork === true && init.allowHttp === true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  if (allowPrivate) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AppError('POLICY_DENIED', '仅允许 http/https 协议', { details: { reasonCode: 'BLOCKED_PROTOCOL' } });
    }
    if (parsed.username || parsed.password) {
      throw new AppError('POLICY_DENIED', 'URL 不允许包含凭据', { details: { reasonCode: 'URL_CREDENTIALS' } });
    }
    parsed.hash = '';
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    let addresses: string[] = [];
    if (net.isIP(hostname)) addresses = [hostname];
    else {
      const [v4, v6] = await Promise.all([dns.resolve4(hostname).catch(() => []), dns.resolve6(hostname).catch(() => [])]);
      addresses = [...v4, ...v6];
    }
    if (addresses.length === 0) {
      throw new AppError('PROVIDER_UNAVAILABLE', '域名解析失败', { details: { reasonCode: 'DNS_FAILED', hostname } });
    }
    if (!addresses.every((ip) => isExplicitLocalPrivateIp(ip))) {
      throw new AppError('POLICY_DENIED', 'local_only 出站仅允许解析到显式私网/本机环回地址，已拦截链路本地/元数据/CGNAT 等地址', {
        details: { reasonCode: 'BLOCKED_IP' },
      });
    }
    return { url: parsed, addresses, chosenIp: addresses[0]!, skipPrivateCheck: false };
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError('POLICY_DENIED', '默认仅允许 https 出站请求', { details: { reasonCode: 'BLOCKED_PROTOCOL' } });
  }
  const validated = await validateFetchUrl(rawUrl);
  return { ...validated, skipPrivateCheck: false };
}

function headersToHeaders(raw: http.IncomingHttpHeaders): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) for (const x of v) h.append(k, x);
    else if (v !== undefined) h.set(k, v);
  }
  return h;
}

function requestOnce(
  validated: ValidatedUrl & { skipPrivateCheck: boolean },
  init: SafeFetchInit,
  signal: AbortSignal,
  remainingMs: number,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const url = validated.url;
    const lib = url.protocol === 'https:' ? https : http;
    const hostnameNoBracket = url.hostname.replace(/^\[|\]$/g, '');
    const family = net.isIP(validated.chosenIp) === 6 ? 6 : 4;
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body;
    const baseHeaders: Record<string, string> = {
      'User-Agent': 'CompanionAI-SafeHTTP/1.0',
      Accept: '*/*',
      ...sanitizeHeaders(init.headers, init.allowAuthorization === true, init.allowPlatformCookie === true),
    };
    if (body !== undefined) {
      baseHeaders['Content-Length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
    }
    let settled = false;
    const req = lib.request(
      {
        method,
        hostname: hostnameNoBracket,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        servername: net.isIP(hostnameNoBracket) ? undefined : hostnameNoBracket,
        headers: baseHeaders,
        // 绑定已验证 IP，避免校验后再次解析造成 DNS Rebinding。
        lookup: ((_h: string, lookupOpts: { all?: boolean }, cb: (err: Error | null, addr: string | Array<{ address: string; family: number }>, fam?: number) => void) => {
          // Node 22 happy-eyeballs（autoSelectFamily）会以 { all: true } 调用 lookup，
          // 此时必须回调 [{ address, family }] 数组；仍绑定已校验 IP，防 DNS Rebinding。
          if (lookupOpts && lookupOpts.all === true) {
            cb(null, [{ address: validated.chosenIp, family }]);
          } else {
            cb(null, validated.chosenIp, family);
          }
        }) as never,
      },
      (res) => {
        settled = true;
        resolve(res);
      },
    );
    const abort = () => {
      req.destroy(new AppError('PROVIDER_TIMEOUT', '出站请求超时或已取消', { retryable: true }));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    req.setTimeout(Math.max(1, remainingMs), () => {
      req.destroy(new AppError('PROVIDER_TIMEOUT', '出站请求超时', { retryable: true }));
    });
    req.on('error', (err) => {
      signal.removeEventListener('abort', abort);
      if (settled) return;
      if (err instanceof AppError) reject(err);
      else if (signal.aborted) reject(new AppError('PROVIDER_TIMEOUT', '出站请求超时或已取消', { retryable: true }));
      else reject(new AppError('PROVIDER_UNAVAILABLE', '无法连接目标地址', { retryable: true, cause: err }));
    });
    req.on('close', () => signal.removeEventListener('abort', abort));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** 统一安全出站，返回标准 Response（可 .json/.text/.arrayBuffer 或流式读取 .body）。 */
export async function safeFetch(rawUrl: string, init: SafeFetchInit = {}): Promise<Response> {
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // 先做请求头静态校验，避免网络/DNS 失败掩盖本应 POLICY_DENIED 的非法头。
  sanitizeHeaders(init.headers, init.allowAuthorization === true);
  const allowCookieConfigured = init.allowPlatformCookie === true && Array.isArray(init.allowedHosts) && init.allowedHosts.length > 0;
  if (allowCookieConfigured) sanitizeHeaders(init.headers, false, true);
  const maxBytes = init.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = init.maxRedirects ?? 3;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (init.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const deadline = Date.now() + timeoutMs;
  const cleanup = () => {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onOuterAbort);
  };

  let current = rawUrl;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let allowAuth = init.allowAuthorization === true;
  let allowCookie = allowCookieConfigured;
  const allowedHostSet = init.allowedHosts?.length
    ? new Set(init.allowedHosts.map((h) => h.trim().toLowerCase()))
    : null;
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validateOutbound(current, init);
      if (allowedHostSet && !allowedHostSet.has(validated.url.hostname.toLowerCase())) {
        throw new AppError('POLICY_DENIED', `出站主机 ${validated.url.hostname} 不在允许的主机白名单中`, {
          details: { reasonCode: 'HOST_NOT_ALLOWED' },
        });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new AppError('PROVIDER_TIMEOUT', '出站请求超时', { retryable: true });
      const hopHeaders = { ...(init.headers ?? {}) };
      if (!allowAuth) {
        for (const key of Object.keys(hopHeaders)) {
          if (key.toLowerCase() === 'authorization') delete hopHeaders[key];
        }
      }
      if (!allowCookie) {
        for (const key of Object.keys(hopHeaders)) {
          if (key.toLowerCase() === 'cookie') delete hopHeaders[key];
        }
      }
      const res = await requestOnce(
        validated,
        { ...init, method, body, headers: hopHeaders, allowAuthorization: allowAuth, allowPlatformCookie: allowCookie },
        controller.signal,
        remaining,
      );
      const status = res.statusCode ?? 0;

      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        const loc = res.headers.location;
        res.resume();
        if (!loc) throw new AppError('PROVIDER_UNAVAILABLE', '重定向响应缺少 Location');
        if (hop === maxRedirects) throw AppError.validation('重定向次数过多');
        const nextUrl = new URL(loc, validated.url);
        // 跨域（协议/主机/端口任一变化）绝不转发 Authorization 凭据；配置了 allowedHosts 时逐跳重验。
        if (nextUrl.origin !== validated.url.origin) {
          allowAuth = false;
          allowCookie = false;
        }
        if (allowedHostSet && !allowedHostSet.has(nextUrl.hostname.toLowerCase())) {
          throw new AppError('POLICY_DENIED', `重定向目标主机 ${nextUrl.hostname} 不在允许的主机白名单中`, {
            details: { reasonCode: 'REDIRECT_HOST_NOT_ALLOWED' },
          });
        }
        current = nextUrl.toString();
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }

      // 流式包装 + 字节上限；非流式调用方读取 .text()/.json() 时会读完整个流。
      let total = 0;
      const limiter = new PassThrough();
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          limiter.destroy(new AppError('VALIDATION_ERROR', '响应体超过大小限制', { details: { maxBytes } }));
        }
      });
      res.on('error', (err) => limiter.destroy(err));
      res.pipe(limiter);
      limiter.on('close', cleanup);
      limiter.on('error', cleanup);
      // 注意：清理不能过早断开流；在流结束/销毁时清理。
      limiter.on('end', cleanup);
      const webStream = Readable.toWeb(limiter) as ReadableStream<Uint8Array>;
      return new Response(webStream, { status, headers: headersToHeaders(res.headers) });
    }
    throw AppError.validation('重定向次数过多');
  } catch (err) {
    cleanup();
    throw err;
  }
}

export { classifyBlockedIp };
