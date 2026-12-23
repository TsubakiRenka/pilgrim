import type {
  CapabilityDescriptorDTO,
  OperationCapabilityDTO,
  OperationRiskLevel,
} from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { assertJsonSchemaInput } from '../lib/json-schema.js';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import {
  buildConnectionAuthRequest,
  decryptConnectionSecret,
  getConnectionRow,
  mustGetConnection,
  type ConnectionRecord,
} from '../connections/connection-service.js';
import { findActiveConsent } from '../privacy/consent-service.js';

const OP_KEY_RE = /^op\.[a-z0-9][a-z0-9_.-]{0,115}$/;
const MAX_RESPONSE_BYTES = 1024 * 1024;

interface OperationRow {
  id: string;
  tenant_id: string;
  capability_key: string;
  schema_version: number;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  risk_level: OperationRiskLevel;
  method: string;
  path_template: string;
  query_template: Record<string, string>;
  body_template: unknown;
  body_mapping: Record<string, string>;
  response_mapping: Record<string, string> | null;
  consent_scope: string | null;
  data_categories: string[];
  allowed_hosts: string[];
  enabled: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function toDTO(row: OperationRow): OperationCapabilityDTO {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    capabilityKey: row.capability_key,
    schemaVersion: row.schema_version,
    title: row.title,
    description: row.description,
    inputSchema: row.input_schema ?? {},
    outputSchema: row.output_schema ?? {},
    riskLevel: row.risk_level,
    method: row.method as OperationCapabilityDTO['method'],
    pathTemplate: row.path_template,
    queryTemplate: row.query_template ?? {},
    bodyTemplate: (row.body_template ?? null) as Record<string, unknown> | null,
    bodyMapping: row.body_mapping ?? {},
    responseMapping: row.response_mapping,
    consentScope: row.consent_scope as OperationCapabilityDTO['consentScope'],
    dataCategories: row.data_categories ?? [],
    allowedHosts: row.allowed_hosts ?? [],
    enabled: row.enabled,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listOperationCapabilities(tenantId: string): Promise<OperationCapabilityDTO[]> {
  const { rows } = await query<OperationRow>(
    `SELECT * FROM operation_capabilities WHERE tenant_id=$1 ORDER BY capability_key ASC`,
    [tenantId],
  );
  return rows.map(toDTO);
}

export async function getOperationCapability(tenantId: string, keyOrId: string): Promise<OperationCapabilityDTO | null> {
  const { rows } = await query<OperationRow>(
    isUuid(keyOrId)
      ? `SELECT * FROM operation_capabilities WHERE tenant_id=$1 AND (capability_key=$2 OR id=$2::uuid) LIMIT 1`
      : `SELECT * FROM operation_capabilities WHERE tenant_id=$1 AND capability_key=$2 LIMIT 1`,
    [tenantId, keyOrId],
  );
  return rows[0] ? toDTO(rows[0]) : null;
}

export async function mustGetOperationCapability(tenantId: string, key: string): Promise<OperationCapabilityDTO> {
  const op = await getOperationCapability(tenantId, key);
  if (!op) throw new AppError('CAPABILITY_NOT_FOUND', `操作能力 ${key} 未登记`);
  return op;
}

function assertDefinition(input: {
  capabilityKey?: string;
  pathTemplate?: string;
  allowedHosts?: string[];
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  enabled?: boolean;
}) {
  if (input.capabilityKey !== undefined && !OP_KEY_RE.test(input.capabilityKey)) {
    throw AppError.validation('操作能力 key 必须以 op. 开头');
  }
  if (input.pathTemplate !== undefined) {
    const p = input.pathTemplate;
    if (!p.startsWith('/') || p.startsWith('//') || p.includes('..') || /[\s\\]/.test(p)) {
      throw AppError.validation('pathTemplate 必须是以 / 开头的受限相对路径');
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.includes('?')) {
      throw AppError.validation('pathTemplate 不允许绝对 URL 或查询串，查询参数请使用 queryTemplate');
    }
  }
  for (const [name, schema] of [
    ['inputSchema', input.inputSchema],
    ['outputSchema', input.outputSchema],
  ] as const) {
    if (schema !== undefined) {
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        throw AppError.validation(`${name} 必须是 JSON Schema 对象`);
      }
      if (schema.type && schema.type !== 'object') {
        throw AppError.validation(`${name}.type 必须为 object`);
      }
    }
  }
  if (input.allowedHosts !== undefined) {
    if (input.enabled !== false && input.allowedHosts.length === 0) {
      throw AppError.validation('操作能力至少需要声明一个 allowedHosts 主机白名单');
    }
    for (const host of input.allowedHosts) {
      if (!/^[a-z0-9.-]+$/i.test(host) || host.includes('..')) throw AppError.validation(`非法主机名：${host}`);
    }
  }
}

export async function createOperationCapability(
  tenantId: string,
  input: {
    capabilityKey: string;
    schemaVersion: number;
    title: string;
    description: string;
    riskLevel: OperationRiskLevel;
    method: string;
    pathTemplate: string;
    queryTemplate: Record<string, string>;
    bodyTemplate?: Record<string, unknown> | null;
    bodyMapping: Record<string, string>;
    responseMapping?: Record<string, string> | null;
    inputSchema: Record<string, unknown>;
    outputSchema: Record<string, unknown>;
    consentScope?: string | null;
    dataCategories: string[];
    allowedHosts: string[];
    enabled: boolean;
  },
  actor: { userId: string; correlationId?: string | null },
): Promise<OperationCapabilityDTO> {
  assertDefinition(input);
  const id = newId();
  return withTransaction(async (client) => {
    const dup = await client.query(
      `SELECT id FROM operation_capabilities WHERE tenant_id=$1 AND capability_key=$2`,
      [tenantId, input.capabilityKey],
    );
    if (dup.rows[0]) throw AppError.conflict('PLUGIN_ALREADY_EXISTS', `操作能力 ${input.capabilityKey} 已存在`);
    const { rows } = await client.query<OperationRow>(
      `INSERT INTO operation_capabilities(
         id, tenant_id, capability_key, schema_version, title, description, input_schema, output_schema,
         risk_level, method, path_template, query_template, body_template, body_mapping, response_mapping,
         consent_scope, data_categories, allowed_hosts, enabled
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17::jsonb,$18::jsonb,$19)
       RETURNING *`,
      [
        id,
        tenantId,
        input.capabilityKey,
        input.schemaVersion,
        input.title,
        input.description,
        JSON.stringify(input.inputSchema),
        JSON.stringify(input.outputSchema),
        input.riskLevel,
        input.method.toUpperCase(),
        input.pathTemplate,
        JSON.stringify(input.queryTemplate),
        input.bodyTemplate === undefined ? null : JSON.stringify(input.bodyTemplate),
        JSON.stringify(input.bodyMapping),
        input.responseMapping === undefined ? null : JSON.stringify(input.responseMapping),
        input.consentScope ?? null,
        JSON.stringify(input.dataCategories),
        JSON.stringify(input.allowedHosts),
        input.enabled,
      ],
    );
    const op = toDTO(rows[0]!);
    await appendEvent(client, {
      tenantId,
      correlationId: actor.correlationId ?? null,
      eventType: 'operation_capability.created',
      aggregateType: 'operation_capability',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `op-created:${id}`,
      payload: { capabilityKey: op.capabilityKey, riskLevel: op.riskLevel },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'operation_capability.create',
      targetType: 'operation_capability',
      targetId: id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { capabilityKey: op.capabilityKey, riskLevel: op.riskLevel, allowedHosts: op.allowedHosts },
    });
    return op;
  });
}

export async function updateOperationCapability(
  tenantId: string,
  key: string,
  input: Record<string, unknown> & { expectedVersion: number },
  actor: { userId: string; correlationId?: string | null },
): Promise<OperationCapabilityDTO> {
  assertDefinition({
    pathTemplate: typeof input.pathTemplate === 'string' ? input.pathTemplate : undefined,
    allowedHosts: Array.isArray(input.allowedHosts) ? input.allowedHosts.map(String) : undefined,
    inputSchema: input.inputSchema as Record<string, unknown> | undefined,
    outputSchema: input.outputSchema as Record<string, unknown> | undefined,
    enabled: typeof input.enabled === 'boolean' ? input.enabled : undefined,
  });
  const current = await mustGetOperationCapability(tenantId, key);
  if (current.version !== input.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '操作能力已被修改，请刷新后重试');
  }
  const next = {
    ...current,
    ...input,
    capabilityKey: current.capabilityKey,
    version: current.version + 1,
  } as OperationCapabilityDTO;
  assertDefinition(next);
  return withTransaction(async (client) => {
    const { rows } = await client.query<OperationRow>(
      `UPDATE operation_capabilities SET
         schema_version=$4, title=$5, description=$6, input_schema=$7::jsonb, output_schema=$8::jsonb,
         risk_level=$9, method=$10, path_template=$11, query_template=$12::jsonb, body_template=$13::jsonb,
         body_mapping=$14::jsonb, response_mapping=$15::jsonb, consent_scope=$16, data_categories=$17::jsonb,
         allowed_hosts=$18::jsonb, enabled=$19, version=version+1, updated_at=now()
       WHERE tenant_id=$1 AND capability_key=$2 AND version=$3
       RETURNING *`,
      [
        tenantId,
        key,
        input.expectedVersion,
        next.schemaVersion,
        next.title,
        next.description,
        JSON.stringify(next.inputSchema),
        JSON.stringify(next.outputSchema),
        next.riskLevel,
        String(next.method).toUpperCase(),
        next.pathTemplate,
        JSON.stringify(next.queryTemplate ?? {}),
        next.bodyTemplate == null ? null : JSON.stringify(next.bodyTemplate),
        JSON.stringify(next.bodyMapping ?? {}),
        next.responseMapping == null ? null : JSON.stringify(next.responseMapping),
        next.consentScope ?? null,
        JSON.stringify(next.dataCategories ?? []),
        JSON.stringify(next.allowedHosts ?? []),
        next.enabled,
      ],
    );
    if (!rows[0]) throw AppError.conflict('VERSION_CONFLICT', '操作能力版本冲突');
    await appendEvent(client, {
      tenantId,
      correlationId: actor.correlationId ?? null,
      eventType: 'operation_capability.updated',
      aggregateType: 'operation_capability',
      aggregateId: current.id,
      aggregateVersion: next.version,
      idempotencyKey: `op-updated:${current.id}:${next.version}`,
      payload: { capabilityKey: key, riskLevel: next.riskLevel, enabled: next.enabled },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'operation_capability.update',
      targetType: 'operation_capability',
      targetId: current.id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { capabilityKey: key, enabled: next.enabled },
    });
    return toDTO(rows[0]);
  });
}

