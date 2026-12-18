import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { getConfig } from '../config.js';
import { resolveSession, type AuthPrincipal } from './service.js';
import { query } from '../db/pool.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 解析显式伙伴上下文，优先级：路径参数 /agents/:id/* > X-Agent-Id 请求头 > ?agentId=。
 * - 所有来源都校验同租户、未删除；
 * - 请求头/查询来源若指向归档伙伴直接 AGENT_ARCHIVED；路径来源交给路由服务校验
 *   （归档伙伴仍需支持只读详情/人设/记忆卡与恢复/删除，会话嵌套路径单独拒绝归档）。
 */
async function applyAgentOverride(req: FastifyRequest, principal: AuthPrincipal): Promise<void> {
  const header = req.headers['x-agent-id'];
  const q = (req.query ?? {}) as { agentId?: string };
  const rawUrl = String(req.raw?.url ?? req.url ?? '');
  const pathOnly = rawUrl.split('?')[0] ?? '';
  const pathMatch = /(?:^|\/)agents\/([^/]+)(?:\/|$)/.exec(pathOnly);
  let fromPath = '';
  if (pathMatch?.[1]) {
    try {
      fromPath = decodeURIComponent(pathMatch[1]);
    } catch {
      fromPath = pathMatch[1];
    }
  }
  const headerRaw = typeof header === 'string' ? header.trim() : '';
  const queryRaw = typeof q.agentId === 'string' ? q.agentId.trim() : '';
  const source: 'path' | 'header' | 'query' | null = fromPath
    ? 'path'
    : headerRaw
      ? 'header'
      : queryRaw
        ? 'query'
        : null;
  const raw = fromPath || headerRaw || queryRaw;
  if (!source || !raw) return;
  if (!UUID_RE.test(raw)) throw new AppError('AGENT_NOT_FOUND', '指定的伙伴不存在');
  const { rows } = await query<{ id: string; archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT id, archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2`,
    [raw, principal.tenantId],
  );
  const row = rows[0];
  if (!row || row.deleted_at) throw new AppError('AGENT_NOT_FOUND', '指定的伙伴不存在');
  const isConversationPath = /\/conversation(?:\/|$)/.test(pathOnly);
  if (row.archived_at && (source !== 'path' || isConversationPath)) {
    throw new AppError('AGENT_ARCHIVED', '指定的伙伴已归档，请先恢复或切换其他伙伴');
  }
  principal.agentId = row.id;
}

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
  await applyAgentOverride(req, principal);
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
