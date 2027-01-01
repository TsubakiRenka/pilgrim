import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      ...(process.env.WORKBENCH_TEST_ROOT ? ['apps/server/test/integration/mcp-qq.test.ts'] : []),
      'apps/server/test/integration/mcp-generic.test.ts',
      'apps/server/test/integration/private-tools.test.ts',
      'apps/server/test/integration/qzone-live.test.ts',
    ],
    testTimeout: 120000,
  },
});
