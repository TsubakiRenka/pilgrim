import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import {
  capabilityKeys,
  type CapabilityKey,
  type CapabilityRouteDTO,
  type CapabilityRouteFallbackDTO,
  type CreateCapabilityRouteRequest,
  type UpdateCapabilityRouteRequest,
} from '@companion/contracts';
import {
  adapterSupportsCapability,
  type ConnectionRecord,
} from '../connections/connection-service.js';

export interface CapabilityRouteRecord {
  id: string;
  tenant_id: string;
  route_name: string;
  capability_key: string;
  task_type: string | null;
  primary_connection_id: string;
  primary_model: string | null;
  primary_params: Record<string, unknown>;
  fallback_chain: unknown;
  constraints: Record<string, unknown>;
  is_default: boolean;
  enabled: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

type RouteRowWithKey = CapabilityRouteRecord & { primary_connection_key?: string | null };

function normalizeFallback(raw: unknown): CapabilityRouteFallbackDTO[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object' && typeof (x as Record<string, unknown>).connectionId === 'string')
    .map((x) => {
      const o = x as Record<string, unknown>;
      return {
        connectionId: String(o.connectionId),
        ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
        ...(o.params && typeof o.params === 'object' ? { params: o.params as Record<string, unknown> } : {}),
      };
    });
}

export function toRouteDTO(row: RouteRowWithKey): CapabilityRouteDTO {
  return {
    id: row.id,
    routeName: row.route_name,
    capabilityKey: row.capability_key as CapabilityKey,
    taskType: row.task_type,
    primaryConnectionId: row.primary_connection_id,
    ...(row.primary_connection_key ? { primaryConnectionKey: row.primary_connection_key } : {}),
    primaryModel: row.primary_model,
    primaryParams: row.primary_params ?? {},
    fallbackChain: normalizeFallback(row.fallback_chain),
    constraints: row.constraints ?? {},
    isDefault: row.is_default,
    enabled: row.enabled,
    version: row.version,
    createdAt: row.created_at ? row.created_at.toISOString() : null,
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
  };
}

export async function listCapabilityRoutes(
  tenantId: string,
  capabilityKey?: string,
): Promise<CapabilityRouteDTO[]> {
  const params: unknown[] = [tenantId];
  let sql = `SELECT r.*, c.connection_key AS primary_connection_key
             FROM capability_routes r
             LEFT JOIN connections c ON c.id = r.primary_connection_id
             WHERE r.tenant_id=$1 AND r.deleted_at IS NULL`;
  if (capabilityKey) {
    params.push(capabilityKey);
    sql += ` AND r.capability_key=$2`;
  }
  sql += ` ORDER BY r.capability_key, r.task_type NULLS FIRST, r.is_default DESC, r.created_at`;
  const { rows } = await query<RouteRowWithKey>(sql, params);
  return rows.map(toRouteDTO);
}

export async function getCapabilityRouteRow(
  tenantId: string,
  id: string,
): Promise<RouteRowWithKey | null> {
  if (!isUuid(id)) return null;
  const { rows } = await query<RouteRowWithKey>(
    `SELECT r.*, c.connection_key AS primary_connection_key
     FROM capability_routes r
     LEFT JOIN connections c ON c.id = r.primary_connection_id
     WHERE r.tenant_id=$1 AND r.id=$2 AND r.deleted_at IS NULL`,
    [tenantId, id],
  );
  return rows[0] ?? null;
}

async function loadConnectionForRoute(
  db: Pick<pg.PoolClient, 'query'>,
  tenantId: string,
  connectionId: string,
  capabilityKey: CapabilityKey,
): Promise<ConnectionRecord> {
  if (!isUuid(connectionId)) throw AppError.validation('连接 ID 不合法');
  const { rows } = await db.query<ConnectionRecord>(
    `SELECT * FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, connectionId],
  );
  const conn = rows[0];
  if (!conn) throw AppError.validation('指定的连接不存在或已归档');
  const declared = Array.isArray(conn.declared_capabilities) ? conn.declared_capabilities : [];
  if (!declared.includes(capabilityKey)) {
    throw AppError.validation(`连接 ${conn.connection_key} 未声明能力 ${capabilityKey}`);
  }
  if (!adapterSupportsCapability(conn.adapter, capabilityKey)) {
    throw AppError.validation(`连接 ${conn.connection_key} 的适配器 ${conn.adapter} 不支持能力 ${capabilityKey}`);
  }
  return conn;
}

function assertTaskType(capabilityKey: string, taskType: string | null | undefined): string | null {
  const normalized = taskType ?? null;
  if (normalized && capabilityKey !== 'llm.chat') {
    throw AppError.validation('只有 llm.chat 支持按 taskType 配置路由');
  }
  return normalized;
}

function assertEmbeddingModelConfigured(
  conn: { connection_key: string; adapter: string; config: Record<string, unknown> | null },
  capabilityKey: string,
  model: string | null | undefined,
): void {
  if (capabilityKey !== 'embedding' || conn.adapter !== 'openai_compatible') return;
  const cfg = conn.config ?? {};
  const configured = typeof cfg.embeddingModel === 'string' && cfg.embeddingModel.trim().length > 0;
  if (!model?.trim() && !configured) {
    throw AppError.validation(
      `连接 ${conn.connection_key} 为 openai_compatible 适配器，嵌入能力路由必须指定 primaryModel 或在连接 config 中配置 embeddingModel`,
    );
  }
}

async function clearOtherDefaults(
  client: pg.PoolClient,
  tenantId: string,
  capabilityKey: string,
  taskType: string | null,
  exceptId?: string,
): Promise<void> {
  const params: unknown[] = [tenantId, capabilityKey, taskType];
  let sql = `UPDATE capability_routes
             SET is_default=false, version=version+1, updated_at=now()
             WHERE tenant_id=$1 AND capability_key=$2 AND COALESCE(task_type, '')=COALESCE($3, '')
               AND is_default=true AND deleted_at IS NULL`;
  if (exceptId) {
    params.push(exceptId);
    sql += ` AND id<>$4`;
  }
  await client.query(sql, params);
}

export async function createCapabilityRoute(
  tenantId: string,
  input: CreateCapabilityRouteRequest,
  actor: { userId: string; correlationId?: string },
): Promise<CapabilityRouteDTO> {
  const capabilityKey = input.capabilityKey;
  if (!(capabilityKeys as readonly string[]).includes(capabilityKey)) {
    throw new AppError('CAPABILITY_NOT_FOUND', '未知能力');
  }
  const taskType = assertTaskType(capabilityKey, input.taskType);
  const fallbackChain = normalizeFallback(input.fallbackChain ?? []);
  const seen = new Set<string>();
  try {
    return await withTransaction(async (client) => {
      const primaryConn = await loadConnectionForRoute(client, tenantId, input.primaryConnectionId, capabilityKey);
      assertEmbeddingModelConfigured(primaryConn, capabilityKey, input.primaryModel);
      if (seen.has(input.primaryConnectionId)) throw AppError.validation('主连接与回退连接不能重复');
      seen.add(input.primaryConnectionId);
      for (const fc of fallbackChain) {
        if (seen.has(fc.connectionId)) throw AppError.validation('回退链中存在重复连接');
        seen.add(fc.connectionId);
        const fallbackConn = await loadConnectionForRoute(client, tenantId, fc.connectionId, capabilityKey);
        assertEmbeddingModelConfigured(fallbackConn, capabilityKey, fc.model);
      }
      if (input.isDefault) {
        await clearOtherDefaults(client, tenantId, capabilityKey, taskType);
      }
      const id = newId();
      try {
        const { rows } = await client.query<CapabilityRouteRecord>(
          `INSERT INTO capability_routes(
             id, tenant_id, route_name, capability_key, task_type,
             primary_connection_id, primary_model, primary_params, fallback_chain,
             constraints, is_default, enabled, version, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,now())
           RETURNING *`,
          [
            id,
            tenantId,
            input.routeName,
            capabilityKey,
            taskType,
            input.primaryConnectionId,
            input.primaryModel?.trim() || null,
            JSON.stringify(input.primaryParams ?? {}),
            JSON.stringify(fallbackChain),
            JSON.stringify(input.constraints ?? {}),
            input.isDefault ?? false,
            input.enabled ?? true,
          ],
        );
        const row = rows[0]!;
        await writeAudit(client, {
          tenantId,
          actorType: 'user',
          actorId: actor.userId,
          action: 'capability_route.create',
          targetType: 'capability_route',
          targetId: id,
          outcome: 'success',
          correlationId: actor.correlationId ?? null,
          metadata: {
            routeName: row.route_name,
            capabilityKey,
            taskType,
            isDefault: row.is_default,
            fallbackCount: fallbackChain.length,
          },
        });
        await appendEvent(client, {
          tenantId,
          userId: actor.userId,
          correlationId: actor.correlationId ?? null,
          eventType: 'capability_route.created',
          aggregateType: 'capability_route',
          aggregateId: id,
          aggregateVersion: 1,
          idempotencyKey: `capability-route-created:${id}`,
          payload: {
            routeId: id,
            routeName: row.route_name,
            capabilityKey,
            taskType,
            isDefault: row.is_default,
            primaryConnectionId: row.primary_connection_id,
          },
        });
        return toRouteDTO(row);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          throw AppError.validation('路由名称已存在，或该能力/任务类型已有默认路由');
        }
        throw err;
      }
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw AppError.validation('路由名称已存在，或该能力/任务类型已有默认路由');
    }
    throw err;
  }
}

export async function updateCapabilityRoute(
  tenantId: string,
  id: string,
  input: UpdateCapabilityRouteRequest,
  actor: { userId: string; correlationId?: string },
): Promise<CapabilityRouteDTO> {
  if (!isUuid(id)) throw new AppError('NOT_FOUND', '路由不存在');
  return withTransaction(async (client) => {
    const cur = await client.query<CapabilityRouteRecord>(
      `SELECT * FROM capability_routes WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, id],
    );
    const existing = cur.rows[0];
    if (!existing) throw new AppError('NOT_FOUND', '路由不存在或已删除');
    if (existing.version !== input.expectedVersion) {
      throw new AppError('VERSION_CONFLICT', '路由已被其他操作修改，请刷新后重试');
    }
    const capabilityKey = existing.capability_key as CapabilityKey;
    const taskType =
      input.taskType !== undefined ? assertTaskType(capabilityKey, input.taskType) : existing.task_type;
    const primaryConnectionId = input.primaryConnectionId ?? existing.primary_connection_id;
    const fallbackChain =
      input.fallbackChain !== undefined ? normalizeFallback(input.fallbackChain) : normalizeFallback(existing.fallback_chain);
    const primaryConn = await loadConnectionForRoute(client, tenantId, primaryConnectionId, capabilityKey);
    const nextPrimaryModel =
      input.primaryModel !== undefined ? input.primaryModel?.trim() || null : existing.primary_model;
    assertEmbeddingModelConfigured(primaryConn, capabilityKey, nextPrimaryModel);
    const seen = new Set<string>([primaryConnectionId]);
    for (const fc of fallbackChain) {
      if (seen.has(fc.connectionId)) throw AppError.validation('路由连接不能重复');
      seen.add(fc.connectionId);
      const fallbackConn = await loadConnectionForRoute(client, tenantId, fc.connectionId, capabilityKey);
      assertEmbeddingModelConfigured(fallbackConn, capabilityKey, fc.model);
    }
    const nextIsDefault = input.isDefault ?? existing.is_default;
    if (nextIsDefault) {
      await clearOtherDefaults(client, tenantId, capabilityKey, taskType, id);
    }
    const upd = await client.query<CapabilityRouteRecord>(
      `UPDATE capability_routes SET
         route_name=$3, task_type=$4, primary_connection_id=$5, primary_model=$6,
         primary_params=$7, fallback_chain=$8, constraints=$9, is_default=$10,
         enabled=$11, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND version=$12 AND deleted_at IS NULL
       RETURNING *`,
      [
        tenantId,
        id,
        input.routeName ?? existing.route_name,
        taskType,
        primaryConnectionId,
        nextPrimaryModel,
        JSON.stringify(input.primaryParams ?? existing.primary_params ?? {}),
        JSON.stringify(fallbackChain),
        JSON.stringify(input.constraints ?? existing.constraints ?? {}),
        nextIsDefault,
        input.enabled ?? existing.enabled,
        input.expectedVersion,
      ],
    );
    const row = upd.rows[0];
    if (!row) throw new AppError('VERSION_CONFLICT', '路由已被其他操作修改，请刷新后重试');
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'capability_route.update',
      targetType: 'capability_route',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        routeName: row.route_name,
        capabilityKey,
        taskType,
        isDefault: row.is_default,
        version: row.version,
      },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'capability_route.updated',
      aggregateType: 'capability_route',
      aggregateId: id,
      aggregateVersion: row.version,
      idempotencyKey: `capability-route-updated:${id}:${row.version}`,
      payload: {
        routeId: id,
        capabilityKey,
        taskType,
        isDefault: row.is_default,
        primaryConnectionId: row.primary_connection_id,
      },
    });
    return toRouteDTO(row);
  });
}

