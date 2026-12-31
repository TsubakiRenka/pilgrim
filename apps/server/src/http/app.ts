import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { isUuid } from '../lib/ids.js';
import { LOG_REDACT_PATHS } from '../lib/log-redaction.js';
import healthRoutes from './routes-health.js';
import authRoutes from './routes-auth.js';
import {inputRoutes} from '../mcp/http.js';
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

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const WEB_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha384-zdXMlh3g5yL8ulftKAG37hNjaUKxKM5sulBPaRauSzMNO8sf8HWIVjUAV60vt7MW'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

function resolveWebDistDir(): string | null {
  const configured = process.env.WEB_DIST_DIR?.trim();
  if (configured) {
    const abs = resolve(configured);
    return existsSync(join(abs, 'index.html')) ? abs : null;
  }
  // 仅在显式配置或非 test 环境自动发现内置 Web 产物，保持 API-only 单测 404 语义不变。
  if (process.env.NODE_ENV === 'test' || process.env.SERVE_WEB === 'false') return null;
  const fallback = resolve(process.cwd(), 'apps/web/dist');
  return existsSync(join(fallback, 'index.html')) ? fallback : null;
}

export async function buildApp() {
  const config = getConfig();
  const webDistDir = resolveWebDistDir();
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

  // 安全响应头（文档 5.3/13.1 / FIX-31）：区分 API 严格 CSP 与单容器内置 Web SPA CSP，含 Permissions-Policy 与 TLS 下的 HSTS。
  app.addHook('onSend', async (req, reply) => {
    const rawUrl = req.url || '/';
    const isApiOrHealth = rawUrl === '/api' || rawUrl.startsWith('/api/') || rawUrl === '/healthz' || rawUrl.startsWith('/healthz?');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header(
      'Content-Security-Policy',
      isApiOrHealth || !webDistDir ? API_CSP : WEB_CSP,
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

  app.setNotFoundHandler((req, reply) => {
    const urlPath = (req.url || '/').split('?')[0] || '/';
    const isApi = urlPath === '/api' || urlPath.startsWith('/api/');
    if (webDistDir && !isApi && (req.method === 'GET' || req.method === 'HEAD')) {
      let decoded = '/';
      try {
        decoded = decodeURIComponent(urlPath);
      } catch {
        reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '非法请求路径', retryable: false } });
        return;
      }
      const rel = decoded.replace(/^\/+/, '');
      const candidate = resolve(webDistDir, rel || 'index.html');
      if (candidate !== webDistDir && !candidate.startsWith(webDistDir + sep)) {
        reply.status(403).send({ error: { code: 'FORBIDDEN', message: '禁止访问该路径', retryable: false } });
        return;
      }
      let targetFile = candidate;
      let isStaticFile = false;
      try {
        isStaticFile = statSync(candidate).isFile();
      } catch {
        isStaticFile = false;
      }
      if (!isStaticFile) {
        // 明确请求 /assets/* 但文件不存在时返回 404，避免把缺失 JS/CSS 误返回为 index.html。
        if (rel.startsWith('assets/') || rel.startsWith('live2d/')) {
          reply.status(404).type('text/plain; charset=utf-8').send('Not Found');
          return;
        }
        targetFile = join(webDistDir, 'index.html');
      }
      const ext = extname(targetFile).toLowerCase();
      const mime = STATIC_MIME[ext] || 'application/octet-stream';
      const isHashedAsset = isStaticFile && rel.startsWith('assets/');
      reply.header(
        'Cache-Control',
        isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-store, no-cache, must-revalidate, max-age=0',
      );
      reply.type(mime);
      if (req.method === 'HEAD') {
        reply.status(200).send();
        return;
      }
      reply.status(200).send(readFileSync(targetFile));
      return;
    }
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
      await api.register(inputRoutes);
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
