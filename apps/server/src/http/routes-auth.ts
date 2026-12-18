import type { FastifyInstance } from 'fastify';
import {
  setupRequestSchema,
  loginRequestSchema,
  changePasswordRequestSchema,
} from '@companion/contracts';
import { parse } from './validate.js';
import {
  setup,
  login,
  logout,
  changePassword,
  isInitialized,
} from '../auth/service.js';
import {
  requireAuth,
  requireCsrf,
  setSessionCookie,
  clearSessionCookie,
  SESSION_COOKIE,
} from '../auth/middleware.js';
import { loginRateLimiter, setupRateLimiter, parseRateLimit } from '../auth/rate-limit.js';
import { AppError } from '../lib/errors.js';
import { getConfig } from '../config.js';
import { query } from '../db/pool.js';

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get('/auth/status', async () => ({ initialized: await isInitialized() }));

  app.post('/auth/setup', async (req, reply) => {
    const body = parse(setupRequestSchema, req.body);
    const ip = req.ip;
    // FIX-23：setup 接口同样限流。
    setupRateLimiter.configure(parseRateLimit(getConfig().SETUP_RATE_LIMIT));
    const blocked = setupRateLimiter.blocked(body.username, ip);
    if (blocked.blocked) {
      reply.header('Retry-After', String(blocked.retryAfterSec));
      throw new AppError('RATE_LIMITED', '尝试次数过多，请稍后再试', {
        retryable: true,
        details: { retryAfterSec: blocked.retryAfterSec },
      });
    }
    try {
      const result = await setup({
        ...body,
        userAgent: req.headers['user-agent'],
        ip,
        correlationId: req.correlationId,
      });
      setupRateLimiter.reset(body.username, ip);
      setSessionCookie(reply, result.token);
      return {
        user: result.user,
        tenantId: result.tenantId,
        agent: result.agent,
        csrfToken: result.csrfToken,
      };
    } catch (err) {
      setupRateLimiter.recordFailure(body.username, ip);
      throw err;
    }
  });

  app.post('/auth/login', async (req, reply) => {
    const body = parse(loginRequestSchema, req.body);
    const ip = req.ip;
    // FIX-24：解析并使用 LOGIN_RATE_LIMIT（如 "5/10m"）。
    loginRateLimiter.configure(parseRateLimit(getConfig().LOGIN_RATE_LIMIT));
    const blocked = loginRateLimiter.blocked(body.username, ip);
    if (blocked.blocked) {
      reply.header('Retry-After', String(blocked.retryAfterSec));
      throw new AppError('RATE_LIMITED', '失败次数过多，请稍后再试', {
        retryable: true,
        details: { retryAfterSec: blocked.retryAfterSec },
      });
    }

    try {
      const result = await login({
        ...body,
        userAgent: req.headers['user-agent'],
        ip,
        correlationId: req.correlationId,
      });
      loginRateLimiter.reset(body.username, ip);
      setSessionCookie(reply, result.token);
      return {
        user: result.user,
        tenantId: result.tenantId,
        agent: result.agent,
        csrfToken: result.csrfToken,
      };
    } catch (err) {
      if (err instanceof AppError && err.code === 'UNAUTHENTICATED') {
        loginRateLimiter.recordFailure(body.username, ip);
      }
      throw err;
    }
  });

  app.post('/auth/logout', { preHandler: [requireAuth, requireCsrf] }, async (req, reply) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) await logout(token);
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/auth/me', { preHandler: [requireAuth] }, async (req) => {
    const auth = req.auth!;
    let agent: {
      id: string;
      name: string;
      avatarUrl: string | null;
      tagline: string | null;
    } | null = null;
    if (auth.agentId) {
      const { rows } = await query<{
        id: string;
        name: string;
        avatar_url: string | null;
        tagline: string | null;
      }>(
        `SELECT id, name, avatar_url, tagline FROM agents
         WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
        [auth.agentId, auth.tenantId],
      );
      const a = rows[0];
      agent = a
        ? { id: a.id, name: a.name, avatarUrl: a.avatar_url, tagline: a.tagline }
        : null;
    }
    return {
      user: { id: auth.userId, username: auth.username, role: auth.role },
      tenantId: auth.tenantId,
      agent,
      csrfToken: auth.csrfToken,
    };
  });

  app.post(
    '/auth/password',
    { preHandler: [requireAuth, requireCsrf] },
    async (req) => {
      const body = parse(changePasswordRequestSchema, req.body);
      const auth = req.auth!;
      await changePassword(
        auth.userId,
        auth.tenantId,
        body.currentPassword,
        body.newPassword,
        auth.sessionId,
      );
      return { ok: true };
    },
  );
}