export async function deleteOperationCapability(
  tenantId: string,
  key: string,
  actor: { userId: string; correlationId?: string | null },
): Promise<void> {
  const current = await mustGetOperationCapability(tenantId, key);
  await withTransaction(async (client) => {
    await client.query(`DELETE FROM operation_capabilities WHERE tenant_id=$1 AND id=$2`, [tenantId, current.id]);
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'operation_capability.delete',
      targetType: 'operation_capability',
      targetId: current.id,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { capabilityKey: key },
    });
  });
}

export function operationToDescriptor(op: OperationCapabilityDTO, configured = false): CapabilityDescriptorDTO {
  const enabled = configured;
  return {
    capabilityKey: op.capabilityKey,
    schemaVersion: String(op.schemaVersion),
    title: op.title,
    description: op.description,
    inputSchema: op.inputSchema,
    outputSchema: op.outputSchema,
    streaming: false,
    consentScope: (op.consentScope ?? 'web.fetch') as CapabilityDescriptorDTO['consentScope'],
    dataCategories: op.dataCategories,
    allowedAdapters: ['http_operation'],
    timeoutMs: 15_000,
    costUnit: 'operation_request',
    trustLevel: 'first_party',
    configured,
    available: configured && op.enabled,
    defaultRoute: null,
    ...(({ riskLevel: op.riskLevel, method: op.method, allowedHosts: op.allowedHosts, source: 'operation' }) as Record<
      string,
      unknown
    >),
  };
}

