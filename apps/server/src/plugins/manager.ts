import { createHash } from 'node:crypto';
import { readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pluginManifestSchema,
  type PluginBindingMode,
  type PluginManifest,
} from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import { getPool, query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { assertJsonSchemaInput } from '../lib/json-schema.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { callCapability } from '../capabilities/gateway.js';
import { getCapabilityRouteRow } from '../capability-routes/route-service.js';
import { extractZipSafely, readZipEntries } from './zip.js';
import { verifySandbox, assertPluginRunnable, buildSandboxCommand, getSandboxStatus } from './sandbox.js';
import { PluginProcess } from './host.js';
import {
  effectiveStoredBinding,
  normalizePluginBindingInput,
  pricingStateOf,
  resolvePluginBindingRoute,
  type ResolvedPluginBinding,
  type RouteResolutionCandidate,
} from './binding-resolution.js';
import { resolveStoragePath, storeMedia } from '../media/media-service.js';
import { readFile as readFsFile } from 'node:fs/promises';
import { decryptConnectionSecret, getConnectionRow } from '../connections/connection-service.js';
import { ingestChannelEnvelope } from '../channels/channel-service.js';

const OWNER_COLUMNS =
  'id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions, created_at, deleted_at';
const INSTANCE_COLUMNS =
  'id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled, health, version, created_at, updated_at, desired_enabled, desired_state_updated_at, recovery_state, recovery_attempts, recovery_next_retry_at, recovery_last_error, recovery_updated_at';

interface RuntimeEntry {
  instanceId: string;
  proc: PluginProcess;
  manifest: PluginManifest;
  trustLevel: 'first_party' | 'third_party';
  pluginDir: string;
  installationId: string;
  tenantId: string;
  restarts: number;
  config: Record<string, unknown>;
}

type PluginInstallationListRow = {
  id: string;
  trustLevel?: string;
  manifest: {
    requires?: { capabilities?: Array<{ key?: string }> };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

const runtimes = new Map<string, RuntimeEntry>();
const failureCounts = new Map<string, number>();
const instanceEpoch = new Map<string, number>();
const startingInstances = new Map<string, Promise<void>>();
const reconcilingInstances = new Set<string>();
export const MAX_PLUGIN_RECOVERY_ATTEMPTS = 8;

function validatePluginConfigAgainstManifest(manifest: PluginManifest, config: Record<string, unknown> | undefined): void {
  if (!config) return;
  const schema = (manifest as { configSchema?: unknown }).configSchema;
  if (schema && typeof schema === 'object' && !Array.isArray(schema) && Object.keys(schema as Record<string, unknown>).length > 0) {
    assertJsonSchemaInput(schema, config, 'VALIDATION_ERROR');
  }
}

export function pluginsRoot(): string {
  if (process.env.PLUGINS_DIR) return resolve(process.env.PLUGINS_DIR);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), 'plugins'),
    resolve(here, '../../../../plugins'),
    resolve(here, '../../../plugins'),
    '/app/plugins',
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'first-party'))) return c;
  }
  return candidates[0]!;
}

function installationsRoot(): string {
  return join(getConfig().DATA_DIR, 'plugins', 'installations');
}

function instanceDataDir(tenantId: string, instanceId: string): string {
  return join(getConfig().DATA_DIR, 'plugins', 'data', tenantId, instanceId);
}

function scanSensitiveRuntimeConfig(value: unknown, path = ''): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = scanSensitiveRuntimeConfig(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/(apikey|api_key|secret|token|password|credential|authorization)/i.test(k)) {
      return path ? `${path}.${k}` : k;
    }
    const hit = scanSensitiveRuntimeConfig(v, path ? `${path}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

function sanitizeApprovedConfigForPlugin(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeApprovedConfigForPlugin);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // 已审批配置只下发非敏感字段，密钥一律过滤而非返回占位或密文。
    if (/(apikey|api_key|secret|token|password|credential|authorization|cookie|private[_-]?key)/i.test(k)) continue;
    out[k] = sanitizeApprovedConfigForPlugin(v);
  }
  return out;
}

function parseManifest(raw: unknown): PluginManifest {
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError(
      'PLUGIN_INSTALL_INVALID',
      `插件 manifest 校验失败：${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 500)}`,
    );
  }
  return parsed.data;
}

async function loadFirstPartyManifest(pluginId: string): Promise<{ manifest: PluginManifest; dir: string }> {
  const dir = join(pluginsRoot(), 'first-party', pluginId);
  const manifestPath = join(dir, 'plugin.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    throw new AppError('PLUGIN_NOT_FOUND', `未找到内置插件：${pluginId}`);
  }
  const manifest = parseManifest(raw);
  if (manifest.id !== pluginId) throw new AppError('PLUGIN_INSTALL_INVALID', '内置插件目录名与 manifest.id 不一致');
  return { manifest, dir };
}

/** 为所有租户幂等 seed 内置第一方插件（安装记录 + 默认禁用实例）。 */
export async function seedFirstPartyPlugins(): Promise<number> {
  const fpRoot = join(pluginsRoot(), 'first-party');
  if (!existsSync(fpRoot)) return 0;
  const dirs = (await readdir(fpRoot, { withFileTypes: true })).filter((d) => d.isDirectory());
  const tenants = await query(`SELECT id FROM tenants ORDER BY created_at`);
  let count = 0;
  for (const tenant of tenants.rows) {
    const tenantId = String(tenant.id);
    for (const d of dirs) {
      try {
        const { manifest } = await loadFirstPartyManifest(d.name);
        const existing = await query(
          `SELECT id FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3`,
          [tenantId, manifest.id, manifest.version],
        );
        let installationId = existing.rows[0]?.id ? String(existing.rows[0].id) : null;
        if (!installationId) {
          installationId = newId();
          await query(
            `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
             VALUES ($1,$2,$3,$4,$5,$6,'builtin','first_party',$7::jsonb)
             ON CONFLICT (tenant_id, plugin_id, version) DO NOTHING`,
            [
              installationId,
              tenantId,
              manifest.id,
              manifest.version,
              JSON.stringify(manifest),
              `builtin:${manifest.id}:${manifest.version}`,
              JSON.stringify(manifest.permissions),
            ],
          );
        }
        const inst = await query(
          `SELECT id FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`,
          [tenantId, `builtin-${manifest.id}`],
        );
        if (!inst.rows[0]) {
          const instanceId = newId();
          await query(
            `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, enabled)
             VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,false)
             ON CONFLICT (tenant_id, instance_key) DO NOTHING`,
            [instanceId, tenantId, installationId, `builtin-${manifest.id}`, manifest.name],
          );
          await insertInitialBindingRows(tenantId, instanceId, 'first_party', manifest);
          count++;
        }
      } catch {
        // 单个内置插件损坏不阻断 API 启动。
      }
    }
  }
  return count;
}

export async function listPlugins(tenantId: string) {
  const [installs, instances, bindings, routeCandidates, quotas, callUsage, costUsage] = await Promise.all([
    query(
      `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC`,
      [tenantId],
    ),
    query(`SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 ORDER BY created_at ASC`, [tenantId]),
    query(
      `SELECT b.id, b.tenant_id, b.plugin_instance_id, b.capability_key, b.route_id, b.mode, b.created_at
       FROM plugin_route_bindings b WHERE b.tenant_id=$1`,
      [tenantId],
    ),
    loadRouteResolutionCandidates(tenantId),
    query(
      `SELECT instance_id, max_calls_per_day, max_background_per_hour, max_cost_usd_per_day, updated_at
       FROM plugin_instance_quotas WHERE tenant_id=$1`,
      [tenantId],
    ),
    query(
      `SELECT plugin_instance_id,
              count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS calls_today,
              count(*) FILTER (WHERE source='background' AND created_at >= now() - interval '1 hour')::int AS background_last_hour,
              count(*) FILTER (WHERE status='failed')::int AS failed_calls,
              max(created_at) FILTER (WHERE status='failed') AS last_failure_at,
              (array_agg(error_code ORDER BY created_at DESC) FILTER (WHERE status='failed' AND error_code IS NOT NULL))[1] AS last_error_code
       FROM plugin_call_logs WHERE tenant_id=$1 GROUP BY plugin_instance_id`,
      [tenantId],
    ),
    query(
      `SELECT plugin_instance_id,
              COALESCE(SUM(CASE WHEN cost_known THEN cost ELSE 0 END), 0)::float8 AS cost_today_usd,
              count(*) FILTER (WHERE NOT cost_known)::int AS unknown_cost_calls_today
       FROM usage_records
       WHERE tenant_id=$1 AND plugin_instance_id IS NOT NULL AND created_at >= date_trunc('day', now())
       GROUP BY plugin_instance_id`,
      [tenantId],
    ),
  ]);
  const quotaByInstance = new Map(
    (camelRows(quotas.rows) as Array<Record<string, unknown>>).map((r) => [
      String(r.instanceId),
      {
        maxCallsPerDay: r.maxCallsPerDay ?? null,
        maxBackgroundPerHour: r.maxBackgroundPerHour ?? null,
        maxCostUsdPerDay: r.maxCostUsdPerDay === null || r.maxCostUsdPerDay === undefined ? null : Number(r.maxCostUsdPerDay),
        updatedAt: r.updatedAt ?? null,
      },
    ]),
  );
  const callByInstance = new Map(
    (camelRows(callUsage.rows) as Array<Record<string, unknown>>).map((r) => [String(r.pluginInstanceId), r]),
  );
  const costByInstance = new Map(
    (camelRows(costUsage.rows) as Array<Record<string, unknown>>).map((r) => [String(r.pluginInstanceId), r]),
  );
  const installationRows: PluginInstallationListRow[] = (
    camelRows(installs.rows) as Array<Record<string, unknown>>
  ).map((r) => ({
    ...(r as Record<string, unknown>),
    manifest:
      typeof r.manifest === 'object' && r.manifest
        ? (r.manifest as PluginInstallationListRow['manifest'])
        : {},
    author: (r.manifest as { author?: string } | null)?.author ?? null,
  })) as unknown as PluginInstallationListRow[];
  for (const r of installationRows) {
    const manifest = parseManifest(r.manifest);
    r.approved = isApproved(r as unknown as Record<string, unknown>, manifest);
    r.state = r.approved ? 'approved' : 'pending_approval';
  }
  const installationById = new Map(installationRows.map((r) => [String(r.id), r]));
  const storedBindings = camelRows(bindings.rows) as Array<Record<string, unknown>>;
  const bindingViews: Array<Record<string, unknown>> = [];
  for (const inst of camelRows(instances.rows) as Array<Record<string, unknown>>) {
    const installation = installationById.get(String(inst.installationId));
    const trustLevel =
      installation?.trustLevel === 'first_party' ? ('first_party' as const) : ('third_party' as const);
    const declaredCaps = (installation?.manifest?.requires?.capabilities ?? [])
      .map((c) => String(c?.key ?? ''))
      .filter(Boolean);
    const storedForInstance = storedBindings.filter((b) => b.pluginInstanceId === inst.id);
    const storedByCap = new Map(storedForInstance.map((b) => [String(b.capabilityKey), b]));
    const capKeys = Array.from(
      new Set([...declaredCaps, ...storedForInstance.map((b) => String(b.capabilityKey))]),
    );
    for (const capabilityKey of capKeys) {
      const stored = storedByCap.get(capabilityKey);
      const eff = effectiveStoredBinding(
        stored
          ? {
              mode: typeof stored.mode === 'string' ? stored.mode : null,
              routeId: typeof stored.routeId === 'string' ? stored.routeId : null,
            }
          : null,
        trustLevel,
      );
      const resolved = resolvePluginBindingRoute(
        routeCandidates,
        capabilityKey,
        eff.mode,
        eff.routeId,
      );
      bindingViews.push({
        id: stored?.id ?? null,
        tenantId,
        pluginInstanceId: inst.id,
        capabilityKey,
        mode: eff.mode,
        routeId: eff.routeId,
        available: resolved.available,
        reason: resolved.reason,
        resolvedRoute: resolved.resolvedRoute,
        createdAt: stored?.createdAt ?? null,
      });
    }
  }
  return {
    installations: installationRows,
    instances: (camelRows(instances.rows) as Array<Record<string, unknown>>).map((r) => {
      const id = String(r.id);
      const call = callByInstance.get(id);
      const cost = costByInstance.get(id);
      return {
        ...r,
        running: runtimes.has(id) && runtimes.get(id)!.proc.running,
        quota: quotaByInstance.get(id) ?? {
          maxCallsPerDay: null,
          maxBackgroundPerHour: null,
          maxCostUsdPerDay: null,
          updatedAt: null,
        },
        usage: {
          callsToday: Number(call?.callsToday ?? 0),
          backgroundLastHour: Number(call?.backgroundLastHour ?? 0),
          failedCalls: Number(call?.failedCalls ?? 0),
          lastFailureAt: call?.lastFailureAt ?? null,
          lastErrorCode: call?.lastErrorCode ?? null,
          costTodayUsd: Number(cost?.costTodayUsd ?? 0),
          unknownCostCallsToday: Number(cost?.unknownCostCallsToday ?? 0),
        },
      };
    }),
    bindings: bindingViews,
    sandbox: getSandboxStatus(),
    catalog: await loadPluginCatalog(installationRows),
  };
}

/**
 * M15.3.1：插件目录由可信后端读取内置 manifest 生成，前端不再硬编码条目。
 * 只返回展示所需元数据（不含入口命令/校验脚本等敏感实现细节）。
 */
async function loadPluginCatalog(
  installationRows: PluginInstallationListRow[],
): Promise<Array<Record<string, unknown>>> {
  const fpRoot = join(pluginsRoot(), 'first-party');
  if (!existsSync(fpRoot)) return [];
  const dirs = (await readdir(fpRoot, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const catalog: Array<Record<string, unknown>> = [];
  for (const dir of dirs) {
    try {
      const { manifest } = await loadFirstPartyManifest(dir);
      const installed = installationRows.filter((r) => String(r.pluginId) === manifest.id);
      const latest = installed[0] ?? null;
      const ui = (manifest as unknown as { uiSchema?: Record<string, unknown> }).uiSchema ?? {};
      const provides = (manifest as unknown as { provides?: Record<string, unknown> }).provides ?? {};
      const permissions = (manifest as unknown as { permissions?: Record<string, unknown> }).permissions ?? {};
      const requires = (manifest as unknown as { requires?: { capabilities?: Array<{ key?: string }> } }).requires ?? {};
      catalog.push({
        pluginId: manifest.id,
        name: manifest.name,
        description: manifest.description ?? '',
        version: manifest.version,
        kind: (manifest as unknown as { kind?: string }).kind ?? 'tool',
        author: (manifest as unknown as { author?: string }).author ?? 'Pilgrim 第一方',
        source: 'builtin',
        uiSchema: ui,
        provides,
        permissions,
        requiredCapabilities: (requires.capabilities ?? []).map((c) => String(c?.key ?? '')).filter(Boolean),
        configSchema: (manifest as unknown as { configSchema?: unknown }).configSchema ?? null,
        installed: installed.length > 0,
        installationId: latest?.id ?? null,
        installedVersion: latest?.version ?? null,
        approved: Boolean(latest?.approved),
      });
    } catch {
      // 单个内置 manifest 损坏不阻断插件列表；由预检/安装错误另行暴露。
    }
  }
  return catalog;
}

async function loadRouteResolutionCandidates(
  tenantId: string,
): Promise<RouteResolutionCandidate[]> {
  const res = await query<{
    id: string;
    capability_key: string;
    route_name: string;
    task_type: string | null;
    primary_model: string | null;
    is_default: boolean;
    enabled: boolean;
    deleted_at: Date | null;
    updated_at: Date;
    connection_id: string | null;
    connection_key: string | null;
    connection_name: string | null;
    connection_adapter: string | null;
    connection_enabled: boolean | null;
    connection_deleted_at: Date | null;
    connection_data_policy: Record<string, unknown> | null;
    connection_config: Record<string, unknown> | null;
  }>(
    `SELECT r.id, r.capability_key, r.route_name, r.task_type, r.primary_model,
            r.is_default, r.enabled, r.deleted_at, r.updated_at,
            c.id AS connection_id, c.connection_key, c.display_name AS connection_name,
            c.adapter AS connection_adapter, c.enabled AS connection_enabled,
            c.deleted_at AS connection_deleted_at,
            c.data_policy AS connection_data_policy, c.config AS connection_config
     FROM capability_routes r
     LEFT JOIN connections c ON c.id = r.primary_connection_id AND c.tenant_id = r.tenant_id
     WHERE r.tenant_id = $1`,
    [tenantId],
  );
  return res.rows.map((r) => {
    const pricing = pricingStateOf(r.capability_key, r.connection_adapter, r.connection_config);
    const policy = (r.connection_data_policy ?? {}) as Record<string, unknown>;
    return {
      id: r.id,
      capabilityKey: r.capability_key,
      routeName: r.route_name,
      taskType: r.task_type,
      primaryModel: r.primary_model,
      isDefault: r.is_default,
      enabled: r.enabled,
      deletedAt: r.deleted_at,
      updatedAt: r.updated_at,
      connectionId: r.connection_id,
      connectionKey: r.connection_key,
      connectionName: r.connection_name,
      connectionAdapter: r.connection_adapter,
      connectionEnabled: r.connection_enabled,
      connectionDeletedAt: r.connection_deleted_at,
      processingLocation: String(policy.processingLocation ?? 'approved_cloud'),
      pricingState: pricing.pricingState,
      priceVersion: pricing.priceVersion,
    };
  });
}

async function insertInitialBindingRows(
  tenantId: string,
  instanceId: string,
  trustLevel: 'first_party' | 'third_party',
  manifest: PluginManifest,
): Promise<void> {
  const declaredCaps = Array.from(
    new Set(manifest.requires.capabilities.map((c) => c.key)),
  );
  if (declaredCaps.length === 0) return;
  const mode: PluginBindingMode = trustLevel === 'first_party' ? 'default' : 'deny';
  await withTransaction(async (client) => {
    for (const capabilityKey of declaredCaps) {
      await client.query(
        `INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id, mode, task_purpose)
         VALUES ($1,$2,$3,$4,NULL,$5,'')
         ON CONFLICT (plugin_instance_id, capability_key, task_purpose) DO NOTHING`,
        [newId(), tenantId, instanceId, capabilityKey, mode],
      );
    }
  });
}

export async function installBuiltinPlugin(tenantId: string, pluginId: string, actor: { userId: string; correlationId?: string | null }) {
  const { manifest } = await loadFirstPartyManifest(pluginId);
  const result = await withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3`,
      [tenantId, manifest.id, manifest.version],
    );
    let row = existing.rows[0];
    if (!row) {
      const id = newId();
      const inserted = await client.query(
        `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
         VALUES ($1,$2,$3,$4,$5,$6,'builtin','first_party',$7::jsonb) RETURNING ${OWNER_COLUMNS}`,
        [
          id,
          tenantId,
          manifest.id,
          manifest.version,
          JSON.stringify(manifest),
          `builtin:${manifest.id}:${manifest.version}`,
          JSON.stringify(manifest.permissions),
        ],
      );
      row = inserted.rows[0];
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'plugin.install',
        targetType: 'plugin_installation',
        targetId: id,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: { pluginId: manifest.id, version: manifest.version, source: 'builtin' },
      });
    }
    return camelRow(row!);
  });
  const inst = await query(
    `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`,
    [tenantId, `builtin-${manifest.id}`],
  );
  let instance = inst.rows[0] ? camelRow(inst.rows[0]) : null;
  if (!instance) {
    const id = newId();
    const created = await query(
      `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name)
       VALUES ($1,$2,$3,$4,$5) RETURNING ${INSTANCE_COLUMNS}`,
      [id, tenantId, result.id, `builtin-${manifest.id}`, manifest.name],
    );
    await insertInitialBindingRows(tenantId, id, 'first_party', manifest);
    instance = camelRow(created.rows[0]!);
  }
  return { installation: result, instance };
}

