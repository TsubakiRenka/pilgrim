import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node',
    include: [
      ...(process.env.WORKBENCH_TEST_ROOT ? ['apps/server/test/integration/workbench*.test.ts'] : []),
      'apps/server/test/integration/private-tools.test.ts',
      'apps/server/test/integration/qzone-live.test.ts',
    ],
    testTimeout: 120000,
  },
});
