import type { FastifyInstance } from 'fastify';
import {
  createDeviceSimulatorSchema,
  deviceSimulatorCommandSchema,
  patchDeviceSimulatorStateSchema,
} from '@pilgrim/contracts';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { parse } from './validate.js';
import {
  createDeviceSimulator,
  listDeviceSimulators,
  listSimulatorCommands,
  submitSimulatorCommand,
  updateDeviceSimulatorState,
} from '../device/device-simulator-service.js';

export default async function deviceSimulatorRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/device-simulators', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    return { items: await listDeviceSimulators(auth.tenantId, auth.agentId, auth.userId) };
  });

  app.post('/device-simulators', async (req, reply) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const body = parse(createDeviceSimulatorSchema, req.body);
    const simulator = await createDeviceSimulator(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      {
        deviceType: body.deviceType,
        name: body.name,
        capabilities: body.capabilities,
        state: body.state,
      },
      req.correlationId ?? null,
    );
    reply.code(201);
    return { simulator };
  });

  app.patch('/device-simulators/:id/state', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = parse(patchDeviceSimulatorStateSchema, req.body);
    const simulator = await updateDeviceSimulatorState(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      id,
      { state: body.state, version: body.version },
      req.correlationId ?? null,
    );
    return { simulator };
  });

  app.post('/device-simulators/:id/commands', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const body = parse(deviceSimulatorCommandSchema, req.body);
    return submitSimulatorCommand(
      auth.tenantId,
      auth.agentId,
      auth.userId,
      id,
      { action: body.action, payload: body.payload ?? {}, idempotencyKey: body.idempotencyKey },
      req.correlationId ?? null,
    );
  });

  app.get('/device-simulators/:id/commands', async (req) => {
    const auth = req.auth!;
    if (!auth.agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id } = req.params as { id: string };
    const items = await listSimulatorCommands(auth.tenantId, auth.agentId, auth.userId, id);
    return { items };
  });
}