function defaultConfigFromManifest(manifest: PluginManifest): Record<string, unknown> {
  const schema = manifest.configSchema as Record<string, unknown> | undefined;
  const props = schema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const prop = raw as Record<string, unknown>;
    if (prop.writeOnly === true || prop['x-sensitive'] === true || prop.format === 'password') continue;
    if (prop.default !== undefined) out[key] = prop.default;
  }
  return out;
}

/**
 * 普通用户配置插件时按需幂等创建默认实例：
 * 已有唯一实例时复用；已有多个账号实例时要求明确选择，不默认串用第一个；未批准权限时拒绝创建。
 */
export async function ensureDefaultInstance(
  tenantId: string,
  installationId: string,
  actor: { userId: string; correlationId?: string | null },
) {
  const installation = await getInstallation(tenantId, installationId);
  const manifest = parseManifest(installation.manifest);
  if (!isApproved(installation, manifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '请先批准插件权限');
  }
  const existing = await query(
    `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 AND installation_id=$2 ORDER BY created_at ASC`,
    [tenantId, installationId],
  );
  if (existing.rows.length === 1) return { instance: camelRow(existing.rows[0]!), created: false };
  if (existing.rows.length > 1) {
    throw new AppError('PLUGIN_ALREADY_EXISTS', '该插件已有多个账号实例，请明确选择要配置的实例');
  }
  const baseKey = `default-${manifest.id}`;
  let instanceKey = baseKey;
  const keyOwner = await query(`SELECT id, installation_id FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [tenantId, baseKey]);
  if (keyOwner.rows[0]) instanceKey = `${baseKey}-${String(installation.id).slice(0, 8)}`;
  const clientRequestId = `default_${String(installation.id)}`.slice(0, 80);
  const id = newId();
  const config = defaultConfigFromManifest(manifest);
  try {
    await withTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled, client_request_id)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,'{}'::jsonb,false,$7)
         ON CONFLICT (tenant_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
         RETURNING ${INSTANCE_COLUMNS}`,
        [id, tenantId, installationId, instanceKey, manifest.name, JSON.stringify(config), clientRequestId],
      );
      if (!inserted.rows[0]) return;
      const trustLevel = installation.trust_level === 'first_party' ? 'first_party' : 'third_party';
      const initialMode: PluginBindingMode = trustLevel === 'first_party' ? 'default' : 'deny';
      const declaredCaps = Array.from(new Set(manifest.requires.capabilities.map((c) => c.key)));
      for (const capabilityKey of declaredCaps) {
        await client.query(
          `INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id, mode)
           VALUES ($1,$2,$3,$4,NULL,$5)`,
          [newId(), tenantId, id, capabilityKey, initialMode],
        );
      }
      await writeAudit(client, {
        tenantId, actorType: 'user', actorId: actor.userId, action: 'plugin.instance.ensure_default',
        targetType: 'plugin_instance', targetId: id, outcome: 'success',
        correlationId: actor.correlationId ?? null, metadata: { pluginId: manifest.id, installationId },
      });
    });
  } catch (err) {
    if ((err as { code?: string })?.code !== '23505') throw err;
  }
  const resolved = await query(
    `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances
     WHERE tenant_id=$1 AND (client_request_id=$2 OR (installation_id=$3 AND instance_key=$4))
     ORDER BY created_at ASC LIMIT 1`,
    [tenantId, clientRequestId, installationId, instanceKey],
  );
  if (!resolved.rows[0]) throw new AppError('PLUGIN_INSTALL_INVALID', '默认实例创建失败，请重试');
  return { instance: camelRow(resolved.rows[0]), created: String(resolved.rows[0].id) === id };
}

function manifestFromZipEntries(entries: Array<{ name: string; data: Buffer }>): {
  manifest: PluginManifest;
  checksum: string;
} {
  const root = entries.find((e) => e.name === 'plugin.json');
  const nested = entries.filter((e) => /^[^/]+\/plugin\.json$/.test(e.name));
  const entry = root ?? (nested.length === 1 ? nested[0] : undefined);
  if (!entry) throw new AppError('PLUGIN_INSTALL_INVALID', '插件包缺少 plugin.json');
  let raw: unknown;
  try {
    raw = JSON.parse(entry.data.toString('utf8'));
  } catch {
    throw new AppError('PLUGIN_INSTALL_INVALID', 'plugin.json 不是合法 JSON');
  }
  const manifest=parseManifest(raw);
  if(manifest.kind==='tool' && manifest.entry.type==='process') {
    const path=manifest.entry.args?.[0]??'dist/index.js';
    if(!root||!entries.some(e=>e.name===path)||new Set(entries.map(e=>e.name)).size!==entries.length)
      throw new AppError('PLUGIN_INSTALL_INVALID','工具压缩包需在根目录提供清单及对应入口，且路径不可重复');
  }
  return { manifest, checksum: '' };
}

/** 安装前预览：只读解析 zip，不落盘、不创建任何记录。 */
export async function previewPluginZip(tenantId: string, zipBuffer: Buffer) {
  const entries = readZipEntries(zipBuffer);
  const { manifest } = manifestFromZipEntries(entries);
  const checksum = createHash('sha256').update(zipBuffer).digest('hex');
  const existing = await query(
    `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3 AND deleted_at IS NULL`,
    [tenantId, manifest.id, manifest.version],
  );
  const sandbox = getSandboxStatus();
  const warnings: string[] = [];
  if (!sandbox.thirdPartyRunnable) warnings.push(`未配置容器沙箱，可安装与审批但不能启动：${sandbox.reason ?? '需容器运行环境'}`);
  if (existing.rows[0]) warnings.push('该插件版本已安装，可定位到已有安装，不会创建重复记录');
  return {
    manifest,
    packageName: manifest.name,
    version: manifest.version,
    author: manifest.author ?? null,
    source: 'upload',
    trustLevel: 'third_party',
    checksum,
    sizeBytes: zipBuffer.length,
    entryCount: entries.length,
    validation: { ok: true, issues: [] as string[] },
    requiredCapabilities: manifest.requires.capabilities.map((c) => c.key),
    requestedPermissions: manifest.permissions,
    duplicate: existing.rows[0] ? camelRow(existing.rows[0]) : null,
    sandbox,
    warnings,
  };
}

/** 第三方 zip 安装：20MB 限、安全解压、manifest 校验；安装后待 owner 审批权限。 */
export async function installPluginZip(tenantId: string, zipBuffer: Buffer, actor: { userId: string; correlationId?: string | null }) {
  manifestFromZipEntries(readZipEntries(zipBuffer)); // 解压前检查根清单及工具入口
  const id = newId();
  const dest = join(installationsRoot(), id);
  await mkdir(dest, { recursive: true });
  try {
    await extractZipSafely(zipBuffer, dest);
    // manifest 位于根目录或单层子目录
    let manifestPath = join(dest, 'plugin.json');
    if (!existsSync(manifestPath)) {
      const dirs = (await readdir(dest, { withFileTypes: true })).filter((d) => d.isDirectory());
      if (dirs.length === 1) manifestPath = join(dest, dirs[0]!.name, 'plugin.json');
    }
    if (!existsSync(manifestPath)) throw new AppError('PLUGIN_INSTALL_INVALID', '插件包缺少 plugin.json');
    const manifest = parseManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
    const checksum = createHash('sha256').update(zipBuffer).digest('hex');
    const result = await withTransaction(async (client) => {
      const conflict = await client.query(
        `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3`,
        [tenantId, manifest.id, manifest.version],
      );
      if (conflict.rows[0]) {
        throw AppError.conflict('PLUGIN_ALREADY_EXISTS', '该插件版本已安装', {
          existingInstallation: camelRow(conflict.rows[0]),
        });
      }
      const inserted = await client.query(
        `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
         VALUES ($1,$2,$3,$4,$5,$6,'upload','third_party','{}'::jsonb) RETURNING ${OWNER_COLUMNS}`,
        [id, tenantId, manifest.id, manifest.version, JSON.stringify(manifest), checksum],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'plugin.install',
        targetType: 'plugin_installation',
        targetId: id,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: { pluginId: manifest.id, version: manifest.version, source: 'upload', checksum },
      });
      await appendEvent(client, {
        tenantId,
        userId: actor.userId,
        eventType: 'plugin.installed',
        aggregateType: 'plugin_installation',
        aggregateId: id,
        aggregateVersion: 1,
        idempotencyKey: `plugin-installed:${id}`,
        correlationId: actor.correlationId ?? null,
        payload: { pluginId: manifest.id, version: manifest.version, trustLevel: 'third_party' },
      });
      return camelRow(inserted.rows[0]!);
    });
    return { installation: result, manifest, pendingApproval: manifest.permissions };
  } catch (err) {
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function approveInstallation(
  tenantId: string,
  installationId: string,
  actor: { userId: string; correlationId?: string | null },
  approvedPermissions?: Record<string, unknown>,
) {
  const { rows } = await query(
    `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [installationId, tenantId],
  );
  const row = rows[0];
  if (!row) throw new AppError('PLUGIN_NOT_FOUND', '插件安装不存在');
  const manifest = parseManifest(row.manifest);
  let approved: Record<string, unknown>;
  if (row.trust_level === 'first_party') {
    approved = manifest.permissions as unknown as Record<string, unknown>;
  } else {
    const requested = approvedPermissions ?? (manifest.permissions as unknown as Record<string, unknown>);
    const caps = Array.isArray(requested.capabilities) ? requested.capabilities.map(String) : [];
    const missing = manifest.requires.capabilities.map((c) => c.key).filter((k) => !caps.includes(k));
    if (missing.length > 0) {
      throw AppError.validation(`审批权限必须覆盖所需能力：缺少 ${missing.join(', ')}`);
    }
    const extra = caps.filter((c) => !manifest.permissions.capabilities.includes(c as never));
    if (extra.length > 0) throw AppError.validation(`不能批准插件未声明的能力：${extra.join(', ')}`);
    approved = {
      capabilities: caps,
      network: false,
      storage: 'plugin',
      maxConcurrentCalls: manifest.permissions.maxConcurrentCalls,
      maxExecutionMs: manifest.permissions.maxExecutionMs ?? null,
    };
  }
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE plugin_installations SET approved_permissions=$3::jsonb WHERE id=$1 AND tenant_id=$2`,
      [installationId, tenantId, JSON.stringify(approved)],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.approve',
      targetType: 'plugin_installation',
      targetId: installationId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { pluginId: manifest.id, capabilities: approved.capabilities ?? [] },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      eventType: 'plugin.approved',
      aggregateType: 'plugin_installation',
      aggregateId: installationId,
      aggregateVersion: 1,
      idempotencyKey: `plugin-approved:${installationId}:${Date.now()}`,
      correlationId: actor.correlationId ?? null,
      payload: { pluginId: manifest.id },
    });
  });
  return { ok: true, approvedPermissions: approved };
}

function isApproved(installation: Record<string, unknown>, manifest: PluginManifest): boolean {
  const trust = installation.trust_level ?? installation.trustLevel;
  if (trust === 'first_party') return true;
  const ap = (installation.approved_permissions ?? installation.approvedPermissions) as Record<string, unknown> | null;
  if (!ap || typeof ap !== 'object' || !Array.isArray(ap.capabilities)) return false;
  const caps = Array.isArray(ap.capabilities) ? ap.capabilities.map(String) : [];
  return manifest.requires.capabilities.every((c) => caps.includes(c.key));
}

