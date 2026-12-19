import { createHash } from 'node:crypto';
import { readFile, readdir, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pluginManifestSchema,
  type PluginManifest,
} from '@companion/contracts';
import { getConfig } from '../config.js';
import { getPool, query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { callCapability } from '../capabilities/gateway.js';
import { getCapabilityRouteRow } from '../capability-routes/route-service.js';
import { extractZipSafely, readZipEntries } from './zip.js';
import { assertPluginRunnable, buildSandboxCommand, getSandboxStatus } from './sandbox.js';
import { PluginProcess } from './host.js';
import { resolveStoragePath, storeMedia } from '../media/media-service.js';
import { readFile as readFsFile } from 'node:fs/promises';
import { decryptConnectionSecret, getConnectionRow } from '../connections/connection-service.js';
import { ingestChannelEnvelope } from '../channels/channel-service.js';

const OWNER_COLUMNS =
  'id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions, created_at, deleted_at';
const INSTANCE_COLUMNS =
  'id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled, health, version, created_at, updated_at';

interface RuntimeEntry {
  instanceId: string;
  proc: PluginProcess;
  manifest: PluginManifest;
  trustLevel: 'first_party' | 'third_party';
  pluginDir: string;
  installationId: string;
  tenantId: string;
  allowedMediaIds: Set<string>;
  restarts: number;
}

const runtimes = new Map<string, RuntimeEntry>();
const failureCounts = new Map<string, number>();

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
          await query(
            `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, enabled)
             VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,false)
             ON CONFLICT (tenant_id, instance_key) DO NOTHING`,
            [newId(), tenantId, installationId, `builtin-${manifest.id}`, manifest.name],
          );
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
  const [installs, instances, bindings] = await Promise.all([
    query(
      `SELECT ${OWNER_COLUMNS} FROM plugin_installations WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC`,
      [tenantId],
    ),
    query(`SELECT ${INSTANCE_COLUMNS} FROM plugin_instances WHERE tenant_id=$1 ORDER BY created_at ASC`, [tenantId]),
    query(
      `SELECT b.id, b.tenant_id, b.plugin_instance_id, b.capability_key, b.route_id, b.created_at
       FROM plugin_route_bindings b WHERE b.tenant_id=$1`,
      [tenantId],
    ),
  ]);
  return {
    installations: camelRows(installs.rows).map((r) => ({
      ...r,
      manifest: typeof r.manifest === 'object' && r.manifest ? r.manifest : {},
    })),
    instances: camelRows(instances.rows).map((r) => ({
      ...r,
      running: runtimes.has(String(r.id)) && runtimes.get(String(r.id))!.proc.running,
    })),
    bindings: camelRows(bindings.rows),
    sandbox: getSandboxStatus(),
  };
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
    instance = camelRow(created.rows[0]!);
  }
  return { installation: result, instance };
}

/** 第三方 zip 安装：20MB 限、安全解压、manifest 校验；安装后待 owner 审批权限。 */
export async function installPluginZip(tenantId: string, zipBuffer: Buffer, actor: { userId: string; correlationId?: string | null }) {
  readZipEntries(zipBuffer); // 先做结构校验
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
        `SELECT id FROM plugin_installations WHERE tenant_id=$1 AND plugin_id=$2 AND version=$3`,
        [tenantId, manifest.id, manifest.version],
      );
      if (conflict.rows[0]) throw new AppError('PLUGIN_ALREADY_EXISTS', '该插件版本已安装');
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
  if (installation.trust_level === 'first_party') return true;
  const ap = installation.approved_permissions as Record<string, unknown> | null;
  if (!ap || typeof ap !== 'object') return false;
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
export async function startInstance(tenantId: string, instanceId: string): Promise<void> {
  if (runtimes.has(instanceId) && runtimes.get(instanceId)!.proc.running) return;
  const instance = await getInstance(tenantId, instanceId);
  const installation = await getInstallation(tenantId, String(instance.installation_id));
  const manifest = parseManifest(installation.manifest);
  const trustLevel = String(installation.trust_level) as 'first_party' | 'third_party';
  if (!isApproved(installation, manifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '插件权限尚未获所有者批准，不能启用');
  }
  const sandbox = assertPluginRunnable(manifest, trustLevel);
  const pluginDir = await resolvePluginDir(installation);
  const dataDir = instanceDataDir(tenantId, instanceId);
  const config = (instance.config ?? {}) as Record<string, unknown>;
  if (scanSensitiveRuntimeConfig(config)) {
    throw AppError.validation('插件配置不允许包含密钥/令牌等敏感字段');
  }
  const token = newId();
  const allowedMediaIds = new Set<string>();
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
    runtimes.set(instanceId, {
      instanceId,
      proc,
      manifest,
      trustLevel,
      pluginDir,
      installationId: String(installation.id),
      tenantId,
      allowedMediaIds,
      restarts: 0,
    });
    failureCounts.delete(instanceId);
    await query(
      `UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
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
    const message = err instanceof Error ? err.message.slice(0, 300) : '启动失败';
    await query(
      `UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
      [instanceId, tenantId, JSON.stringify({ status: 'error', checkedAt: new Date().toISOString(), error: message })],
    ).catch(() => undefined);
    throw new AppError('PLUGIN_INSTALL_INVALID', `插件实例启动失败：${message}`);
  }
}

