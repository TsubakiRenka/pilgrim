// QQ OneBot v11 第一方渠道插件（零外部依赖）：
// - 反向 WebSocket 接收 OneBot v11 事件 → 通过宿主 RPC ingest(InputEnvelope) 进入统一 canonical 对话；
// - 宿主 deliver RPC → OneBot HTTP send_private_msg / send_group_msg；
// - 平台地址/令牌仅由宿主 initialize 注入到 params.platform，不写入日志/配置文件。
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { definePlugin } from '../../../sdk/index.js';
import { decodeClientFrames, parseOneBotMessage, normalizeConversation } from '../lib.js';

let config = { accountKey: 'main', listenHost: '127.0.0.1', listenPort: 8090, wsPath: '/onebot/v11/ws', selfId: '' };
let info = {};
let platform = { baseUrl: null, wsUrl: null, accessToken: null };
let server = null;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

function safeLog(level, message, meta) {
  // 仅记录事件 ID/类型等最小信息，不记录 access token、原始消息全文或媒体 URL 凭据。
  try {
    plugin.log(level, message, meta);
  } catch {
    /* ignore */
  }
}

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const head = Buffer.alloc(4);
    head[0] = 0x81;
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
    return Buffer.concat([head, payload]);
  }
  const head = Buffer.alloc(10);
  head[0] = 0x81;
  head[1] = 127;
  head.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([head, payload]);
}

function safeTokenEqual(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80')) return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isPublicIp(mapped[1]);
    return true;
  }
  return false;
}

async function assertPublicMediaUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('media_url_invalid');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('media_url_invalid');
  if (u.username || u.password) throw new Error('media_url_invalid');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => !isPublicIp(a.address))) throw new Error('media_url_blocked_private');
  return u.toString();
}

async function downloadMedia(url, kind) {
  const safeUrl = await assertPublicMediaUrl(url);
  const res = await fetch(safeUrl, { signal: AbortSignal.timeout(12_000), redirect: 'error' });
  if (!res.ok) throw new Error(`download_http_${res.status}`);
  // 流式读取并在超限时中止，避免 Content-Length 造假或缺失导致整包读入内存。
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_MEDIA_BYTES) throw new Error('media_size_invalid');
  const reader = res.body?.getReader();
  if (!reader) throw new Error('media_body_missing');
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_MEDIA_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('media_size_invalid');
    }
    chunks.push(Buffer.from(value));
  }
  const buf = Buffer.concat(chunks, total);
  if (buf.length === 0 || buf.length > MAX_MEDIA_BYTES) throw new Error('media_size_invalid');
  const mime = (res.headers.get('content-type') ?? (kind === 'audio' ? 'audio/mpeg' : 'image/png')).split(';')[0].trim();
  const stored = await plugin.mediaPut({ dataBase64: buf.toString('base64'), kind, filename: kind });
  const mediaId = stored?.id ?? stored?.mediaId ?? stored?.media?.id;
  if (!mediaId) throw new Error('media_put_failed');
  return { mediaId, mimeType: mime, kind, filename: kind };
}

