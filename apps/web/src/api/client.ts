// 统一 API 客户端：同源 /api、携带会话 Cookie、写请求自动带 CSRF 头。

let csrfToken: string | null = null;
let activeAgentId: string | null = null;

export function setActiveAgentId(id: string | null) {
  activeAgentId = id;
}

export function getActiveAgentId() {
  return activeAgentId;
}

export function setCsrfToken(token: string | null) {
  csrfToken = token;
}

export function getCsrfToken() {
  return csrfToken;
}

export class ApiError extends Error {
  code: string;
  status: number;
  details?: unknown;
  retryable: boolean;

  constructor(status: number, body: {
    error?: { code?: string; message?: string; details?: unknown; retryable?: boolean };
  } | null) {
    super(body?.error?.message || `请求失败（${status}）`);
    this.status = status;
    this.code = body?.error?.code || 'UNKNOWN';
    this.details = body?.error?.details;
    this.retryable = body?.error?.retryable ?? false;
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface RequestOptions {
  method?: Method;
  body?: unknown;
  // SSE / blob 等场景需要原始 Response。
  raw?: boolean;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export async function request<T = unknown>(
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (activeAgentId && !headers['X-Agent-Id']) headers['X-Agent-Id'] = activeAgentId;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;

  const res = await fetch(`/api${path}`, {
    method,
    headers,
    credentials: 'include',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  if (opts.raw) return res as unknown as T;

  if (res.status === 401) {
    // /auth/* 探测与登录失败不触发全局“会话失效”事件：
    // 否则未登录首屏探测 /auth/me 的 401 会反复清空并重取 ['me'] 查询，造成无限请求循环。
    if (!path.startsWith('/auth/')) {
      window.dispatchEvent(new CustomEvent('companion:unauthorized'));
    }
    throw new ApiError(401, await safeJson(res));
  }

  if (!res.ok) {
    throw new ApiError(res.status, await safeJson(res));
  }

  if (res.status === 204) return null as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

async function safeJson(res: Response) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function uploadFormData<T = unknown>(
  path: string,
  form: FormData,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (activeAgentId) headers['X-Agent-Id'] = activeAgentId;
  if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers,
    credentials: 'include',
    body: form,
    signal: opts.signal,
  });
  if (res.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('companion:unauthorized'));
  }
  const body = await safeJson(res);
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export interface ApiRequestOpts {
  signal?: AbortSignal;
}

export const api = {
  get: <T = unknown>(path: string, opts?: ApiRequestOpts) => request<T>(path, { signal: opts?.signal }),
  post: <T = unknown>(path: string, body?: unknown, extraHeaders?: Record<string, string>, opts?: ApiRequestOpts) =>
    request<T>(path, { method: 'POST', body: body ?? {}, headers: extraHeaders, signal: opts?.signal }),
  put: <T = unknown>(path: string, body?: unknown, opts?: ApiRequestOpts) =>
    request<T>(path, { method: 'PUT', body: body ?? {}, signal: opts?.signal }),
  patch: <T = unknown>(path: string, body?: unknown, opts?: ApiRequestOpts) =>
    request<T>(path, { method: 'PATCH', body: body ?? {}, signal: opts?.signal }),
  del: <T = unknown>(path: string, body?: unknown, opts?: ApiRequestOpts) =>
    request<T>(path, { method: 'DELETE', body, signal: opts?.signal }),
};

export interface SseHandlers {
  onEvent?: (event: string, data: any) => void;
  onError?: (err: ApiError | Error) => void;
  signal?: AbortSignal;
}

/**
 * 以 fetch + ReadableStream 解析 SSE（POST 无法用 EventSource）。
 * 返回服务端最终 done/error 数据。
 */
export async function postSse(
  path: string,
  body: unknown,
  handlers: SseHandlers = {},
): Promise<any> {
  const res = await request<Response>(path, {
    method: 'POST',
    body,
    raw: true,
    signal: handlers.signal,
  });

  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('companion:unauthorized'));
    }
    const err = new ApiError(res.status, await safeJson(res));
    handlers.onError?.(err);
    throw err;
  }
  if (!res.body) throw new Error('响应不支持流式读取');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalData: any = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // NEW-11：同时兼容 \r\n\r\n 与 \n\n SSE 分隔符，防止反代/网关改写换行导致卡死。
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

      let sepIndex: number;
      // 事件以空行（\n\n）分隔。
      while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        let event = 'message';
        const dataLines: string[] = [];
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue;
        let data: any;
        try {
          data = JSON.parse(dataLines.join('\n'));
        } catch {
          data = { raw: dataLines.join('\n') };
        }
        if (event === 'done' || event === 'cancelled') finalData = data;
        if (event === 'error') {
          const err = new ApiError(502, { error: data });
          handlers.onError?.(err);
          throw err;
        }
        handlers.onEvent?.(event, data);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return finalData;
}