async function getInstallation(tenantId: string, id: string) {
  const { rows } = await query(
    `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [id, tenantId],
  );
  if (!rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '插件安装不存在');
  return rows[0] as Record<string, unknown>;
}

async function getInstance(tenantId: string, id: string) {
  const { rows } = await query(
    `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在');
  return rows[0] as Record<string, unknown>;
}

async function resolvePluginDir(installation: Record<string, unknown>): Promise<string> {
  if (installation.source === 'builtin') {
    return join(pluginsRoot(), 'first-party', String(installation.plugin_id));
  }
  return join(installationsRoot(), String(installation.id));
}

async function resolvePluginActor(tenantId: string): Promise<{ userId: string | null; agentId: string | null }> {
  const [u, a] = await Promise.all([
    query(`SELECT id FROM users WHERE tenant_id=$1 ORDER BY (role='owner') DESC, created_at ASC LIMIT 1`, [tenantId]),
    query(`SELECT id FROM agents WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`, [tenantId]),
  ]);
  return {
    userId: u.rows[0]?.id ? String(u.rows[0].id) : null,
    agentId: a.rows[0]?.id ? String(a.rows[0].id) : null,
  };
}

function buildProcessEnvOverrides(trustLevel: 'first_party' | 'third_party'): Record<string, string> {
  // 白名单：绝不继承 DATABASE_URL / APP_MASTER_KEY / 模型密钥。
  const env: Record<string, string> = {};
  if (trustLevel === 'first_party') env.PATH = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  return env;
}

/** 启动实例进程（启用时调用）。 */
export async function startInstance(tenantId: string, instanceId: string, opts: { allowDisabled?: boolean } = {}): Promise<void> {
  if (runtimes.has(instanceId) && runtimes.get(instanceId)!.proc.running) return;
  const existingStart = startingInstances.get(instanceId);
  if (existingStart) return existingStart;
  const pending = (async () => {
  const epoch = (instanceEpoch.get(instanceId) ?? 0) + 1;
  instanceEpoch.set(instanceId, epoch);
  const instance = await getInstance(tenantId, instanceId);
  if (instance.enabled !== true && opts.allowDisabled !== true) throw new AppError('PLUGIN_NOT_FOUND', '插件实例已停用，不能启动');
  if (instanceEpoch.get(instanceId) !== epoch) return;
  const installation = await getInstallation(tenantId, String(instance.installation_id));
  const manifest = parseManifest(installation.manifest);
  const trustLevel = String(installation.trust_level) as 'first_party' | 'third_party';
  if (!isApproved(installation, manifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '插件权限尚未获所有者批准，不能启用');
  }
  const sandbox = assertPluginRunnable(manifest, trustLevel);
  if(trustLevel==='third_party') await verifySandbox(sandbox.runtime!);
  const pluginDir = await resolvePluginDir(installation);
  const dataDir = instanceDataDir(tenantId, instanceId);
  const config = (instance.config ?? {}) as Record<string, unknown>;
  if (scanSensitiveRuntimeConfig(config)) {
    throw AppError.validation('插件配置不允许包含密钥/令牌等敏感字段');
  }
  const token = newId();
  const entryArgs = manifest.entry.type === 'process' ? (manifest.entry.args ?? ['dist/index.js']) : [];
  let command: string;
  let args: string[];
  let env: Record<string, string>;
  let cwd = pluginDir;
  if (trustLevel === 'third_party') {
    const sb = buildSandboxCommand({
      runtime: sandbox.runtime!,
      pluginDir,
      dataDir,
      token,
      entryArgs,
    });
    command = sb.command;
    args = sb.args;
    env = sb.env;
    cwd = process.cwd();
  } else {
    if (manifest.entry.type !== 'process') throw new AppError('PLUGIN_INSTALL_INVALID', '第一方插件仅支持 process 入口');
    command = manifest.entry.command === 'node' ? process.execPath : manifest.entry.command;
    args = entryArgs;
    env = buildProcessEnvOverrides(trustLevel);
  }
  const proc = new PluginProcess({
    command,
    args,
    cwd,
    dataDir,
    token,
    env,
    maxConcurrentCalls: manifest.permissions.maxConcurrentCalls,
    onHostRequest: async ({ method, params, context }) => {
      const entry = runtimes.get(instanceId);
      if (!entry) throw new AppError('PLUGIN_NOT_FOUND', '插件实例未运行');
      return handleHostRequest(entry, method, params, context);
    },
  });
  // 受信任渠道插件：由宿主从连接中心解析平台凭据并注入 init（绝不下发 DATABASE_URL/APP_MASTER_KEY，且审计不记录密文）。
  let platformInjected: Record<string, unknown> | undefined;
  if (manifest.kind === 'input_channel' && trustLevel === 'first_party') {
    const binding = (instance.platform_binding ?? {}) as Record<string, unknown>;
    const connectionId = typeof binding.connectionId === 'string' ? binding.connectionId : null;
    if (connectionId) {
      const conn = await getConnectionRow(tenantId, connectionId);
      if (!conn || conn.deleted_at) throw new AppError('CONNECTION_NOT_FOUND', '渠道平台凭据连接不存在');
      if (conn.kind !== 'channel' || conn.adapter !== 'platform_credential') {
        throw new AppError('PLUGIN_INSTALL_INVALID', 'platformBinding 必须指向 kind=channel、adapter=platform_credential 的连接');
      }
      if (!conn.enabled) throw new AppError('CONNECTION_DISABLED', '渠道平台凭据连接已停用');
      const secret = decryptConnectionSecret(tenantId, conn);
      const cfg = (conn.config ?? {}) as Record<string, unknown>;
      platformInjected = {
        baseUrl: conn.base_url,
        wsUrl: typeof cfg.wsUrl === 'string' ? cfg.wsUrl : null,
        accessToken: secret,
        authType: conn.auth_type,
      };
    }
  }
  const initParams: Record<string, unknown> = {
    instanceId,
    pluginId: manifest.id,
    kind: manifest.kind,
    config,
    apiVersion: '1',
  };
  if (platformInjected) initParams.platform = platformInjected;
  try {
    await proc.start(initParams, 10_000);
    // R10：异步启动期间实例被 stop/restart/禁用时，不再把旧进程写回运行表或健康状态。
    if (instanceEpoch.get(instanceId) !== epoch) {
      await proc.stop().catch(() => undefined);
      return;
    }
    runtimes.set(instanceId, {
      instanceId,
      proc,
      manifest,
      trustLevel,
      pluginDir,
      installationId: String(installation.id),
      tenantId,
      restarts: 0,
      config: JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>,
    });
    failureCounts.delete(instanceId);
    const enabledCheck = await query<{ enabled: boolean }>(
      `SELECT enabled FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
      [instanceId, tenantId],
    );
    if (
      instanceEpoch.get(instanceId) !== epoch ||
      (enabledCheck.rows[0]?.enabled !== true && opts.allowDisabled !== true)
    ) {
      runtimes.delete(instanceId);
      await proc.stop().catch(() => undefined);
      return;
    }
    await query(
      `UPDATE plugin_instances SET health=$3::jsonb,
         recovery_state = CASE WHEN enabled=true AND desired_enabled=true THEN 'running' ELSE recovery_state END,
         recovery_attempts = CASE WHEN enabled=true AND desired_enabled=true THEN 0 ELSE recovery_attempts END,
         recovery_next_retry_at = CASE WHEN enabled=true AND desired_enabled=true THEN NULL ELSE recovery_next_retry_at END,
         recovery_last_error = CASE WHEN enabled=true AND desired_enabled=true THEN NULL ELSE recovery_last_error END,
         recovery_updated_at = CASE WHEN enabled=true AND desired_enabled=true THEN now() ELSE recovery_updated_at END,
         updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [instanceId, tenantId, JSON.stringify({ status: 'ok', checkedAt: new Date().toISOString(), error: null })],
    );
    if (platformInjected) {
      await writeAudit(getPool(), {
        tenantId,
        actorType: 'system',
        actorId: 'plugin.manager',
        action: 'channel.credential.injected',
        targetType: 'plugin_instance',
        targetId: instanceId,
        outcome: 'success',
        metadata: { pluginId: manifest.id, connectionId: String(((instance.platform_binding ?? {}) as Record<string, unknown>).connectionId ?? '') },
      }).catch(() => undefined);
    }
  } catch (err) {
    await proc.stop().catch(() => undefined);
    if (instanceEpoch.get(instanceId) !== epoch) return;
    const message = err instanceof Error ? err.message.slice(0, 300) : '启动失败';
    await query(
      `UPDATE plugin_instances SET health=$3::jsonb,
         recovery_state = CASE WHEN enabled=true AND desired_enabled=true THEN 'failed' ELSE recovery_state END,
         recovery_last_error = CASE WHEN enabled=true AND desired_enabled=true THEN $4::text ELSE recovery_last_error END,
         recovery_updated_at = CASE WHEN enabled=true AND desired_enabled=true THEN now() ELSE recovery_updated_at END,
         updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [instanceId, tenantId, JSON.stringify({ status: 'error', checkedAt: new Date().toISOString(), error: message }), message],
    ).catch(() => undefined);
    const isTransient =
      err instanceof AppError
        ? err.retryable === true
        : true;
    const code = err instanceof AppError ? err.code : 'PROVIDER_UNAVAILABLE';
    throw new AppError(code, `插件实例启动失败：${message}`, { retryable: isTransient });
  }
  })();
  startingInstances.set(instanceId, pending);
  try {
    await pending;
  } finally {
    if (startingInstances.get(instanceId) === pending) startingInstances.delete(instanceId);
  }
}

export async function stopInstance(instanceId: string): Promise<void> {
  instanceEpoch.set(instanceId, (instanceEpoch.get(instanceId) ?? 0) + 1);
  failureCounts.delete(instanceId);
  const entry = runtimes.get(instanceId);
  if (!entry) return;
  runtimes.delete(instanceId);
  await entry.proc.stop().catch(() => undefined);
}

export async function stopAllPlugins(): Promise<void> {
  for (const id of [...runtimes.keys()]) await stopInstance(id);
}

/** 宿主→受信任渠道插件的投递 RPC（deliver）；第三方插件永远不可走此通道。 */
export async function deliverViaPluginInstance(
  tenantId: string,
  instanceId: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const inst = await getInstance(tenantId, instanceId);
  if (inst.enabled !== true) throw new AppError('CHANNEL_NOT_FOUND', '渠道插件实例已停用');
  const installation = await getInstallation(tenantId, String(inst.installation_id));
  const manifest = parseManifest(installation.manifest);
  if (installation.trust_level !== 'first_party' || manifest.kind !== 'input_channel') {
    throw new AppError('POLICY_DENIED', '只有受信任的第一方渠道插件可以投递外部消息');
  }
  if (!runtimes.get(instanceId)?.proc.running) await startInstance(tenantId, instanceId);
  const entry = runtimes.get(instanceId);
  if (!entry) throw new AppError('PLUGIN_UNHEALTHY', '渠道插件实例未运行');
  const raw = await entry.proc.request('deliver', params, 15_000);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function actorFromHostContext(ctx: Record<string, unknown>): { userId: string; agentId: string } | null {
  const userId = typeof ctx.userId === 'string' ? ctx.userId : '';
  const agentId = typeof ctx.agentId === 'string' ? ctx.agentId : '';
  if (!userId || !agentId) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(agentId)) return null;
  return { userId, agentId };
}

async function recordPluginCall(
  tenantId: string,
  instanceId: string,
  capabilityKey: string | null,
  source: 'host' | 'plugin' | 'trial' | 'background',
  status: 'succeeded' | 'failed' | 'denied',
  errorCode: string | null,
  durationMs: number | null,
): Promise<void> {
  await query(
    `INSERT INTO plugin_call_logs(id, tenant_id, plugin_instance_id, capability_key, source, status, error_code, duration_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [newId(), tenantId, instanceId, capabilityKey, source, status, errorCode, durationMs],
  ).catch(() => undefined);
}

interface PluginQuotaReservation {
  reservationId: string | null;
  tenantId: string;
}

/** R05：同一实例的次数/后台频率/金额额度在事务内原子预留，20 并发也只能有一个取得执行权。 */
export async function reservePluginQuota(
  tenantId: string,
  instanceId: string,
  source: 'plugin' | 'background',
): Promise<PluginQuotaReservation> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `m152-plugin-quota:${tenantId}:${instanceId}`,
    ]);
    const q = await client.query<{
      max_calls_per_day: number | null;
      max_background_per_hour: number | null;
      max_cost_usd_per_day: string | null;
    }>(
      `SELECT max_calls_per_day, max_background_per_hour, max_cost_usd_per_day
       FROM plugin_instance_quotas WHERE tenant_id=$1 AND instance_id=$2`,
      [tenantId, instanceId],
    );
    const row = q.rows[0];
    if (!row) return { reservationId: null, tenantId };
    const [callRes, activeRes, costRes] = await Promise.all([
      client.query<{ calls_today: number; background_last_hour: number }>(
        `SELECT count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS calls_today,
                count(*) FILTER (WHERE source='background' AND created_at >= now() - interval '1 hour')::int AS background_last_hour
         FROM plugin_call_logs WHERE tenant_id=$1 AND plugin_instance_id=$2`,
        [tenantId, instanceId],
      ),
      client.query<{ calls_today: number; background_last_hour: number; reserved_usd: number }>(
        `SELECT count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS calls_today,
                count(*) FILTER (WHERE source='background' AND created_at >= now() - interval '1 hour')::int AS background_last_hour,
                COALESCE(SUM(CASE WHEN created_at >= date_trunc('day', now()) THEN reserved_usd ELSE 0 END),0)::float8 AS reserved_usd
         FROM plugin_instance_quota_reservations
         WHERE tenant_id=$1 AND plugin_instance_id=$2 AND status IN ('reserved','pending_reconcile')`,
        [tenantId, instanceId],
      ),
      client.query<{ cost_today: string; unknown_calls: number }>(
        `SELECT COALESCE(SUM(CASE WHEN cost_known THEN cost ELSE 0 END), 0) AS cost_today,
                count(*) FILTER (WHERE NOT cost_known)::int AS unknown_calls
         FROM usage_records
         WHERE tenant_id=$1 AND plugin_instance_id=$2 AND created_at >= date_trunc('day', now())`,
        [tenantId, instanceId],
      ),
    ]);
    const usage = callRes.rows[0];
    const active = activeRes.rows[0];
    const cost = costRes.rows[0];
    const callsToday = Number(usage?.calls_today ?? 0) + Number(active?.calls_today ?? 0);
    const backgroundLastHour =
      Number(usage?.background_last_hour ?? 0) + Number(active?.background_last_hour ?? 0);
    if (row.max_calls_per_day !== null && callsToday >= row.max_calls_per_day) {
      throw new AppError('RESOURCE_BUDGET_EXCEEDED', '插件实例今日调用额度已用尽', {
        details: { reason: 'plugin_quota_exceeded', quota: 'maxCallsPerDay', limit: row.max_calls_per_day, used: callsToday },
      });
    }
    if (source === 'background' && row.max_background_per_hour !== null && backgroundLastHour >= row.max_background_per_hour) {
      throw new AppError('RESOURCE_BUDGET_EXCEEDED', '插件实例后台调用频率已达上限', {
        details: { reason: 'plugin_quota_exceeded', quota: 'maxBackgroundPerHour', limit: row.max_background_per_hour },
      });
    }
    let reservedUsd = 0;
    if (row.max_cost_usd_per_day !== null) {
      const limit = Number(row.max_cost_usd_per_day);
      if (Number(cost?.unknown_calls ?? 0) > 0) {
        throw new AppError('RESOURCE_BUDGET_EXCEEDED', '插件实例存在费用未知的调用，硬费用上限下暂停新的付费请求', {
          details: { reason: 'plugin_cost_unknown', quota: 'maxCostUsdPerDay', limit },
        });
      }
      reservedUsd = Math.max(0, Number(getConfig().PAID_UNKNOWN_COST_RESERVE_USD) || 0);
      const committed = Number(cost?.cost_today ?? 0) + Number(active?.reserved_usd ?? 0);
      if (committed + reservedUsd > limit + 1e-9) {
        throw new AppError('RESOURCE_BUDGET_EXCEEDED', '插件实例今日费用额度已用尽', {
          details: { reason: 'plugin_quota_exceeded', quota: 'maxCostUsdPerDay', limit, used: committed, requested: reservedUsd },
        });
      }
    }
    const reservationId = newId();
    await client.query(
      `INSERT INTO plugin_instance_quota_reservations(
         id, tenant_id, plugin_instance_id, source, reserved_calls, reserved_usd, status, expires_at
       ) VALUES ($1,$2,$3,$4,1,$5,'reserved',now()+interval '15 minutes')`,
      [reservationId, tenantId, instanceId, source, reservedUsd],
    );
    return { reservationId, tenantId };
  });
}

async function finalizePluginQuota(
  reservation: PluginQuotaReservation,
  outcome: 'settled' | 'released' | 'pending_reconcile',
  log?: {
    tenantId: string;
    instanceId: string;
    capabilityKey: string | null;
    source: 'host' | 'plugin' | 'trial' | 'background';
    status: 'succeeded' | 'failed' | 'denied';
    errorCode: string | null;
    durationMs: number | null;
  },
): Promise<void> {
  if (!reservation.reservationId && !log) return;
  await withTransaction(async (client) => {
    if (log) {
      await client.query(
        `INSERT INTO plugin_call_logs(id, tenant_id, plugin_instance_id, capability_key, source, status, error_code, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [newId(), log.tenantId, log.instanceId, log.capabilityKey, log.source, log.status, log.errorCode, log.durationMs],
      );
    }
    if (reservation.reservationId) {
      await client.query(
        `UPDATE plugin_instance_quota_reservations SET status=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
        [reservation.reservationId, reservation.tenantId, outcome],
      );
    }
  }).catch(() => undefined);
}

export async function getInstanceUsage(tenantId: string, instanceId: string) {
  const [q, c, cost] = await Promise.all([
    query(
      `SELECT max_calls_per_day, max_background_per_hour, max_cost_usd_per_day, updated_at
       FROM plugin_instance_quotas WHERE tenant_id=$1 AND instance_id=$2`,
      [tenantId, instanceId],
    ),
    query<{ calls_today: number; background_last_hour: number; failed_calls: number; last_failure_at: unknown; last_error_code: string | null }>(
      `SELECT count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS calls_today,
              count(*) FILTER (WHERE source='background' AND created_at >= now() - interval '1 hour')::int AS background_last_hour,
              count(*) FILTER (WHERE status='failed')::int AS failed_calls,
              max(created_at) FILTER (WHERE status='failed') AS last_failure_at,
              (array_agg(error_code ORDER BY created_at DESC) FILTER (WHERE status='failed' AND error_code IS NOT NULL))[1] AS last_error_code
       FROM plugin_call_logs WHERE tenant_id=$1 AND plugin_instance_id=$2`,
      [tenantId, instanceId],
    ),
    query<{ cost_today_usd: number; unknown_cost_calls_today: number }>(
      `SELECT COALESCE(SUM(CASE WHEN cost_known THEN cost ELSE 0 END), 0)::float8 AS cost_today_usd,
              count(*) FILTER (WHERE NOT cost_known)::int AS unknown_cost_calls_today
       FROM usage_records
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND created_at >= date_trunc('day', now())`,
      [tenantId, instanceId],
    ),
  ]);
  const qr = q.rows[0] as Record<string, unknown> | undefined;
  const call = c.rows[0];
  const costRow = cost.rows[0];
  return {
    quota: {
      maxCallsPerDay: qr?.max_calls_per_day ?? null,
      maxBackgroundPerHour: qr?.max_background_per_hour ?? null,
      maxCostUsdPerDay:
        qr?.max_cost_usd_per_day === null || qr?.max_cost_usd_per_day === undefined
          ? null
          : Number(qr.max_cost_usd_per_day),
      updatedAt: qr?.updated_at ?? null,
    },
    usage: {
      callsToday: Number(call?.calls_today ?? 0),
      backgroundLastHour: Number(call?.background_last_hour ?? 0),
      failedCalls: Number(call?.failed_calls ?? 0),
      lastFailureAt: call?.last_failure_at ?? null,
      lastErrorCode: call?.last_error_code ?? null,
      costTodayUsd: Number(costRow?.cost_today_usd ?? 0),
      unknownCostCallsToday: Number(costRow?.unknown_cost_calls_today ?? 0),
    },
  };
}

