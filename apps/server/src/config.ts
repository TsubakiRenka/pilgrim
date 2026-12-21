import { z } from 'zod';

/** 文档第 6 节全部环境变量；启动时校验，错误信息不含变量值。 */
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL 必填'),
  APP_MASTER_KEY: z.string().min(8, 'APP_MASTER_KEY 必填（32 字节随机 base64）'),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(168),
  DATA_DIR: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  DEFAULT_PROVIDER_ID: z.string().default('fake'),
  EMBEDDING_DIM: z.coerce.number().int().positive().default(1536),
  CONTEXT_TOKEN_BUDGET: z.coerce.number().int().positive().default(12000),
  /** M8.2：统一认知上下文开关；legacy 回退到 M8.2 之前各入口的旧构造逻辑。 */
  CONTEXT_ENGINE: z.enum(['legacy', 'unified']).default('unified'),
  /** D-14：会话知识区默认预算比例（conversation 12%；research 固定不低于 25%）。 */
  KNOWLEDGE_CONTEXT_BUDGET_RATIO: z.coerce.number().min(0.02).max(0.3).default(0.12),
  WEB_FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  WEB_FETCH_MAX_BYTES: z.coerce.number().int().positive().default(2097152),
  WEB_FETCH_MAX_CONCURRENCY: z.coerce.number().int().positive().default(2),
  WEB_FETCH_RATE_LIMIT: z.string().default('10/1m'),
  JOB_LEASE_SECONDS: z.coerce.number().positive().default(60),
  JOB_HEARTBEAT_SECONDS: z.coerce.number().positive().default(30),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  ACTION_EXECUTING_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),
  SCHEDULER_TICK_SECONDS: z.coerce.number().positive().default(30),
  LOGIN_RATE_LIMIT: z.string().default('5/10m'),
  SETUP_RATE_LIMIT: z.string().default('5/10m'),
  PARTNER_CREATE_RATE_LIMIT: z.string().default('10/1m'),
  MEMORY_CARD_RATE_LIMIT: z.string().default('60/1m'),
  /** 可信反向代理的 IP/CIDR 列表（逗号分隔）；为空表示不信任 X-Forwarded-*。 */
  TRUSTED_PROXIES: z.string().default(''),
  POLICY_VERSION: z.string().default('policy-2026-12-19-v2'),
  /** M15.1：租户当日付费能力预算（美元口径估算，持久化于 usage_records，重启不丢）；0 表示不限额。 */
  PAID_DAILY_BUDGET_USD: z.coerce.number().min(0).default(25),
  /** 付费调用价格未知时的保守预算预留/计入金额（USD）；不得把 cost_known=false 当作 0。 */
  PAID_UNKNOWN_COST_RESERVE_USD: z.coerce.number().min(0).default(0.05),
});

export type AppConfig = z.infer<typeof configSchema>;

let cached: AppConfig | null = null;

/** 32 字节随机数的 base64（解码后恰好 32 字节）。 */
export function isStrongMasterKey(key: string): boolean {
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(key)) return false;
  try {
    return Buffer.from(key, 'base64').length === 32;
  } catch {
    return false;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.') || '(root)');
    // 只打印字段名与原因，绝不打印变量值（可能含密码/密钥）。
    throw new Error(`环境变量校验失败，请检查：${fields.join(', ')}`);
  }
  const data = parsed.data;
  // FIX-28：生产环境强制 32 字节 base64 主密钥（启动即校验，不打印值）。
  if (data.NODE_ENV === 'production' && !isStrongMasterKey(data.APP_MASTER_KEY)) {
    throw new Error('环境变量校验失败：生产环境 APP_MASTER_KEY 必须是 32 字节随机数的 base64');
  }
  if (!data.DATA_DIR) {
    data.DATA_DIR = data.NODE_ENV === 'production' ? '/data' : './data';
  }
  cached = data;
  return data;
}

export function getConfig(): AppConfig {
  if (!cached) return loadConfig();
  return cached;
}

/** 仅测试使用：清空缓存以切换 CONTEXT_ENGINE 等环境变量。 */
export function resetConfigCacheForTests(): void {
  cached = null;
}