async function handleOneBotEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (event.post_type !== 'message') return;
  if (event.message_type !== 'private' && event.message_type !== 'group') return;
  const selfId = String(config.selfId || '');
  const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
  if (selfId && senderId === selfId) return;
  if (event.self_id && senderId === String(event.self_id)) return;
  const conv = normalizeConversation(event);
  const parsed = parseOneBotMessage(event);
  // Q2：先筛选后取媒体。插件不再在宿主判断前下载附件；把结构化句柄/元数据交给宿主，
  // 未入选群消息的附件下载、转写与视觉调用均为 0。
  const media = [];
  const structured = Array.isArray(parsed.segments) ? parsed.segments : [];
  const hasMediaHandle = structured.some((s) => s.kind === 'image' || s.kind === 'audio' || s.kind === 'file');
  if (!parsed.text && media.length === 0 && !hasMediaHandle) return;
  const externalMessageId = String(event.message_id ?? event.message_seq ?? '');
  if (!externalMessageId) return;
  const envelope = {
    channel: 'qq',
    accountKey: String(config.accountKey || event.self_id || 'main'),
    externalEventId: `onebot:${externalMessageId}`,
    externalMessageId,
    externalConversationId: conv.id,
    conversationType: conv.type,
    externalUserId: senderId,
    externalThreadId: conv.id,
    text: parsed.text.slice(0, 20_000),
    media,
    receivedAt: Number.isFinite(Number(event.time)) ? new Date(Number(event.time) * 1000).toISOString() : undefined,
    rawMeta: {
      messageType: event.message_type,
      groupId: conv.groupId,
      subType: event.sub_type ?? null,
      segments: structured,
      accountRef: String(event.self_id ?? config.selfId ?? ''),
      platform: 'qq',
      actorRef: senderId,
      sourceVersion: 'onebot-v11',
    },
  };
  try {
    await plugin.ingest(envelope);
    safeLog('info', 'channel.message_ingested', { externalMessageId, conversationType: conv.type });
  } catch (err) {
    safeLog('warn', 'channel.ingest_rejected', {
      externalMessageId,
      code: err?.code ?? 'INGEST_FAILED',
    });
  }
}

function startReverseWsServer() {
  if (server) return;
  const portRaw = Number(config.listenPort || (platform.wsUrl ? new URL(platform.wsUrl).port : 0) || 8090);
  const port = Number.isFinite(portRaw) ? portRaw : 8090;
  const wsPath = String(config.wsPath || '/onebot/v11/ws');
  const listenHost = String(config.listenHost || '127.0.0.1');
  const token = platform.accessToken ? String(platform.accessToken) : '';
  // 反向 WS 默认只监听 127.0.0.1，且必须配置 accessToken；无令牌拒绝启动，防止默认无认证裸奔。
  if (!token) {
    safeLog('error', 'channel.onebot_ws_refused', { reason: 'ACCESS_TOKEN_REQUIRED' });
    return;
  }
  server = http.createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'websocket_required' }));
  });
  server.on('upgrade', (req, socket) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== wsPath) {
        socket.destroy();
        return;
      }
      const queryToken = url.searchParams.get('access_token') ?? '';
        const header = String(req.headers.authorization ?? '');
        const headerToken = header.startsWith('Bearer ') ? header.slice(7) : header;
      // 查询串 token 常见于 OneBot，但可能进入代理日志；优先 Authorization，同时保持兼容并做常量时间比较。
      if (!safeTokenEqual(headerToken, token) && !safeTokenEqual(queryToken, token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = String(req.headers['sec-websocket-key'] ?? '');
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let pending = Buffer.alloc(0);
      let chain = Promise.resolve();
      socket.on('data', (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        try {
          const decoded = decodeClientFrames(pending);
          pending = Buffer.from(decoded.rest);
          for (const frame of decoded.frames) {
            if (frame === '__CLOSE__') {
              socket.end();
              return;
            }
            if (frame === '__PING__') {
              socket.write(Buffer.from([0x8a, 0x00]));
              continue;
            }
            let event;
            try {
              event = JSON.parse(frame);
            } catch {
              continue;
            }
            // 按顺序处理消息，避免同一会话并发 ingest 乱序。
            chain = chain.then(() => handleOneBotEvent(event)).catch(() => undefined);
          }
        } catch {
          socket.destroy();
        }
      });
      socket.on('error', () => undefined);
    } catch {
      socket.destroy();
    }
  });
  server.listen(port, listenHost, () => {
    safeLog('info', 'channel.onebot_ws_listening', { host: listenHost, port, path: wsPath });
  });
  server.on('error', (err) => {
    safeLog('error', 'channel.onebot_ws_error', { code: err?.code ?? 'LISTEN_FAILED' });
  });
}

function stopServer() {
  if (!server) return;
  try {
    server.close();
  } catch {
    /* ignore */
  }
  server = null;
}

