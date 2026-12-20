/**
 * M15.1 媒体会话失联宽限期纯函数（前后端共用，可由假时钟驱动）。
 * 失联到期、超过授权 expiresAt 或达到失败阈值任一条件满足即应在本地停采。
 */
export interface SessionGraceConfig {
  pollGraceMs?: number;
  pollFailureThreshold?: number;
  pollIntervalMs?: number;
}

export const DEFAULT_SESSION_GRACE_CONFIG = Object.freeze({
  pollGraceMs: 5000,
  pollFailureThreshold: 3,
  pollIntervalMs: 1500,
});

export function normalizeSessionGraceConfig(config?: SessionGraceConfig): Required<SessionGraceConfig> {
  const pollGraceMs = Math.max(500, Math.floor(Number(config?.pollGraceMs ?? DEFAULT_SESSION_GRACE_CONFIG.pollGraceMs)));
  const pollFailureThreshold = Math.max(
    1,
    Math.floor(Number(config?.pollFailureThreshold ?? DEFAULT_SESSION_GRACE_CONFIG.pollFailureThreshold)),
  );
  const pollIntervalMs = Math.max(
    250,
    Math.floor(Number(config?.pollIntervalMs ?? DEFAULT_SESSION_GRACE_CONFIG.pollIntervalMs)),
  );
  return { pollGraceMs, pollFailureThreshold, pollIntervalMs };
}

/** 失联宽限期绝对截止时间：绝不晚于会话授权 expiresAt。 */
export function computePollGraceDeadlineMs(input: {
  nowMs: number;
  expiresAtMs: number;
  config?: SessionGraceConfig;
}): number {
  const cfg = normalizeSessionGraceConfig(input.config);
  const graceEnd = input.nowMs + cfg.pollGraceMs;
  const expires = Number.isFinite(input.expiresAtMs) ? input.expiresAtMs : input.nowMs;
  return Math.min(graceEnd, expires);
}

export function shouldTripPollGrace(input: {
  failures: number;
  firstFailureAtMs: number | null;
  nowMs: number;
  expiresAtMs: number;
  config?: SessionGraceConfig;
}): boolean {
  if (Number.isFinite(input.expiresAtMs) && input.nowMs >= input.expiresAtMs) return true;
  const cfg = normalizeSessionGraceConfig(input.config);
  if (input.failures >= cfg.pollFailureThreshold) return true;
  if (
    input.firstFailureAtMs !== null &&
    input.nowMs >= computePollGraceDeadlineMs({
      nowMs: input.firstFailureAtMs,
      expiresAtMs: input.expiresAtMs,
      config: cfg,
    })
  ) {
    return true;
  }
  return false;
}

export function isSessionTimerVisibleState(state: string | null | undefined): boolean {
  return state === 'active' || state === 'paused' || state === 'disconnected';
}

export function formatSessionElapsed(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  const elapsedSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
  const minutes = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
  const seconds = String(elapsedSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}