export async function stopInstance(instanceId: string): Promise<void> {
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

/** 插件→宿主 RPC 的唯一入口：严格校验能力声明 + 路由绑定 + 媒体归属。 */
async function handleHostRequest(
  entry: RuntimeEntry,
  method: string,
  params: Record<string, unknown>,
  hostContext: Record<string, unknown> = {},
): Promise<unknown> {
  const { tenantId, manifest, trustLevel } = entry;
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
    const actor = actorFromHostContext(hostContext);
    if (!actor) throw new AppError('POLICY_DENIED', '插件能力调用缺少可信用户/伙伴上下文');
    await query(
      `SELECT 1 FROM users u JOIN agents a ON a.tenant_id=u.tenant_id AND a.deleted_at IS NULL
       WHERE u.tenant_id=$1 AND u.id=$2 AND u.disabled_at IS NULL AND a.id=$3`,
      [tenantId, actor.userId, actor.agentId],
    ).then((r) => {
      if (!r.rows[0]) throw new AppError('POLICY_DENIED', '插件能力调用上下文不属于当前租户');
    });
    let binding = await query(
      `SELECT route_id FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key=$3`,
      [tenantId, entry.instanceId, capabilityKey],
    );
    if (!binding.rows[0]) {
      // null 绑定表示“使用系统默认路由”：按当前租户该能力的默认启用路由回退，而不是直接判死。
      const fallback = await query<{ id: string }>(
        `SELECT id FROM capability_routes
         WHERE tenant_id=$1 AND capability_key=$2 AND enabled=true AND deleted_at IS NULL
         ORDER BY is_default DESC, updated_at DESC LIMIT 1`,
        [tenantId, capabilityKey],
      );
      if (fallback.rows[0]) binding = { rows: [{ route_id: fallback.rows[0].id }] } as never;
    }
    if (!binding.rows[0]) {
      throw new AppError('POLICY_DENIED', `插件能力 ${capabilityKey} 尚未绑定路由且无系统默认路由`);
    }
    const res = await callCapability(
      tenantId,
      {
        userId: actor.userId,
        agentId: actor.agentId,
        source: 'plugin',
        pluginInstanceId: entry.instanceId,
        routeId: String(binding.rows[0].route_id),
        correlationId: null,
      },
      capabilityKey,
      params.input,
      { recordUsage: true },
    );
    return { output: res.output, meta: res.meta };
  }
  if (method === 'media.get') {
    const mediaId = String(params.mediaId ?? '');
    if (!mediaId) throw AppError.validation('缺少 mediaId');
    const actor = actorFromHostContext(hostContext);
    if (trustLevel === 'third_party') {
      if (!entry.allowedMediaIds.has(mediaId)) throw new AppError('POLICY_DENIED', '第三方插件只能读取本次调用传入的媒体');
    } else {
      if (!actor) throw new AppError('POLICY_DENIED', '第一方插件读取媒体缺少可信用户上下文');
      const owned = await query(
        `SELECT id FROM media_objects WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND deleted_at IS NULL`,
        [mediaId, tenantId, actor.userId],
      );
      if (!owned.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或无权访问');
    }
    const row = await query(
      `SELECT id FROM media_objects WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
      [mediaId, tenantId],
    );
    if (!row.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '媒体不存在或已删除');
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
    if (method === 'config.get') return {};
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
  entry.allowedMediaIds.add(params.mediaRef.mediaId);
  try {
    const timeoutMs = Math.min(entry.manifest.permissions.maxExecutionMs ?? 60_000, 90_000);
    const raw = (await entry.proc.request(
      'process',
      { ...params, deadlineMs: timeoutMs },
      timeoutMs + 1000,
      { userId: params.actor.userId, agentId: params.actor.agentId },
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
  } finally {
    entry.allowedMediaIds.delete(params.mediaRef.mediaId);
  }
}

export async function executeWithInstance(
  tenantId: string,
  instanceId: string,
  params: { invocationId: string; actionKind?: string; payload: Record<string, unknown>; deadlineMs?: number; context?: Record<string, unknown> },
) {
  if (!runtimes.get(instanceId)?.proc.running) await startInstance(tenantId, instanceId);
  const entry = runtimes.get(instanceId);
  if (!entry) throw new AppError('PLUGIN_NOT_FOUND', '插件实例未运行');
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
  const raw = (await entry.proc.request(
    'execute',
    { ...params, deadlineMs: timeoutMs },
    timeoutMs + 1000,
    params.context ?? {},
  )) as Record<string, unknown>;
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
  },
  actor: { userId: string; correlationId?: string | null },
) {
  const installation = await getInstallation(tenantId, input.installationId);
  const manifest = parseManifest(installation.manifest);
  if (!isApproved(installation, manifest)) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '请先批准插件权限');
  }
  if (scanSensitiveRuntimeConfig(input.config)) {
    throw AppError.validation('插件配置不允许包含密钥/令牌等敏感字段');
  }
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
  const inserted = await query(
    `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,false) RETURNING ${INSTANCE_COLUMNS}`,
    [
      id,
      tenantId,
      input.installationId,
      input.instanceKey,
      input.displayName,
      JSON.stringify(input.config),
      JSON.stringify(input.platformBinding),
    ],
  );
  if (input.enabled) {
    try {
      await startInstance(tenantId, id);
      await query(`UPDATE plugin_instances SET enabled=true WHERE id=$1 AND tenant_id=$2`, [id, tenantId]);
    } catch (err) {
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
  if (input.platformBinding) {
    if (Object.keys(input.platformBinding).length > 0 && (installation.trust_level !== 'first_party' || manifest.kind !== 'input_channel')) {
      throw AppError.validation('仅受信任渠道插件可设置 platformBinding');
    }
  }
  const nextEnabled = input.enabled ?? Boolean(current.enabled);
  if (nextEnabled && !input.enabled && !runtimes.has(id)) {
    // 保持原状
  }
  if (input.enabled === true) {
    await startInstance(tenantId, id);
    if (input.config) {
      // 热更新配置（非敏感）
      await runtimes.get(id)?.proc.request('configure', { config: input.config }, 5000).catch(() => undefined);
    }
  }
  if (input.enabled === false) await stopInstance(id);
  const updated = await query(
    `UPDATE plugin_instances SET
       display_name = COALESCE($4, display_name),
       config = COALESCE($5::jsonb, config),
       platform_binding = COALESCE($6::jsonb, platform_binding),
       enabled = $7,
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
  if (!updated.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '插件实例已被修改，请刷新后重试');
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
      metadata: {},
    });
  });
  return { ok: true };
}

