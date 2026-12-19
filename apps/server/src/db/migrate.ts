import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getPool, closePool } from './pool.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const LOCK_KEY = 'companion-schema-migrations';

/**
 * 执行未应用的 SQL 迁移。
 * - pg_advisory_lock 防止 api 多实例/并发迁移；
 * - 每个迁移文件一个事务；只增不改，已应用文件不重复执行。
 */
export async function runMigrations(): Promise<string[]> {
  const pool = getPool();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR))
      // 草稿文件（如 0028_contract_draft.sql）绝不进入自动迁移/台账
      .filter((f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'))
      .sort();

    const { rows } = await client.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    );
    const done = new Set(rows.map((r) => r.version));

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        console.log(`[migrate] 已应用 ${file}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`迁移 ${file} 失败: ${(err as Error).message}`);
      }
    }
    return applied;
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

// 独立入口：node dist/migrate.js
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runMigrations()
    .then((list) => {
      console.log(`[migrate] 完成，新应用 ${list.length} 个迁移`);
      return closePool();
    })
    .then(() => process.exit(0))
    .catch((err) => {
      // 不打印连接串；仅输出错误消息。
      console.error('[migrate] 失败:', err.message);
      process.exit(1);
    });
}
