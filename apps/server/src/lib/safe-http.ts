import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { PassThrough, Readable } from 'node:stream';
import { AppError } from './errors.js';
import { resolveProxyEndpointIp, type OutboundProxy } from '../connections/network-proxy.js';
import { classifyBlockedIp, validateFetchUrl, type ValidatedUrl } from '../policy/ssrf.js';
import {
  assertLocalNetworkTarget,
  isExplicitLocalPrivateIp,
  resolveLocalAuthorizedAddresses,
  type LocalNetworkPolicy,
} from '../policy/local-network.js';

/**
 * R-03：统一安全出站 HTTP（禁止业务代码裸 fetch）。
 * - 默认仅 https 公网地址并执行 SSRF 校验；私网/HTTP 只能通过显式的
 *   `localNetworkPolicy`（绑定协议/主机/端口/精确 API 路径）放行，不再提供布尔放行开关。
 * - 携带 `localNetworkPolicy` 时拒绝任何 3xx 重定向，且每跳绑定已校验 IP 防 DNS Rebinding。
 * - 云连接继续执行原 SSRF 策略；逐跳重定向重新校验，跨域绝不转发 Authorization/Cookie。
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
  /** 仅管理员显式配置的本地/私网连接可构造；精确绑定 origin 与 API 路径。 */
  localNetworkPolicy?: LocalNetworkPolicy;
  allowAuthorization?: boolean;
  /** 仅受信第一方平台适配器：配合非空 allowedHosts 发送平台 Cookie；默认禁止。禁止随跨域重定向转发。 */
  allowPlatformCookie?: boolean;
  /** 可选：每一跳重定向后都要求目标主机仍在此白名单内（操作能力必须传入 allowedHosts）。 */
  allowedHosts?: string[];
  /** M15.5：仅已绑定模型连接使用的显式代理；失败 fail-closed，不直连降级。 */
  proxy?: OutboundProxy | null;
}

/** 历史导出：保留给既有安全单测/调用方检查显式本机私网网段。 */
export { isExplicitLocalPrivateIp };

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
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  if (init.localNetworkPolicy) {
    if (init.proxy) {
      throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站', { details: { reasonCode: 'LOCAL_PROXY_NOT_ALLOWED' } });
    }
    assertLocalNetworkTarget(parsed, init.localNetworkPolicy);
    parsed.hash = '';
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const addresses = await resolveLocalAuthorizedAddresses(hostname);
    return { url: parsed, addresses, chosenIp: addresses[0]!, skipPrivateCheck: false };
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError('POLICY_DENIED', '默认仅允许 https 出站请求', { details: { reasonCode: 'BLOCKED_PROTOCOL' } });
  }
  const validated = await validateFetchUrl(rawUrl);
  return { ...validated, skipPrivateCheck: false };
}


class SocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private failure: Error | null = null;
  private readonly onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    this.waiter?.();
  };
  private readonly onError = (err: Error) => {
    this.failure = err;
    this.waiter?.();
  };
  private readonly onClose = () => {
    if (!this.failure) this.failure = new Error('PROXY_CONNECTION_CLOSED');
    this.waiter?.();
  };
  constructor(private readonly socket: net.Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }
  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
  }
  remaining(): Buffer { return this.buf; }
  private async waitMore(): Promise<void> {
    if (this.failure) throw this.failure;
    await new Promise<void>((resolve) => { this.waiter = resolve; });
    this.waiter = null;
    if (this.failure) throw this.failure;
  }
  async readExactly(n: number): Promise<Buffer> {
    while (this.buf.length < n) await this.waitMore();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readUntil(delim: Buffer, maxBytes: number): Promise<Buffer> {
    while (true) {
      const idx = this.buf.indexOf(delim);
      if (idx >= 0) {
        const out = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + delim.length);
        return out;
      }
      if (this.buf.length > maxBytes) throw new Error('PROXY_HEADER_TOO_LARGE');
      await this.waitMore();
    }
  }
}

