import type { FastifyInstance } from 'fastify';
import { query } from '../db/pool.js';

/** 无需认证的健康检查（文档 11.2），供 Caddy/Compose healthcheck 使用。 */
export default async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/healthz', async (_req, reply) => {
    try {
      await query('SELECT 1');
      return { ok: true, version: '0.1.0', db: true };
    } catch {
      reply.status(503);
      return { ok: false, version: '0.1.0', db: false };
    }
  });
}
