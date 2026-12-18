/**
 * M6-1：可注入时钟。
 * - 生产默认读取系统时间；
 * - 单元测试可用 setClock / resetClock 替换；
 * - 集成/联调可用环境变量 FAKE_NOW（ISO8601，仅测试用途，动态读取）。
 * 调度判定与 Job 内时间敏感逻辑统一使用 clock.now()，SQL 中尽量传参时间而非 now()。
 */
let clockOverride: (() => Date) | null = null;

export function setClock(fn: () => Date): void {
  clockOverride = fn;
}

export function resetClock(): void {
  clockOverride = null;
}

export function now(): Date {
  if (clockOverride) return new Date(clockOverride().getTime());
  const fake = process.env.FAKE_NOW;
  if (fake) {
    const d = new Date(fake);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

export function nowMs(): number {
  return now().getTime();
}