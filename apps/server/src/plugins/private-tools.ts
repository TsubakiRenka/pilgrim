import { livePrefix,invokeSpace,dispatchSpace } from '../connections/qzone-service.js';
import { query } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { hashArguments, stableStringify } from '../lib/crypto.js';
import { assertJsonSchemaInput } from '../lib/json-schema.js';
import { executeSubjectPluginAction, listToolCapableInstances, type ToolCapableInstance } from './manager.js';
import { evaluatePluginPermission } from './permission-service.js';
import {
  assertLiveApproval,
  reserve,
  receipt,
  operationDigest,
  type Owner,
  type Operation,
  type Data,
  type Receipt,
} from './private-ledger.js';
import { qzoneAdapter, qKey, routeFor, type PrivateCall } from './controlled-bridge.js';

const builtin = new Set(['web.fetch_readonly', 'communication.voice', 'expression.play', 'device.status']);
export function selectTools(instances: ToolCapableInstance[]) {
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  const tools = [];
  for (const i of instances) {
    if (!i.enabled || i.manifest.kind !== 'tool' || i.trustLevel !== 'third_party') continue;
    for (const t of i.manifest.provides?.tools ?? []) {
      if (t.name.startsWith(livePrefix) || builtin.has(t.name) || !/^[a-z][a-z0-9_.-]{1,119}$/.test(t.name)) continue;
      if (seen.has(t.name)) duplicates.add(t.name);
      seen.add(t.name);
      const declarations = i.manifest.capabilityDeclarations?.filter((c) => c.key === t.name) ?? [];
      const cap = declarations[0];
      if (
        declarations.length !== 1 ||
        !cap ||
        !['implemented', 'partial'].includes(cap.implementationStatus) ||
        cap.accessType === 'resource' ||
        (cap.accessType === 'read') !== (t.riskLevel === 'read_only')
      )
        continue;
      const schema = t.inputSchema as Data;
      if (schema?.type !== 'object' || schema.additionalProperties !== false) continue;
      const q = i.manifest.id === 'pilgrim-qzone';
      if (
        t.name.startsWith('qzone.') !== q ||
        t.name.startsWith('workspace.') !== (i.manifest.id === 'pilgrim-workspace')
      )
        continue;
      if (
        q &&
        (!i.manifest.permissions.capabilities.includes(qKey as never) ||
          !i.manifest.requires.capabilities.some((c) => c.key === qKey))
      )
        continue;
      tools.push({ i, t, cap, q, schema, write: cap.accessType === 'write' });
    }
  }
  return tools.filter((x) => !duplicates.has(x.t.name));
}
type Tool = ReturnType<typeof selectTools>[number];
export function checkArgs(schema: Data, args: Data) {
  if (
    !args ||
    Array.isArray(args) ||
    typeof args !== 'object' ||
    JSON.stringify(args).length > 16384 ||
    Object.keys(args).some(
      (k) =>
        !Object.hasOwn(schema.properties ?? {}, k) ||
        [
          'operationId',
          'operationDigest',
          'invocationId',
          'approvalConfirmed',
          'confirm',
          '__proto__',
          'constructor',
          'prototype',
          'credentials',
          'baseUrl',
          'url',
          'token',
          'userId',
          'agentId',
          'tenantId',
        ].includes(k),
    )
  )
    throw AppError.validation('参数未声明或包含宿主控制字段');
  assertJsonSchemaInput(schema, args);
}

