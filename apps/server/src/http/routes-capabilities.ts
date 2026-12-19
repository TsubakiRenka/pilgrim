import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  createConnectionSchema,
  updateConnectionSchema,
  testConnectionSchema,
  createCapabilityRouteSchema,
  updateCapabilityRouteSchema,
  capabilityKeys,
} from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  listConnections,
  createConnection,
  updateConnection,
  deleteConnection,
  testConnection,
} from '../connections/connection-service.js';
import {
  listCapabilityRoutes,
  createCapabilityRoute,
  updateCapabilityRoute,
  setDefaultCapabilityRoute,
  deleteCapabilityRoute,
} from '../capability-routes/route-service.js';
import { listCapabilityStatuses } from '../capabilities/status-service.js';
import { callCapability } from '../capabilities/gateway.js';
import { getCapabilityDescriptor } from '../capabilities/registry.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') {
    throw AppError.forbidden('仅所有者可管理连接与能力路由');
  }
}

export default async function capabilityRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  // 任何已认证用户可读取能力描述符与默认路由状态。
  app.get('/capabilities', async (req) => {
    const auth = req.auth!;
    return { items: await listCapabilityStatuses(auth.tenantId) };
  });

  app.post(
    '/capabilities/:key/invoke',
    { bodyLimit: 32 * 1024 * 1024 },
    async (req) => {
      const auth = req.auth!;
      requireOwner(req);
      const { key } = req.params as { key: string };
      const isOp = /^op\.[a-z0-9][a-z0-9_.-]{0,115}$/.test(key);
      if (!isOp && (!(capabilityKeys as readonly string[]).includes(key) || !getCapabilityDescriptor(key))) {
        throw new AppError('CAPABILITY_NOT_FOUND', `未知能力：${key}`);
      }
      const body = (req.body ?? {}) as { input?: unknown; taskType?: string };
      const input = body.input !== undefined ? body.input : body;
      if (input && typeof input === 'object' && (input as Record<string, unknown>).stream === true) {
        throw AppError.validation('能力调用测试接口仅支持同步调用，流式对话请使用会话接口');
      }
      return callCapability(
        auth.tenantId,
        {
          userId: auth.userId,
          agentId: auth.agentId ?? null,
          taskType: body.taskType ?? (key === 'llm.chat' ? 'conversation' : undefined),
          source: 'capabilities.invoke',
          correlationId: req.correlationId ?? null,
        },
        key,
        input,
      );
    },
  );

  /* ---------- Connections（owner） ---------- */

  app.get('/connections', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const q = (req.query ?? {}) as { kind?: string };
    return { items: await listConnections(auth.tenantId, q.kind) };
  });

  app.post('/connections', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(createConnectionSchema, req.body ?? {});
    return createConnection(auth.tenantId, body, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  app.put('/connections/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(updateConnectionSchema, req.body ?? {});
    return updateConnection(auth.tenantId, id, body, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  app.delete('/connections/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    await deleteConnection(auth.tenantId, id, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
    return { ok: true };
  });

  app.post('/connections/:id/test', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(testConnectionSchema, req.body ?? {});
    return testConnection(auth.tenantId, id, body, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  /* ---------- Capability Routes（owner） ---------- */

  app.get('/capability-routes', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const q = (req.query ?? {}) as { capabilityKey?: string; capability_key?: string };
    return {
      items: await listCapabilityRoutes(auth.tenantId, q.capabilityKey ?? q.capability_key),
    };
  });

  app.post('/capability-routes', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(createCapabilityRouteSchema, req.body ?? {});
    return createCapabilityRoute(auth.tenantId, body, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  app.put('/capability-routes/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(updateCapabilityRouteSchema, req.body ?? {});
    return updateCapabilityRoute(auth.tenantId, id, body, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  app.post('/capability-routes/:id/set-default', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(z.object({ expectedVersion: z.number().int().min(1) }), req.body ?? {});
    return setDefaultCapabilityRoute(auth.tenantId, id, { expectedVersion: body.expectedVersion }, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
  });

  app.delete('/capability-routes/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    await deleteCapabilityRoute(auth.tenantId, id, {
      userId: auth.userId,
      correlationId: req.correlationId,
    });
    return { ok: true };
  });
}