/** 首次启用前预检：缺容器/未审批/入口缺失给出可执行处理建议；不验证业务能力效果。 */
export async function preflightInstanceEnable(tenantId: string, instanceId: string) {
  const instance = await getInstance(tenantId, instanceId);
  const installation = await getInstallation(tenantId, String(instance.installation_id));
  const manifest = parseManifest(installation.manifest);
  const trustLevel: 'first_party' | 'third_party' =
    installation.trust_level === 'first_party' ? 'first_party' : 'third_party';
  const sandbox = getSandboxStatus();
  const reasons: Array<{ code: string; message: string; suggestion: string }> = [];
  const warnings: Array<{ code: string; message: string }> = [];
  const approved = isApproved(installation, manifest);
  if (!approved) {
    reasons.push({
      code: 'permissions_not_approved',
      message: '第三方插件权限尚未获所有者批准',
      suggestion: '在安装卡片中审阅并批准 manifest 声明的必要权限；批准后仍需显式启用。',
    });
  }
  if (trustLevel==='third_party' && sandbox.thirdPartyRunnable) {
    try { await verifySandbox(sandbox.runtime!); }
    catch { reasons.push({code:'sandbox_unavailable', message:'无法使用插件隔离环境', suggestion:'检查容器运行时、服务权限和本地插件镜像。'}); }
  }
  if (trustLevel === 'third_party' && !sandbox.thirdPartyRunnable) {
    reasons.push({
      code: 'sandbox_unconfigured',
      message: sandbox.reason ?? '未配置第三方容器沙箱运行环境',
      suggestion: '安装容器运行环境并配置 PLUGIN_SANDBOX=container 与 PLUGIN_CONTAINER_RUNTIME 后重启 API；当前可安装、预览和审批，但禁止启动第三方实例。',
    });
  }
  if (trustLevel === 'first_party') {
    const dir = join(pluginsRoot(), 'first-party', String(installation.plugin_id));
    const args = manifest.entry.type === 'process' ? (manifest.entry.args ?? ['dist/index.js']) : [];
    const entryPath = join(dir, args[0] ?? 'dist/index.js');
    if (!existsSync(entryPath)) {
      reasons.push({
        code: 'plugin_entry_missing',
        message: `第一方插件入口不存在：${args[0] ?? 'dist/index.js'}`,
        suggestion: '先构建第一方插件（npm run build）后再启用。',
      });
    }
  }
  const sensitive = scanSensitiveRuntimeConfig((instance.config ?? {}) as Record<string, unknown>);
  if (sensitive) {
    reasons.push({
      code: 'sensitive_config',
      message: `配置包含敏感字段：${sensitive}`,
      suggestion: '移除密钥/令牌字段，凭据应通过连接中心管理。',
    });
  }
  const [bindingRows, routeCandidates] = await Promise.all([
    query<{ capability_key: string; mode: string | null; route_id: string | null }>(
      `SELECT capability_key, mode, route_id FROM plugin_route_bindings
       WHERE tenant_id=$1 AND plugin_instance_id=$2`,
      [tenantId, instanceId],
    ),
    loadRouteResolutionCandidates(tenantId),
  ]);
  const storedByCap = new Map(bindingRows.rows.map((b) => [b.capability_key, b]));
  const bindingChecks = manifest.requires.capabilities.map((c) => {
    const stored = storedByCap.get(c.key);
    const eff = effectiveStoredBinding(
      stored ? { mode: stored.mode as PluginBindingMode | null, routeId: stored.route_id } : null,
      trustLevel,
    );
    const resolved = resolvePluginBindingRoute(routeCandidates, c.key, eff.mode, eff.routeId);
    if (eff.mode === 'deny') {
      warnings.push({ code: 'capability_denied', message: `能力 ${c.key} 当前为禁止使用，调用会被直接拒绝（零模型请求、零费用）。` });
    } else if (eff.mode === 'pending_confirmation') {
      warnings.push({ code: 'capability_pending_confirmation', message: `能力 ${c.key} 为旧空绑定待确认，确认前调用会被拒绝。` });
    } else if (!resolved.available) {
      warnings.push({ code: 'binding_unavailable', message: `能力 ${c.key} 当前不可调用：${resolved.reason ?? '路由不可用'}` });
    }
    return {
      capabilityKey: c.key,
      mode: eff.mode,
      routeId: eff.routeId,
      available: resolved.available,
      reason: resolved.reason,
    };
  });
  const usage = await getInstanceUsage(tenantId, instanceId);
  return {
    instanceId,
    canEnable: reasons.length === 0,
    approved,
    missingCapabilities: approved
      ? []
      : manifest.requires.capabilities
          .map((c) => c.key)
          .filter((k) => {
            const ap = (installation.approved_permissions ?? {}) as Record<string, unknown>;
            const caps = Array.isArray(ap.capabilities) ? ap.capabilities.map(String) : [];
            return !caps.includes(k);
          }),
    sandbox,
    reasons,
    warnings,
    bindings: bindingChecks,
    quota: usage.quota,
    usage: usage.usage,
    note: reasons.length > 0 ? '预检未通过：启用会被阻止；请按处理建议修复。' : '预检通过；预检与样例健康检查不等同于已声明业务能力效果验证。',
  };
}

/**
 * 插件能力调用唯一执行入口：先按三态绑定决定放行/拒绝/默认解析，再委托能力网关。
 * deny / pending_confirmation 在网关之前直接失败，保证零模型请求、零费用。
 */
export async function executePluginCapabilityCall(
  tenantId: string,
  instanceId: string,
  trustLevel: 'first_party' | 'third_party',
  actor: { userId: string; agentId: string },
  capabilityKey: string,
  input: unknown,
  correlationId: string | null = null,
  source: 'plugin' | 'background' = 'plugin',
  taskPurpose = '',
) {
  if(capabilityKey==='op.qzone.bridge') throw AppError.forbidden('空间桥接仅限关联到主人请求的专用通道');
  const purpose = taskPurpose.trim();
  const row = await query<{ mode: string | null; route_id: string | null; task_purpose: string }>(
    `SELECT mode, route_id, task_purpose FROM plugin_route_bindings
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key=$3
       AND task_purpose IN ('', $4)
     ORDER BY (task_purpose=$4) DESC LIMIT 1`,
    [tenantId, instanceId, capabilityKey, purpose],
  );
  const effective = effectiveStoredBinding(
    row.rows[0] ? { mode: row.rows[0].mode, routeId: row.rows[0].route_id } : null,
    trustLevel,
  );
  if (effective.mode === 'deny') {
    throw new AppError('PLUGIN_NOT_ALLOWED', `插件能力 ${capabilityKey} 已被所有者设为禁止使用`, {
      details: { reason: 'denied_by_owner', capabilityKey, mode: 'deny' },
    });
  }
  if (effective.mode === 'pending_confirmation') {
    throw new AppError('PLUGIN_NOT_ALLOWED', `插件能力 ${capabilityKey} 的旧空绑定待所有者确认`, {
      details: { reason: 'pending_confirmation', capabilityKey, mode: 'pending_confirmation' },
    });
  }
  let routeId: string | null = null;
  if (effective.mode === 'fixed') {
    if (!effective.routeId) {
      throw new AppError('ROUTE_NOT_CONFIGURED', `插件能力 ${capabilityKey} 指定路由绑定缺少 routeId`);
    }
    routeId = effective.routeId;
  }
  // default 模式 routeId 必须为空，交给网关只按 is_default=true 解析；fixed 只走指定路由，不回退默认。
  const reservation = await reservePluginQuota(tenantId, instanceId, source);
  const startedAt = Date.now();
  try {
    const res = await callCapability(
      tenantId,
      {
        userId: actor.userId,
        agentId: actor.agentId,
        source: 'plugin',
        pluginInstanceId: instanceId,
        routeId,
        correlationId,
      },
      capabilityKey,
      input,
      { recordUsage: true },
    );
    await finalizePluginQuota(reservation, 'settled', {
      tenantId,
      instanceId,
      capabilityKey,
      source,
      status: 'succeeded',
      errorCode: null,
      durationMs: Date.now() - startedAt,
    });
    return { output: res.output, meta: res.meta };
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'PROVIDER_UNAVAILABLE';
    const unknownOutcome =
      code === 'UNKNOWN_EXTERNAL_OUTCOME' ||
      code === 'PROVIDER_TIMEOUT' ||
      /timeout|超时|unknown/i.test(err instanceof Error ? err.message : '');
    await finalizePluginQuota(reservation, unknownOutcome ? 'pending_reconcile' : 'released', {
      tenantId,
      instanceId,
      capabilityKey,
      source,
      status: 'failed',
      errorCode: code,
      durationMs: Date.now() - startedAt,
    });
    throw err;
  }
}

