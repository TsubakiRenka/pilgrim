/**
 * 单副本内存登录限流（文档 6/13.1）：默认 5 次失败 / 10 分钟，按 username+IP。
 * api 单副本部署；重启计数清空是可接受的 MVP 取舍。
 * FIX-24：解析 LOGIN_RATE_LIMIT 配置、限制 Map 容量并定期清理过期项。
 */
export interface RateLimitRule {
  maxFailures: number;
  windowMs: number;
}

/** 解析 "5/10m" / "10/30s" / "3/1h" 形式的规则；非法输入回退默认值。 */
export function parseRateLimit(
  raw: string | undefined,
  fallback: RateLimitRule = { maxFailures: 5, windowMs: 10 * 60_000 },
): RateLimitRule {
  if (!raw) return fallback;
  const m = /^\s*(\d+)\s*\/\s*(\d+)\s*([smhd])\s*$/i.exec(raw);
  if (!m) return fallback;
  const maxFailures = Number(m[1]);
  const n = Number(m[2]);
  const unit = m[3]!.toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  if (!Number.isFinite(maxFailures) || maxFailures < 1 || !Number.isFinite(n) || n < 1) {
    return fallback;
  }
  return { maxFailures, windowMs: n * mult };
}

export class LoginRateLimiter {
  private fails = new Map<string, { count: number; resetAt: number }>();
  private lastSweep = 0;

  private maxFailures: number;
  private windowMs: number;

  constructor(
    maxFailures = 5,
    windowMs = 10 * 60_000,
    private readonly maxEntries = 10_000,
  ) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  /** 测试/配置热更新用：允许调整规则。 */
  configure(rule: RateLimitRule): void {
    this.maxFailures = rule.maxFailures;
    this.windowMs = rule.windowMs;
  }

  private key(username: string, ip: string): string {
    return `${username.toLowerCase()}::${ip}`;
  }

  /** 清理过期条目；容量超限时按最早过期淘汰（优先淘汰未锁定项，避免把活跃锁定清零或污染 lastSweep）。 */
  private sweep(now: number, force = false): void {
    if (!force && now - this.lastSweep < 60_000 && this.fails.size < this.maxEntries) return;
    this.lastSweep = now;
    for (const [k, rec] of this.fails) {
      if (rec.resetAt <= now) this.fails.delete(k);
    }
    if (this.fails.size >= this.maxEntries) {
      const entries = [...this.fails.entries()].sort((a, b) => {
        const aLocked = a[1].count >= this.maxFailures ? 1 : 0;
        const bLocked = b[1].count >= this.maxFailures ? 1 : 0;
        if (aLocked !== bLocked) return aLocked - bLocked;
        return a[1].resetAt - b[1].resetAt;
      });
      const remove = Math.max(1, Math.ceil(this.maxEntries * 0.1));
      for (let i = 0; i < remove && i < entries.length; i++) {
        this.fails.delete(entries[i]![0]);
      }
    }
  }

  /** 当前是否已被限流；返回剩余等待秒数。 */
  blocked(username: string, ip: string, now = Date.now()): { blocked: boolean; retryAfterSec: number } {
    this.sweep(now);
    const rec = this.fails.get(this.key(username, ip));
    if (!rec) return { blocked: false, retryAfterSec: 0 };
    if (rec.resetAt <= now) {
      this.fails.delete(this.key(username, ip));
      return { blocked: false, retryAfterSec: 0 };
    }
    if (rec.count >= this.maxFailures) {
      return { blocked: true, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  recordFailure(username: string, ip: string, now = Date.now()): number {
    this.sweep(now);
    const k = this.key(username, ip);
    const existing = this.fails.get(k);
    if (!existing || existing.resetAt <= now) {
      if (this.fails.size >= this.maxEntries) this.sweep(now, true);
      this.fails.set(k, { count: 1, resetAt: now + this.windowMs });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }

  reset(username: string, ip: string): void {
    this.fails.delete(this.key(username, ip));
  }

  get size(): number {
    return this.fails.size;
  }
}

export const loginRateLimiter = new LoginRateLimiter();
export const setupRateLimiter = new LoginRateLimiter(5, 10 * 60_000);
/** F-11：合作伙伴写入限流（按 tenant:user + IP；类名复用登录限流器的固定窗口计数）。 */
export const partnerCreateRateLimiter = new LoginRateLimiter(10, 60_000);
export const memoryCardRateLimiter = new LoginRateLimiter(60, 60_000);