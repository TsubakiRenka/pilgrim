/** M15.1 U1-B：主动消息已读标记按 用户 + 伙伴 隔离，兼容迁移旧的全局 key。 */
export function proactiveSeenKey(userId: string, agentId: string | null): string {
  return `companion:proactive-seen:${userId}:${agentId ?? 'none'}`;
}

export function readProactiveSeen(userId: string, agentId: string | null): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(proactiveSeenKey(userId, agentId));
  } catch {
    return null;
  }
}

export function writeProactiveSeen(userId: string, agentId: string | null, iso: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(proactiveSeenKey(userId, agentId), iso);
  } catch {
    /* 忽略隐私模式/配额异常 */
  }
}