/** 后台任务执行上下文：worker 取消请求通过 AbortSignal 传播到模型/HTTP 调用，阻止迟到外部动作。 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface JobExecutionContext {
  jobId: string;
  signal: AbortSignal;
  isCancelled: () => boolean;
}

const storage = new AsyncLocalStorage<JobExecutionContext>();

export function runWithJobContext<T>(ctx: JobExecutionContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function currentJobContext(): JobExecutionContext | undefined {
  return storage.getStore();
}

export function assertCurrentJobActive(): void {
  const ctx = storage.getStore();
  if (ctx?.isCancelled() || ctx?.signal.aborted) {
    const err = new Error('任务已取消');
    err.name = 'AbortError';
    throw err;
  }
}

/** 合并调用方与当前后台任务的取消信号；任一取消都会中止下游请求。 */
export function withJobSignal(external?: AbortSignal): AbortSignal | undefined {
  const jobSignal = storage.getStore()?.signal;
  if (!jobSignal) return external;
  if (!external) return jobSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([external, jobSignal]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (external.aborted || jobSignal.aborted) controller.abort();
  else {
    external.addEventListener('abort', abort, { once: true });
    jobSignal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}
