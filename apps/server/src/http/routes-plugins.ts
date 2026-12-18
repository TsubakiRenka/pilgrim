import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  pluginApproveSchema,
  pluginBindingsSchema,
  pluginCreateInstanceSchema,
  pluginUpdateInstanceSchema,
} from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  approveInstallation,
  createInstance,
  deleteInstance,
  healthCheckInstance,
  installBuiltinPlugin,
  installPluginZip,
  listPlugins,
  restartInstance,
  setInstanceBindings,
  updateInstance,
} from '../plugins/manager.js';
import { parseMultipartSingle } from './multipart.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可管理插件');
}

export default async function pluginRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/plugins', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    return listPlugins(auth.tenantId);
  });

  app.post('/plugins/install', { bodyLimit: 22 * 1024 * 1024 }, async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const contentType = req.headers['content-type'] ?? '';
    let zipBuffer: Buffer | null = null;
    if (contentType.startsWith('multipart/form-data')) {
      if (!Buffer.isBuffer(req.body)) throw AppError.validation('插件上传内容为空');
      const file = parseMultipartSingle(req.body, contentType);
      if (file.data.length > 20 * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', '插件包超过 20MB 限制');
      zipBuffer = file.data;
      return installPluginZip(auth.tenantId, zipBuffer, {
        userId: auth.userId,
        correlationId: req.correlationId ?? null,
      });
    }
    const body = (req.body ?? {}) as { source?: string; pluginId?: string };
    if (body.source === 'builtin') {
      if (!body.pluginId || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(body.pluginId)) {
        throw AppError.validation('pluginId 不合法');
      }
      return installBuiltinPlugin(auth.tenantId, body.pluginId, {
        userId: auth.userId,
        correlationId: req.correlationId ?? null,
      });
    }
    throw AppError.validation('请上传 zip 插件包（multipart 文件字段）或指定 source=builtin');
  });

  app.post('/plugins/installations/:id/approve', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(pluginApproveSchema, req.body ?? {});
    return approveInstallation(auth.tenantId, id, { userId: auth.userId, correlationId: req.correlationId ?? null }, body.approvedPermissions);
  });

  app.post('/plugins/instances', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(pluginCreateInstanceSchema, req.body ?? {});
    return createInstance(auth.tenantId, body, { userId: auth.userId, correlationId: req.correlationId ?? null });
  });

  app.put('/plugins/instances/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(pluginUpdateInstanceSchema, req.body ?? {});
    return updateInstance(auth.tenantId, id, body, { userId: auth.userId, correlationId: req.correlationId ?? null });
  });

  app.delete('/plugins/instances/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return deleteInstance(auth.tenantId, id, { userId: auth.userId, correlationId: req.correlationId ?? null });
  });

  app.put('/plugins/instances/:id/bindings', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(pluginBindingsSchema, req.body ?? {});
    return setInstanceBindings(auth.tenantId, id, body.bindings, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/plugins/instances/:id/health', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return healthCheckInstance(auth.tenantId, id);
  });

  app.post('/plugins/instances/:id/restart', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return restartInstance(auth.tenantId, id);
  });
}