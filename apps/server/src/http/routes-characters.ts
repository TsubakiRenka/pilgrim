import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createCharacterBindingRequestSchema, characterDisplayPrefsSchema } from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { parse } from './validate.js';
import { parseMultipartSingle } from './multipart.js';
import { AppError } from '../lib/errors.js';
import {
  bindAgentAppearance,
  clearAgentAppearance,
  deleteCharacterPack,
  getAgentAppearance,
  getCharacterPackAsset,
  importCharacterPack,
  listCharacterPacks,
  setDisplayPrefs,
  validateCharacterPackZip,
} from '../characters/character-pack-service.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可管理形象包');
}

function packZipFromRequest(req: FastifyRequest): Buffer {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.startsWith('multipart/form-data')) throw AppError.validation('请以 multipart/form-data 上传形象包 ZIP');
  if (!Buffer.isBuffer(req.body)) throw AppError.validation('形象包上传内容为空');
  const file = parseMultipartSingle(req.body, contentType);
  if (file.data.length > 20 * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', '形象包超过 20MB 限制');
  return file.data;
}

export default async function characterRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.post('/characters/packs/preview', { bodyLimit: 22 * 1024 * 1024 }, async (req) => {
    requireOwner(req);
    const buf = packZipFromRequest(req);
    const result = validateCharacterPackZip(buf);
    return {
      ok: result.ok,
      manifest: result.manifest,
      warnings: result.warnings,
      errors: result.errors,
      zipSha256: result.zipSha256 ?? null,
    };
  });

  app.post('/characters/packs/import', { bodyLimit: 22 * 1024 * 1024 }, async (req) => {
    requireOwner(req);
    const auth = req.auth!;
    const buf = packZipFromRequest(req);
    return importCharacterPack({ tenantId: auth.tenantId, createdBy: auth.userId, zip: buf });
  });

  app.get('/characters/packs', async (req) => {
    requireOwner(req);
    return { items: await listCharacterPacks(req.auth!.tenantId) };
  });

  app.delete('/characters/packs/:id', async (req) => {
    requireOwner(req);
    const { id } = req.params as { id: string };
    return deleteCharacterPack(req.auth!.tenantId, id);
  });

  app.get('/characters/packs/:id/assets/*', async (req, reply) => {
    const { id } = req.params as { id: string };
    const wildcard = (req.params as Record<string, string>)['*'] ?? '';
    let path: string;
    try {
      path = wildcard.split('/').map(decodeURIComponent).join('/');
    } catch {
      throw AppError.validation('非法资源路径');
    }
    const asset = await getCharacterPackAsset(req.auth!.tenantId, id, path);
    reply.header('Content-Type', asset.mime);
    reply.header('Cache-Control', 'private, max-age=60');
    reply.header('X-Content-Type-Options', 'nosniff');
    return reply.send(asset.content);
  });

  app.get('/characters/agents/:agentId/appearance', async (req) => {
    const { agentId } = req.params as { agentId: string };
    const auth = req.auth!;
    return { appearance: await getAgentAppearance(auth.tenantId, agentId, auth.userId) };
  });

  app.put('/characters/agents/:agentId/appearance', async (req) => {
    requireOwner(req);
    const { agentId } = req.params as { agentId: string };
    const body = parse(createCharacterBindingRequestSchema, req.body);
    const auth = req.auth!;
    return {
      appearance: await bindAgentAppearance({
        tenantId: auth.tenantId,
        agentId,
        packId: body.packId,
        visible: body.visible,
        updatedBy: auth.userId,
      }),
    };
  });

  app.delete('/characters/agents/:agentId/appearance', async (req) => {
    requireOwner(req);
    const { agentId } = req.params as { agentId: string };
    return clearAgentAppearance(req.auth!.tenantId, agentId);
  });

  app.put('/characters/agents/:agentId/display', async (req) => {
    const { agentId } = req.params as { agentId: string };
    const body = parse(characterDisplayPrefsSchema, req.body);
    const auth = req.auth!;
    return { display: await setDisplayPrefs(auth.tenantId, auth.userId, agentId, body) };
  });
}