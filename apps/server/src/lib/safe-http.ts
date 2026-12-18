import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { AppError } from './errors.js';
import { classifyBlockedIp, validateFetchUrl, type ValidatedUrl } from '../policy/ssrf.js';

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
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_REQUEST_HEADERS = new Set(['cookie', 'proxy-authorization', 'proxy-authorization', 'connection', 'host', 'content-length']);

function sanitizeHeaders(input: Record<string, string> | undefined, allowAuthorization: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(input ?? {})) {
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(key)) {
      if (key === 'host' || key === 'content-length') continue; // 由 http.request 重新生成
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
    return { url: parsed, addresses, chosenIp: addresses[0]!, skipPrivateCheck: true };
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
      ...sanitizeHeaders(init.headers, init.allowAuthorization === true),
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
        lookup: (_h: string, _o: unknown, cb: (err: Error | null, addr: string, fam: number) => void) => {
          cb(null, validated.chosenIp, family);
        },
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
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const validated = await validateOutbound(current, init);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new AppError('PROVIDER_TIMEOUT', '出站请求超时', { retryable: true });
      const res = await requestOnce(validated, { ...init, method, body }, controller.signal, remaining);
      const status = res.statusCode ?? 0;

      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        const loc = res.headers.location;
        res.resume();
        if (!loc) throw new AppError('PROVIDER_UNAVAILABLE', '重定向响应缺少 Location');
        if (hop === maxRedirects) throw AppError.validation('重定向次数过多');
        current = new URL(loc, validated.url).toString();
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
