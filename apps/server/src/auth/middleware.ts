import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { getConfig } from '../config.js';
import { resolveSession, type AuthPrincipal } from './service.js';

export const SESSION_COOKIE = 'companion_session';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthPrincipal;
    correlationId?: string;
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 要求有效会话；失败返回 401。 */
export const requireAuth: preHandlerAsyncHookHandler = async (
  req: FastifyRequest,
  reply: FastifyReply,
) => {
  const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
  if (!token) {
    throw AppError.unauthenticated();
  }
  const principal = await resolveSession(token);
  if (!principal) {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    throw AppError.unauthenticated();
  }
  req.auth = principal;
};

/** 变更请求必须携带与会话一致的 X-CSRF-Token（常量时间比较）。需在 requireAuth 之后。 */
export const requireCsrf: preHandlerAsyncHookHandler = async (req: FastifyRequest) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const expected = req.auth?.csrfToken;
  const header = req.headers['x-csrf-token'];
  if (!expected || typeof header !== 'string' || !safeEqual(header, expected)) {
    throw new AppError('FORBIDDEN', 'CSRF 令牌无效或缺失');
  }
};

export function setSessionCookie(reply: FastifyReply, token: string): void {
  const maxAge = getConfig().SESSION_TTL_HOURS * 3600;
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: getConfig().COOKIE_SECURE,
    maxAge,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}