/** 插件→宿主 RPC 的唯一入口：严格校验实时实例状态 + 统一权限门/全局禁止 + 能力声明 + 路由绑定 + 媒体归属（F045/F046）。 */
async function handleHostRequest(
  entry: RuntimeEntry,
  method: string,
  params: Record<string, unknown>,
  hostContext: Record<string, unknown> = {},
): Promise<unknown> {
  const { tenantId, manifest, trustLevel } = entry;
  // F045：实时校验实例启用状态与安装未删除（停用/删除后立即生效，不依赖内存缓存）。
  if (method === 'capabilities.call' || method === 'capabilities.stream' || method === 'media.get' || method === 'media.put') {
    const liveInst = await query<{ enabled: boolean; deleted_at: string | null }>(
      `SELECT i.enabled, p.deleted_at FROM plugin_instances i
       JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
       WHERE i.tenant_id=$1 AND i.id=$2 LIMIT 1`,
      [tenantId, entry.instanceId],
    );
    if (!liveInst.rows[0] || liveInst.rows[0].deleted_at || !liveInst.rows[0].enabled) {
      throw new AppError('PLUGIN_NOT_ALLOWED', '插件实例已停用或安装已删除');
    }
    // 全局通配禁止（subject_type='global' action='*' mode='deny'）即时阻断宿主能力与媒体访问。
    const globalWildcardDeny = await query<{ id: string }>(
      `SELECT id FROM plugin_social_policies
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type='global'
         AND subject_ref IN ('', '*') AND action='*' AND mode='deny' LIMIT 1`,
      [tenantId, entry.instanceId],
    );
    if (globalWildcardDeny.rows[0]) {
      throw new AppError('POLICY_DENIED', '该插件实例已被全局策略禁止访问宿主能力');
    }
  }
  if (method === 'capabilities.call' || method === 'capabilities.stream') {
    const capabilityKey = String(params.capabilityKey ?? '');
    const declared = manifest.permissions.capabilities.includes(capabilityKey as never);
    const required = manifest.requires.capabilities.some((c) => c.key === capabilityKey);
    if (!declared && !required) {
      throw new AppError('POLICY_DENIED', `插件未声明能力 ${capabilityKey}`);
    }
    if (method === 'capabilities.stream') {
      throw new AppError('POLICY_DENIED', '插件能力调用暂不支持流式通道');
    }
    if (capabilityKey==='op.qzone.bridge' && manifest.id==='pilgrim-qzone' &&
        hostContext.healthProbe===true && (params.input as Record<string,unknown>)?.operation==='qzone.health') {
      const b=await query(`SELECT 1 FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2
        AND capability_key=$3 AND task_purpose='' AND mode='default'`,[tenantId,entry.instanceId,capabilityKey]);
      return {output:b.rowCount?{status:'succeeded',outputSummary:{adapter:'simulation',simulated:true}}:
        {status:'failed',errorCode:'BRIDGE_NOT_CONFIGURED',outputSummary:{}}};
    }
    const actor = actorFromHostContext(hostContext);
    if (!actor) throw new AppError('POLICY_DENIED', '插件能力调用缺少可信用户/伙伴上下文');
    // F045：能力级全局/策略禁止检查（含精确能力 deny 与后台自主策略检查）。
    const capDeny = await query<{ id: string }>(
      `SELECT id FROM plugin_social_policies
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type='global'
         AND subject_ref IN ('', '*') AND action=$3 AND mode='deny' LIMIT 1`,
      [tenantId, entry.instanceId, capabilityKey],
    );
    if (capDeny.rows[0]) {
      throw new AppError('POLICY_DENIED', `能力 ${capabilityKey} 已被全局策略禁止`);
    }
    const rawHostMode = String(hostContext.permissionMode ?? (hostContext.taskType === 'background' ? 'autonomous' : 'interactive'));
    if (rawHostMode !== 'interactive') {
      const { getAutonomyPolicy, isQuietHoursNow } = await import('../settings/cognitive-policy-service.js');
      const policy = await getAutonomyPolicy(tenantId).catch(() => null);
      if (!policy) throw new AppError('POLICY_DENIED', '自主策略读取失败，已暂停后台插件能力调用');
      if (policy.sleepMode) throw new AppError('POLICY_DENIED', '休眠模式暂停后台插件能力调用');
      if (isQuietHoursNow(policy, new Date())) throw new AppError('POLICY_DENIED', '安静时段暂停后台插件能力调用');
    }
    await query(
      `SELECT 1 FROM users u JOIN agents a ON a.tenant_id=u.tenant_id AND a.deleted_at IS NULL
       WHERE u.tenant_id=$1 AND u.id=$2 AND u.disabled_at IS NULL AND a.id=$3`,
      [tenantId, actor.userId, actor.agentId],
    ).then((r) => {
      if (!r.rows[0]) throw new AppError('POLICY_DENIED', '插件能力调用上下文不属于当前租户');
    });
    if (capabilityKey==='op.qzone.bridge') {
      const { handleQzone }=await import('./private-tools.js');
      return {output:await handleQzone(entry.tenantId,entry.instanceId,entry.installationId,hostContext,params.input),meta:{source:'controlled'}};
    }
    const res = await executePluginCapabilityCall(
      tenantId,
      entry.instanceId,
      trustLevel,
      actor,
      capabilityKey,
      params.input,
      null,
      hostContext.taskType === 'background' ? 'background' : 'plugin',
      typeof hostContext.taskPurpose === 'string' ? hostContext.taskPurpose : '',
    );
    return { output: res.output, meta: res.meta };
  }
  if (method === 'media.get') {
    const mediaId = String(params.mediaId ?? '');
    if (!mediaId) throw AppError.validation('缺少 mediaId');
    const actor = actorFromHostContext(hostContext);
    if (!actor) throw new AppError('POLICY_DENIED', '插件读取媒体缺少可信用户上下文');
    if (trustLevel === 'third_party') {
      // F046：第三方插件仅允许读取"本次调用"(host_call_id→context.mediaIds)登记传入且归属当前 actor.userId 的媒体，实例内并发调用彼此隔离。
      const callMediaIds = Array.isArray(hostContext.mediaIds) ? hostContext.mediaIds.map((v) => String(v)) : [];
      if (!callMediaIds.includes(mediaId)) throw new AppError('POLICY_DENIED', '第三方插件只能读取本次调用传入的媒体');
    }
    const owned = await query(
      `SELECT id FROM media_objects WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND deleted_at IS NULL`,
      [mediaId, tenantId, actor.userId],
    );
    if (!owned.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或无权访问');
    const { buffer, mimeType } = await readTenantMedia(tenantId, mediaId);
    return { mimeType, dataBase64: buffer.toString('base64'), sha256: createHash('sha256').update(buffer).digest('hex') };
  }
  if (method === 'media.put') {
    const actor = actorFromHostContext(hostContext);
    if (!actor) throw new AppError('POLICY_DENIED', '缺少可信的媒体归属上下文');
    const dataBase64 = String(params.dataBase64 ?? '');
    if (!dataBase64 || dataBase64.length > 40 * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', '生成媒体数据非法');
    const buffer = Buffer.from(dataBase64, 'base64');
    const stored = await storeMedia({
      tenantId,
      agentId: actor.agentId,
      userId: actor.userId,
      buffer,
      filename: 'generated',
      retentionClass: 'session',
      sourceChannel: 'plugin',
      trustedKind: params.kind === 'audio' ? 'audio' : undefined,
      durationMs: typeof params.durationMs === 'number' ? params.durationMs : null,
      metadata: { pluginId: manifest.id, generated: true },
    });
    return stored;
  }
  if (method === 'log' || method === 'healthReport' || method === 'config.get') {
    if (method === 'config.get') return sanitizeApprovedConfigForPlugin(entry.config);
    return { ok: true };
  }
  if (method === 'ingest') {
    // 仅受信任第一方 input_channel 插件可通过宿主 RPC 提交 InputEnvelope；第三方不可直接收发。
    if (trustLevel !== 'first_party' || manifest.kind !== 'input_channel') {
      throw new AppError('POLICY_DENIED', '仅受信任渠道插件可提交 ingest');
    }
    return ingestChannelEnvelope(tenantId, entry.instanceId, manifest, params.envelope ?? params);
  }
  throw new AppError('POLICY_DENIED', `插件无权调用宿主方法：${method.slice(0, 60)}`);
}

async function readTenantMedia(tenantId: string, mediaId: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const { rows } = await query(
    `SELECT storage_path, mime FROM media_objects WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [mediaId, tenantId],
  );
  if (!rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  try {
    const buffer = await readFsFile(resolveStoragePath(String(rows[0].storage_path)));
    return { buffer, mimeType: String(rows[0].mime) };
  } catch {
    throw new AppError('MEDIA_NOT_FOUND', '媒体文件不可用');
  }
}


/** 调用 input_processor.process，并由宿主重写 provenance（模型输出永不自动成为事实）。 */
export async function processWithInstance(
  tenantId: string,
  instanceId: string,
  params: {
    mediaRef: { mediaId: string; mimeType: string; kind: string; sizeBytes?: number; sha256?: string; durationMs?: number };
    modality: string;
    hints?: Record<string, unknown>;
    actor: { userId: string; agentId: string };
  },
) {
  if (!runtimes.get(instanceId)?.proc.running) await startInstance(tenantId, instanceId);
  const entry = runtimes.get(instanceId);
  if (!entry) throw new AppError('PLUGIN_NOT_FOUND', '插件实例未运行');
  if (entry.manifest.kind !== 'input_processor') throw new AppError('PLUGIN_INSTALL_INVALID', '插件不是输入处理器');
  // 校验媒体归属
  const media = await query(`SELECT id FROM media_objects WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [
    params.mediaRef.mediaId,
    tenantId,
  ]);
  if (!media.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
  // F046：媒体读取授权绑定单次可信调用上下文（host_call_id→context.mediaIds），不再使用实例级共享 Set，避免并发授权混合。
  {
    const timeoutMs = Math.min(entry.manifest.permissions.maxExecutionMs ?? 60_000, 90_000);
    const raw = (await entry.proc.request(
      'process',
      { ...params, deadlineMs: timeoutMs },
      timeoutMs + 1000,
      { userId: params.actor.userId, agentId: params.actor.agentId, mediaIds: [params.mediaRef.mediaId] },
    )) as Record<string, unknown>;
    if (raw?.error && typeof raw.error === 'object') {
      const e = raw.error as Record<string, unknown>;
      throw new AppError(String(e.code ?? 'PROVIDER_UNAVAILABLE') as never, String(e.message ?? '插件处理失败'));
    }
    const content = typeof raw.content === 'string' ? raw.content : '';
    if (!content.trim()) {
      throw new AppError('CAPABILITY_OUTPUT_INVALID', '插件未返回有效观察内容');
    }
    return {
      observationType: String(raw.observationType ?? 'media_description').slice(0, 80),
      modality: params.modality,
      content,
      // 宿主真实来源重写：无论插件自报什么，模型输出一律 inferred，不自动成事实。
      provenance: {
        provenanceType: 'inference',
        provenanceSource: 'system_generated',
        provenanceProcessing: ['inferred'],
        epistemicStatus: 'inferred',
      },
      confidence: 0.6,
      sourceRef: params.mediaRef.mediaId,
      model: typeof raw.model === 'string' ? raw.model : null,
    };
  }
}

export async function executeWithInstance(
  tenantId: string,
  instanceId: string,
  params: { invocationId: string; actionKind?: string; payload: Record<string, unknown>; deadlineMs?: number; context?: Record<string, unknown> },
) {
  if (!runtimes.get(instanceId)?.proc.running) await startInstance(tenantId, instanceId);
  const entry = runtimes.get(instanceId);
  if (!entry || entry.tenantId!==tenantId) throw new AppError('PLUGIN_NOT_FOUND', '插件实例未运行');
  if (entry.trustLevel==='third_party' && entry.manifest.kind==='tool') {
    if (!params.actionKind || !entry.manifest.provides?.tools?.some(t=>t.name===params.actionKind) ||
        entry.installationId!==params.context?.installationId || !params.context?.privateCall) throw AppError.forbidden();
  }
  if (entry.manifest.kind !== 'output_executor' && entry.manifest.kind !== 'tool') {
    throw new AppError('PLUGIN_INSTALL_INVALID', '插件不是输出执行器或工具');
  }
  if (params.actionKind) {
    const actions = entry.manifest.provides?.actions ?? [];
    if (entry.manifest.kind === 'output_executor' && !actions.includes(params.actionKind)) {
      throw new AppError('POLICY_DENIED', `插件未提供动作 ${params.actionKind}`);
    }
  }
  const timeoutMs = Math.min(entry.manifest.permissions.maxExecutionMs ?? 60_000, params.deadlineMs ?? 60_000);
  const wire = {
    ...params,
    ...(params.context?.privateCall ? { operationId: params.invocationId, context: {} } : {}),
    deadlineMs: timeoutMs,
  };
  const beforeSend = params.context?.privateCall ? async () => {
    const { recheckPrivateDispatch } = await import('./private-tools.js');
    wire.deadlineMs = Math.min(timeoutMs, await recheckPrivateDispatch(tenantId, instanceId, params));
    if (runtimes.get(instanceId) !== entry) throw AppError.forbidden();
  } : undefined;
  const raw = (await entry.proc.request(
    'execute', wire, timeoutMs + 1000, params.context ?? {}, beforeSend,
  )) as Record<string, unknown>;
  if (beforeSend && (!raw?.status || !raw.outputSummary || typeof raw.outputSummary !== 'object' || Array.isArray(raw.outputSummary))) {
    throw new AppError('CAPABILITY_OUTPUT_INVALID', '未取得有效工具回执');
  }
  const status = String(raw?.status ?? 'failed');
  if (!['succeeded', 'failed', 'unknown_external_outcome'].includes(status)) {
    throw new AppError('CAPABILITY_OUTPUT_INVALID', '插件返回了非法 ActionResult 状态');
  }
  return {
    status,
    outputSummary: (raw.outputSummary && typeof raw.outputSummary === 'object' ? raw.outputSummary : {}) as Record<string, unknown>,
    errorCode: raw.errorCode ? String(raw.errorCode) : null,
  };
}

export interface ToolCapableInstance {
  instanceId: string;
  installationId: string;
  trustLevel: 'first_party' | 'third_party';
  manifest: PluginManifest;
  enabled: boolean;
  runtimeRunning: boolean;
}

/** M15.5.2：列出可被主体安全发现的 tool/output_executor 实例（enabled + 权限已批准 + 未删除）。 */
export async function listToolCapableInstances(tenantId: string): Promise<ToolCapableInstance[]> {
  const { rows } = await query(
    `SELECT i.id, i.installation_id, i.enabled, p.manifest, p.trust_level, p.approved_permissions, p.deleted_at
     FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
     WHERE i.tenant_id=$1 AND i.enabled=true AND p.deleted_at IS NULL
     ORDER BY i.created_at ASC`,
    [tenantId],
  );
  const out: ToolCapableInstance[] = [];
  for (const r of rows) {
    try {
      const manifest = parseManifest(r.manifest);
      if (manifest.kind !== 'tool' && manifest.kind !== 'output_executor') continue;
      if (!isApproved({ trust_level: r.trust_level, approved_permissions: r.approved_permissions } as never, manifest)) continue;
      out.push({
        instanceId: String(r.id),
        installationId: String(r.installation_id),
        trustLevel: r.trust_level === 'first_party' ? 'first_party' : 'third_party',
        manifest,
        enabled: r.enabled === true,
        runtimeRunning: !!runtimes.get(String(r.id))?.proc.running,
      });
    } catch { /* skip invalid manifest */ }
  }
  return out;
}

/** 主体工具动作调用：统一预留/结算插件额度、记录调用流水并保持原始失败语义。 */
export async function executeSubjectPluginAction(
  tenantId: string,
  instanceId: string,
  params: { invocationId: string; actionKind: string; payload: Record<string, unknown>; deadlineMs?: number; context?: Record<string, unknown> },
) {
  // FIX-057 + F044：主对话工具/自主任务/事件/重试触发的插件动作统一经过权限门；
  // 执行模式必须由可信宿主显式传入有效值（仅读取 params.context，绝不信任 payload），缺失或非法一律 fail-closed。
  const ctx = params.context ?? {};
  const rawMode = ctx.permissionMode !== undefined ? String(ctx.permissionMode) : (ctx.mode !== undefined ? String(ctx.mode) : '');
  const validModes = ['interactive', 'autonomous', 'scheduled', 'event', 'retry'] as const;
  if (!validModes.includes(rawMode as (typeof validModes)[number])) {
    await recordPluginCall(tenantId, instanceId, params.actionKind, 'host', 'denied', 'INVALID_EXECUTION_MODE', 0).catch(() => undefined);
    throw new AppError('POLICY_DENIED', `缺少或非法的插件执行模式（${rawMode || 'missing'}）`, {
      details: { reasonCode: 'INVALID_EXECUTION_MODE', capabilityKey: params.actionKind, pluginInstanceId: instanceId },
    });
  }
  const permissionMode = rawMode as (typeof validModes)[number];
  const subjectType = (['friend', 'contact', 'group', 'object', 'account', 'owner'].includes(String(ctx.subjectType))
    ? String(ctx.subjectType) as 'friend' | 'contact' | 'group' | 'object' | 'account' | 'owner'
    : 'object');
  const subjectRef = typeof ctx.subjectRef === 'string' ? ctx.subjectRef : undefined;
  const { evaluatePluginPermission, reservePluginActionRate, finalizePluginActionRate } = await import('./permission-service.js');
  const gate = await evaluatePluginPermission({
    tenantId, pluginInstanceId: instanceId, agentId: typeof ctx.agentId === 'string' ? ctx.agentId : undefined,
    capabilityKey: params.actionKind,
    subjectType,
    subjectRef,
    context: {
      mode: permissionMode,
      isOwner: ctx.isOwner === true,
      userId: typeof ctx.userId === 'string' ? ctx.userId : undefined,
      agentId: typeof ctx.agentId === 'string' ? ctx.agentId : undefined,
      groupId: typeof ctx.groupId === 'string' ? ctx.groupId : undefined,
      approvalConfirmed: ctx.approvalConfirmed === true,
      sensitive: ctx.sensitive === true,
      replyToInbound: ctx.replyToInbound === true,
    },
  });
  if (!gate.allowed) {
    await recordPluginCall(tenantId, instanceId, params.actionKind, 'host', 'denied', gate.reasonCode ?? 'PERMISSION_DENIED', 0).catch(() => undefined);
    await writeAudit(getPool(), {
      tenantId, actorType: 'system', actorId: 'plugin.permission', action: 'plugin.action.denied',
      targetType: 'plugin_instance', targetId: instanceId, outcome: 'denied',
      reasonCode: gate.reasonCode ?? 'PERMISSION_DENIED',
      metadata: { capabilityKey: params.actionKind, mode: permissionMode, requiresApproval: gate.requiresApproval },
    }).catch(() => undefined);
    const details = {
      reasonCode: gate.reasonCode, reason: gate.reason, capabilityKey: params.actionKind, pluginInstanceId: instanceId,
      implementationStatus: gate.capability?.implementationStatus ?? null, verificationStatus: gate.capability?.verificationStatus ?? null,
    };
    if (gate.requiresApproval || gate.reasonCode === 'APPROVAL_REQUIRED') throw new AppError('APPROVAL_REQUIRED', gate.reason ?? '该插件动作需要审批', { details });
    if (gate.reasonCode === 'GROUP_TOKEN_BUDGET_EXCEEDED') throw new AppError('RESOURCE_BUDGET_EXCEEDED', gate.reason ?? '资源预算已用尽', { details });
    if (gate.reasonCode === 'PLUGIN_DISABLED' || gate.reasonCode === 'PLUGIN_NOT_APPROVED' || gate.reasonCode === 'ACCOUNT_UNAVAILABLE') throw new AppError('PLUGIN_NOT_ALLOWED', gate.reason ?? '插件不可用', { details });
    if (gate.reasonCode === 'PLUGIN_NOT_INSTANCE') throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在', { details });
    throw new AppError('POLICY_DENIED', gate.reason ?? '插件动作权限未通过', { details });
  }
  const rateOpKey = `subject-plugin:${instanceId}:${params.invocationId}`;
  let rateReserved = false;
  if (permissionMode !== 'interactive' && gate.capability && (gate.capability.accessType === 'write' || gate.capability.accessType === 'resource')) {
    const rateRes = await reservePluginActionRate({
      tenantId, pluginInstanceId: instanceId, capabilityKey: params.actionKind,
      subjectType, subjectRef, groupId: typeof ctx.groupId === 'string' ? ctx.groupId : undefined,
      logicalOperationKey: rateOpKey,
    });
    if (!rateRes.allowed) {
      throw new AppError('POLICY_DENIED', rateRes.reason ?? '插件动作触发频率限制', {
        details: { reasonCode: rateRes.reasonCode ?? 'ACTION_RATE_LIMITED', capabilityKey: params.actionKind, pluginInstanceId: instanceId },
      });
    }
    rateReserved = Boolean(rateRes.reservationId);
  }
  const reservation = await reservePluginQuota(tenantId, instanceId, 'plugin');
  const startedAt = Date.now();
  try {
    const res = await executeWithInstance(tenantId, instanceId, params);
    if (rateReserved) {
      await finalizePluginActionRate(
        tenantId, rateOpKey,
        res.status === 'succeeded' ? 'consumed' : res.status === 'unknown_external_outcome' ? 'unknown_outcome' : 'released',
      );
    }
    await finalizePluginQuota(reservation, 'settled', {
      tenantId, instanceId, capabilityKey: params.actionKind, source: 'plugin',
      status: res.status === 'succeeded' ? 'succeeded' : 'failed',
      errorCode: res.errorCode, durationMs: Date.now() - startedAt,
    });
    return res;
  } catch (err) {
    if (rateReserved) {
      const code = err instanceof AppError ? err.code : '';
      const unknown = code === 'PROVIDER_TIMEOUT' || code === 'UNKNOWN_EXTERNAL_OUTCOME';
      await finalizePluginActionRate(tenantId, rateOpKey, unknown ? 'unknown_outcome' : 'released');
    }
    const code = err instanceof AppError ? err.code : 'PLUGIN_EXECUTION_FAILED';
    await finalizePluginQuota(reservation, 'released', {
      tenantId, instanceId, capabilityKey: params.actionKind, source: 'plugin',
      status: 'failed', errorCode: code, durationMs: Date.now() - startedAt,
    }).catch(() => undefined);
    await recordPluginCall(tenantId, instanceId, params.actionKind, 'host', 'failed', code, Date.now() - startedAt).catch(() => undefined);
    throw err;
  }
}

export async function resolveInstanceCapabilityBinding(
  tenantId: string,
  instanceId: string,
  trustLevel: 'first_party' | 'third_party',
  capabilityKey: string,
  taskPurpose = '',
): Promise<ResolvedPluginBinding> {
  const purpose = taskPurpose.trim();
  const [bindingRows, routeCandidates] = await Promise.all([
    query<{ mode: string | null; route_id: string | null; task_purpose: string }>(
      `SELECT mode, route_id, task_purpose FROM plugin_route_bindings
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key=$3
         AND task_purpose IN ('', $4)
       ORDER BY (task_purpose=$4) DESC LIMIT 1`,
      [tenantId, instanceId, capabilityKey, purpose],
    ),
    loadRouteResolutionCandidates(tenantId),
  ]);
  const stored = bindingRows.rows[0];
  const effective = effectiveStoredBinding(
    stored ? { mode: stored.mode as PluginBindingMode | null, routeId: stored.route_id } : null,
    trustLevel,
  );
  return resolvePluginBindingRoute(routeCandidates, capabilityKey, effective.mode, effective.routeId);
}

/** R11：媒体业务入口显式指定处理器实例；不可用时抛出明确原因，绝不回退默认/直连。 */
export async function selectRequestedProcessorInstance(
  tenantId: string,
  instanceId: string,
  capabilityKey: string,
  taskPurpose = '',
): Promise<{ instanceId: string; manifest: PluginManifest; taskPurpose: string }> {
  const { rows } = await query(
    `SELECT i.id, i.enabled, i.installation_id, p.manifest, p.trust_level, p.approved_permissions, p.deleted_at
     FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id
     WHERE i.tenant_id=$1 AND i.id=$2`,
    [tenantId, instanceId],
  );
  const row = rows[0];
  const fail = (reason: string, message: string): never => {
    throw new AppError('PROVIDER_UNAVAILABLE', message, { details: { reason, instanceId, capabilityKey } });
  };
  if (!row || row.deleted_at) return fail('instance_not_found', '指定处理器实例不存在或已删除');
  let manifest: PluginManifest;
  try {
    manifest = parseManifest(row.manifest);
  } catch {
    return fail('manifest_invalid', '指定处理器实例 manifest 无效');
  }
  if (manifest.kind !== 'input_processor' || !manifest.requires.capabilities.some((c) => c.key === capabilityKey)) {
    return fail('capability_mismatch', `指定实例不处理能力 ${capabilityKey}`);
  }
  if (row.enabled !== true) return fail('instance_disabled', '指定处理器实例未启用');
  const trustLevel: 'first_party' | 'third_party' = row.trust_level === 'first_party' ? 'first_party' : 'third_party';
  if (!isApproved({ trust_level: row.trust_level, approved_permissions: row.approved_permissions } as never, manifest)) {
    return fail('permissions_not_approved', '指定处理器实例权限尚未获批准');
  }
  const binding = await resolveInstanceCapabilityBinding(tenantId, instanceId, trustLevel, capabilityKey, taskPurpose);
  if (!binding.available) {
    return fail(binding.reason ?? 'route_unavailable', `指定处理器实例的模型路由不可用：${binding.reason ?? 'unknown'}`);
  }
  return { instanceId, manifest, taskPurpose: taskPurpose.trim() };
}

export async function findEnabledInstanceByProvider(
  tenantId: string,
  predicate: (manifest: PluginManifest) => boolean,
): Promise<{ instanceId: string; manifest: PluginManifest } | null> {
  const { rows } = await query(
    `SELECT i.id, i.installation_id, i.enabled, p.manifest
     FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id
     WHERE i.tenant_id=$1 AND i.enabled=true AND p.deleted_at IS NULL
     ORDER BY i.created_at ASC`,
    [tenantId],
  );
  for (const r of rows) {
    try {
      const manifest = parseManifest(r.manifest);
      if (predicate(manifest)) return { instanceId: String(r.id), manifest };
    } catch {
      /* skip broken */
    }
  }
  return null;
}

export async function createInstance(
  tenantId: string,
  input: {
    installationId: string;
    instanceKey: string;
    displayName: string;
    config: Record<string, unknown>;
    platformBinding: Record<string, unknown>;
    enabled: boolean;
    clientRequestId?: string;
  },
  actor: { userId: string; correlationId?: string | null },
) {
  if (input.clientRequestId) {
    const replay = await query(
      `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 AND client_request_id=$2`,
      [tenantId, input.clientRequestId],
    );
    if (replay.rows[0]) return { ...camelRow(replay.rows[0]), replayed: true };
  }
  const installation = await getInstallation(tenantId, input.installationId);
  const manifest = parseManifest(installation.manifest);
  if (!isApproved(installation, manifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '请先批准插件权限');
  }
  if (scanSensitiveRuntimeConfig(input.config)) {
    throw AppError.validation('插件配置不允许包含密钥/令牌等敏感字段');
  }
  validatePluginConfigAgainstManifest(manifest, input.config);
  if (Object.keys(input.platformBinding).length > 0) {
    if (installation.trust_level !== 'first_party' || manifest.kind !== 'input_channel') {
      throw AppError.validation('仅受信任渠道插件可设置 platformBinding');
    }
  }
  const id = newId();
  const existingKey = await query(`SELECT id FROM plugin_instances WHERE tenant_id=$1 AND instance_key=$2`, [
    tenantId,
    input.instanceKey,
  ]);
  if (existingKey.rows[0]) throw new AppError('PLUGIN_ALREADY_EXISTS', '实例标识已存在');
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled, desired_enabled, desired_state_updated_at, recovery_state, client_request_id)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,false,false,now(),'disabled',$8)`,
      [
        id,
        tenantId,
        input.installationId,
        input.instanceKey,
        input.displayName,
        JSON.stringify(input.config),
        JSON.stringify(input.platformBinding),
        input.clientRequestId ?? null,
      ],
    );
    const trustLevel = installation.trust_level === 'first_party' ? 'first_party' : 'third_party';
    const initialMode: PluginBindingMode = trustLevel === 'first_party' ? 'default' : 'deny';
    const declaredCaps = Array.from(new Set(manifest.requires.capabilities.map((c) => c.key)));
    for (const capabilityKey of declaredCaps) {
      await client.query(
        `INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id, mode)
         VALUES ($1,$2,$3,$4,NULL,$5)`,
        [newId(), tenantId, id, capabilityKey, initialMode],
      );
    }
  }).catch(async (err: unknown) => {
    if (input.clientRequestId && (err as { code?: string })?.code === '23505') {
      const replay = await query(
        `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 AND client_request_id=$2`,
        [tenantId, input.clientRequestId],
      );
      if (replay.rows[0]) return;
    }
    throw err;
  });
  if (input.clientRequestId) {
    const replay = await query(
      `SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 AND client_request_id=$2`,
      [tenantId, input.clientRequestId],
    );
    if (replay.rows[0] && String(replay.rows[0].id) !== id) {
      return { ...camelRow(replay.rows[0]), replayed: true };
    }
  }
  if (input.enabled) {
    try {
      // 新建实例先以 allowDisabled 启动，进程真正就绪后再同时写入 enabled/desired_enabled；
      // 启动失败则清理半成品实例，绝不留下“已启用但无进程”的假启用状态。
      await startInstance(tenantId, id, { allowDisabled: true });
      await query(
        `UPDATE plugin_instances SET enabled=true, desired_enabled=true, desired_state_updated_at=now(),
           recovery_state='running', recovery_attempts=0, recovery_next_retry_at=NULL, recovery_last_error=NULL, recovery_updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [id, tenantId],
      );
    } catch (err) {
      await stopInstance(id);
      await query(`DELETE FROM plugin_instances WHERE id=$1 AND tenant_id=$2`, [id, tenantId]).catch(() => undefined);
      throw err;
    }
  }
  await withTransaction(async (client) => {
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.instance.create',
      targetType: 'plugin_instance',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { pluginId: manifest.id, instanceKey: input.instanceKey, enabled: input.enabled },
    });
  });
  const inst = await getInstance(tenantId, id);
  return camelRow(inst);
}