function primitiveField(input: Record<string, unknown>, key: string): unknown {
  if (!(key in input)) throw AppError.validation(`缺少模板变量对应的输入字段：${key}`);
  const v = input[key];
  if (v !== null && typeof v === 'object') throw AppError.validation(`模板变量 ${key} 只能是基础类型`);
  return v;
}

function renderString(template: string, input: Record<string, unknown>, encode: boolean): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, key: string) => {
    const v = primitiveField(input, key);
    const str = v === null || v === undefined ? '' : String(v);
    return encode ? encodeURIComponent(str) : str;
  });
}

function renderJsonValue(template: unknown, input: Record<string, unknown>): unknown {
  if (typeof template === 'string') {
    const exact = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(template);
    if (exact) return primitiveField(input, exact[1]!);
    return renderString(template, input, false);
  }
  if (Array.isArray(template)) return template.map((v) => renderJsonValue(v, input));
  if (template && typeof template === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template as Record<string, unknown>)) {
      out[k] = renderJsonValue(v, input);
    }
    return out;
  }
  return template;
}

export function buildOperationRequest(
  op: Pick<OperationCapabilityDTO, 'method' | 'pathTemplate' | 'queryTemplate' | 'bodyTemplate' | 'bodyMapping' | 'allowedHosts'>,
  conn: Pick<ConnectionRecord, 'base_url' | 'connection_key' | 'data_policy'>,
  rawInput: Record<string, unknown>,
): { url: URL; method: string; body?: string; headers: Record<string, string> } {
  const baseRaw = conn.base_url;
  if (!baseRaw) throw AppError.validation('http_operation 连接缺少 Base URL');
  let base: URL;
  try {
    base = new URL(baseRaw);
  } catch {
    throw AppError.validation('连接 Base URL 非法');
  }
  const allowed = new Set(op.allowedHosts.map((h) => h.toLowerCase()));
  if (allowed.size === 0 || !allowed.has(base.hostname.toLowerCase())) {
    throw new AppError('POLICY_DENIED', `连接主机 ${base.hostname} 不在操作能力 allowedHosts 白名单中`);
  }
  const renderedPath = renderString(op.pathTemplate, rawInput, true);
  const basePath = base.pathname.replace(/\/+$/, '');
  const url = new URL(base.href);
  url.pathname = `${basePath}${renderedPath}`.replace(/\/{2,}/g, '/');
  url.search = '';
  for (const [qKey, qTpl] of Object.entries(op.queryTemplate ?? {})) {
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(qKey)) throw AppError.validation(`非法查询参数名：${qKey}`);
    url.searchParams.set(qKey, renderString(qTpl, rawInput, false));
  }
  if (url.origin !== base.origin || url.hostname.toLowerCase() !== base.hostname.toLowerCase()) {
    throw new AppError('POLICY_DENIED', '操作 URL 不得逃逸连接 WhiteList 主机');
  }
  if (!allowed.has(url.hostname.toLowerCase())) {
    throw new AppError('POLICY_DENIED', '操作 URL 主机不在 allowedHosts 白名单中');
  }
  const method = op.method.toUpperCase();
  let body: unknown;
  if (method !== 'GET' && method !== 'DELETE') {
    if (op.bodyTemplate != null) {
      body = renderJsonValue(op.bodyTemplate, rawInput);
    } else if (op.bodyMapping && Object.keys(op.bodyMapping).length > 0) {
      const mapped: Record<string, unknown> = {};
      for (const [target, sourceKey] of Object.entries(op.bodyMapping)) {
        if (sourceKey in rawInput) mapped[target] = rawInput[sourceKey];
      }
      body = mapped;
    }
  }
  return {
    url,
    method,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
  };
}

