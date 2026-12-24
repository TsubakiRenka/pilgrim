import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import { randomUUID } from 'node:crypto';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import { LOG_REDACT_PATHS } from '../lib/log-redaction.js';
import healthRoutes from './routes-health.js';
import authRoutes from './routes-auth.js';
import chatRoutes from './routes-chat.js';
import cognitionRoutes from './routes-cognition.js';
import governanceRoutes from './routes-governance.js';
import capabilityRoutes from './routes-capabilities.js';
import partnerRoutes from './routes-partners.js';
import opsRoutes from './routes-ops.js';
import mediaRoutes from './routes-media.js';
import mediaSessionRoutes from './routes-media-sessions.js';
import deviceSimulatorRoutes from './routes-device-simulators.js';
import pluginRoutes from './routes-plugins.js';
import characterRoutes from './routes-characters.js';
import knowledgeRoutes from './routes-knowledge.js';
import researchRoutes from './routes-research.js';
import operationRoutes from './routes-operations.js';
import channelRoutes from './routes-channels.js';
import feedbackRoutes from './routes-feedback.js';
import preferencesRoutes from './routes-preferences.js';
import contactControlsRoutes from './routes-contact-controls.js';
import autonomyRoutes from './routes-autonomy.js';
import m153Routes from './routes-m153.js';
import m155Routes from './routes-m155.js';
import m155CloseoutRoutes from './routes-m155-closeout.js';
import m1552Routes from './routes-m1552.js';
import pluginPermissionRoutes from './routes-plugin-permissions.js';

export async function buildApp() {
  const config = getConfig();
  // FIX-24：仅信任配置的可信代理列表（默认不信任任何代理头）。
  const trustedProxies = config.TRUSTED_PROXIES
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // Phase 6：结构化日志脱敏（Authorization/Cookie/密码/令牌/反馈原文等不落日志）。
      redact: { paths: LOG_REDACT_PATHS, censor: '[REDACTED]' },
    },
    bodyLimit: 1024 * 1024, // JSON 请求体 1MB（文档 13.1）
    trustProxy: trustedProxies.length > 0 ? trustedProxies : false,
  });

  await app.register(cookie);
  // 媒体/插件上传：multipart 以原始 Buffer 交给路由内极简解析器（不落临时文件）。
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // 每个请求生成/透传 correlation id，并回写响应头（A5：仅透传合法 UUID，其余重新生成）。
  app.addHook('onRequest', async (req, reply) => {
    const incoming = req.headers['x-correlation-id'];
    const header = typeof incoming === 'string' ? incoming.trim() : '';
    const correlationId = isUuid(header) ? header : randomUUID();
    req.correlationId = correlationId;
    reply.header('x-correlation-id', correlationId);
  });

  // 安全响应头（文档 5.3/13.1 / FIX-31）：含 CSP、Permissions-Policy 与 TLS 下的 HSTS。
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const https = req.protocol === 'https' || getConfig().COOKIE_SECURE;
    if (https) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    const correlationId = req.correlationId;

    if (err instanceof AppError) {
      reply.status(err.httpStatus).send({
        error: {
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          correlationId,
          details: err.details,
        },
      });
      return;
    }

    // Fastify body 校验/解析错误。
    if ('statusCode' in err && (err.statusCode === 400 || err.statusCode === 415)) {
      reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: err.message || '请求格式不正确',
          retryable: false,
          correlationId,
        },
      });
      return;
    }

    req.log.error({ err, correlationId }, '未处理异常');
    reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: '服务器内部错误',
        retryable: true,
        correlationId,
      },
    });
  });

  app.setNotFoundHandler((_req, reply) => {
    reply.status(404).send({
      error: { code: 'NOT_FOUND', message: '接口不存在', retryable: false },
    });
  });

  // 健康检查不带 /api 前缀（Caddy 单独代理 /healthz）。
  await app.register(healthRoutes);

  await app.register(
    async (api) => {
      await api.register(authRoutes);
      await api.register(chatRoutes);
      await api.register(cognitionRoutes);
      await api.register(governanceRoutes);
      await api.register(capabilityRoutes);
      await api.register(mediaRoutes);
      await api.register(mediaSessionRoutes);
      await api.register(deviceSimulatorRoutes);
      await api.register(pluginRoutes);
      await api.register(characterRoutes);
await api.register(knowledgeRoutes);
      await api.register(researchRoutes);
  await api.register(operationRoutes);
  await api.register(channelRoutes);
  await api.register(feedbackRoutes);
      await api.register(preferencesRoutes);
      await api.register(contactControlsRoutes);
      await api.register(autonomyRoutes);
      await api.register(m153Routes);
      await api.register(m155Routes);
      await api.register(m1552Routes);
      await api.register(pluginPermissionRoutes);
      await api.register(m155CloseoutRoutes);
      await api.register(partnerRoutes);
      await api.register(opsRoutes);
    },
    { prefix: '/api' },
  );

  return app;
}