export async function setDefaultCapabilityRoute(
  tenantId: string,
  id: string,
  actor: { userId: string; correlationId?: string },
): Promise<CapabilityRouteDTO> {
  if (!isUuid(id)) throw new AppError('NOT_FOUND', '路由不存在');
  return withTransaction(async (client) => {
    const cur = await client.query<CapabilityRouteRecord>(
      `SELECT * FROM capability_routes WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, id],
    );
    const existing = cur.rows[0];
    if (!existing) throw new AppError('NOT_FOUND', '路由不存在或已删除');
    await clearOtherDefaults(client, tenantId, existing.capability_key, existing.task_type, id);
    const upd = await client.query<CapabilityRouteRecord>(
      `UPDATE capability_routes
       SET is_default=true, enabled=true, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [tenantId, id],
    );
    const row = upd.rows[0]!;
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'capability_route.set_default',
      targetType: 'capability_route',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        routeName: row.route_name,
        capabilityKey: row.capability_key,
        taskType: row.task_type,
        version: row.version,
      },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'capability_route.default_changed',
      aggregateType: 'capability_route',
      aggregateId: id,
      aggregateVersion: row.version,
      idempotencyKey: `capability-route-default:${id}:${row.version}`,
      payload: {
        routeId: id,
        capabilityKey: row.capability_key,
        taskType: row.task_type,
        primaryConnectionId: row.primary_connection_id,
      },
    });
    return toRouteDTO(row);
  }).catch((err) => {
    if ((err as { code?: string }).code === '23505') {
      throw AppError.validation('该能力/任务类型已有默认路由');
    }
    throw err;
  });
}