function targetIpv6Bytes(ip: string): Buffer {
  const groups = ip.split('::');
  const left = groups[0] ? groups[0].split(':') : [];
  const right = groups.length === 2 && groups[1] ? groups[1].split(':') : [];
  const all = [...left, ...new Array(8 - left.length - right.length).fill('0'), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(all[i] || '0', 16), i * 2);
  return out;
}

async function establishProxyTunnel(
  proxy: OutboundProxy,
  targetIp: string,
  targetPort: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<net.Socket> {
  const endpoint = await resolveProxyEndpointIp(proxy);
  const socket = net.connect({ host: endpoint.ip, port: proxy.port, family: endpoint.family });
  socket.setTimeout(Math.max(1, timeoutMs), () => socket.destroy(new AppError('PROXY_UNAVAILABLE', '模型代理连接超时', { retryable: false })));
  const onAbort = () => socket.destroy(new AppError('PROVIDER_TIMEOUT', '出站请求超时或已取消', { retryable: true }));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const cleanupAbort = () => signal.removeEventListener('abort', onAbort);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const reader = new SocketReader(socket);
    try {
      if (proxy.protocol === 'http') {
        const authority = net.isIP(targetIp) === 6 ? `[${targetIp}]:${targetPort}` : `${targetIp}:${targetPort}`;
        const authHeader = proxy.username !== undefined || proxy.password !== undefined
          ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString('base64')}\r\n`
          : '';
        socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n${authHeader}\r\n`);
        const header = (await reader.readUntil(Buffer.from('\r\n\r\n'), 16 * 1024)).toString('latin1');
        const statusLine = header.split('\r\n')[0] ?? '';
        if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
          throw new AppError('PROXY_UNAVAILABLE', '模型代理拒绝了 CONNECT 隧道', { retryable: false });
        }
        if (reader.remaining().length > 0) {
          throw new AppError('PROXY_UNAVAILABLE', '模型代理返回了非预期隧道数据', { retryable: false });
        }
      } else {
        const hasCreds = proxy.username !== undefined || proxy.password !== undefined;
        socket.write(hasCreds ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
        const method = await reader.readExactly(2);
        if (method[0] !== 0x05) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理响应无效', { retryable: false });
        if (method[1] === 0x02) {
          if (!hasCreds) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理要求认证', { retryable: false });
          const u = Buffer.from(proxy.username ?? '', 'utf8');
          const pw = Buffer.from(proxy.password ?? '', 'utf8');
          if (u.length > 255 || pw.length > 255) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理凭据过长', { retryable: false });
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([pw.length]), pw]));
          const authRes = await reader.readExactly(2);
          if (authRes[1] !== 0x00) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理认证失败', { retryable: false });
        } else if (method[1] !== 0x00) {
          throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理不支持可用认证方式', { retryable: false });
        }
        const family = net.isIP(targetIp);
        const atyp = family === 6 ? 0x04 : 0x01;
        const addr = family === 6 ? targetIpv6Bytes(targetIp) : Buffer.from(targetIp.split('.').map((n) => Number(n)));
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(targetPort, 0);
        // 固定使用已本地校验的目标 IP（IPv4/IPv6 字面量），不交给代理远端解析，避免解析结果与策略不一致。
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addr, portBuf]));
        const head = await reader.readExactly(4);
        if (head[0] !== 0x05) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理响应无效', { retryable: false });
        if (head[1] !== 0x00) throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理连接目标失败', { retryable: false });
        if (head[3] === 0x01) await reader.readExactly(4 + 2);
        else if (head[3] === 0x04) await reader.readExactly(16 + 2);
        else if (head[3] === 0x03) {
          const len = await reader.readExactly(1);
          await reader.readExactly(len[0]! + 2);
        } else {
          throw new AppError('PROXY_UNAVAILABLE', 'SOCKS5 代理响应地址类型无效', { retryable: false });
        }
      }
    } finally {
      reader.detach();
    }
    socket.setTimeout(0);
    return socket;
  } catch (err) {
    cleanupAbort();
    socket.destroy();
    if (err instanceof AppError) throw err;
    throw new AppError('PROXY_UNAVAILABLE', '无法通过模型代理建立连接', { retryable: false });
  }
}

