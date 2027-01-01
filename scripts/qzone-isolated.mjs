// Invoked by the isolated database runner after migrations. All HTTP requests stay on loopback.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const url = new URL(process.env.DATABASE_URL);
if (
  !/^\/pilgrim_m1542_verify_\d+_[a-f0-9]+$/.test(url.pathname) ||
  !['127.0.0.1', 'localhost'].includes(url.hostname)
)
  throw Error('Requires a disposable local test database');
const dir = mkdtempSync(join(tmpdir(), 'q-r2-'));
try {
  const r = spawnSync(
    process.execPath,
    ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.private.config.ts', '--no-file-parallelism', 'qzone-live', 'mcp-generic'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        DATA_DIR: dir,
        NODE_ENV: 'test',
        H_PRIVATE_TEST: 'isolated',
        QZONE_BROWSER: '1',
        MCP_BROWSER: '1',
        CHROMIUM_PATH: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '',
      },
    },
  );
  if (r.error) throw r.error;
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