async function deliverOneBot(params) {
  const baseUrl = typeof platform.baseUrl === 'string' && platform.baseUrl ? platform.baseUrl.replace(/\/+$/, '') : null;
  if (!baseUrl) return { ok: false, errorCode: 'PLATFORM_NOT_CONFIGURED', retryable: false };
  const conversationType = params?.conversationType === 'group' ? 'group' : 'private';
  const externalId = String(params?.externalConversationId ?? '');
  const idPart = externalId.includes(':') ? externalId.slice(externalId.indexOf(':') + 1) : externalId;
  const numericId = /^\d+$/.test(idPart) ? Number(idPart) : idPart;
  const text = String(params?.text ?? '');
  if (!text && !params?.media) return { ok: false, errorCode: 'EMPTY_MESSAGE', retryable: false };
  if (!idPart) return { ok: false, errorCode: 'INVALID_CONVERSATION_ID', retryable: false };
  const endpoint = conversationType === 'group' ? '/send_group_msg' : '/send_private_msg';
  const body =
    conversationType === 'group'
      ? { group_id: numericId, message: [{ type: 'text', data: { text } }] }
      : { user_id: numericId, message: [{ type: 'text', data: { text } }] };
  const headers = { 'Content-Type': 'application/json' };
  if (platform.accessToken) headers.Authorization = `Bearer ${platform.accessToken}`;
  try {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const textBody = await res.text();
    let data = null;
    try {
      data = JSON.parse(textBody);
    } catch {
      data = null;
    }
    if (!res.ok) {
      return {
        ok: false,
        errorCode: `ONEBOT_HTTP_${res.status}`,
        retryable: res.status >= 500 || res.status === 429,
      };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
    }
    const retcode = data?.retcode;
    const status = data?.status;
    if (retcode !== undefined && retcode !== 0) {
      return { ok: false, errorCode: `ONEBOT_RETCODE_${String(retcode)}`, retryable: false };
    }
    if (status !== undefined && status !== 'ok') {
      return { ok: false, errorCode: `ONEBOT_${String(status).slice(0, 40)}`, retryable: false };
    }
    if (status !== 'ok' || retcode !== 0) {
      return { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
    }
    const rawId = data?.data && typeof data.data === 'object' ? data.data.message_id : undefined;
    const externalMessageId =
      (typeof rawId === 'string' && rawId.trim()) || (typeof rawId === 'number' && Number.isFinite(rawId))
        ? String(rawId).trim()
        : '';
    if (!externalMessageId) {
      return { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
    }
    return { ok: true, externalMessageId };
  } catch (err) {
    // 超时/网络中断无法确认外部是否已发送：返回 unknown_external_outcome，绝不盲重试。
    const name = err?.name ?? '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
    }
    return { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
  }
}

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    if (params?.platform && typeof params.platform === 'object') {
      platform = {
        baseUrl: typeof params.platform.baseUrl === 'string' ? params.platform.baseUrl : null,
        wsUrl: typeof params.platform.wsUrl === 'string' ? params.platform.wsUrl : null,
        accessToken: typeof params.platform.accessToken === 'string' ? params.platform.accessToken : null,
      };
    }
    if (String(config.listenPort || config.wsPath)) startReverseWsServer();
    return { name: 'qq-onebot', apiVersion: '1', channel: 'qq', capabilities: [] };
  },
  health() {
    return {
      status: server ? 'ok' : 'degraded',
      pluginId: info.pluginId ?? 'qq-onebot',
      listening: !!server,
      platformConfigured: !!platform.baseUrl,
    };
  },
  configure(params) {
    if (params?.config && typeof params.config === 'object') {
      const prevPort = config.listenPort;
      const prevPath = config.wsPath;
      config = { ...config, ...params.config };
      if (prevPort !== config.listenPort || prevPath !== config.wsPath) {
        stopServer();
        startReverseWsServer();
      }
    }
    return { configured: true };
  },
  async deliver(params) {
    return deliverOneBot(params);
  },
  shutdown() {
    stopServer();
    return { ok: true };
  },
});