export async function updateInstance(
  tenantId: string,
  id: string,
  input: {
    expectedVersion: number;
    displayName?: string;
    config?: Record<string, unknown>;
    platformBinding?: Record<string, unknown>;
    enabled?: boolean;
  },
  actor: { userId: string; correlationId?: string | null },
) {
  const current = await getInstance(tenantId, id);
  if (Number(current.version) !== input.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '插件实例已被修改，请刷新后重试');
  }
  const installation = await getInstallation(tenantId, String(current.installation_id));
  const manifest = parseManifest(installation.manifest);
  if (input.config && scanSensitiveRuntimeConfig(input.config)) {
    throw AppError.validation('插件配置不允许包含密钥/令牌等敏感字段');
  }
  if (input.config) {
    validatePluginConfigAgainstManifest(manifest, input.config);
  }
  if (input.platformBinding) {
    if (Object.keys(input.platformBinding).length > 0 && (installation.trust_level !== 'first_party' || manifest.kind !== 'input_channel')) {
      throw AppError.validation('仅受信任渠道插件可设置 platformBinding');
    }
  }
  const nextEnabled = input.enabled ?? Boolean(current.enabled);
  const wasRunning = !!runtimes.get(id)?.proc.running;
  if (input.enabled === true) {
    const preflight = await preflightInstanceEnable(tenantId, id);
    if (!preflight.canEnable) {
      throw new AppError(
        'PLUGIN_INSTALL_INVALID',
        `实例启用预检未通过：${preflight.reasons.map((r) => `${r.message}（建议：${r.suggestion}）`).join('；')}`,
        { details: { preflight } },
      );
    }
    // 预检已通过；先把进程拉起，随后用乐观锁同时持久化 enabled + desired_enabled。
    await startInstance(tenantId, id, { allowDisabled: true });
    if (input.config) {
      await runtimes.get(id)?.proc.request('configure', { config: input.config }, 5000).catch(() => undefined);
    }
  }
  if (input.enabled === false) {
    // 停用先落库 desired_enabled=false 再停进程，避免异步恢复/健康定时器把刚停用的实例拉起。
    const disabledRow = await query(
      `UPDATE plugin_instances SET
         display_name = COALESCE($4, display_name),
         config = COALESCE($5::jsonb, config),
         platform_binding = COALESCE($6::jsonb, platform_binding),
         enabled = false,
         desired_enabled = false,
         desired_state_updated_at = now(),
         recovery_state = 'disabled',
         recovery_attempts = 0,
         recovery_next_retry_at = NULL,
         recovery_last_error = NULL,
         recovery_updated_at = now(),
         version = version + 1,
         updated_at = now()
       WHERE id=$1 AND tenant_id=$2 AND version=$3
       RETURNING ${INSTANCE_COLUMNS}`,
      [
        id, tenantId, input.expectedVersion, input.displayName ?? null,
        input.config ? JSON.stringify(input.config) : null,
        input.platformBinding ? JSON.stringify(input.platformBinding) : null,
      ],
    );
    if (!disabledRow.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '插件实例已被修改，请刷新后重试');
    await stopInstance(id);
    await withTransaction(async (client) => {
      await writeAudit(client, {
        tenantId, actorType: 'user', actorId: actor.userId,
        action: 'plugin.instance.update', targetType: 'plugin_instance', targetId: id,
        outcome: 'success', correlationId: actor.correlationId ?? null,
        metadata: { enabled: false, desiredEnabled: false, version: Number(disabledRow.rows[0]!.version) },
      });
    });
    return { ...camelRow(disabledRow.rows[0]!), running: false };
  }
  const updated = await query(
    `UPDATE plugin_instances SET
       display_name = COALESCE($4, display_name),
       config = COALESCE($5::jsonb, config),
       platform_binding = COALESCE($6::jsonb, platform_binding),
       enabled = $7,
       desired_enabled = $7,
       desired_state_updated_at = now(),
       recovery_state = CASE WHEN $7 THEN 'running' ELSE 'disabled' END,
       recovery_attempts = CASE WHEN $7 THEN 0 ELSE recovery_attempts END,
       recovery_next_retry_at = CASE WHEN $7 THEN NULL ELSE recovery_next_retry_at END,
       recovery_last_error = CASE WHEN $7 THEN NULL ELSE recovery_last_error END,
       recovery_updated_at = now(),
       version = version + 1,
       updated_at = now()
     WHERE id=$1 AND tenant_id=$2 AND version=$3
     RETURNING ${INSTANCE_COLUMNS}`,
    [
      id,
      tenantId,
      input.expectedVersion,
      input.displayName ?? null,
      input.config ? JSON.stringify(input.config) : null,
      input.platformBinding ? JSON.stringify(input.platformBinding) : null,
      nextEnabled,
    ],
  );
  if (!updated.rows[0]) {
    if (input.enabled === true && !wasRunning) await stopInstance(id).catch(() => undefined);
    throw AppError.conflict('VERSION_CONFLICT', '插件实例已被修改，请刷新后重试');
  }
  await withTransaction(async (client) => {
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.instance.update',
      targetType: 'plugin_instance',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { enabled: nextEnabled, version: Number(updated.rows[0]!.version) },
    });
  });
  return { ...camelRow(updated.rows[0]!), running: !!runtimes.get(id)?.proc.running };
}

export async function deleteInstance(
  tenantId: string,
  id: string,
  actor: { userId: string; correlationId?: string | null },
  options: { deleteData?: boolean } = {},
) {
  await getInstance(tenantId, id);
  await stopInstance(id);
  await withTransaction(async (client) => {
    await client.query(`DELETE FROM plugin_instances WHERE id=$1 AND tenant_id=$2`, [id, tenantId]);
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.instance.delete',
      targetType: 'plugin_instance',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { deleteData: !!options.deleteData },
    });
  });
  let dataDirectoryRemoved = false;
  if (options.deleteData) {
    await rm(instanceDataDir(tenantId, id), { recursive: true, force: true }).catch(() => undefined);
    dataDirectoryRemoved = true;
  }
  return { ok: true, dataDirectoryRemoved, auditRetained: true };
}

/** 删除实例前列出依赖与数据处理选项。 */
export async function previewInstanceDeletion(tenantId: string, id: string) {
  const instance = await getInstance(tenantId, id);
  const [bindings, logs, usage, quota] = await Promise.all([
    query<{ n: number }>(`SELECT count(*)::int AS n FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, id]),
    query<{ n: number }>(`SELECT count(*)::int AS n FROM plugin_call_logs WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, id]),
    query<{ n: number }>(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, id]),
    query<{ n: number }>(`SELECT count(*)::int AS n FROM plugin_instance_quotas WHERE tenant_id=$1 AND instance_id=$2`, [tenantId, id]),
  ]);
  const dataDir = instanceDataDir(tenantId, id);
  return {
    instanceId: id,
    instanceKey: instance.instance_key,
    dependencies: {
      bindings: Number(bindings.rows[0]?.n ?? 0),
      callLogs: Number(logs.rows[0]?.n ?? 0),
      usageRecords: Number(usage.rows[0]?.n ?? 0),
      quotas: Number(quota.rows[0]?.n ?? 0),
      activeProcess: !!runtimes.get(id)?.proc.running,
    },
    dataOptions: [
      { key: 'keep_audit_and_usage', label: '保留审计与用量记录（默认）', detail: '删除实例行与运行时绑定，审计日志和已结算用量仍保留用于追溯。' },
      { key: 'delete_instance_data', label: '同时删除实例私有数据目录', detail: `删除 ${dataDir} 下的插件私有数据；不可恢复。` },
    ],
    note: '删除前请确认该实例不再被渠道、绑定或任务依赖；其他版本仍可保留。',
  };
}

