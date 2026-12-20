import type { DeviceSimulatorAction, DeviceSimulatorCommandRequest, SimulatorState } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { newId } from '../lib/ids.js';

const SIMULATOR_ACTIONS: readonly DeviceSimulatorAction[] = ['set_power', 'set_volume', 'set_channel', 'set_led', 'noop'];
const CAPABILITY_KEYS = ['set_power', 'set_volume', 'set_channel', 'set_led', 'noop'] as const;

function assertKnownKeys(obj: Record<string, unknown>, allowed: string[], label: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new AppError('DEVICE_SIMULATOR_INVALID', `${label} 含不允许的字段：${key}`);
  }
}

function normalizeState(input: Record<string, unknown> | undefined, base?: SimulatorState): SimulatorState {
  const merged: Record<string, unknown> = { ...(base ?? { power: false, volume: 30, channel: 'main', led: 'off' }) };
  if (input) {
    assertKnownKeys(input, ['power', 'volume', 'channel', 'led'], 'state');
    Object.assign(merged, input);
  }
  const state = parseSimulatorState(merged);
  return state;
}

export function parseSimulatorState(raw: Record<string, unknown>): SimulatorState {
  assertKnownKeys(raw, ['power', 'volume', 'channel', 'led'], 'state');
  const out: SimulatorState = {};
  if (raw.power !== undefined) {
    if (typeof raw.power !== 'boolean') throw new AppError('DEVICE_SIMULATOR_INVALID', 'state.power 必须是布尔值');
    out.power = raw.power;
  }
  if (raw.volume !== undefined) {
    if (typeof raw.volume !== 'number' || !Number.isInteger(raw.volume) || raw.volume < 0 || raw.volume > 100) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', 'state.volume 必须是 0–100 的整数');
    }
    out.volume = raw.volume;
  }
  if (raw.channel !== undefined) {
    if (typeof raw.channel !== 'string' || raw.channel.trim().length < 1 || raw.channel.trim().length > 40) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', 'state.channel 必须是 1–40 字字符串');
    }
    out.channel = raw.channel.trim();
  }
  if (raw.led !== undefined) {
    if (!['off', 'red', 'green', 'blue'].includes(String(raw.led))) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', 'state.led 只允许 off/red/green/blue');
    }
    out.led = raw.led as SimulatorState['led'];
  }
  return out;
}

export function applySimulatorAction(
  current: SimulatorState,
  action: DeviceSimulatorAction,
  payload: Record<string, unknown>,
): SimulatorState {
  if (!SIMULATOR_ACTIONS.includes(action)) throw new AppError('DEVICE_SIMULATOR_INVALID', '不支持的模拟动作');
  const next: SimulatorState = { ...current };
  if (action === 'noop') {
    assertKnownKeys(payload, [], 'payload');
    return next;
  }
  if (action === 'set_power') {
    assertKnownKeys(payload, ['on'], 'payload');
    if (typeof payload.on !== 'boolean') throw new AppError('DEVICE_SIMULATOR_INVALID', 'set_power 需要布尔 on');
    next.power = payload.on;
    return next;
  }
  if (action === 'set_volume') {
    assertKnownKeys(payload, ['level'], 'payload');
    if (typeof payload.level !== 'number' || !Number.isInteger(payload.level) || payload.level < 0 || payload.level > 100) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', 'set_volume 需要 0–100 的整数 level');
    }
    next.volume = payload.level;
    return next;
  }
  if (action === 'set_channel') {
    assertKnownKeys(payload, ['channel'], 'payload');
    if (typeof payload.channel !== 'string' || payload.channel.trim().length < 1 || payload.channel.trim().length > 40) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', 'set_channel 需要 1–40 字 channel');
    }
    next.channel = payload.channel.trim();
    return next;
  }
  assertKnownKeys(payload, ['color'], 'payload');
  if (!['off', 'red', 'green', 'blue'].includes(String(payload.color))) {
    throw new AppError('DEVICE_SIMULATOR_INVALID', 'set_led 需要 off/red/green/blue color');
  }
  next.led = payload.color as SimulatorState['led'];
  return next;
}

function toDto(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    deviceType: String(row.device_type),
    name: String(row.name),
    capabilities: (row.capabilities ?? []) as string[],
    state: (row.state ?? {}) as SimulatorState,
    version: Number(row.version),
    simulated: true as const,
    disclaimer: '设备模拟器（仅模拟，不会控制真实设备）',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

function toCommandDto(row: Record<string, unknown>) {
  const result = (row.result ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id),
    simulatorId: String(row.simulator_id),
    action: String(row.action),
    idempotencyKey: String(row.idempotency_key),
    status: String(row.status),
    result: { ...result, simulated: true as const },
    simulated: true as const,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function createDeviceSimulator(
  tenantId: string,
  agentId: string,
  userId: string,
  input: { deviceType: string; name: string; capabilities?: string[]; state?: Record<string, unknown> },
  correlationId?: string | null,
) {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 80) throw new AppError('DEVICE_SIMULATOR_INVALID', '名称需为 1–80 字');
  const caps = input.capabilities ?? [...CAPABILITY_KEYS];
  if (caps.some((c) => !(CAPABILITY_KEYS as readonly string[]).includes(c))) {
    throw new AppError('DEVICE_SIMULATOR_INVALID', 'capabilities 含未知动作');
  }
  const state = normalizeState(input.state);
  const id = newId();
  return withTransaction(async (client) => {
    const res = await client.query(
      `INSERT INTO device_simulators(id, tenant_id, agent_id, user_id, device_type, name, capabilities, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)
       RETURNING *`,
      [id, tenantId, agentId, userId, input.deviceType, name, JSON.stringify(caps), JSON.stringify(state)],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'device.simulator.created',
      targetType: 'device_simulator',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { simulatorId: id, simulated: true },
    });
    return toDto(res.rows[0]!);
  });
}