async function authorize(o: Owner, tool: Tool, approved = false) {
  const { i, t, write, q } = tool;
  const row = (
    await query(
      `SELECT i.config,i.version,p.checksum,b.id AS bridge_binding,b.mode,b.route_id,
      (SELECT jsonb_agg(jsonb_build_array(s.id,s.version,s.mode) ORDER BY s.id)
       FROM plugin_social_policies s WHERE s.tenant_id=i.tenant_id AND s.plugin_instance_id=i.id
        AND s.action IN ($6,'*')) AS policies
    FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
    JOIN users u ON u.tenant_id=i.tenant_id AND u.role='owner' AND u.id=$2 AND u.disabled_at IS NULL
    JOIN agents a ON a.tenant_id=i.tenant_id AND a.id=$3 AND a.deleted_at IS NULL
    LEFT JOIN plugin_route_bindings b ON b.tenant_id=i.tenant_id AND b.plugin_instance_id=i.id
       AND b.capability_key='op.qzone.bridge' AND b.task_purpose=''
    WHERE i.tenant_id=$1 AND i.id=$4 AND i.installation_id=$5 AND i.enabled AND i.desired_enabled
       AND p.deleted_at IS NULL AND p.approved_permissions ? 'capabilities'`,
      [o.tenantId, o.userId, o.agentId, i.instanceId, i.installationId, t.name],
    )
  ).rows[0];
  if (!row || (q && (row.mode !== 'default' || row.route_id)))
    throw AppError.forbidden('请检查启用状态及桥接授权');
  if (row.policies?.some((r: unknown[]) => r[2] === 'draft')) throw AppError.forbidden('仅草稿策略不执行插件');
  const permission = await evaluatePluginPermission({
    tenantId: o.tenantId,
    agentId: o.agentId,
    pluginInstanceId: i.instanceId,
    capabilityKey: t.name,
    subjectType: 'owner',
    subjectRef: o.userId,
    context: {
      mode: 'interactive',
      isOwner: true,
      userId: o.userId,
      agentId: o.agentId,
      approvalConfirmed: approved,
    },
  });
  if (!permission.allowed && !permission.requiresApproval) throw AppError.forbidden('插件未授权或已停用');
  const action = t.name,
    instanceId = i.instanceId,
    installationId = i.installationId;
  const route = q ? routeFor({ ...o, instanceId, installationId, action }) : null;
  return {
    action,
    instanceId,
    installationId,
    binding: hashArguments({ row, route }),
    needsApproval: write || permission.requiresApproval,
    config: row.config,
  };
}