/** 实例额度设置：null 表示清除（未设置），0 表示额度为零。 */
export async function setInstanceQuota(
  tenantId: string,
  instanceId: string,
  input: {
    maxCallsPerDay?: number | null;
    maxBackgroundPerHour?: number | null;
    maxCostUsdPerDay?: number | null;
  },
  actor: { userId: string; correlationId?: string | null },
) {
  await getInstance(tenantId, instanceId);
  const current = await getInstanceUsage(tenantId, instanceId);
  const next = {
    maxCallsPerDay: input.maxCallsPerDay === undefined ? current.quota.maxCallsPerDay : input.maxCallsPerDay,
    maxBackgroundPerHour:
      input.maxBackgroundPerHour === undefined ? current.quota.maxBackgroundPerHour : input.maxBackgroundPerHour,
    maxCostUsdPerDay: input.maxCostUsdPerDay === undefined ? current.quota.maxCostUsdPerDay : input.maxCostUsdPerDay,
  };
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO plugin_instance_quotas(instance_id, tenant_id, max_calls_per_day, max_background_per_hour, max_cost_usd_per_day, updated_at)
       VALUES ($1,$2,$3,$4,$5,now())
       ON CONFLICT (instance_id) DO UPDATE SET
         max_calls_per_day=EXCLUDED.max_calls_per_day,
         max_background_per_hour=EXCLUDED.max_background_per_hour,
         max_cost_usd_per_day=EXCLUDED.max_cost_usd_per_day,
         updated_at=now()`,
      [instanceId, tenantId, next.maxCallsPerDay, next.maxBackgroundPerHour, next.maxCostUsdPerDay],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.instance.quota.update',
      targetType: 'plugin_instance',
      targetId: instanceId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { ...next },
    });
  });
  return getInstanceUsage(tenantId, instanceId);
}

/** 无真实副作用的样例运行：仅执行健康握手，不调用模型/外部服务；结果明确不等于业务能力已验证。 */
export async function trialRunInstance(
  tenantId: string,
  instanceId: string,
  actor: { userId: string; correlationId?: string | null },
) {
  const instance = await getInstance(tenantId, instanceId);
  let temporary = false;
  if (!instance.enabled) {
    const preflight = await preflightInstanceEnable(tenantId, instanceId);
    if (!preflight.canEnable) {
      throw new AppError(
        'PLUGIN_INSTALL_INVALID',
        `样例运行预检未通过：${preflight.reasons.map((r) => `${r.message}（建议：${r.suggestion}）`).join('；')}`,
        { details: { preflight } },
      );
    }
    // 临时样例运行不改变持久 enabled 状态，但需要允许启动停用实例，结束后 stopInstance。
    await startInstance(tenantId, instanceId, { allowDisabled: true });
    temporary = true;
  } else if (!runtimes.get(instanceId)?.proc.running) {
    await startInstance(tenantId, instanceId);
  }
  const entry = runtimes.get(instanceId);
  if (!entry || !entry.proc.running) {
    throw new AppError('PLUGIN_UNHEALTHY', '插件实例进程未运行，无法执行样例运行');
  }
  const startedAt = Date.now();
  try {
    const raw = (await entry.proc.request('health', { sample: true, sideEffects: 'none' }, 5000, {healthProbe:true})) as Record<string, unknown>;
    const statusText = String(raw?.status ?? 'ok');
    const health = {
      status: statusText === 'ok' || statusText === 'degraded' || statusText === 'error' ? statusText : 'degraded',
      checkedAt: new Date().toISOString(),
      details: { trialRun: true, temporary, pluginResponse: raw?.details ?? null },
      error: null,
    };
    await recordPluginCall(tenantId, instanceId, null, 'trial', 'succeeded', null, Date.now() - startedAt);
    await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
      instanceId,
      tenantId,
      JSON.stringify(health),
    ]);
    if (temporary) await stopInstance(instanceId);
    const usage = await getInstanceUsage(tenantId, instanceId);
    await withTransaction(async (client) => {
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'plugin.instance.trial_run',
        targetType: 'plugin_instance',
        targetId: instanceId,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: { status: health.status, temporary },
      });
    });
    return {
      ok: true,
      // R11：进程健康与处理样例分开报告；当前样例仅协议健康握手，绝不冒充已处理真实业务样例。
      processHealth: health,
      sampleRun: {
        status: 'handshake_only',
        verified: false,
        method: 'health',
        sideEffects: 'none',
        reason: 'input_processor 业务样例需显式媒体与已审批模型路由，当前 trial-run 仅验证进程/协议握手',
      },
      sample: { method: 'health', sideEffects: 'none', sample: true },
      health,
      result: raw,
      lastError: (instance.health as { error?: string | null } | null)?.error ?? null,
      quota: usage.quota,
      usage: usage.usage,
      note: '样例运行仅验证进程健康与协议握手，未调用模型或外部服务，不等同于声明业务能力已验证；声明业务能力仍需单独验证。',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 300) : '样例运行失败';
    await recordPluginCall(tenantId, instanceId, null, 'trial', 'failed', 'PLUGIN_UNHEALTHY', Date.now() - startedAt);
    await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
      instanceId,
      tenantId,
      JSON.stringify({ status: 'error', checkedAt: new Date().toISOString(), error: message }),
    ]).catch(() => undefined);
    if (temporary) await stopInstance(instanceId);
    throw new AppError('PLUGIN_UNHEALTHY', `样例运行失败：${message}`, { details: { error: message } });
  }
}

/** 用新 zip 升级实例到新版本：先安装/定位目标版本，再带乐观锁事务切换；保留用户 desired_enabled 启用意愿，不因暂时启动失败丢失启用意愿。 */
export async function upgradeInstance(
  tenantId: string,
  instanceId: string,
  zipBuffer: Buffer,
  actor: { userId: string; correlationId?: string | null },
  opts: { expectedVersion?: number } = {},
) {
  const current = await getInstance(tenantId, instanceId);
  if (opts.expectedVersion !== undefined && Number(current.version) !== opts.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '插件实例已被并发修改，请刷新后重试升级');
  }
  const expectedVer = Number(current.version);
  const currentInstallation = await getInstallation(tenantId, String(current.installation_id));
  const zipEntries = readZipEntries(zipBuffer);
  const { manifest } = manifestFromZipEntries(zipEntries);
  if (manifest.id !== String(currentInstallation.plugin_id)) {
    throw AppError.validation('升级包插件 id 与当前实例安装的插件不一致');
  }
  if (manifest.version === String(currentInstallation.version)) {
    throw AppError.conflict('PLUGIN_ALREADY_EXISTS', '目标版本与当前实例版本相同，无需升级');
  }
  const currentConfig = (current.config && typeof current.config === 'object' ? current.config : {}) as Record<string, unknown>;
  validatePluginConfigAgainstManifest(manifest, currentConfig);
  let target = await query(
    `SELECT ${OWNER_COLUMNS} FROM plugin_installations
     WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3 AND deleted_at IS NULL`,
    [tenantId, manifest.id, manifest.version],
  ).then((r) => r.rows[0] as Record<string, unknown> | undefined);
  if (!target) {
    try {
      const installed = await installPluginZip(tenantId, zipBuffer, actor);
      target = await getInstallation(tenantId, String(installed.installation.id));
    } catch (err) {
      if (err instanceof AppError && err.code === 'PLUGIN_ALREADY_EXISTS') {
        target = await query(
          `SELECT ${OWNER_COLUMNS} FROM plugin_installations
           WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3 AND deleted_at IS NULL`,
          [tenantId, manifest.id, manifest.version],
        ).then((r) => r.rows[0] as Record<string, unknown> | undefined);
      }
      if (!target) throw err;
    }
  }
  if (!target) throw new AppError('PLUGIN_NOT_FOUND', '目标版本安装记录不可用');
  const targetManifest = parseManifest(target.manifest);
  const requiresApproval = !isApproved(target, targetManifest);
  const wasDesiredEnabled = Boolean(current.desired_enabled ?? current.enabled);
  const preserveDesiredEnabled = wasDesiredEnabled && !requiresApproval;
  await stopInstance(instanceId);
  let updatedRow: Record<string, unknown>;
  try {
    updatedRow = await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE plugin_instances
         SET installation_id=$3,
             enabled=$5,
             desired_enabled=$5,
             desired_state_updated_at=now(),
             recovery_state=CASE WHEN $5 THEN 'pending' ELSE 'disabled' END,
             recovery_attempts=0,
             recovery_next_retry_at=NULL,
             recovery_last_error=NULL,
             health=$4::jsonb,
             version=version+1,
             updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND version=$6 RETURNING ${INSTANCE_COLUMNS}`,
        [
          instanceId,
          tenantId,
          target!.id,
          JSON.stringify({ status: preserveDesiredEnabled ? 'starting' : 'disabled', checkedAt: new Date().toISOString(), error: null, reason: 'version_switched' }),
          preserveDesiredEnabled,
          expectedVer,
        ],
      );
      if (!updated.rows[0]) {
        throw AppError.conflict('VERSION_CONFLICT', '插件实例已被并发修改，请刷新后重试升级');
      }
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'plugin.instance.upgrade',
        targetType: 'plugin_instance',
        targetId: instanceId,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: { fromInstallationId: current.installation_id, toInstallationId: target!.id, fromVersion: currentInstallation.version, toVersion: target!.version },
      });
      await appendEvent(client, {
        tenantId,
        userId: actor.userId,
        eventType: 'plugin.instance.upgraded',
        aggregateType: 'plugin_instance',
        aggregateId: instanceId,
        aggregateVersion: 1,
        idempotencyKey: `plugin-instance-upgraded:${instanceId}:${String(target!.id)}:${Date.now()}`,
        correlationId: actor.correlationId ?? null,
        payload: { pluginId: manifest.id, fromVersion: currentInstallation.version, toVersion: target!.version },
      });
      return updated.rows[0] as Record<string, unknown>;
    });
  } catch (err) {
    if (wasDesiredEnabled) {
      const live = await getInstance(tenantId, instanceId).catch(() => null);
      if (live && live.enabled === true && live.desired_enabled !== false) {
        await startInstance(tenantId, instanceId).catch(() => undefined);
      }
    }
    throw err;
  }
  if (preserveDesiredEnabled) {
    try {
      await startInstance(tenantId, instanceId);
      const afterStart = await getInstance(tenantId, instanceId);
      if (afterStart.enabled !== true || afterStart.desired_enabled !== true) {
        // 并发停用优先于升级恢复：绝不重新启用用户主动关闭的插件。
        await stopInstance(instanceId);
        return {
          ok: true,
          instance: { ...camelRow(afterStart), running: false },
          installation: camelRow(target),
          requiresApproval: false,
          note: '已切换到新版本；检测到插件已被主动停用，保持停用状态。',
        };
      }
      await markPluginRecovered(tenantId, instanceId, false);
      const refreshed = await getInstance(tenantId, instanceId);
      return {
        ok: true,
        instance: { ...camelRow(refreshed), running: true },
        installation: camelRow(target),
        requiresApproval: false,
        note: '已切换到新版本并自动恢复运行。',
      };
    } catch (err) {
      // R1-F03：暂时启动失败只记录恢复状态与退避/失败原因，绝不抹除用户的 desired_enabled 启用意愿！
      await recordPluginRecoveryFailure(tenantId, instanceId, err);
      const refreshed = await getInstance(tenantId, instanceId);
      return {
        ok: true,
        instance: { ...camelRow(refreshed), running: false },
        installation: camelRow(target),
        requiresApproval: false,
        note: `已切换到新版本并保留启用状态，但当前启动失败（${(err as Error)?.message ?? '未知错误'}），已进入异常恢复队列。`,
      };
    }
  }
  return {
    ok: true,
    instance: { ...camelRow(updatedRow), running: false },
    installation: camelRow(target),
    requiresApproval,
    note: requiresApproval ? '已切换到新版本，但新版本权限待审批；审批并通过预检后再启用。' : '已切换到新版本并保持停用；请重新预检并启用。',
  };
}

