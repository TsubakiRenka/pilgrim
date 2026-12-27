import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  pluginApproveSchema,
  pluginBindingsSchema,
  pluginCreateInstanceSchema,
  pluginQuotaSchema,
  pluginRollbackSchema,
  pluginUpdateInstanceSchema,
} from '@pilgrim/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import {
  approveInstallation,
  createInstance,
  deleteInstance,
  ensureDefaultInstance,
  getInstanceUsage,
  healthCheckInstance,
  installBuiltinPlugin,
  installPluginZip,
  listPlugins,
  preflightInstanceEnable,
  previewInstanceDeletion,
  previewPluginZip,
  restartInstance,
  rollbackInstance,
  setInstanceBindings,
  setInstanceQuota,
  trialRunInstance,
  uninstallInstallation,
  updateInstance,
  upgradeInstance,
} from '../plugins/manager.js';
import { parseMultipartSingle } from './multipart.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可管理插件');
}

function zipBufferFromRequest(req: FastifyRequest): Buffer {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.startsWith('multipart/form-data')) {
    throw AppError.validation('请以 multipart/form-data 上传 zip 插件包');
  }
  if (!Buffer.isBuffer(req.body)) throw AppError.validation('插件上传内容为空');
  const file = parseMultipartSingle(req.body, contentType);
  if (file.data.length > 20 * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', '插件包超过 20MB 限制');
  return file.data;
}

export default async function pluginRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/plugins', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    return listPlugins(auth.tenantId);
  });

  app.post('/plugins/preview', { bodyLimit: 22 * 1024 * 1024 }, async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    return previewPluginZip(auth.tenantId, zipBufferFromRequest(req));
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

  app.post('/plugins/installations/:id/ensure-default', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return ensureDefaultInstance(auth.tenantId, id, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.delete('/plugins/installations/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return uninstallInstallation(auth.tenantId, id, { userId: auth.userId, correlationId: req.correlationId ?? null });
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
    const q = (req.query ?? {}) as { deleteData?: string };
    return deleteInstance(
      auth.tenantId,
      id,
      { userId: auth.userId, correlationId: req.correlationId ?? null },
      { deleteData: q.deleteData === 'true' || q.deleteData === '1' },
    );
  });

  app.get('/plugins/instances/:id/preflight', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return preflightInstanceEnable(auth.tenantId, id);
  });

  app.get('/plugins/instances/:id/deletion-preview', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return previewInstanceDeletion(auth.tenantId, id);
  });

  app.get('/plugins/instances/:id/usage', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return getInstanceUsage(auth.tenantId, id);
  });

  app.put('/plugins/instances/:id/quotas', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const body = parse(pluginQuotaSchema, req.body ?? {});
    return setInstanceQuota(auth.tenantId, id, body, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/plugins/instances/:id/trial-run', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    return trialRunInstance(auth.tenantId, id, {
      userId: auth.userId,
      correlationId: req.correlationId ?? null,
    });
  });

  app.post('/plugins/instances/:id/upgrade', { bodyLimit: 22 * 1024 * 1024 }, async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawVer = q.expectedVersion ?? req.headers['if-match'];
    const expectedVersion = rawVer !== undefined && rawVer !== '' && Number.isInteger(Number(rawVer)) ? Number(rawVer) : undefined;
    return upgradeInstance(
      auth.tenantId,
      id,
      zipBufferFromRequest(req),
      {
        userId: auth.userId,
        correlationId: req.correlationId ?? null,
      },
      { expectedVersion },
    );
  });

  app.post('/plugins/instances/:id/rollback', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const expectedVersion =
      rawBody.expectedVersion !== undefined && Number.isInteger(Number(rawBody.expectedVersion))
        ? Number(rawBody.expectedVersion)
        : undefined;
    const body = parse(pluginRollbackSchema, rawBody);
    return rollbackInstance(
      auth.tenantId,
      id,
      { userId: auth.userId, correlationId: req.correlationId ?? null },
      body.installationId,
      expectedVersion,
    );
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