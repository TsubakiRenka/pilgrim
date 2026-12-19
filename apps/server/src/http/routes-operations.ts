import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  createOperationCapabilitySchema,
  updateOperationCapabilitySchema,
  invokeOperationCapabilitySchema,
} from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  listOperationCapabilities,
  getOperationCapability,
  createOperationCapability,
  updateOperationCapability,
  deleteOperationCapability,
} from '../operations/operation-service.js';
import { callCapability } from '../capabilities/gateway.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可管理操作能力');
}

export default async function operationRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/operation-capabilities', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    return { items: await listOperationCapabilities(auth.tenantId) };
  });

  app.get('/operation-capabilities/:key', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { key } = req.params as { key: string };
    const op = await getOperationCapability(auth.tenantId, key);
    if (!op) throw new AppError('CAPABILITY_NOT_FOUND', '操作能力不存在');
    return op;
  });

  app.post('/operation-capabilities', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(createOperationCapabilitySchema, req.body ?? {});
    return createOperationCapability(auth.tenantId, body, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.put('/operation-capabilities/:key', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { key } = req.params as { key: string };
    const body = parse(updateOperationCapabilitySchema, req.body ?? {});
    return updateOperationCapability(auth.tenantId, key, body, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.delete('/operation-capabilities/:key', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { key } = req.params as { key: string };
    await deleteOperationCapability(auth.tenantId, key, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
    return { deleted: true };
  });

  // 所有者测试入口：与插件宿主共用能力网关；R2+ 始终被网关拒绝。
  app.post('/operation-capabilities/:key/invoke', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { key } = req.params as { key: string };
    if (!/^op\.[a-z0-9][a-z0-9_.-]{0,115}$/.test(key)) {
      throw new AppError('CAPABILITY_NOT_FOUND', '非法操作能力标识');
    }
    const body = parse(invokeOperationCapabilitySchema, req.body ?? {});
    return callCapability(
      auth.tenantId,
      {
        userId: auth.userId,
        agentId: auth.agentId ?? null,
        source: 'operation.test',
        correlationId: req.correlationId ?? null,
      },
      key,
      body.input,
    );
  });
}