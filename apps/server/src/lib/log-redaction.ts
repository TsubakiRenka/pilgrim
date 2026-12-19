/**
 * Phase 6 可观测性：结构化日志脱敏（纯函数 + pino redact 路径）。
 * 不依赖第三方库，便于单测；生产日志路径由 app.ts 的 logger.redact 兜底。
 */

const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|x-csrf-token|x-correlation-id|password|passwd|passphrase|secret|secret_encrypted|encrypted_secret|token|access_token|refresh_token|accessToken|refreshToken|api[_-]?key|apikey|credential|credentials|client_secret|private_key|note|correction|body|text|content|prompt)$/i;

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const KEY_VALUE_RE =
  /\b(password|passwd|secret|token|access_token|refresh_token|api[_-]?key|authorization|note|correction)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const SK_RE = /\b(sk|sk-proj|ark|eyJ)[A-Za-z0-9._-]{8,}/g;

/** pino/fastify 支持的点路径，用于 logger.redact.paths。 */
export const LOG_REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'headers.authorization',
  'headers.cookie',
  'secret',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'access_token',
  'refresh_token',
  'secret_encrypted',
  'note',
  'correction',
  '*.secret',
  '*.password',
  '*.token',
  '*.note',
  '*.correction',
];

/** 字符串脱敏：Bearer/Basic 凭据、键值对里的密码/令牌、常见 sk-/JWT 前缀。 */
export function redactLogString(input: string): string {
  let out = String(input);
  out = out.replace(BEARER_RE, (_m, scheme: string) => `${scheme} [REDACTED]`);
  out = out.replace(KEY_VALUE_RE, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  out = out.replace(SK_RE, '[REDACTED]');
  return out;
}

/** 递归对象脱敏；敏感键的值整体替换；限制深度/宽度防日志放大。 */
export function redactForLog(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactLogString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'function' || typeof value === 'symbol') return '[omitted]';
  if (depth > 6) return '[truncated]';
  if (typeof value === 'object') {
    if (seen.has(value as object)) return '[circular]';
    seen.add(value as object);
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactForLog(v, depth + 1, seen));
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactLogString(value.message),
        ...(value.stack ? { stack: redactLogString(value.stack).slice(0, 2000) } : {}),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      if (SENSITIVE_KEY_RE.test(k)) out[k] = '[REDACTED]';
      else out[k] = redactForLog(v, depth + 1, seen);
    }
    return out;
  }
  return '[omitted]';
}

/** 用于错误上报的摘要：不携带正文/密钥。 */
export function summarizeErrorForLog(err: unknown): { name?: string; code?: string; message: string } {
  if (err instanceof Error) {
    const code = typeof (err as { code?: unknown }).code === 'string' ? String((err as { code?: string }).code) : undefined;
    return { name: err.name, ...(code ? { code } : {}), message: redactLogString(err.message).slice(0, 500) };
  }
  return { message: redactLogString(String(err)).slice(0, 500) };
}