import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { buildApp } from './http/app.js';
import { migrateLegacyProviderConnections } from './connections/legacy-migration.js';
import { seedFirstPartyPlugins, startPluginHealthLoop, stopAllPlugins, stopPluginHealthLoop } from './plugins/manager.js';
import { logger } from './lib/logger.js';

async function main() {
  loadConfig();

  // API 启动时执行迁移（advisory lock 防并发）；失败则启动失败。
  try {
    const applied = await runMigrations();
    if (applied.length) logger.info('数据库迁移完成', { count: applied.length });
  } catch (err) {
    logger.error('数据库迁移失败，终止启动', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }

  // M7-A / 0013：旧 Provider -> 连接中心的一次性数据迁移（每租户幂等，已有连接不覆盖）。
  try {
    const migratedTenants = await migrateLegacyProviderConnections();
    if (migratedTenants > 0) logger.info('连接中心旧 Provider 迁移完成', { tenants: migratedTenants });
  } catch (err) {
    logger.error('连接中心旧 Provider 迁移失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // v0.3 Phase 3：内置第一方插件幂等 seed + 健康巡检（失败不阻断 API 启动）。
  try {
    const seeded = await seedFirstPartyPlugins();
    if (seeded > 0) logger.info('内置插件初始化完成', { instances: seeded });
    startPluginHealthLoop();
  } catch (err) {
    logger.warn('内置插件初始化失败（API 继续启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const app = await buildApp();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: '0.0.0.0' });
  logger.info('API 已启动', { port });

  const shutdown = async (signal: string) => {
    logger.info('收到退出信号，关闭 API', { signal });
    stopPluginHealthLoop();
    await stopAllPlugins().catch(() => undefined);
    await app.close().catch(() => undefined);
    await closePool().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  // 不打印连接串/密钥。
  console.error('启动失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
