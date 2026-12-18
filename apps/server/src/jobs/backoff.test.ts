import { describe, it, expect } from 'vitest';
import { backoffMs } from './queue.js';

describe('退避算法', () => {
  it('随尝试次数指数增长且不超过 60s（含抖动）', () => {
    for (let attempt = 1; attempt <= 10; attempt++) {
      const ms = backoffMs(attempt);
      const base = Math.min(60_000, 1000 * 2 ** (attempt - 1));
      expect(ms).toBeGreaterThanOrEqual(base * 0.5 - 1);
      expect(ms).toBeLessThanOrEqual(base * 1.5 + 1);
      expect(ms).toBeLessThanOrEqual(90_001); // 60s * 1.5 抖动上限
    }
  });
});
