import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { getConfig } from '../config.js';
import type { CapabilityKey } from '@companion/contracts';

export interface LegacyProviderRow {
  id: string;
  tenant_id?: string;
  provider_id: string;
  display_name: string;
  kind: 'fake' | 'openai_compatible';
  base_url: string | null;
  chat_model: string | null;
  embedding_model: string | null;
  api_key_encrypted: string | null;
  api_key_hint: string | null;
  api_key_bound_base_url: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
}

type Queryable = Pick<pg.PoolClient, 'query'> | Pick<pg.Pool, 'query'>;

function declaredForLegacy(row: Pick<LegacyProviderRow, 'kind' | 'embedding_model'>): CapabilityKey[] {
  if (row.kind === 'fake') return ['llm.chat', 'embedding'];
  return row.embedding_model ? ['llm.chat', 'embedding'] : ['llm.chat'];
}

function connectionConfigForLegacy(row: LegacyProviderRow): Record<string, unknown> {
  const base = (row.config ?? {}) as Record<string, unknown>;
  return {
    ...base,
    ...(row.chat_model ? { chatModel: row.chat_model } : {}),
    ...(row.embedding_model ? { embeddingModel: row.embedding_model } : {}),
    ...(row.kind === 'fake' && !base.pricing
      ? {
          pricing: {
            version: 'fake-zero',
            currency: 'USD',
            inputPer1k: 0,
            outputPer1k: 0,
            perImage: 0,
            perAudioSecond: 0,
            perCharacter: 0,
          },
        }
      : {}),
  };
}

async function findConnectionByKey(
  db: Queryable,
  tenantId: string,
  connectionKey: string,
): Promise<{ id: string } | null> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM connections WHERE tenant_id=$1 AND connection_key=$2 AND deleted_at IS NULL`,
    [tenantId, connectionKey],
  );
  return rows[0] ?? null;
}

/** 将旧 Provider 行镜像为连接（不覆盖已存在的连接中心配置）。 */
async function insertConnectionFromLegacy(
  client: pg.PoolClient,
  tenantId: string,
  row: LegacyProviderRow,
): Promise<string> {
  const existing = await findConnectionByKey(client, tenantId, row.provider_id);
  if (existing) return existing.id;
  const id = newId();
  const declared = declaredForLegacy(row);
  const dataPolicy =
    row.kind === 'fake'
      ? { processingLocation: 'local_only', allowPrivateNetwork: false }
      : { processingLocation: 'approved_cloud', allowPrivateNetwork: false };
  await client.query(
    `INSERT INTO connections(
       id, tenant_id, connection_key, display_name, kind, adapter, base_url,
       auth_type, auth_config, secret_encrypted, secret_hint, secret_bound_base_url,
       declared_capabilities, config, data_policy, enabled, version, updated_at
     ) VALUES ($1,$2,$3,$4,'model_api',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,1,now())`,
    [
      id,
      tenantId,
      row.provider_id,
      row.display_name,
      row.kind,
      row.base_url,
      row.kind === 'fake' ? 'none' : 'bearer',
      JSON.stringify({ scheme: 'Bearer' }),
      row.kind === 'fake' ? null : row.api_key_encrypted,
      row.kind === 'fake' ? null : row.api_key_hint,
      row.kind === 'fake' ? null : row.api_key_bound_base_url ?? row.base_url,
      JSON.stringify(declared),
      JSON.stringify(connectionConfigForLegacy(row)),
      JSON.stringify(dataPolicy),
      row.enabled,
    ],
  );
  return id;
}

async function ensureFakeConnection(client: pg.PoolClient, tenantId: string): Promise<string> {
  const existing = await findConnectionByKey(client, tenantId, 'fake');
  if (existing) return existing.id;
  const id = newId();
  await client.query(
    `INSERT INTO connections(
       id, tenant_id, connection_key, display_name, kind, adapter, base_url,
       auth_type, auth_config, secret_encrypted, secret_hint, secret_bound_base_url,
       declared_capabilities, config, data_policy, enabled, version, updated_at
     ) VALUES ($1,$2,'fake','内置演示模型（离线）','model_api','fake',NULL,'none','{}',NULL,NULL,NULL,$3,$4,$5,true,1,now())`,
    [
      id,
      tenantId,
      JSON.stringify(['llm.chat', 'embedding'] satisfies CapabilityKey[]),
      JSON.stringify({ chatModel: 'fake-deterministic', embeddingModel: 'fake-embedding', pricing: { version: 'fake-zero', currency: 'USD', inputPer1k: 0, outputPer1k: 0, perImage: 0, perAudioSecond: 0, perCharacter: 0 } }),
      JSON.stringify({ processingLocation: 'local_only', allowPrivateNetwork: false }),
    ],
  );
  return id;
}

async function ensureDefaultRoute(
  client: pg.PoolClient,
  tenantId: string,
  capabilityKey: string,
  routeName: string,
  connectionId: string,
  model: string,
): Promise<void> {
  await client.query(
    `UPDATE capability_routes
     SET is_default=false, version=version+1, updated_at=now()
     WHERE tenant_id=$1 AND capability_key=$2 AND task_type IS NULL
       AND is_default=true AND deleted_at IS NULL`,
    [tenantId, capabilityKey],
  );
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM capability_routes
     WHERE tenant_id=$1 AND capability_key=$3 AND task_type IS NULL AND route_name=$2 AND deleted_at IS NULL LIMIT 1`,
    [tenantId, routeName, capabilityKey],
  );
  if (existing.rows[0]) {
    await client.query(
      `UPDATE capability_routes
       SET primary_connection_id=$3, primary_model=$4, is_default=true, enabled=true,
           version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND id=$2`,
      [tenantId, existing.rows[0].id, connectionId, model],
    );
    return;
  }
  await client.query(
    `INSERT INTO capability_routes(
       id, tenant_id, route_name, capability_key, task_type, primary_connection_id,
       primary_model, primary_params, fallback_chain, constraints, is_default, enabled, version, updated_at
     ) VALUES ($1,$2,$3,$4,NULL,$5,$6,'{}','[]','{}',true,true,1,now())`,
    [newId(), tenantId, routeName, capabilityKey, connectionId, model],
  );
}

