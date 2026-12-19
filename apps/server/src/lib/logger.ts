import { redactForLog, redactLogString } from './log-redaction.js';

/** 轻量结构化 JSON 日志（worker/脚本用；HTTP 侧使用 Fastify 内置 pino）。 */
type Fields = Record<string, unknown>;

function emit(level: string, msg: string, fields?: Fields): void {
  const safeFields = (redactForLog(fields ?? {}) ?? {}) as Fields;
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    msg: redactLogString(msg),
    ...safeFields,
  });
  if (level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

export const logger = {
  info: (msg: string, fields?: Fields) => emit('info', msg, fields),
  warn: (msg: string, fields?: Fields) => emit('warn', msg, fields),
  error: (msg: string, fields?: Fields) => emit('error', msg, fields),
  debug: (msg: string, fields?: Fields) => {
    if (process.env.LOG_LEVEL === 'debug') emit('debug', msg, fields);
  },
};
