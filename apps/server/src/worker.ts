import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { startWorker } from './jobs/worker.js';
import { migrateLegacyProviderConnections } from './connections/legacy-migration.js';
import { logger } from './lib/logger.js';
// 注册 memory.extract / deletion.propagate / data.export 等业务任务处理器。
import './jobs/handlers.js';

async function main() {
  loadConfig();
  // worker 也尝试迁移（advisory lock 保证幂等）；通常 API 已先完成。
  await runMigrations().catch((err) => {
    logger.warn('worker 迁移检查失败（将继续重试连接）', {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  try {
    const migratedTenants = await migrateLegacyProviderConnections();
    if (migratedTenants > 0) logger.info('worker 连接中心旧 Provider 迁移完成', { tenants: migratedTenants });
  } catch (err) {
    logger.warn('worker 连接中心迁移失败（API 启动时仍会尝试）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const handle = await startWorker();

  const shutdown = async (signal: string) => {
    logger.info('worker 退出中', { signal });
    await handle.stop();
    await closePool().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('worker 启动失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
