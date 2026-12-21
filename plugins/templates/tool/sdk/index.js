// @companion/plugin-sdk（轻量运行时，零外部依赖）
// 协议：stdio 换行分隔 JSON-RPC 2.0。宿主→插件请求与插件→宿主请求共用同一通道。
import readline from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';

const hostCallStore = new AsyncLocalStorage();

export const PLUGIN_PROTOCOL_VERSION = 1;
export const PLUGIN_PROTOCOL_LIMITS = Object.freeze({
  maxLineBytes: 1024 * 1024,
  maxConcurrentCalls: 1,
  defaultTimeoutMs: 30_000,
  supportedMethods: ['initialize', 'configure', 'health', 'process', 'execute', 'deliver', 'shutdown'],
  hostCallbacks: ['capabilities.call', 'media.get', 'media.put', 'log', 'healthReport', 'config.get', 'ingest'],
  unavailableCallbacks: ['capabilities.stream'],
});

export class PluginError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class PluginRuntime {
  constructor(handlers) {
    this.handlers = handlers;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => this.#onLine(line));
    rl.on('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new PluginError('CHANNEL_CLOSED', '宿主通道已关闭'));
      this.pending.clear();
    });
  }

  #send(obj) {
    if (this.closed) return;
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
      /* stdout closed */
    }
  }

  async #onLine(line) {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > PLUGIN_PROTOCOL_LIMITS.maxLineBytes) {
      this.#send({ jsonrpc: '2.0', id: null, error: { code: 'MESSAGE_TOO_LARGE', message: '协议消息超过 1 MiB 上限' } });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    // 宿主对我们请求的响应
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new PluginError(msg.error.code ?? 'HOST_ERROR', msg.error.message ?? 'host error', msg.error.data));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method !== 'string') return;
    const handler = this.handlers[msg.method];
    if (!handler) {
      if (msg.id !== undefined) {
        this.#send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
      }
      return;
    }
    try {
      const result = await hostCallStore.run({ hostCallId: msg.id }, () =>
        handler(msg.params ?? {}, { signal: undefined, raw: msg }),
      );
      if (msg.id !== undefined) this.#send({ jsonrpc: '2.0', id: msg.id, result: result ?? {} });
      if (msg.method === 'shutdown') {
        setTimeout(() => process.exit(0), 10);
      }
    } catch (err) {
      if (msg.id !== undefined) {
        this.#send({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: err?.code ?? 'PLUGIN_ERROR',
            message: err instanceof Error ? err.message : String(err),
            data: err?.data,
          },
        });
      }
    }
  }

  /** 插件→宿主的 RPC（capabilities.call / media.get / media.put / log / ingest 等）。 */
  requestHost(method, params = {}, timeoutMs = 60_000) {
    const id = `p-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PluginError('PLUGIN_TIMEOUT', `宿主调用超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const call = hostCallStore.getStore();
      this.#send({
        jsonrpc: '2.0',
        id,
        method,
        params,
        ...(call && call.hostCallId !== undefined ? { host_call_id: call.hostCallId } : {}),
      });
    });
  }
}

export function definePlugin(handlers) {
  const runtime = new PluginRuntime(handlers);
  return {
    runtime,
    capabilitiesCall: (capabilityKey, input, opts = {}) =>
      runtime.requestHost('capabilities.call', { capabilityKey, input, ...opts }, opts.timeoutMs ?? 60_000),
    mediaGet: (mediaId) => runtime.requestHost('media.get', { mediaId }),
    mediaPut: (media) => runtime.requestHost('media.put', media),
    ingest: (envelope) => runtime.requestHost('ingest', envelope),
    configGet: () => runtime.requestHost('config.get', {}),
    healthReport: (report) => runtime.requestHost('healthReport', report),
    capabilitiesStream: () =>
      Promise.reject(new PluginError('UNSUPPORTED', 'capabilities.stream 在本版不可用；请使用 capabilities.call')),
    log: (level, message, meta) => {
      try {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: '2.0', method: 'log', params: { level, message, meta } })}\n`,
        );
      } catch {
        /* ignore */
      }
    },
  };
}