import { defineConfig } from 'vitest/config';

// 单元测试：只匹配 src 内与 test/unit 下的测试。
// 集成测试（需要真实 PostgreSQL）由 scripts/run-integration.mjs 单独调度，
// 无 DATABASE_URL 时跳过且不算失败。
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'packages/**/src/**/*.test.ts',
      'apps/server/src/**/*.test.ts',
      'apps/server/test/unit/**/*.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', 'apps/server/test/integration/**'],
  },
});