function extractPath(obj: unknown, path: string): unknown {
  const parts = path.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function mapOperationOutput(
  raw: unknown,
  responseMapping: Record<string, string> | null | undefined,
): Record<string, unknown> {
  if (!responseMapping || Object.keys(responseMapping).length === 0) {
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : { value: raw };
  }
  const out: Record<string, unknown> = {};
  for (const [target, sourcePath] of Object.entries(responseMapping)) {
    out[target] = extractPath(raw, sourcePath);
  }
  return out;
}

export interface OperationCallContext {
  userId?: string | null;
  agentId?: string | null;
  source?: string;
  pluginInstanceId?: string | null;
  routeId?: string | null;
  correlationId?: string | null;
}

async function recordOperationUsage(input: {
  tenantId: string;
  ctx: OperationCallContext;
  connectionKey: string;
  capabilityKey: string;
  latencyMs: number;
}) {
  await query(
    `INSERT INTO usage_records(
       id, tenant_id, agent_id, user_id, provider_id, model, task_type,
       input_tokens, output_tokens, total_tokens, estimated_cost, latency_ms, cost_known
     ) VALUES ($1,$2,$3,$4,$5,$6,'http_operation',0,0,0,0,$7,true)`,
    [
      newId(),
      input.tenantId,
      input.ctx.agentId ?? null,
      input.ctx.userId ?? null,
      input.connectionKey,
      input.capabilityKey,
      Math.max(0, Math.round(input.latencyMs)),
    ],
  ).catch(() => undefined);
}

export async function callOperationCapability(
  tenantId: string,
  ctx: OperationCallContext,
  capabilityKey: string,
  rawInput: unknown,
  opts: { routeId?: string | null } = {},
): Promise<{
  output: Record<string, unknown>;
  meta: {
    capabilityKey: string;
    connectionId: string;
    connectionKey: string;
    model: string;
    method: string;
    host: string;
    latencyMs: number;
    source: string;
  };
}> {
  if (!OP_KEY_RE.test(capabilityKey)) throw new AppError('CAPABILITY_NOT_FOUND', '未知操作能力标识');
  const op = await mustGetOperationCapability(tenantId, capabilityKey);
  if (!op.enabled) throw new AppError('CONNECTION_DISABLED', `操作能力 ${capabilityKey} 已停用`);
  // R2+ 不能经能力网关直调：必须进入 Action Gateway/策略确认（Phase 5a 暂未开放动态高风险执行）。
  if (op.riskLevel !== 'R0' && op.riskLevel !== 'R1') {
    throw new AppError(
      'POLICY_DENIED',
      `操作能力 ${capabilityKey} 风险等级为 ${op.riskLevel}，需经 Action Gateway 与策略确认，禁止能力网关直调`,
    );
  }
  if (ctx.source === 'plugin' && op.riskLevel !== 'R0' && op.riskLevel !== 'R1') {
    throw new AppError('POLICY_DENIED', '插件仅可直调 R0/R1 操作能力');
  }
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
  assertJsonSchemaInput(op.inputSchema, input, 'CAPABILITY_INPUT_INVALID');

  const routeRows = opts.routeId && isUuid(opts.routeId)
    ? await query<Record<string, unknown>>(
        `SELECT * FROM capability_routes WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
        [tenantId, opts.routeId],
      )
    : await query<Record<string, unknown>>(
        `SELECT * FROM capability_routes
         WHERE tenant_id=$1 AND capability_key=$2 AND deleted_at IS NULL
         ORDER BY enabled DESC, is_default DESC, updated_at DESC LIMIT 1`,
        [tenantId, capabilityKey],
      );
  const route = routeRows.rows[0] as
    | {
        enabled: boolean;
        capability_key: string;
        primary_connection_id: string;
        fallback_chain?: Array<{ connectionId?: string }>;
        constraints?: Record<string, unknown>;
      }
    | undefined;
  if (!route || !route.enabled) throw new AppError('ROUTE_NOT_CONFIGURED', '操作能力路由未配置或已停用');
  if (opts.routeId && route.capability_key && route.capability_key !== capabilityKey) {
    throw AppError.validation('routeId 对应的路由能力与请求的 capabilityKey 不一致');
  }
  const candidates = [
    { connectionId: route.primary_connection_id },
    ...(((route.fallback_chain ?? []) as Array<{ connectionId?: string }>).map((c) => ({ connectionId: c.connectionId }))),
  ].filter((c) => typeof c.connectionId === 'string');
  if (candidates.length === 0) throw new AppError('ROUTE_NOT_CONFIGURED', '操作能力未配置连接');

  let lastErr: unknown = new AppError('CONNECTION_DISABLED', '没有可用的 http_operation 连接');
  for (const cand of candidates) {
    const conn = await getConnectionRow(tenantId, cand.connectionId!);
    if (!conn || conn.adapter !== 'http_operation' || !conn.enabled) continue;
    const declared = Array.isArray(conn.declared_capabilities) ? conn.declared_capabilities : [];
    if (!declared.includes(capabilityKey)) continue;
    const started = Date.now();
    try {
      await assertOperationConsent(tenantId, ctx, op, conn);
      const built = buildOperationRequest(op, conn, input);
      const secret = decryptConnectionSecret(tenantId, conn);
      const authed = buildConnectionAuthRequest(conn, secret, built.url.toString());
      const headers: Record<string, string> = { ...built.headers, ...authed.headers };
      const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
      const localOnly = dp.processingLocation === 'local_only' && dp.allowPrivateNetwork === true;
      // 已配置操作若显式 local_only 允许私网，也只绑定当前操作实际 URL 的 origin+精确路径；不扩散布尔放行。
      const localPolicy = localOnly
        ? buildLocalNetworkPolicy(authed.url, { allowedPaths: [new URL(authed.url).pathname], allowQuery: true })
        : undefined;
      const constraints = (route.constraints ?? {}) as Record<string, unknown>;
      const timeoutMs = Math.min(
        typeof constraints.timeoutMs === 'number' ? constraints.timeoutMs : 15_000,
        60_000,
      );
      const res = await safeFetch(authed.url, {
        method: built.method,
        headers,
        ...(built.body !== undefined ? { body: built.body } : {}),
        timeoutMs,
        maxBytes: MAX_RESPONSE_BYTES,
        ...(localPolicy ? { localNetworkPolicy: localPolicy, maxRedirects: 0 } : {}),
        allowAuthorization: true,
        allowedHosts: op.allowedHosts,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new AppError('PROVIDER_UNAVAILABLE', `操作返回 HTTP ${res.status}`, {
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      let raw: unknown = text;
      const ctype = res.headers.get('content-type') ?? '';
      if (ctype.includes('json') || /^[\s]*[\[{]/.test(text)) {
        try {
          raw = JSON.parse(text);
        } catch {
          throw new AppError('PROVIDER_INVALID_OUTPUT', '操作返回了非法 JSON');
        }
      }
      const output = mapOperationOutput(raw, op.responseMapping);
      assertJsonSchemaInput(op.outputSchema, output, 'CAPABILITY_OUTPUT_INVALID');
      const latencyMs = Date.now() - started;
      await recordOperationUsage({ tenantId, ctx, connectionKey: conn.connection_key, capabilityKey, latencyMs });
      await writeAudit(getPool(), {
        tenantId,
        actorType: ctx.source === 'plugin' ? 'system' : 'user',
        actorId: ctx.pluginInstanceId ?? ctx.userId ?? 'system',
        action: 'operation_capability.invoke',
        targetType: 'operation_capability',
        targetId: op.id,
        outcome: 'success',
        correlationId: ctx.correlationId ?? null,
        metadata: { capabilityKey, connectionKey: conn.connection_key, method: built.method, host: built.url.hostname, latencyMs },
      }).catch(() => undefined);
      return {
        output,
        meta: {
          capabilityKey,
          connectionId: conn.id,
          connectionKey: conn.connection_key,
          model: capabilityKey,
          method: built.method,
          host: built.url.hostname,
          latencyMs,
          source: 'http_operation',
        },
      };
    } catch (err) {
      lastErr = err;
      if (err instanceof AppError && ['CONSENT_REQUIRED', 'POLICY_DENIED', 'CAPABILITY_OUTPUT_INVALID', 'PROVIDER_INVALID_OUTPUT'].includes(err.code)) {
        throw err;
      }
      // 其他候选连接继续尝试；全部失败时抛出最后一个错误。
    }
  }
  if (lastErr instanceof AppError) throw lastErr;
  throw new AppError('PROVIDER_UNAVAILABLE', '操作能力调用失败', { retryable: true });
}

async function assertOperationConsent(
  tenantId: string,
  ctx: OperationCallContext,
  op: OperationCapabilityDTO,
  conn: ConnectionRecord,
) {
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  if (dp.processingLocation === 'local_only') return;
  if (!ctx.userId) throw new AppError('CONSENT_REQUIRED', '缺少用户上下文，无法校验操作能力同意');
  const scope = op.consentScope ?? 'web.fetch';
  const consent = await findActiveConsent(tenantId, ctx.userId, scope as never, {
    cloud: true,
    providerId: conn.connection_key,
    dataCategories: op.dataCategories,
  });
  if (!consent) {
    throw new AppError(
      'CONSENT_REQUIRED',
      `调用操作能力 ${op.capabilityKey} 前，需要先授予绑定连接 ${conn.connection_key} 的「${scope}」同意`,
    );
  }
}

export async function listOperationDescriptors(tenantId: string): Promise<CapabilityDescriptorDTO[]> {
  const ops = await listOperationCapabilities(tenantId);
  if (ops.length === 0) return [];
  const { rows } = await query<{ capability_key: string }>(
    `SELECT DISTINCT r.capability_key
     FROM capability_routes r
     JOIN connections c ON c.id=r.primary_connection_id AND c.tenant_id=r.tenant_id AND c.deleted_at IS NULL
     WHERE r.tenant_id=$1 AND r.enabled=true AND c.enabled=true AND c.adapter='http_operation'
       AND c.declared_capabilities ? r.capability_key
       AND r.capability_key LIKE 'op.%'`,
    [tenantId],
  );
  const configured = new Set(rows.map((r) => r.capability_key));
  return ops.map((op) => operationToDescriptor(op, configured.has(op.capabilityKey)));
}