export async function listDeviceSimulators(tenantId: string, agentId: string, userId: string) {
  const { rows } = await query(
    `SELECT * FROM device_simulators WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ORDER BY created_at DESC, id DESC`,
    [tenantId, agentId, userId],
  );
  return rows.map((r) => toDto(r));
}

export async function updateDeviceSimulatorState(
  tenantId: string,
  agentId: string,
  userId: string,
  simulatorId: string,
  input: { state: Record<string, unknown>; version?: number },
  correlationId?: string | null,
) {
  return withTransaction(async (client) => {
    const cur = await client.query(
      `SELECT * FROM device_simulators
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [simulatorId, tenantId, agentId, userId],
    );
    const row = cur.rows[0];
    if (!row) throw new AppError('DEVICE_SIMULATOR_NOT_FOUND', '设备模拟器不存在');
    if (input.version && Number(row.version) !== input.version) {
      throw new AppError('DEVICE_SIMULATOR_CONFLICT', '设备模拟器版本冲突，请刷新后重试');
    }
    const nextState = normalizeState(input.state, (row.state ?? {}) as SimulatorState);
    const upd = await client.query(
      `UPDATE device_simulators SET state=$2::jsonb, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$3 RETURNING *`,
      [simulatorId, JSON.stringify(nextState), tenantId],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'device.simulator.state_updated',
      targetType: 'device_simulator',
      targetId: simulatorId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { simulatorId, simulated: true },
    });
    return toDto(upd.rows[0]!);
  });
}

export async function submitSimulatorCommand(
  tenantId: string,
  agentId: string,
  userId: string,
  simulatorId: string,
  input: DeviceSimulatorCommandRequest,
  correlationId?: string | null,
) {
  if (!SIMULATOR_ACTIONS.includes(input.action)) throw new AppError('DEVICE_SIMULATOR_INVALID', '不支持的模拟动作');
  if (input.idempotencyKey.length < 1 || input.idempotencyKey.length > 120) {
    throw new AppError('DEVICE_SIMULATOR_INVALID', '幂等键长度不合法');
  }
  if (input.payload && typeof input.payload !== 'object') {
    throw new AppError('DEVICE_SIMULATOR_INVALID', 'payload 必须是对象');
  }
  return withTransaction(async (client) => {
    const cur = await client.query(
      `SELECT * FROM device_simulators
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [simulatorId, tenantId, agentId, userId],
    );
    const row = cur.rows[0];
    if (!row) throw new AppError('DEVICE_SIMULATOR_NOT_FOUND', '设备模拟器不存在');
    const existing = await client.query(
      `SELECT * FROM device_simulator_commands WHERE simulator_id=$1 AND idempotency_key=$2`,
      [simulatorId, input.idempotencyKey],
    );
    if (existing.rows[0]) {
      return { command: toCommandDto(existing.rows[0]), duplicate: true };
    }
    const caps = Array.isArray(row.capabilities) ? (row.capabilities as string[]) : [];
    if (!caps.includes(input.action)) {
      throw new AppError('DEVICE_SIMULATOR_INVALID', `模拟器能力不支持动作 ${input.action}`);
    }
    const nextState = applySimulatorAction((row.state ?? {}) as SimulatorState, input.action, input.payload ?? {});
    const upd = await client.query(
      `UPDATE device_simulators SET state=$2::jsonb, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$3 RETURNING state, version`,
      [simulatorId, JSON.stringify(nextState), tenantId],
    );
    const commandId = newId();
    const result = {
      simulated: true as const,
      simulatorId,
      commandId,
      action: input.action,
      state: nextState,
      version: Number(upd.rows[0]?.version ?? Number(row.version) + 1),
    };
    const ins = await client.query(
      `INSERT INTO device_simulator_commands(
         id, simulator_id, tenant_id, agent_id, user_id, action, payload, idempotency_key, status, result
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,'simulated_succeeded',$9::jsonb)
       RETURNING *`,
      [
        commandId,
        simulatorId,
        tenantId,
        agentId,
        userId,
        input.action,
        JSON.stringify(input.payload ?? {}),
        input.idempotencyKey,
        JSON.stringify(result),
      ],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'device.simulator.command',
      targetType: 'device_simulator_command',
      targetId: commandId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { simulatorId, commandId, action: input.action, simulated: true },
    });
    return { command: toCommandDto(ins.rows[0]!), duplicate: false };
  });
}

export async function listSimulatorCommands(
  tenantId: string,
  agentId: string,
  userId: string,
  simulatorId: string,
  limit = 50,
) {
  const own = await query(
    `SELECT id FROM device_simulators WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [simulatorId, tenantId, agentId, userId],
  );
  if (!own.rows[0]) throw new AppError('DEVICE_SIMULATOR_NOT_FOUND', '设备模拟器不存在');
  const { rows } = await query(
    `SELECT * FROM device_simulator_commands
     WHERE simulator_id=$1 AND tenant_id=$2 ORDER BY created_at DESC, id DESC LIMIT $3`,
    [simulatorId, tenantId, Math.min(200, Math.max(1, limit))],
  );
  return rows.map((r) => toCommandDto(r));
}