async function readActiveProviderKey(db: Queryable, tenantId: string): Promise<string | null> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='active_provider_id'`,
    [tenantId],
  );
  const v = rows[0]?.value;
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && 'providerId' in (v as Record<string, unknown>)) {
    return String((v as Record<string, unknown>).providerId);
  }
  return null;
}

async function readMigrationMarker(db: Queryable, tenantId: string): Promise<boolean> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='connection_center_migrated_v1'`,
    [tenantId],
  );
  return !!rows[0];
}

async function writeMigrationMarker(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query(
    `INSERT INTO app_settings(tenant_id, key, value, updated_at)
     VALUES ($1,'connection_center_migrated_v1',$2,now())
     ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [tenantId, JSON.stringify({ migrated: true, at: new Date().toISOString() })],
  );
}

/** 为单个租户初始化连接中心（幂等）：迁移 provider_configs 或为全新租户创建 fake 默认连接/路由。 */
export async function seedConnectionCenterForTenant(
  client: pg.PoolClient,
  tenantId: string,
): Promise<void> {
  // R-06：租户级 advisory lock 串行化 seed，并在拿到锁后重读 marker，避免并发重复建默认路由。
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`seed-connection-center:${tenantId}`]);
  if (await readMigrationMarker(client, tenantId)) return;
  const prov = await client.query<LegacyProviderRow>(
    `SELECT * FROM provider_configs WHERE tenant_id=$1 ORDER BY created_at`,
    [tenantId],
  );
  for (const row of prov.rows) {
    await insertConnectionFromLegacy(client, tenantId, row);
  }
  const activeKey = (await readActiveProviderKey(client, tenantId)) ?? getConfig().DEFAULT_PROVIDER_ID;
  const activeRow = prov.rows.find((r) => r.provider_id === activeKey) ?? null;
  let activeConnId: string | null = activeRow
    ? (await findConnectionByKey(client, tenantId, activeRow.provider_id))?.id ?? null
    : null;
  if (!activeConnId) {
    // 没有 active Provider 或对应连接时，保持 fake 默认路由。
    activeConnId = await ensureFakeConnection(client, tenantId);
  }
  const effectiveRow: LegacyProviderRow = activeRow ?? {
    id: '',
    tenant_id: tenantId,
    provider_id: 'fake',
    display_name: '内置演示模型（离线）',
    kind: 'fake',
    base_url: null,
    chat_model: 'fake-deterministic',
    embedding_model: 'fake-embedding',
    api_key_encrypted: null,
    api_key_hint: null,
    api_key_bound_base_url: null,
    config: {},
    enabled: true,
  };
  const chatModel =
    effectiveRow.kind === 'fake'
      ? 'fake-deterministic'
      : effectiveRow.chat_model?.trim() || 'default';
  await ensureDefaultRoute(client, tenantId, 'llm.chat', '默认对话路由', activeConnId, chatModel);
  const embeddingModel =
    effectiveRow.kind === 'fake'
      ? 'fake-embedding'
      : effectiveRow.embedding_model?.trim() || null;
  if (embeddingModel) {
    await ensureDefaultRoute(client, tenantId, 'embedding', '默认嵌入路由', activeConnId, embeddingModel);
  }
  await writeMigrationMarker(client, tenantId);
}

/** 启动时为所有已有租户执行一次性迁移；返回迁移的租户数。 */
export async function migrateLegacyProviderConnections(): Promise<number> {
  const { rows } = await query<{ id: string }>(`SELECT id FROM tenants ORDER BY created_at`);
  let migrated = 0;
  for (const t of rows) {
    if (!isUuid(t.id)) continue;
    const already = await readMigrationMarker({ query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] }, t.id);
    if (already) continue;
    await withTransaction(async (client) => {
      await seedConnectionCenterForTenant(client, t.id);
    });
    migrated++;
  }
  return migrated;
}

/** 旧 Provider API 兼容层：把 provider_configs 写入同步为连接（更新已有连接）。 */
export async function syncLegacyProviderConnection(
  client: pg.PoolClient,
  tenantId: string,
  row: LegacyProviderRow,
): Promise<string> {
  const existing = await findConnectionByKey(client, tenantId, row.provider_id);
  const declared = declaredForLegacy(row);
  const dataPolicy =
    row.kind === 'fake'
      ? { processingLocation: 'local_only', allowPrivateNetwork: false }
      : { processingLocation: 'approved_cloud', allowPrivateNetwork: false };
  if (!existing) {
    return insertConnectionFromLegacy(client, tenantId, row);
  }
  await client.query(
    `UPDATE connections SET
       display_name=$3, kind='model_api', adapter=$4, base_url=$5,
       auth_type=$6, auth_config=$7, secret_encrypted=$8, secret_hint=$9, secret_bound_base_url=$10,
       declared_capabilities=$11, config=$12, data_policy=$13, enabled=$14,
       version=version+1, updated_at=now()
     WHERE tenant_id=$1 AND id=$2`,
    [
      tenantId,
      existing.id,
      row.display_name,
      row.kind,
      row.base_url,
      row.kind === 'fake' ? 'none' : 'bearer',
      JSON.stringify({ scheme: 'Bearer' }),
      row.kind === 'fake' ? null : row.api_key_encrypted,
      row.kind === 'fake' ? null : row.api_key_hint,
      row.kind === 'fake' ? null : row.api_key_bound_base_url ?? row.base_url,
      JSON.stringify(declared),
      JSON.stringify(connectionConfigForLegacy(row)),
      JSON.stringify(dataPolicy),
      row.enabled,
    ],
  );
  return existing.id;
}

/** 将当前激活 Provider 的默认 llm.chat / embedding 路由指向其连接（兼容旧 /settings/providers）。 */
export async function syncActiveProviderRoutes(
  client: pg.PoolClient,
  tenantId: string,
  providerId: string,
): Promise<void> {
  const prov = await client.query<LegacyProviderRow>(
    `SELECT * FROM provider_configs WHERE tenant_id=$1 AND provider_id=$2`,
    [tenantId, providerId],
  );
  const row = prov.rows[0];
  if (!row) return;
  const connId = await syncLegacyProviderConnection(client, tenantId, row);
  const chatModel = row.kind === 'fake' ? 'fake-deterministic' : row.chat_model?.trim() || 'default';
  await ensureDefaultRoute(client, tenantId, 'llm.chat', '默认对话路由', connId, chatModel);
  const embeddingModel = row.kind === 'fake' ? 'fake-embedding' : row.embedding_model?.trim() || null;
  if (embeddingModel) {
    await ensureDefaultRoute(client, tenantId, 'embedding', '默认嵌入路由', connId, embeddingModel);
  }
}