import pg from 'pg';
import { getConfig } from '../config.js';

const { Pool, types } = pg;

// numeric(4,3) 等默认按字符串返回；统一解析为 JS number（单用户量级无精度风险）。
types.setTypeParser(1700, (v: string | null) => (v === null ? null : Number(v)));

let pool: pg.Pool | null = null;

/** 全局连接池；PostgreSQL 最大连接数 50（文档 5.4）。 */
export function getPool(): pg.Pool {
  if (!pool) {
    const config = getConfig();
    pool = new Pool({
      connectionString: config.DATABASE_URL,
      max: 50,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => {
      // 空闲连接错误不能让进程崩溃；仅记录错误码，不打印连接串。
      console.error('[pg] 空闲连接错误', err.message);
    });
  }
  return pool;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params as never[]);
}

/** 在单个事务中执行；回调内禁止做网络/LLM 等待（文档 0.2）。 */
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