export async function setInstanceBindings(
  tenantId: string,
  instanceId: string,
  bindings: Array<{ capabilityKey: string; routeId: string | null }>,
  actor: { userId: string; correlationId?: string | null },
) {
  const instance = await getInstance(tenantId, instanceId);
  const installation = await getInstallation(tenantId, String(instance.installation_id));
  const manifest = parseManifest(installation.manifest);
  const declared = new Set(manifest.requires.capabilities.map((c) => c.key));
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`plugin-bindings:${tenantId}:${instanceId}`]);
    const nextRows: Array<{ capabilityKey: string; routeId: string }> = [];
    for (const b of bindings) {
      if (!declared.has(b.capabilityKey as never)) {
        throw AppError.validation(`插件未声明能力 ${b.capabilityKey}`);
      }
      if (!b.routeId) continue; // null 表示使用系统默认（不建立绑定，由调用方/宿主回退）
      const route = await getCapabilityRouteRow(tenantId, b.routeId);
      if (!route) throw new AppError('ROUTE_NOT_CONFIGURED', '绑定的路由不存在');
      if (route.capability_key !== b.capabilityKey) throw AppError.validation('路由能力与绑定能力不一致');
      nextRows.push({ capabilityKey: b.capabilityKey, routeId: b.routeId });
    }
    await client.query(`DELETE FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instanceId]);
    for (const r of nextRows) {
      await client.query(
        `INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [newId(), tenantId, instanceId, r.capabilityKey, r.routeId],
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
      metadata: { bindings: nextRows.map((r) => r.capabilityKey) },
    });
  });
  return { ok: true, bindings };
}

export async function healthCheckInstance(tenantId: string, id: string) {
  const instance = await getInstance(tenantId, id);
  const entry = runtimes.get(id);
  if (!instance.enabled) {
    await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
      id,
      tenantId,
      JSON.stringify({ status: 'disabled', checkedAt: new Date().toISOString(), error: null }),
    ]);
    return { status: 'disabled', checkedAt: new Date().toISOString(), error: null };
  }
  let health: Record<string, unknown>;
  if (!entry?.proc.running) {
    health = { status: 'error', checkedAt: new Date().toISOString(), error: '插件进程未运行' };
  } else {
    try {
      const res = (await entry.proc.request('health', {}, 5000)) as Record<string, unknown>;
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
        const next = Math.min(10, Math.pow(2, Math.min(count - 2, 3)));
        await stopInstance(id);
        setTimeout(() => {
          startInstance(tenantId, id).catch(() => undefined);
        }, next * 1000).unref?.();
      }
    }
  }
  await query(`UPDATE plugin_instances SET health=$3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2`, [
    id,
    tenantId,
    JSON.stringify(health),
  ]);
  return health;
}

export async function restartInstance(tenantId: string, id: string) {
  await stopInstance(id);
  await startInstance(tenantId, id);
  return healthCheckInstance(tenantId, id);
}

let healthTimer: NodeJS.Timeout | null = null;
export function startPluginHealthLoop(intervalMs = 15_000): void {
  if (healthTimer) return;
  healthTimer = setInterval(() => {
    void (async () => {
      const { rows } = await query(`SELECT tenant_id, id FROM plugin_instances WHERE enabled=true`).catch(() => ({ rows: [] }));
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