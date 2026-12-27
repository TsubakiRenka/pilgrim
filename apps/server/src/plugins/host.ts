import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';

export interface HostRpcRequest {
  method: string;
  params: Record<string, unknown>;
  /** 宿主侧可信调用上下文（从 host_call_id 关联到 pending 请求，插件不能伪造）。 */
  context: Record<string, unknown>;
}

export type HostRpcHandler = (req: HostRpcRequest) => Promise<unknown>;

/** 串行等待位；支持超时移除与进程退出快速失败，避免超时或崩溃后永久挂起/槽位泄漏。 */
type Waiter = { grant: () => void; abort?: (err: Error) => void; cancelled: boolean };

export interface PluginProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  dataDir: string;
  token?: string;
  env?: Record<string, string>;
  onHostRequest?: HostRpcHandler;
  maxConcurrentCalls?: number;
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  context: Record<string, unknown>;
}

/**
 * 单个插件子进程（stdio 换行 JSON-RPC 2.0）。
 * 只暴露白名单环境变量；不传递任何数据库/主密钥/模型密钥。
 */
export class PluginProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingCall>();
  private inFlight = 0;
  private queue: Waiter[] = [];
  private stopping = false;
  readonly token: string;
  readonly maxConcurrentCalls: number;
  lastError: string | null = null;

  constructor(private readonly opts: PluginProcessOptions) {
    this.token = opts.token ?? newId();
    this.maxConcurrentCalls = Math.max(1, Math.min(32, opts.maxConcurrentCalls ?? 4));
  }

  get running(): boolean {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  async start(initializeParams: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
    if (this.running) throw new AppError('PLUGIN_ALREADY_EXISTS', '插件进程已在运行');
    this.stopping = false;
    await mkdir(this.opts.dataDir, { recursive: true });
    const baseEnv: Record<string, string> = {
      NODE_ENV: process.env.NODE_ENV ?? 'production',
      PLUGIN_INSTANCE_TOKEN: this.token,
      PLUGIN_DATA_DIR: this.opts.dataDir,
    };
    if (this.opts.command === 'node') {
      baseEnv.PATH = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    }
    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: { ...baseEnv, ...(this.opts.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => void this.onLine(line));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.lastError = text.slice(0, 500);
    });
    child.on('exit', (code, signal) => {
      this.lastError = `插件进程退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new AppError('PROVIDER_UNAVAILABLE', this.lastError, { retryable: true }));
      }
      this.pending.clear();
      this.inFlight = 0;
      const queued = this.queue.splice(0, this.queue.length);
      for (const w of queued) {
        if (w.cancelled) continue;
        w.cancelled = true;
        w.abort?.(new AppError('PROVIDER_UNAVAILABLE', this.lastError, { retryable: true }));
      }
      if (this.child === child) this.child = null;
    });
    child.on('error', (err) => {
      this.lastError = err.message;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new AppError('PROVIDER_UNAVAILABLE', `插件进程错误：${err.message}`, { retryable: true }));
      }
      this.pending.clear();
    });
    return this.request('initialize', initializeParams, timeoutMs);
  }

  private async onLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    // 宿主请求的响应
    if (msg.id !== undefined && typeof msg.method !== 'string') {
      const p = this.pending.get(String(msg.id));
      if (!p) return;
      this.pending.delete(String(msg.id));
      clearTimeout(p.timer);
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as Record<string, unknown>;
        p.reject(new AppError('PROVIDER_UNAVAILABLE', String(e.message ?? '插件错误'), { retryable: false }));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method !== 'string') return;
    const method = msg.method;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
    const id = msg.id;
    if (method === 'log' || method === 'healthReport') return; // 已脱敏日志/健康上报：不信任插件内容入审计原文
    if (id === undefined) return;
    try {
      if (!this.opts.onHostRequest) throw new AppError('POLICY_DENIED', '插件无权调用宿主能力');
      // 仅使用宿主侧保存的 pending 上下文：host_call_id 必须命中正在进行的宿主→插件调用，忽略插件自报 context。
      const hostCallId = msg.host_call_id !== undefined ? String(msg.host_call_id) : '';
      const callCtx = hostCallId ? this.pending.get(hostCallId)?.context ?? {} : {};
      const result = await this.opts.onHostRequest({ method, params, context: callCtx });
      this.write({ jsonrpc: '2.0', id, result: result ?? {} });
    } catch (err) {
      const e = err as AppError;
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: e?.code ?? 'HOST_ERROR', message: e instanceof Error ? e.message : '宿主调用失败' },
      });
    }
  }

  private write(obj: unknown): void {
    if (!this.child || !this.running) return;
    try {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch {
      /* 管道关闭 */
    }
  }

  private async acquire(): Promise<void> {
    if (this.inFlight < this.maxConcurrentCalls) {
      this.inFlight++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        cancelled: false,
        grant: () => {
          this.inFlight++;
          resolve();
        },
        abort: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        // 超时必须把等待者移出队列并标记 cancelled，否则后续 release 会唤醒一个已 reject 的 Promise 并永久占用槽位。
        waiter.cancelled = true;
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new AppError('PROVIDER_TIMEOUT', '插件并发已满', { retryable: true }));
      }, 30_000);
      waiter.grant = () => {
        clearTimeout(timer);
        this.inFlight++;
        resolve();
      };
      this.queue.push(waiter);
    });
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.cancelled) continue;
      next.grant();
      return;
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
    context: Record<string, unknown> = {},
    beforeSend?: () => Promise<void>,
  ): Promise<unknown> {
    if (!this.running) throw new AppError('PROVIDER_UNAVAILABLE', '插件实例未运行', { retryable: true });
    await this.acquire();
    try {
      if (beforeSend) await beforeSend();
      if (!this.running) throw new AppError('PROVIDER_UNAVAILABLE', '插件实例未运行', { retryable: true });
      const id = newId();
      return await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AppError('PROVIDER_TIMEOUT', `插件调用超时：${method}`, { retryable: true }));
        }, Math.max(50, timeoutMs));
        timer.unref?.();
        this.pending.set(id, { resolve, reject, timer, context: { ...context } });
        this.write({ jsonrpc: '2.0', id, method, params });
      });
    } finally {
      this.release();
    }
  }

  async stop(): Promise<void> {
    if (!this.child || this.stopping) {
      this.child?.kill('SIGKILL');
      return;
    }
    this.stopping = true;
    const child = this.child;
    try {
      await this.request('shutdown', {}, 1500);
    } catch {
      /* 超时/断开继续强杀 */
    }
    await new Promise<void>((resolve) => {
      if (!this.running) return resolve();
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* noop */
        }
        resolve();
      }, 3500);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
    this.child = null;
  }
}