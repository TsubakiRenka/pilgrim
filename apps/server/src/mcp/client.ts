import { z } from 'zod';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { AppError } from '../lib/errors.js';

export type Endpoint = { url: string; token: string; local: boolean };
export const endpoint = z
  .object({
    url: z.string().trim().url().max(1024),
    token: z
      .string()
      .trim()
      .regex(/^[!-~]{0,4096}$/)
      .default(''),
    local: z.boolean().default(false),
  })
  .strict();
const textRoute = z.object({
  contains: z.array(z.string().trim().min(2).max(48)).min(1).max(96),
  withNumber: z.array(z.string().trim().min(2).max(48)).max(96).default([]),
  starts: z.array(z.string().trim().min(1).max(32)).max(40).default([]),
  numericFollowup: z.boolean().optional(),
});
const toolSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  title: z.string().max(160).optional(),
  description: z.string().max(8192).default(''),
  inputSchema: z.object({ type: z.literal('object') }).passthrough(),
  annotations: z.object({ title: z.string().optional(), readOnlyHint: z.boolean().optional() }).optional(),
  _meta: z.object({ 'dev.pilgrim/text': textRoute.optional() }).optional(),
});
export type Tool = z.infer<typeof toolSchema>;
const invalid = () =>
  new AppError('PROVIDER_INVALID_OUTPUT', '没有收到有效的 MCP 响应，请检查服务地址和协议。');
export function target(input: Endpoint) {
  const url = new URL(input.url);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.port === '0' ||
    url.href.includes('?') ||
    url.href.includes('#')
  )
    throw AppError.validation('请使用完整的 HTTP 或 HTTPS 服务地址。令牌请单独填写。');
  if (!input.local && url.protocol !== 'https:')
    throw AppError.validation('公网服务需要 HTTPS。只有你自己的内网地址可以使用 HTTP。');
  return url;
}
async function message(res: Response, id: number) {
  if (!res.headers.get('content-type')?.includes('text/event-stream')) return res.json();
  if (!res.body) throw invalid();
  const reader = res.body.getReader(),
    decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const part = await reader.read();
      buf += decoder.decode(part.value, { stream: !part.done });
      const events = buf.split(/\r?\n\r?\n/);
      buf = events.pop()!;
      if (part.done && buf) events.push(buf);
      for (const block of events) {
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) {
          const v = JSON.parse(data);
          if (v?.id === id) return v;
        }
      }
      if (part.done) throw invalid();
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
// Bounded Streamable HTTP session. Never follow redirects or negotiate executable transports.
export async function session<T>(
  ep: Endpoint,
  run: (service: {
    name: string;
    tools: Tool[];
    call: (
      name: string,
      args: Record<string, unknown>,
      meta: Record<string, string>,
    ) => Promise<{ text: string; followup: boolean }>;
  }) => Promise<T>,
) {
  const url = target(ep);
  const request = {
    timeoutMs: 9000,
    signal: AbortSignal.timeout(17000),
    maxRedirects: 0,
    allowAuthorization: true,
    maxBytes: 1024 * 1024,
    localNetworkPolicy: ep.local
      ? buildLocalNetworkPolicy(url.href, { allowedPaths: [url.pathname] })
      : undefined,
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (ep.token) headers.Authorization = 'Bearer ' + ep.token;
  let seq = 0;
  async function post(method: string, params: unknown, notify = false) {
    const id = ++seq;
    try {
      const res = await safeFetch(url.href, {
        ...request,
        headers,
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: notify ? undefined : id, method, params }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new AppError(
          'PROVIDER_UNAVAILABLE',
          [401, 403].includes(res.status)
            ? '服务拒绝访问，请检查令牌和授权。'
            : 'MCP 服务未响应，请检查地址与服务状态。',
        );
      }
      if (notify) {
        await res.body?.cancel();
        return;
      }
      const msg = await message(res, id);
      if (
        msg?.jsonrpc !== '2.0' ||
        msg.id !== id ||
        msg.error ||
        !msg.result ||
        typeof msg.result !== 'object'
      )
        throw invalid();
      if (method === 'initialize') {
        const sid = res.headers.get('mcp-session-id');
        if (sid) {
          if (!/^[!-~]{1,512}$/.test(sid)) throw invalid();
          headers['Mcp-Session-Id'] = sid;
        }
      }
      return msg.result;
    } catch (e) {
      if (
        e instanceof AppError &&
        ['PROVIDER_INVALID_OUTPUT', 'PROVIDER_UNAVAILABLE'].includes(e.code) &&
        /^(服务拒绝|MCP 服务|没有收到)/.test(e.message)
      )
        throw e;
      throw new AppError('PROVIDER_UNAVAILABLE', '连接失败，请检查网络、服务地址和内网选项。');
    }
  }
  try {
    const init = await post('initialize', {
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'pilgrim', version: '1.0' },
      capabilities: {},
    });
    if (
      !['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(init.protocolVersion) ||
      !init.capabilities?.tools
    )
      throw invalid();
    headers['MCP-Protocol-Version'] = init.protocolVersion;
    await post('notifications/initialized', {}, true);
    const tools: Tool[] = [];
    let cursor;
    for (let page = 0; page < 12; page++) {
      const list = await post('tools/list', cursor ? { cursor } : {});
      const parsed = z.array(toolSchema).max(150).safeParse(list.tools);
      if (!parsed.success) throw invalid();
      tools.push(...parsed.data);
      cursor = list.nextCursor;
      if (!cursor) break;
      if (typeof cursor !== 'string' || cursor.length > 2048) throw invalid();
    }
    if (
      cursor ||
      tools.length > 150 ||
      new Set(tools.map((t) => t.name)).size !== tools.length ||
      JSON.stringify(tools).length > 320000
    )
      throw invalid();
    return await run({
      name: String(init.serverInfo?.name || url.hostname).slice(0, 64),
      tools,
      async call(name, args, meta) {
        const data = await post('tools/call', { name, arguments: args, _meta: meta });
        const body = Array.isArray(data.content)
          ? data.content
              .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text)
              .join('\n')
          : '';
        const text = body || JSON.stringify(data.structuredContent);
        if (!text || typeof text !== 'string') throw invalid();
        const redacted = ep.token ? text.replaceAll(ep.token, '[已隐藏]') : text;
        return {
          followup: data._meta?.['dev.pilgrim/followup'] === true,
          text:
            (data.isError ? '工具返回错误，未确认执行成功。\n' : '') +
            redacted.slice(0, 3800) +
            (redacted.length > 3800 ? '\n结果较长，已截取前半部分。' : ''),
        };
      },
    });
  } finally {
    if (headers['Mcp-Session-Id'])
      await safeFetch(url.href, { ...request, method: 'DELETE', headers, timeoutMs: 1500 })
        .then((r) => r.body?.cancel())
        .catch(() => {});
  }
}