function requestThroughProxyOnce(
  validated: ValidatedUrl & { skipPrivateCheck: boolean },
  init: SafeFetchInit,
  signal: AbortSignal,
  remainingMs: number,
): Promise<http.IncomingMessage> {
  const proxy = init.proxy!;
  return (async () => {
    const url = validated.url;
    if (url.protocol !== 'https:') {
      throw new AppError('POLICY_DENIED', '模型代理仅允许访问 https 云端目标', { retryable: false });
    }
    const rawSocket = await establishProxyTunnel(proxy, validated.chosenIp, Number(url.port || 443), signal, remainingMs);
    const hostnameNoBracket = url.hostname.replace(/^\[|\]$/g, '');
    const tlsSocket = tls.connect({
      socket: rawSocket,
      host: hostnameNoBracket,
      servername: net.isIP(hostnameNoBracket) ? undefined : hostnameNoBracket,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
    });
    const onAbort = () => tlsSocket.destroy(new AppError('PROVIDER_TIMEOUT', '出站请求超时或已取消', { retryable: true }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        tlsSocket.once('secureConnect', () => resolve());
        tlsSocket.once('error', reject);
      });
    } catch (err) {
      signal.removeEventListener('abort', onAbort);
      tlsSocket.destroy();
      if (process.env.M155_PROXY_DEBUG === '1') console.error('[proxy tls error]', err);
      throw new AppError('PROXY_UNAVAILABLE', '通过模型代理建立 TLS 连接失败', { retryable: false });
    }
    const method = (init.method ?? 'GET').toUpperCase();
    const body = init.body;
    const headers: Record<string, string> = {
      'User-Agent': 'CompanionAI-SafeHTTP/1.0',
      Accept: '*/*',
      ...sanitizeHeaders(init.headers, init.allowAuthorization === true, init.allowPlatformCookie === true),
    };
    if (body !== undefined) headers['Content-Length'] = String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      let settled = false;
      const tunnelAgent = new http.Agent({ keepAlive: false });
      tunnelAgent.createConnection = () => tlsSocket;
      const req = http.request(
        {
          method,
          hostname: hostnameNoBracket,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          headers,
          agent: tunnelAgent,
        },
        (res) => {
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
      );
      req.setTimeout(Math.max(1, remainingMs), () => req.destroy(new AppError('PROVIDER_TIMEOUT', '出站请求超时', { retryable: true })));
      req.on('error', (err) => {
        signal.removeEventListener('abort', onAbort);
        tlsSocket.destroy();
        if (settled) return;
        if (process.env.M155_PROXY_DEBUG === '1') console.error('[proxy req error]', err);
        if (err instanceof AppError) reject(err);
        else if (signal.aborted) reject(new AppError('PROVIDER_TIMEOUT', '出站请求超时或已取消', { retryable: true }));
        else reject(new AppError('PROXY_UNAVAILABLE', '经模型代理请求失败', { retryable: false }));
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  })();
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
  // 平台 Cookie 仅在第一方适配器显式声明 allowPlatformCookie 且提供非空 allowedHosts 时放行。
  const allowCookieConfigured = init.allowPlatformCookie === true && Array.isArray(init.allowedHosts) && init.allowedHosts.length > 0;
  sanitizeHeaders(init.headers, init.allowAuthorization === true, allowCookieConfigured);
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
      const requestInit = { ...init, method, body, headers: hopHeaders, allowAuthorization: allowAuth, allowPlatformCookie: allowCookie };
      const res = init.proxy
        ? await requestThroughProxyOnce(validated, requestInit, controller.signal, remaining)
        : await requestOnce(validated, requestInit, controller.signal, remaining);
      const status = res.statusCode ?? 0;

      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        const loc = res.headers.location;
        res.resume();
        if (init.localNetworkPolicy) {
          // 已授权的本地模型/操作端点不允许任何重定向（即使同源其他路径），避免跨授权端点或凭据外送。
          throw new AppError('POLICY_DENIED', '已授权的本地端点禁止重定向', {
            details: { reasonCode: 'LOCAL_REDIRECT_NOT_ALLOWED' },
          });
        }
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