export async function discoverPrivate(o: Owner, instances: ToolCapableInstance[]) {
  const out = [];
  for (const tool of selectTools(instances)) {
    try {
      const binding = await authorize(o, tool);
      out.push({
        name: tool.t.name,
        label: tool.cap.title,
        description: '主人私聊专用，须明确调用，当前仅受控验证。',
        impactLevel: binding.needsApproval ? ('local_reversible' as const) : ('read_only' as const),
        source: 'plugin' as const,
        plugin: true,
        pluginInstanceId: tool.i.instanceId,
        pluginRuntimeRunning: tool.i.runtimeRunning,
        channelAllowed: true,
        available: true,
        unavailableReason: null,
        inputHint: JSON.stringify(tool.schema),
        privateOnly: true,
      });
    } catch {
      /* Missing grants, expired bindings and unavailable state are invisible. */
    }
  }
  return out;
}
async function resolve(o: Owner, action: string, args: Data, approved = false) {
  const tool = selectTools(await listToolCapableInstances(o.tenantId)).find((x) => x.t.name === action);
  if (!tool) throw AppError.forbidden('工具未启用、重名或不可用');
  checkArgs(tool.schema, args);
  const b = await authorize(o, tool, approved);
  if (tool.q && Array.isArray(args.mediaIds) && args.mediaIds.length) {
    if (!args.mediaIds.every(isUuid)) throw AppError.forbidden('无效的图片引用');
    const media = await query(
      `SELECT id FROM media_objects WHERE tenant_id=$1 AND user_id=$2 AND id=ANY($3::uuid[])
      AND agent_id=$4 AND kind='image' AND mime LIKE 'image/%' AND deleted_at IS NULL`,
      [o.tenantId, o.userId, args.mediaIds, o.agentId],
    );
    if (media.rowCount !== args.mediaIds.length) throw AppError.forbidden('图片不存在、重复或未授权');
  }
  return { tool, b };
}
// Activation and the process queue can outlive a permission grant.
export async function recheckPrivateDispatch(
  tenantId: string,
  instanceId: string,
  params: {
    invocationId: string;
    actionKind?: string;
    payload: Data;
    context?: Data;
  },
) {
  const ctx = params.context,
    op = ctx?.privateCall as PrivateCall;
  if (
    !op ||
    ctx?.isOwner !== true ||
    ctx.permissionMode !== 'interactive' ||
    ctx.channel !== 'web' ||
    ctx.visibilityScope !== 'private' ||
    op.tenantId !== tenantId ||
    op.instanceId !== instanceId ||
    op.userId !== ctx.userId ||
    op.agentId !== ctx.agentId ||
    op.id !== params.invocationId ||
    op.action !== params.actionKind ||
    op.installationId !== ctx.installationId ||
    operationDigest(op.action, op.args) !== op.digest
  )
    throw AppError.forbidden();
  const approved = ctx.approvalConfirmed === true;
  const { tool, b } = await resolve(op, op.action, op.args, approved);
  const args = tool.q && tool.write ? { ...op.args, confirm: true } : op.args;
  if (
    b.binding !== op.binding ||
    b.instanceId !== instanceId ||
    b.installationId !== op.installationId ||
    tool.write !== op.write ||
    (!approved && b.needsApproval) ||
    stableStringify({ args }) !== stableStringify(params.payload)
  )
    throw AppError.forbidden();
  if (approved) await assertLiveApproval(op);
  const ms = op.until - Date.now();
  if (ms <= 0) throw AppError.forbidden('请求已超时，未发送');
  return ms;
}
async function send(op: Operation, approved: boolean): Promise<Receipt> {
  const { tool, b } = await resolve(op, op.action, op.args, approved);
  if (
    b.binding !== op.binding ||
    b.instanceId !== op.instanceId ||
    b.installationId !== op.installationId ||
    (!approved && b.needsApproval) ||
    operationDigest(op.action, op.args) !== op.digest
  )
    throw AppError.forbidden();
  const call: PrivateCall = { ...op, write: tool.write, until: Date.now() + 15000, used: new Set() };
  const args = tool.q && tool.write ? { ...op.args, confirm: true } : op.args;
  const result = await executeSubjectPluginAction(op.tenantId, op.instanceId, {
    invocationId: op.id,
    actionKind: op.action,
    payload: { args },
    deadlineMs: 15000,
    context: {
      tenantId: op.tenantId,
      agentId: op.agentId,
      userId: op.userId,
      isOwner: true,
      subjectType: 'owner',
      subjectRef: op.userId,
      installationId: op.installationId,
      permissionMode: 'interactive',
      channel: 'web',
      visibilityScope: 'private',
      approvalConfirmed: approved,
      privateCall: call,
    },
  });
  if (JSON.stringify(result.outputSummary).length > 262144) throw AppError.validation('工具输出过大');
  return {
    ...result,
    outputSummary: {
      ...result.outputSummary,
      externalData: true,
      simulated: tool.q || tool.i.manifest.id === 'pilgrim-workspace',
    },
  };
}
export async function dispatchApproved(op: Operation): Promise<Receipt> {
  try {
    if(op.action.startsWith(livePrefix))return await dispatchSpace(op);
    return await send(op, true);
  } catch (e) {
    if (
      e instanceof AppError &&
      ['POLICY_DENIED', 'FORBIDDEN', 'VALIDATION_ERROR', 'PLUGIN_NOT_ALLOWED', 'APPROVAL_REQUIRED'].includes(
        e.code,
      )
    )
      return { status: 'failed', errorCode: e.code, outputSummary: {} };
    throw e;
  }
}
export async function invokePrivate(o: Owner, action: string, args: Data, requestKey: string) {
  if(action.startsWith(livePrefix))return invokeSpace(o,action,args,requestKey);
  const { b } = await resolve(o, action, args);
  if (b.needsApproval) {
    const r = await reserve(o, b, args, requestKey);
    return receipt(o, r.id);
  }
  const id = newId();
  const result = await send({ ...o, ...b, id, action, args, digest: operationDigest(action, args) }, false);
  return { id, state: result.status, result };
}

export async function handleQzone(
  tenantId: string,
  instanceId: string,
  installationId: string,
  ctx: Data,
  raw: unknown,
) {
  const op = ctx.privateCall as PrivateCall;
  if (
    !op ||
    ctx.permissionMode !== 'interactive' ||
    ctx.isOwner !== true ||
    ctx.channel !== 'web' ||
    ctx.visibilityScope !== 'private' ||
    op.tenantId !== tenantId ||
    op.instanceId !== instanceId ||
    op.installationId !== installationId ||
    op.userId !== ctx.userId ||
    op.agentId !== ctx.agentId ||
    (op.write && ctx.approvalConfirmed !== true)
  )
    throw AppError.forbidden();
  const { tool, b } = await resolve(op, op.action, op.args, ctx.approvalConfirmed === true);
  if (
    !tool.q ||
    b.binding !== op.binding ||
    b.instanceId !== instanceId ||
    b.installationId !== installationId ||
    (b.needsApproval && ctx.approvalConfirmed !== true)
  )
    throw AppError.forbidden();
  return qzoneAdapter(op, raw, b.config);
}