/** 回退实例到之前的已审批安装版本（默认上一个版本，也可指定）；支持 expectedVersion 并发保护并保持启用状态。 */
export async function rollbackInstance(
  tenantId: string,
  instanceId: string,
  actor: { userId: string; correlationId?: string | null },
  targetInstallationId?: string,
  expectedVersion?: number,
) {
  const current = await getInstance(tenantId, instanceId);
  if (expectedVersion !== undefined && Number(current.version) !== expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '插件实例已被并发修改，请刷新后重试回退');
  }
  const lockVer = Number(current.version);
  const currentInstallation = await getInstallation(tenantId, String(current.installation_id));
  let target: Record<string, unknown> | undefined;
  if (targetInstallationId) {
    const found = await query(
      `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
      [targetInstallationId, tenantId],
    );
    target = found.rows[0] as Record<string, unknown> | undefined;
  } else {
    const found = await query(
      `SELECT ${OWNER_COLUMNS} FROM plugin_installations
       WHERE tenant_id=$1 AND plugin_id=$2 AND id<>$3 AND deleted_at IS NULL AND created_at <= $4
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, currentInstallation.plugin_id, current.installation_id, currentInstallation.created_at],
    );
    target = found.rows[0] as Record<string, unknown> | undefined;
  }
  if (!target) throw new AppError('PLUGIN_NOT_FOUND', '没有可回退的历史安装版本');
  if (String(target.plugin_id) !== String(currentInstallation.plugin_id)) {
    throw AppError.validation('回退目标不是同一插件的安装版本');
  }
  if (String(target.id) === String(current.installation_id)) {
    throw AppError.validation('回退目标已是当前版本');
  }
  const targetManifest = parseManifest(target.manifest);
  if (!isApproved(target, targetManifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '回退目标版本权限尚未批准，请先批准后再回退');
  }
  const wasDesiredEnabled = Boolean(current.desired_enabled ?? current.enabled);
  await stopInstance(instanceId);
  let updatedRow: Record<string, unknown>;
  try {
    updatedRow = await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE plugin_instances
         SET installation_id=$3,
             enabled=$5,
             desired_enabled=$5,
             desired_state_updated_at=now(),
             recovery_state=CASE WHEN $5 THEN 'pending' ELSE 'disabled' END,
             recovery_attempts=0,
             recovery_next_retry_at=NULL,
             recovery_last_error=NULL,
             health=$4::jsonb,
             version=version+1,
             updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND version=$6 RETURNING ${INSTANCE_COLUMNS}`,
        [
          instanceId,
          tenantId,
          target!.id,
          JSON.stringify({ status: wasDesiredEnabled ? 'starting' : 'disabled', checkedAt: new Date().toISOString(), error: null, reason: 'version_rolled_back' }),
          wasDesiredEnabled,
          lockVer,
        ],
      );
      if (!updated.rows[0]) {
        throw AppError.conflict('VERSION_CONFLICT', '插件实例已被并发修改，请刷新后重试回退');
      }
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: actor.userId,
        action: 'plugin.instance.rollback',
        targetType: 'plugin_instance',
        targetId: instanceId,
        outcome: 'success',
        correlationId: actor.correlationId ?? null,
        metadata: { fromInstallationId: current.installation_id, toInstallationId: target!.id },
      });
      await appendEvent(client, {
        tenantId,
        userId: actor.userId,
        eventType: 'plugin.instance.rolled_back',
        aggregateType: 'plugin_instance',
        aggregateId: instanceId,
        aggregateVersion: 1,
        idempotencyKey: `plugin-instance-rollback:${instanceId}:${String(target!.id)}:${Date.now()}`,
        correlationId: actor.correlationId ?? null,
        payload: { pluginId: currentInstallation.plugin_id, toVersion: target!.version },
      });
      return updated.rows[0] as Record<string, unknown>;
    });
  } catch (err) {
    if (wasDesiredEnabled) {
      const live = await getInstance(tenantId, instanceId).catch(() => null);
      if (live && live.enabled === true && live.desired_enabled !== false) {
        await startInstance(tenantId, instanceId).catch(() => undefined);
      }
    }
    throw err;
  }
  if (wasDesiredEnabled) {
    try {
      await startInstance(tenantId, instanceId);
      const afterStart = await getInstance(tenantId, instanceId);
      if (afterStart.enabled !== true || afterStart.desired_enabled !== true) {
        await stopInstance(instanceId);
        return {
          ok: true,
          instance: { ...camelRow(afterStart), running: false },
          installation: camelRow(target),
          note: '已回退到目标版本；检测到插件已被主动停用，保持停用状态。',
        };
      }
      await markPluginRecovered(tenantId, instanceId, false);
      const refreshed = await getInstance(tenantId, instanceId);
      return {
        ok: true,
        instance: { ...camelRow(refreshed), running: true },
        installation: camelRow(target),
        note: '已回退到目标版本并自动恢复运行。',
      };
    } catch (err) {
      await recordPluginRecoveryFailure(tenantId, instanceId, err);
      const refreshed = await getInstance(tenantId, instanceId);
      return {
        ok: true,
        instance: { ...camelRow(refreshed), running: false },
        installation: camelRow(target),
        note: `已回退到目标版本并保留启用状态，但启动失败（${(err as Error)?.message ?? '未知错误'}）。`,
      };
    }
  }
  return {
    ok: true,
    instance: { ...camelRow(updatedRow), running: false },
    installation: camelRow(target),
    note: '已回退并保持停用；请重新预检并启用。',
  };
}

/** 卸载安装版本：仍被实例引用时阻止并给出迁移路径。 */
export async function uninstallInstallation(
  tenantId: string,
  installationId: string,
  actor: { userId: string; correlationId?: string | null },
) {
  const installation = await getInstallation(tenantId, installationId);
  const deps = await query(
    `SELECT id, instance_key, display_name, enabled FROM plugin_instances WHERE tenant_id=$1 AND installation_id=$2 ORDER BY created_at ASC`,
    [tenantId, installationId],
  );
  if (deps.rows.length > 0) {
    throw AppError.conflict('PLUGIN_IN_USE', '该安装版本仍被插件实例引用，不能卸载', {
      dependentInstances: camelRows(deps.rows),
      migrationPath: '先在实例详情中升级或回退到其他已审批版本，或删除依赖实例，再卸载该版本。',
    });
  }
  await withTransaction(async (client) => {
    await client.query(`DELETE FROM plugin_installations WHERE id=$1 AND tenant_id=$2`, [installationId, tenantId]);
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.installation.uninstall',
      targetType: 'plugin_installation',
      targetId: installationId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { pluginId: installation.plugin_id, version: installation.version, source: installation.source },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      eventType: 'plugin.installation.uninstalled',
      aggregateType: 'plugin_installation',
      aggregateId: installationId,
      aggregateVersion: 1,
      idempotencyKey: `plugin-installation-uninstalled:${installationId}:${Date.now()}`,
      correlationId: actor.correlationId ?? null,
      payload: { pluginId: installation.plugin_id, version: installation.version },
    });
  });
  if (installation.source !== 'builtin') {
    await rm(join(installationsRoot(), installationId), { recursive: true, force: true }).catch(() => undefined);
  }
  return { ok: true, installationId, pluginId: installation.plugin_id, version: installation.version };
}

export async function setInstanceBindings(
  tenantId: string,
  instanceId: string,
  bindings: Array<{
    capabilityKey: string;
    mode?: PluginBindingMode;
    routeId?: string | null;
    taskPurpose?: string;
  }>,
  actor: { userId: string; correlationId?: string | null },
) {
  const instance = await getInstance(tenantId, instanceId);
  const installation = await getInstallation(tenantId, String(instance.installation_id));
  const manifest = parseManifest(installation.manifest);
  const trustLevel = installation.trust_level === 'first_party' ? 'first_party' : 'third_party';
  const declared = new Set(manifest.requires.capabilities.map((c) => c.key));
  const seen = new Set<string>();
  const nextRows: Array<{ capabilityKey: string; mode: PluginBindingMode; routeId: string | null; taskPurpose: string }> = [];
  for (const b of bindings) {
    if (!declared.has(b.capabilityKey as never)) {
      throw AppError.validation(`插件未声明能力 ${b.capabilityKey}`);
    }
    const taskPurpose = (b.taskPurpose ?? '').trim();
    const seenKey = `${b.capabilityKey}::${taskPurpose}`;
    if (seen.has(seenKey)) {
      throw AppError.validation(`重复的能力绑定：${b.capabilityKey}${taskPurpose ? ` (${taskPurpose})` : ''}`);
    }
    seen.add(seenKey);
    const intent = normalizePluginBindingInput(trustLevel, b);
    if(b.capabilityKey==='op.qzone.bridge' && (intent.mode==='fixed'||taskPurpose)) throw AppError.validation('空间桥接仅支持禁止或默认模拟通道');
    if (intent.mode === 'fixed') {
      const route = await getCapabilityRouteRow(tenantId, intent.routeId!);
      if (!route) throw new AppError('ROUTE_NOT_CONFIGURED', '绑定的路由不存在');
      if (route.capability_key !== b.capabilityKey) {
        throw AppError.validation('路由能力与绑定能力不一致');
      }
    }
    nextRows.push({ capabilityKey: b.capabilityKey, mode: intent.mode, routeId: intent.routeId, taskPurpose });
  }
  // 显式更新未列出的声明能力一律清零为 deny（默认作用域），避免“省略即默认/待确认”扩大权限。
  for (const capabilityKey of declared) {
    if (!seen.has(`${capabilityKey}::`)) {
      nextRows.push({ capabilityKey, mode: 'deny', routeId: null, taskPurpose: '' });
    }
  }
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`plugin-bindings:${tenantId}:${instanceId}`]);
    await client.query(`DELETE FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instanceId]);
    for (const r of nextRows) {
      await client.query(
        `INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id, mode, task_purpose)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId(), tenantId, instanceId, r.capabilityKey, r.routeId, r.mode, r.taskPurpose],
      );
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.bindings.update',
      targetType: 'plugin_instance',
      targetId: instanceId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { bindings: nextRows.map((r) => ({ capabilityKey: r.capabilityKey, mode: r.mode })) },
    });
  });
  return { ok: true, bindings: nextRows };
}

/**
 * D-18 & R1-F03：将恢复失败写入持久状态，保留 enabled/desired_enabled（用户启用意愿），
 * 但区分不可重试错误与可重试退避，并限制最大自动退避次数（MAX_PLUGIN_RECOVERY_ATTEMPTS）；
 * 超限或不可重试错误置为 recovery_state='failed'，停止后台无效重试并等待人工恢复/修正配置。
 */
async function recordPluginRecoveryFailure(tenantId: string, id: string, err: unknown, now = new Date()): Promise<void> {
  const message = err instanceof Error ? err.message.slice(0, 300) : '插件启动失败';
  const cur = await query<{ recovery_attempts: number; enabled: boolean; desired_enabled: boolean | null }>(
    `SELECT recovery_attempts, enabled, desired_enabled FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
    [id, tenantId],
  ).catch(() => ({ rows: [] as Array<{ recovery_attempts: number; enabled: boolean; desired_enabled: boolean | null }> }));
  const row = cur.rows[0];
  if (!row || row.enabled !== true || row.desired_enabled === false) return;
  const attempts = Math.max(0, Number(row.recovery_attempts ?? 0)) + 1;
  const nonRetryable =
    err instanceof AppError &&
    (err.retryable === false ||
      ['VALIDATION_ERROR', 'PLUGIN_INSTALL_INVALID', 'POLICY_DENIED', 'CONSENT_REQUIRED', 'PLUGIN_NOT_ALLOWED'].includes(err.code));
  const exhausted = nonRetryable || attempts >= MAX_PLUGIN_RECOVERY_ATTEMPTS;
  if (exhausted) {
    const reason = nonRetryable ? 'non_retryable' : 'max_attempts_exceeded';
    const health = {
      status: 'error',
      checkedAt: now.toISOString(),
      error: message,
      recovery: 'failed',
      reason,
      attempts,
      nextRetryAt: null,
      manualRecoveryRequired: true,
    };
    await query(
      `UPDATE plugin_instances SET health=$3::jsonb, recovery_state='failed', recovery_attempts=$4,
         recovery_next_retry_at=NULL, recovery_last_error=$5, recovery_updated_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [id, tenantId, JSON.stringify(health), attempts, message],
    ).catch(() => undefined);
    await writeAudit(getPool(), {
      tenantId, actorType: 'system', actorId: 'plugin.recovery',
      action: 'plugin.instance.recovery_exhausted', targetType: 'plugin_instance', targetId: id,
      outcome: 'failure', reasonCode: nonRetryable ? 'PLUGIN_NON_RETRYABLE' : 'PLUGIN_RECOVERY_CAP_REACHED',
      metadata: { attempts, nonRetryable, error: message },
    }).catch(() => undefined);
    return;
  }
  const backoffSec = Math.min(300, Math.pow(2, Math.min(attempts - 1, 8)));
  const nextRetry = new Date(now.getTime() + backoffSec * 1000);
  const health = { status: 'error', checkedAt: now.toISOString(), error: message, recovery: 'backoff', attempts, nextRetryAt: nextRetry.toISOString() };
  await query(
    `UPDATE plugin_instances SET health=$3::jsonb, recovery_state='backoff', recovery_attempts=$4,
       recovery_next_retry_at=$5, recovery_last_error=$6, recovery_updated_at=now(), updated_at=now()
     WHERE id=$1 AND tenant_id=$2`,
    [id, tenantId, JSON.stringify(health), attempts, nextRetry, message],
  ).catch(() => undefined);
  await writeAudit(getPool(), {
    tenantId, actorType: 'system', actorId: 'plugin.recovery',
    action: 'plugin.instance.recovery_failed', targetType: 'plugin_instance', targetId: id,
    outcome: 'failure', reasonCode: 'PLUGIN_RECOVERY_FAILED',
    metadata: { attempts, backoffSec, error: message },
  }).catch(() => undefined);
}

async function markPluginRecovered(tenantId: string, id: string, recovered: boolean, now = new Date()): Promise<void> {
  await query(
    `UPDATE plugin_instances SET recovery_state='running', recovery_attempts=0, recovery_next_retry_at=NULL,
       recovery_last_error=NULL, recovery_updated_at=now(), updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND enabled=true AND desired_enabled=true`,
    [id, tenantId],
  );
  if (recovered) {
    await writeAudit(getPool(), {
      tenantId, actorType: 'system', actorId: 'plugin.recovery',
      action: 'plugin.instance.recovered', targetType: 'plugin_instance', targetId: id,
      outcome: 'success', metadata: { recoveredAt: now.toISOString() },
    }).catch(() => undefined);
  }
}

/**
 * 单个期望启用实例的对账：
 * - desired_enabled=false / enabled=false → 立即停止并保持停用；
 * - 进程缺失或已退出 → 按持久退避时间自动拉起；
 * - 同一实例并发对账由 reconcilingInstances + startingInstances 双重去重；
 * - 权限/安装失效时记录明确失败原因，不越过审批。
 */
export async function reconcilePluginInstance(
  tenantId: string,
  id: string,
  opts: { now?: Date; ignoreBackoff?: boolean } = {},
): Promise<{ status: 'running' | 'recovered' | 'backoff' | 'disabled' | 'failed'; recovered?: boolean; error?: string; nextRetryAt?: string | null }> {
  const now = opts.now ?? new Date();
  const key = `${tenantId}:${id}`;
  if (reconcilingInstances.has(key)) {
    const running = !!runtimes.get(id)?.proc.running;
    return { status: running ? 'running' : 'backoff' };
  }
  reconcilingInstances.add(key);
  try {
    const { rows } = await query<{
      id: string; enabled: boolean; desired_enabled: boolean | null; installation_id: string;
      recovery_attempts: number; recovery_next_retry_at: Date | null; recovery_state: string;
      recovery_last_error: string | null;
      installation_deleted_at: Date | null;
    }>(
      `SELECT i.id, i.enabled, i.desired_enabled, i.installation_id,
              i.recovery_attempts, i.recovery_next_retry_at, i.recovery_state,
              i.recovery_last_error,
              p.deleted_at AS installation_deleted_at
       FROM plugin_instances i LEFT JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
       WHERE i.id=$1 AND i.tenant_id=$2`,
      [id, tenantId],
    );
    const row = rows[0];
    if (!row) return { status: 'disabled' };
    if (row.enabled !== true || row.desired_enabled !== true) {
      await stopInstance(id);
      if (row.recovery_state !== 'disabled' || row.enabled === true) {
        await query(
          `UPDATE plugin_instances SET enabled=false, desired_enabled=false, recovery_state='disabled',
             recovery_next_retry_at=NULL, recovery_updated_at=now(), updated_at=now()
           WHERE id=$1 AND tenant_id=$2 AND (enabled<>true OR desired_enabled IS DISTINCT FROM false)`,
          [id, tenantId],
        ).catch(() => undefined);
      }
      return { status: 'disabled' };
    }
    if (runtimes.get(id)?.proc.running) return { status: 'running' };
    if (row.installation_deleted_at) {
      const err = new AppError('PLUGIN_INSTALL_INVALID', '安装版本已删除，无法恢复', { retryable: false });
      await recordPluginRecoveryFailure(tenantId, id, err, now);
      return { status: 'failed', error: err.message };
    }
    // D-18：已达最大退避次数或不可重试失败时保持 failed 等待人工恢复，除非显式传入 ignoreBackoff（人工重试）。
    if (!opts.ignoreBackoff && row.recovery_state === 'failed') {
      return { status: 'failed', error: row.recovery_last_error ?? '插件处于待人工恢复状态' };
    }
    const nextRetry = row.recovery_next_retry_at ? new Date(row.recovery_next_retry_at) : null;
    if (!opts.ignoreBackoff && nextRetry && nextRetry.getTime() > now.getTime()) {
      return { status: 'backoff', nextRetryAt: nextRetry.toISOString() };
    }
    const hadFailure = Number(row.recovery_attempts ?? 0) > 0 || row.recovery_state === 'failed' || row.recovery_state === 'backoff' || !runtimes.has(id);
    try {
      await startInstance(tenantId, id, { allowDisabled: true });
      const after = runtimes.get(id);
      if (!after?.proc.running) throw new AppError('PLUGIN_NOT_FOUND', '插件进程启动后未进入运行态');
      // 再次核对期望态，防止启动窗口内被停用/删除（停用优先于恢复）。
      const check = await query<{ enabled: boolean; desired_enabled: boolean | null }>(
        `SELECT enabled, desired_enabled FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
        [id, tenantId],
      );
      if (check.rows[0]?.enabled !== true || check.rows[0]?.desired_enabled !== true) {
        await stopInstance(id);
        return { status: 'disabled' };
      }
      await markPluginRecovered(tenantId, id, hadFailure, now);
      return { status: hadFailure ? 'recovered' : 'running', recovered: hadFailure };
    } catch (err) {
      await stopInstance(id).catch(() => undefined);
      await recordPluginRecoveryFailure(tenantId, id, err, now);
      return { status: 'failed', error: err instanceof Error ? err.message : '插件恢复失败' };
    }
  } finally {
    reconcilingInstances.delete(key);
  }
}

/** 启动与周期对账入口：恢复所有期望启用的实例，执行失败退避且遵守停用/撤销优先。 */
export async function reconcileEnabledPlugins(opts: { now?: Date; ignoreBackoff?: boolean; tenantId?: string } = {}) {
  const params: unknown[] = [];
  let where = `enabled=true AND desired_enabled=true`;
  if (opts.tenantId) { params.push(opts.tenantId); where += ` AND tenant_id=$1`; }
  const { rows } = await query<{ tenant_id: string; id: string }>(
    `SELECT tenant_id, id FROM plugin_instances WHERE ${where} ORDER BY created_at ASC`,
    params,
  ).catch(() => ({ rows: [] as Array<{ tenant_id: string; id: string }> }));
  const results: Array<{ tenantId: string; instanceId: string; status: string; error?: string }> = [];
  for (const r of rows) {
    const res = await reconcilePluginInstance(String(r.tenant_id), String(r.id), opts).catch((err: unknown) => ({
      status: 'failed' as const, error: err instanceof Error ? err.message : '对账失败',
    }));
    results.push({ tenantId: String(r.tenant_id), instanceId: String(r.id), ...res });
  }
  return results;
}

export async function healthCheckInstance(tenantId: string, id: string) {
  const instance = await getInstance(tenantId, id);
  const epochAtStart = instanceEpoch.get(id) ?? 0;
  if (!instance.enabled || instance.desired_enabled === false) {
    await stopInstance(id).catch(() => undefined);
    const health = { status: 'disabled', checkedAt: new Date().toISOString(), error: null };
    await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
      id, tenantId, JSON.stringify(health),
    ]);
    return health;
  }
  const entry = runtimes.get(id);
  if (!entry?.proc.running) {
    // 进程缺失/崩溃：不再仅写 error，交给统一对账路径按期望态自动恢复（含退避）。
    const reconciled = await reconcilePluginInstance(tenantId, id);
    if (reconciled.status === 'recovered' || reconciled.status === 'running') {
      const h = { status: 'ok', checkedAt: new Date().toISOString(), error: null, recovered: reconciled.status === 'recovered' };
      await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
        id, tenantId, JSON.stringify(h),
      ]).catch(() => undefined);
      return h;
    }
    const state = await query<{ recovery_next_retry_at: Date | null; recovery_last_error: string | null; recovery_state: string }>(
      `SELECT recovery_next_retry_at, recovery_last_error, recovery_state FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
      [id, tenantId],
    ).catch(() => ({ rows: [] as Array<{ recovery_next_retry_at: Date | null; recovery_last_error: string | null; recovery_state: string }> }));
    const rr = state.rows[0];
    const health = {
      status: 'error', checkedAt: new Date().toISOString(), error: rr?.recovery_last_error ?? reconciled.error ?? '插件进程未运行',
      recovery: { state: rr?.recovery_state ?? 'failed', nextRetryAt: rr?.recovery_next_retry_at ? new Date(rr.recovery_next_retry_at).toISOString() : null },
    };
    if ((instanceEpoch.get(id) ?? 0) === epochAtStart) {
      await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
        id, tenantId, JSON.stringify(health),
      ]).catch(() => undefined);
    }
    return health;
  }
  let health: Record<string, unknown>;
  try {
    const res = (await entry.proc.request('health', {}, 5000, {healthProbe:true})) as Record<string, unknown>;
    const s = String(res?.status ?? 'ok');
    health = {
      status: s === 'ok' || s === 'degraded' || s === 'error' ? s : 'degraded',
      checkedAt: new Date().toISOString(),
      details: res?.details ?? null,
      error: null,
    };
    failureCounts.delete(id);
  } catch (err) {
    const count = (failureCounts.get(id) ?? 0) + 1;
    failureCounts.set(id, count);
    health = {
      status: 'error',
      checkedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message.slice(0, 300) : '健康检查失败',
    };
    if (count >= 2) {
      // 连续失败：停止旧进程后由统一对账在退避窗口外重启；若立即恢复成功，直接返回恢复后的健康态。
      await stopInstance(id);
      const reconciled = await reconcilePluginInstance(tenantId, id).catch(() => null);
      if (reconciled && (reconciled.status === 'recovered' || reconciled.status === 'running')) {
        const recoveredHealth = {
          status: 'ok',
          checkedAt: new Date().toISOString(),
          error: null,
          recovered: true,
        };
        await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
          id, tenantId, JSON.stringify(recoveredHealth),
        ]).catch(() => undefined);
        return recoveredHealth;
      }
    }
  }
  // R10：健康检查期间发生 stop/restart 时，旧检查结果不得覆盖新状态。
  if ((instanceEpoch.get(id) ?? 0) !== epochAtStart) return health;
  await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
    id, tenantId, JSON.stringify(health),
  ]);
  return health;
}

export async function restartInstance(tenantId: string, id: string) {
  await stopInstance(id);
  // 人工重启：重置失败计数，允许从 failed 状态恢复。
  await query(
    `UPDATE plugin_instances SET recovery_attempts=0, recovery_next_retry_at=NULL, recovery_state='pending', updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND enabled=true AND desired_enabled=true`,
    [id, tenantId],
  ).catch(() => undefined);
  try {
    await startInstance(tenantId, id);
    await markPluginRecovered(tenantId, id, true);
  } catch (err) {
    await recordPluginRecoveryFailure(tenantId, id, err);
    throw err;
  }
  return healthCheckInstance(tenantId, id);
}

let healthTimer: NodeJS.Timeout | null = null;
export function startPluginHealthLoop(intervalMs = 15_000): void {
  if (healthTimer) return;
  // 启动时立即对账一次（不等待首个 15s 周期），恢复所有期望启用但进程缺失的实例。
  void reconcileEnabledPlugins().catch(() => undefined);
  healthTimer = setInterval(() => {
    void (async () => {
      await reconcileEnabledPlugins().catch(() => undefined);
      const { rows } = await query(`SELECT tenant_id, id FROM plugin_instances WHERE enabled=true AND desired_enabled=true`).catch(() => ({ rows: [] }));
      for (const r of rows) {
        await healthCheckInstance(String(r.tenant_id), String(r.id)).catch(() => undefined);
      }
    })();
  }, intervalMs);
  healthTimer.unref?.();
}
export function stopPluginHealthLoop(): void {
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
}