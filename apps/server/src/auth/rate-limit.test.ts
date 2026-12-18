import { describe, it, expect } from 'vitest';
import { LoginRateLimiter, parseRateLimit } from './rate-limit.js';

describe('LoginRateLimiter', () => {
  it('5 次失败后限流，窗口过后恢复', () => {
    const rl = new LoginRateLimiter(5, 10_000);
    let now = 1_000_000;
    for (let i = 0; i < 5; i++) rl.recordFailure('alice', '1.1.1.1', now);
    expect(rl.blocked('alice', '1.1.1.1', now).blocked).toBe(true);
    // 不同 IP/用户名独立计数
    expect(rl.blocked('alice', '2.2.2.2', now).blocked).toBe(false);
    expect(rl.blocked('bob', '1.1.1.1', now).blocked).toBe(false);
    // 窗口过期
    now += 10_001;
    expect(rl.blocked('alice', '1.1.1.1', now).blocked).toBe(false);
  });

  it('登录成功重置计数', () => {
    const rl = new LoginRateLimiter(5, 10_000);
    rl.recordFailure('alice', '1.1.1.1');
    rl.reset('alice', '1.1.1.1');
    expect(rl.blocked('alice', '1.1.1.1').blocked).toBe(false);
  });

  it('parseRateLimit 解析“次数/窗口”，非法输入回退默认（FIX-24）', () => {
    expect(parseRateLimit('5/10m')).toEqual({ maxFailures: 5, windowMs: 10 * 60_000 });
    expect(parseRateLimit('20/1m')).toEqual({ maxFailures: 20, windowMs: 60_000 });
    expect(parseRateLimit('3/30s')).toEqual({ maxFailures: 3, windowMs: 30_000 });
    expect(parseRateLimit('2/1h')).toEqual({ maxFailures: 2, windowMs: 3_600_000 });
    expect(parseRateLimit('garbage')).toEqual({ maxFailures: 5, windowMs: 10 * 60_000 });
    expect(parseRateLimit('0/1m')).toEqual({ maxFailures: 5, windowMs: 10 * 60_000 });
    expect(parseRateLimit(undefined, { maxFailures: 9, windowMs: 1000 })).toEqual({
      maxFailures: 9,
      windowMs: 1000,
    });
  });

  it('限流器容量有上限（FIX-24）', () => {
    const rl = new LoginRateLimiter(2, 10_000, 3);
    for (let i = 0; i < 10; i++) rl.recordFailure(`user${i}`, '1.1.1.1');
    // 超容量后淘汰旧条目，新的键仍可被记录
    expect(rl.blocked('user9', '1.1.1.1').blocked).toBe(false);
    rl.recordFailure('user9', '1.1.1.1');
    expect(rl.blocked('user9', '1.1.1.1').blocked).toBe(true);
  });
});