export async function deleteCapabilityRoute(
  tenantId: string,
  id: string,
  actor: { userId: string; correlationId?: string },
): Promise<void> {
  if (!isUuid(id)) throw new AppError('NOT_FOUND', '路由不存在');
  await withTransaction(async (client) => {
    const cur = await client.query<CapabilityRouteRecord>(
      `SELECT * FROM capability_routes WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, id],
    );
    const existing = cur.rows[0];
    if (!existing) throw new AppError('NOT_FOUND', '路由不存在或已删除');
    // 阶段 C 的插件绑定检查预留：若插件实例引用该路由，将在此拒绝并返回 ROUTE_IN_USE。
    const upd = await client.query<CapabilityRouteRecord>(
      `UPDATE capability_routes
       SET deleted_at=now(), enabled=false, is_default=false, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [tenantId, id],
    );
    const row = upd.rows[0]!;
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'capability_route.delete',
      targetType: 'capability_route',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: {
        routeName: existing.route_name,
        capabilityKey: existing.capability_key,
        taskType: existing.task_type,
      },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'capability_route.deleted',
      aggregateType: 'capability_route',
      aggregateId: id,
      aggregateVersion: row.version,
      idempotencyKey: `capability-route-deleted:${id}`,
      payload: {
        routeId: id,
        routeName: existing.route_name,
        capabilityKey: existing.capability_key,
        taskType: existing.task_type,
      },
    });
  });
}