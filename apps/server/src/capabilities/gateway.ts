import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/safe-http.js';
import { computeUsageCost } from './pricing.js';
import { writeAudit } from '../lib/audit.js';
import { newId } from '../lib/ids.js';
import { findActiveConsent } from '../privacy/consent-service.js';
import {
  decryptConnectionSecret,
  buildConnectionAuthRequest,
  adapterSupportsCapability,
  extractPricing,
  type ConnectionRecord,
} from '../connections/connection-service.js';
import { getCapabilityDescriptor, estimateTokensFromText, type TokenUsage } from './registry.js';
import {
  budgetExempt,
  estimateBudgetReserve,
  releaseBudgetReservation,
  reserveBudgetForAttempt,
  settleReservationInTx,
} from './budget-ledger.js';
export { budgetExempt, estimateBudgetReserve } from './budget-ledger.js';
import { getLlm, type ChatMessage, type StreamChunk } from '../llm/gateway.js';
import type { ResolvedProvider } from '../settings/provider-service.js';
import { localNetworkPolicyForUrl } from '../connections/model-network-policy.js';
import { resolveConnectionProxy, type OutboundProxy } from '../connections/network-proxy.js';
import { resolveEffectiveProxyForConnection, type EffectiveProxyResolution } from '../connections/network-proxy-service.js';
import { getCapabilityRouteRow, type CapabilityRouteRecord } from '../capability-routes/route-service.js';
import { callOperationCapability } from '../operations/operation-service.js';
import { acquireLocalModelSlot, releaseLocalModelSlot, isLocalOnlyConnection, resolveLocalModelLimits, type AcquiredLocalSlot } from './local-model-limits.js';
import { withJobSignal } from '../jobs/job-execution-context.js';

/** F057：llm.chat 输出 Token 不可突破的系统硬上限，与默认输出长度(1024)严格分离。 */
const HARD_MAX_OUTPUT_TOKENS = 32_000;

function positiveIntOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

/**
 * F057：计算当前候选路由/连接/系统的不可突破输出硬上限（多来源取最小值）。
 * 显式区分 defaultMaxOutputTokens（仅调用方未指定时作为默认）与 hard cap（任何来源均不得突破）。
 */
function resolveHardMaxOutputTokensCap(
  constraints: Record<string, unknown>,
  routeParams: Record<string, unknown>,
  conn: ConnectionRecord,
): number {
  const connCfg = (conn.config ?? {}) as Record<string, unknown>;
  const caps = [
    HARD_MAX_OUTPUT_TOKENS,
    positiveIntOrNull(constraints.maxOutputTokensCap),
    positiveIntOrNull(constraints.hardMaxOutputTokens),
    positiveIntOrNull(routeParams.maxOutputTokensCap),
    positiveIntOrNull(routeParams.hardMaxOutputTokens),
    positiveIntOrNull(connCfg.maxOutputTokensCap),
    positiveIntOrNull(connCfg.hardMaxOutputTokens),
    positiveIntOrNull(connCfg.maxOutputTokens),
  ].filter((n): n is number => n !== null);
  return Math.max(1, Math.min(...caps));
}

export interface CapabilityCallContext {
  agentId?: string | null;
  userId?: string | null;
  correlationId?: string | null;
  /** llm.chat 任务类型，用于路由解析与 Prompt/Fake 分支。 */
  taskType?: string;
  /** 覆盖写入 usage_records.task_type（保持旧统计口径，如 interest_review）。 */
  usageTaskType?: string;
  source?: string;
  goalId?: string | null;
  pluginInstanceId?: string | null;
  /** QQ 逐群 Token 预算：仅当本次模型调用由某一群上下文触发时写入 usage_records.social_group_id。 */
  socialGroupId?: string | null;
  mediaSessionId?: string | null;
  routeId?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** B1：调用方显式传入逻辑调用 ID（缺省由网关生成）。 */
  callId?: string | null;
  /** B1：重试/恢复时固定 attemptId（缺省每次真实尝试生成新值）。 */
  attemptId?: string | null;
  /** B2：前台/后台优先级；后台不得占用前台保留预算。 */
  priorityClass?: 'foreground' | 'background';
  /** M15.5：认知分级与追踪摘要，仅用于用量/上下文审计，不改变授权。 */
  cognitiveTier?: 'L0' | 'L1' | 'L2' | 'L3';
  taskPurpose?: string;
  traceId?: string;
  taskId?: string;
  reasonCode?: string;
}

export interface CapabilityCallMeta {
  capabilityKey: string;
  connectionId: string;
  connectionKey: string;
  adapter: string;
  model: string;
  taskType: string | null;
  routeId: string | null;
  fallbackUsed: boolean;
  callId?: string;
  attemptId?: string;
  cost?: number | null;
  costKnown?: boolean;
  costCurrency?: string | null;
  priceVersion?: string | null;
}

export interface CapabilityCallResult<T = unknown> {
  output: T;
  meta: CapabilityCallMeta;
}

export interface CapabilityStreamHandle {
  stream: AsyncIterable<StreamChunk>;
  current(): CapabilityCallMeta | null;
  assertConsent(): Promise<void>;
}

type Candidate = {
  connectionId: string;
  model: string | null;
  params: Record<string, unknown>;
};

type RouteRow = CapabilityRouteRecord;

function normalizeFallback(raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object' && typeof (x as Record<string, unknown>).connectionId === 'string')
    .map((x) => {
      const o = x as Record<string, unknown>;
      return {
        connectionId: String(o.connectionId),
        model: typeof o.model === 'string' && o.model ? o.model : null,
        params: (o.params && typeof o.params === 'object' ? o.params : {}) as Record<string, unknown>,
      };
    });
}

function candidatesFromRoute(route: RouteRow): Candidate[] {
  const primary: Candidate = {
    connectionId: route.primary_connection_id,
    model: route.primary_model,
    params: route.primary_params ?? {},
  };
  return [primary, ...normalizeFallback(route.fallback_chain)];
}

export async function resolveCapabilityRoute(
  tenantId: string,
  capabilityKey: string,
  taskType?: string | null,
  routeId?: string | null,
): Promise<RouteRow> {
  if (routeId) {
    const row = await getCapabilityRouteRow(tenantId, routeId);
    if (!row) throw new AppError('ROUTE_NOT_CONFIGURED', '指定的能力路由不存在或已删除');
    if (row.capability_key !== capabilityKey) {
      throw AppError.validation('路由绑定的能力与调用能力不一致');
    }
    if (!row.enabled) throw new AppError('ROUTE_NOT_CONFIGURED', '指定的能力路由已停用');
    return row;
  }
  const wantedTask = capabilityKey === 'llm.chat' ? (taskType ?? null) : null;
  if (wantedTask) {
    const { rows } = await query<RouteRow>(
      `SELECT * FROM capability_routes
       WHERE tenant_id=$1 AND capability_key=$2 AND task_type=$3 AND is_default=true
         AND enabled=true AND deleted_at IS NULL
       ORDER BY updated_at DESC LIMIT 1`,
      [tenantId, capabilityKey, wantedTask],
    );
    if (rows[0]) return rows[0];
  }
  const { rows } = await query<RouteRow>(
    `SELECT * FROM capability_routes
     WHERE tenant_id=$1 AND capability_key=$2 AND task_type IS NULL AND is_default=true
       AND enabled=true AND deleted_at IS NULL
     ORDER BY updated_at DESC LIMIT 1`,
    [tenantId, capabilityKey],
  );
  if (!rows[0]) {
    throw new AppError(
      'ROUTE_NOT_CONFIGURED',
      `尚未为能力 ${capabilityKey} 配置可用的默认路由，请前往「设置 → 模型与能力」配置`,
    );
  }
  return rows[0];
}

async function loadConnectionForCandidate(
  tenantId: string,
  connectionId: string,
): Promise<ConnectionRecord> {
  const { rows } = await query<ConnectionRecord>(
    `SELECT * FROM connections WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
    [tenantId, connectionId],
  );
  const conn = rows[0];
  if (!conn) throw new AppError('CONNECTION_NOT_FOUND', '路由指向的连接不存在或已归档', { retryable: true });
  return conn;
}

function connectionDeclaresCapability(conn: ConnectionRecord, capabilityKey: string): boolean {
  const declared = Array.isArray(conn.declared_capabilities) ? (conn.declared_capabilities as string[]) : [];
  return declared.includes(capabilityKey) && adapterSupportsCapability(conn.adapter, capabilityKey);
}

function normalizeModel(conn: ConnectionRecord, capabilityKey: string, candidateModel: string | null): string {
  if (candidateModel?.trim()) return candidateModel.trim();
  const cfg = (conn.config ?? {}) as Record<string, unknown>;
  if (capabilityKey === 'llm.chat') {
    if (typeof cfg.chatModel === 'string' && cfg.chatModel) return cfg.chatModel;
    return conn.adapter === 'fake' ? 'fake-deterministic' : 'default';
  }
  if (capabilityKey === 'embedding') {
    if (typeof cfg.embeddingModel === 'string' && cfg.embeddingModel) return cfg.embeddingModel;
    return conn.adapter === 'fake' ? 'fake-embedding' : '';
  }
  if (typeof cfg.defaultModel === 'string' && cfg.defaultModel) return cfg.defaultModel;
  if (capabilityKey === 'vision.analyze') return conn.adapter === 'fake' ? 'fake-vision' : 'default';
  if (capabilityKey === 'audio.transcribe') return conn.adapter === 'fake' ? 'fake-audio-transcribe' : 'default';
  return conn.adapter === 'fake' ? 'fake-audio-synth' : 'default';
}

type EffectiveConnection = ConnectionRecord & { __effectiveProxy?: EffectiveProxyResolution };

function effectiveProxyForConnection(conn: ConnectionRecord): OutboundProxy | null {
  const override = (conn as EffectiveConnection).__effectiveProxy;
  if (override) return override.proxy;
  return resolveConnectionProxy(conn);
}

function toResolvedProvider(conn: ConnectionRecord, capabilityKey: string, model: string): ResolvedProvider {
  const secret = decryptConnectionSecret(conn.tenant_id, conn);
  return {
    providerId: conn.connection_key,
    kind: conn.adapter === 'fake' ? 'fake' : 'openai_compatible',
    baseUrl: conn.base_url,
    chatModel: capabilityKey === 'llm.chat' ? model : null,
    embeddingModel: capabilityKey === 'embedding' ? model || null : null,
    apiKey: secret,
    config: conn.config ?? {},
    dataPolicy: (conn.data_policy ?? {}) as Record<string, unknown>,
    proxy: effectiveProxyForConnection(conn),
  };
}

function dataPolicyOf(conn: ConnectionRecord): { processingLocation: string } {
  const dp = (conn.data_policy ?? {}) as Record<string, unknown>;
  return { processingLocation: String(dp.processingLocation ?? 'approved_cloud') };
}

export async function assertCapabilityConsent(
  tenantId: string,
  userId: string | null | undefined,
  conn: ConnectionRecord,
  capabilityKey: string,
): Promise<void> {
  const desc = getCapabilityDescriptor(capabilityKey);
  if (!desc) throw new AppError('CAPABILITY_NOT_FOUND', '未知能力');
  const rawPolicy = (conn.data_policy ?? {}) as Record<string, unknown>;
  const location = dataPolicyOf(conn).processingLocation;
  // 本地处理（含本地 fake）不外发数据，无需云端同意；未显式声明处理地点的 fake 按本地确定性替身豁免；
  // 显式声明为云端处理（approved_cloud/either）的连接即使使用 fake 适配器也按处理地点校验（用于 UI 云端授权流程复验）。
  if (location === 'local_only') return;
  if (conn.adapter === 'fake' && rawPolicy.processingLocation === undefined) return;
  if (!userId) {
    throw new AppError('CONSENT_REQUIRED', '缺少用户上下文，无法校验云端处理同意');
  }
  const consent = await findActiveConsent(tenantId, userId, desc.consentScope, {
    cloud: true,
    providerId: conn.connection_key,
    dataCategories: desc.dataCategories,
  });
  if (!consent) {
    throw new AppError(
      'CONSENT_REQUIRED',
      `调用云端能力 ${desc.title} 前，需要先授予绑定连接 ${conn.display_name}（${conn.connection_key}）的「${desc.consentScope}」同意。`,
    );
  }
}

function assertPolicyConstraints(
  conn: ConnectionRecord,
  route: RouteRow,
  capabilityKey: string,
): void {
  const desc = getCapabilityDescriptor(capabilityKey);
  if (!desc) throw new AppError('CAPABILITY_NOT_FOUND', '未知能力');
  const constraints = (route.constraints ?? {}) as Record<string, unknown>;
  const allowed = constraints.allowedProcessingLocations;
  if (Array.isArray(allowed) && allowed.length > 0) {
    const loc = dataPolicyOf(conn).processingLocation;
    if (!allowed.includes(loc)) {
      throw new AppError(
        'POLICY_DENIED',
        `路由策略不允许处理位置 ${loc}（连接 ${conn.connection_key}）`,
      );
    }
  }
}

async function auditAttemptFailure(
  tenantId: string,
  ctx: CapabilityCallContext,
  capabilityKey: string,
  route: RouteRow,
  conn: ConnectionRecord | null,
  candidate: Candidate,
  err: AppError,
  attemptIndex: number,
): Promise<void> {
  try {
    await writeAudit({ query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] }, {
      tenantId,
      actorType: 'system',
      actorId: 'capability_gateway',
      action: 'capability.call.failed',
      targetType: 'capability',
      targetId: capabilityKey,
      outcome: 'failure',
      reasonCode: err.code,
      correlationId: ctx.correlationId ?? null,
      metadata: {
        capabilityKey,
        routeId: route.id,
        connectionId: candidate.connectionId,
        connectionKey: conn?.connection_key ?? null,
        model: candidate.model,
        taskType: ctx.taskType ?? null,
        source: ctx.source ?? null,
        attempt: attemptIndex + 1,
        retryable: err.retryable,
      },
    });
  } catch {
    // 审计失败不阻断主调用链；不得记录任何密钥/原始响应。
  }
}

function isFallbackAllowedError(err: unknown): boolean {
  // 付费候选超预算时允许继续尝试后续免费/本地候选（由候选级预算预留决定）。
  return err instanceof AppError && (err.retryable === true || err.code === 'BUDGET_EXCEEDED');
}

async function checkCandidate(
  tenantId: string,
  ctx: CapabilityCallContext,
  route: RouteRow,
  capabilityKey: string,
  candidate: Candidate,
): Promise<ConnectionRecord> {
  const conn = await loadConnectionForCandidate(tenantId, candidate.connectionId);
  if (!conn.enabled) {
    throw new AppError('CONNECTION_DISABLED', `连接 ${conn.display_name} 已停用`, { retryable: true });
  }
  if (!connectionDeclaresCapability(conn, capabilityKey)) {
    throw new AppError('CAPABILITY_NOT_FOUND', `连接 ${conn.display_name} 未声明或适配器不支持能力 ${capabilityKey}`);
  }
  assertPolicyConstraints(conn, route, capabilityKey);
  await assertCapabilityConsent(tenantId, ctx.userId, conn, capabilityKey);
  // M15.5.2 FIX-035：解析生效代理（模型路由分配 > 连接分配 > 旧连接代理配置 > 默认）；失败 fail-closed，不静默直连。
  const effective = await resolveEffectiveProxyForConnection(tenantId, conn, route.id);
  (conn as EffectiveConnection).__effectiveProxy = effective;
  return conn;
}


/** 仅管理员显式配置的 local_only + allowPrivateNetwork 连接可为本机/私网端点构造精确授权。 */
function localNetworkOptionsForConnection(conn: ConnectionRecord, url: string): {
  localNetworkPolicy?: NonNullable<ReturnType<typeof localNetworkPolicyForUrl>>;
  maxRedirects?: number;
  proxy?: OutboundProxy | null;
} {
  const policy = localNetworkPolicyForUrl(url, (conn.data_policy ?? {}) as Record<string, unknown>);
  if (policy) {
    if (effectiveProxyForConnection(conn)) throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站');
    return { localNetworkPolicy: policy, maxRedirects: 0 };
  }
  return { proxy: effectiveProxyForConnection(conn) };
}

/* ---------- adapter 调用 ---------- */

async function callOpenAiVision(
  conn: ConnectionRecord,
  model: string,
  input: { image: { mimeType: string; dataBase64: string }; prompt: string; detail?: string; maxOutputTokens?: number },
  timeoutMs: number,
): Promise<{ output: unknown }> {
  const secret = decryptConnectionSecret(conn.tenant_id, conn);
  const base = (conn.base_url ?? '').replace(/\/+$/, '');
  const { url, headers } = buildConnectionAuthRequest(conn, secret, `${base}/chat/completions`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      signal: controller.signal,
      timeoutMs,
      allowAuthorization: true,
      ...localNetworkOptionsForConnection(conn, url),
      body: JSON.stringify({
        model,
        max_tokens: input.maxOutputTokens,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: input.prompt },
              {
                type: 'image_url',
                image_url: { url: `data:${input.image.mimeType};base64,${input.image.dataBase64}`, detail: input.detail ?? 'auto' },
              },
            ],
          },
        ],
      }),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new AppError('PROVIDER_UNAVAILABLE', `视觉服务调用失败（${res.status}）`, { retryable: res.status === 429 || res.status >= 500 });
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const text = json.choices?.[0]?.message?.content ?? '';
    const usage: TokenUsage = json.usage
      ? {
          inputTokens: json.usage.prompt_tokens ?? 0,
          outputTokens: json.usage.completion_tokens ?? 0,
          totalTokens: json.usage.total_tokens ?? 0,
          estimated: false,
        }
      : {
          inputTokens: estimateTokensFromText(input.prompt) + estimateTokensFromText(input.image.dataBase64.slice(0, 2048)),
          outputTokens: estimateTokensFromText(text),
          totalTokens: 0,
          estimated: true,
        };
    if (usage.totalTokens === 0) usage.totalTokens = usage.inputTokens + usage.outputTokens;
    return { output: { text, model, usage } };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const aborted = err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted);
    throw new AppError(aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE', aborted ? '视觉服务响应超时' : '无法连接视觉服务', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiTranscribe(
  conn: ConnectionRecord,
  model: string,
  input: { audio: { mimeType: string; dataBase64: string }; language?: string },
  timeoutMs: number,
): Promise<{ output: unknown }> {
  const secret = decryptConnectionSecret(conn.tenant_id, conn);
  const base = (conn.base_url ?? '').replace(/\/+$/, '');
  const { url, headers } = buildConnectionAuthRequest(conn, secret, `${base}/audio/transcriptions`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const form = new FormData();
    const bytes = Buffer.from(input.audio.dataBase64, 'base64');
    form.append('file', new Blob([bytes], { type: input.audio.mimeType }), 'audio');
    form.append('model', model);
    if (input.language) form.append('language', input.language);
    const formRes = new Response(form);
    const formBody = Buffer.from(await formRes.arrayBuffer());
    const formType = formRes.headers.get('content-type') ?? 'multipart/form-data';
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': formType },
      body: formBody,
      signal: controller.signal,
      timeoutMs,
      allowAuthorization: true,
      ...localNetworkOptionsForConnection(conn, url),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new AppError('PROVIDER_UNAVAILABLE', `语音转写服务调用失败（${res.status}）`, { retryable: res.status === 429 || res.status >= 500 });
    }
    const json = (await res.json()) as { text?: string };
    const text = typeof json.text === 'string' ? json.text : '';
    const inputTokens = Math.max(1, Math.ceil(bytes.length / 4));
    const outputTokens = estimateTokensFromText(text);
    return {
      output: {
        text,
        model,
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true },
      },
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const aborted = err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted);
    throw new AppError(aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE', aborted ? '语音转写响应超时' : '无法连接语音转写服务', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiSynthesize(
  conn: ConnectionRecord,
  model: string,
  input: { text: string; voice?: string; format?: 'mp3' | 'wav' | 'opus' | 'aac'; speed?: number },
  timeoutMs: number,
): Promise<{ output: unknown }> {
  const secret = decryptConnectionSecret(conn.tenant_id, conn);
  const base = (conn.base_url ?? '').replace(/\/+$/, '');
  const { url, headers } = buildConnectionAuthRequest(conn, secret, `${base}/audio/speech`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await safeFetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      signal: controller.signal,
      timeoutMs,
      allowAuthorization: true,
      ...localNetworkOptionsForConnection(conn, url),
      body: JSON.stringify({
        model,
        input: input.text,
        voice: input.voice ?? 'alloy',
        response_format: input.format ?? 'mp3',
        speed: input.speed ?? 1,
      }),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new AppError('PROVIDER_UNAVAILABLE', `语音合成服务调用失败（${res.status}）`, { retryable: res.status === 429 || res.status >= 500 });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const format = input.format ?? 'mp3';
    const mimeMap: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', opus: 'audio/ogg', aac: 'audio/aac' };
    const inputTokens = estimateTokensFromText(input.text);
    const outputTokens = Math.max(1, Math.ceil(buf.length / 4));
    return {
      output: {
        audioBase64: buf.toString('base64'),
        mimeType: mimeMap[format] ?? 'audio/mpeg',
        model,
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true },
      },
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const aborted = err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted);
    throw new AppError(aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE', aborted ? '语音合成响应超时' : '无法连接语音合成服务', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function invokeAdapter(
  conn: ConnectionRecord,
  capabilityKey: string,
  model: string,
  input: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (conn.adapter === 'fake') {
    const usageFor = (inText: string, outText: string): TokenUsage => {
      const inputTokens = estimateTokensFromText(inText);
      const outputTokens = estimateTokensFromText(outText);
      return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
    };
    if (capabilityKey === 'llm.chat') {
      const provider = toResolvedProvider(conn, capabilityKey, model);
      const res = await getLlm(provider).complete({
        messages: input.messages as ChatMessage[],
        taskType: input.taskType as string | undefined,
        timeoutMs,
        temperature: typeof input.temperature === 'number' ? input.temperature : undefined,
        maxOutputTokens: typeof input.maxOutputTokens === 'number' ? input.maxOutputTokens : undefined,
        ...(Array.isArray(input.tools) ? { tools: input.tools } : {}),
        ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
        ...(input.responseSchema && typeof input.responseSchema === 'object' ? { responseSchema: input.responseSchema as Record<string, unknown> } : {}),
        signal,
      });
      return { text: res.text, finishReason: res.finishReason, model, usage: res.usage, ...(res.toolCalls ? { toolCalls: res.toolCalls } : {}) };
    }
    if (capabilityKey === 'embedding') {
      const provider = toResolvedProvider(conn, capabilityKey, model);
      const llm = getLlm(provider);
      const texts = input.texts as string[];
      const vectors: number[][] = [];
      for (const t of texts) {
        const e = await llm.embed(t, signal);
        vectors.push(e.embedding);
      }
      const inText = texts.join('\n');
      const usage = usageFor(inText, '');
      return { vectors, model, dimensions: vectors[0]?.length ?? 0, usage };
    }
    if (capabilityKey === 'vision.analyze') {
      const prompt = String(input.prompt ?? '');
      const text = `（演示视觉模型）已分析图片内容。提示：${prompt.slice(0, 80)}`;
      return { text, model, usage: usageFor(prompt, text) };
    }
    if (capabilityKey === 'audio.transcribe') {
      const text = '（演示语音转写）这是一段示例音频的转写文本。';
      return { text, model, usage: usageFor('audio', text) };
    }
    if (capabilityKey === 'audio.synthesize') {
      const text = String(input.text ?? '');
      // 生成合法的短 WAV（固定低频提示音），使媒体 magic-byte 校验与播放链路真实可用。
      const cfg = (conn.config && typeof conn.config === 'object' ? conn.config : {}) as Record<string, unknown>;
      const configuredDelay = Number(cfg.fakeAudioDelayMs);
      if (Number.isFinite(configuredDelay) && configuredDelay > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(5_000, configuredDelay)));
      }
      const sampleRate = 8000;
      const configuredDuration = Number(cfg.fakeAudioDurationMs);
      const durationMs =
        Number.isFinite(configuredDuration) && configuredDuration > 0
          ? Math.min(15_000, Math.max(20, Math.round(configuredDuration)))
          : 120;
      const samples = Math.round((sampleRate * durationMs) / 1000);
      const dataSize = samples * 2;
      const wav = Buffer.alloc(44 + dataSize);
      wav.write('RIFF', 0, 'ascii');
      wav.writeUInt32LE(36 + dataSize, 4);
      wav.write('WAVE', 8, 'ascii');
      wav.write('fmt ', 12, 'ascii');
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36, 'ascii');
      wav.writeUInt32LE(dataSize, 40);
      for (let i = 0; i < samples; i++) {
        const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000);
        wav.writeInt16LE(sample, 44 + i * 2);
      }
      return {
        audioBase64: wav.toString('base64'),
        mimeType: 'audio/wav',
        model,
        usage: usageFor(text, 'fake-audio'),
      };
    }
    throw new AppError('CAPABILITY_NOT_FOUND', 'fake 适配器不支持该能力');
  }

  if (conn.adapter === 'openai_compatible') {
    if (capabilityKey === 'llm.chat') {
      const provider = toResolvedProvider(conn, capabilityKey, model);
      const res = await getLlm(provider).complete({
        messages: input.messages as ChatMessage[],
        taskType: input.taskType as string | undefined,
        timeoutMs,
        temperature: typeof input.temperature === 'number' ? input.temperature : undefined,
        maxOutputTokens: typeof input.maxOutputTokens === 'number' ? input.maxOutputTokens : undefined,
        ...(Array.isArray(input.tools) ? { tools: input.tools } : {}),
        ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
        ...(input.responseSchema && typeof input.responseSchema === 'object' ? { responseSchema: input.responseSchema as Record<string, unknown> } : {}),
        signal,
      });
      return { text: res.text, finishReason: res.finishReason, model, usage: res.usage, ...(res.toolCalls ? { toolCalls: res.toolCalls } : {}) };
    }
    if (capabilityKey === 'embedding') {
      const provider = toResolvedProvider(conn, capabilityKey, model);
      const llm = getLlm(provider);
      const texts = input.texts as string[];
      const vectors: number[][] = [];
      let usedModel = model;
      for (const t of texts) {
        const e = await llm.embed(t, signal);
        vectors.push(e.embedding);
        usedModel = e.model;
      }
      const inTokens = texts.reduce((acc, t) => acc + estimateTokensFromText(t), 0);
      const usage: TokenUsage = { inputTokens: inTokens, outputTokens: 0, totalTokens: inTokens, estimated: true };
      return { vectors, model: usedModel, dimensions: vectors[0]?.length ?? 0, usage };
    }
    // invokeAdapter 契约直接返回能力输出对象（与 llm.chat/embedding/fake 适配器一致）；
    // callOpenAi* 内部返回 { output } 包装，这里解包，避免网关 outputZod 校验把真实视觉/语音输出判为非法。
    if (capabilityKey === 'vision.analyze') {
      const r = await callOpenAiVision(
        conn,
        model,
        input as { image: { mimeType: string; dataBase64: string }; prompt: string; detail?: string; maxOutputTokens?: number },
        timeoutMs,
      );
      return r.output;
    }
    if (capabilityKey === 'audio.transcribe') {
      const r = await callOpenAiTranscribe(
        conn,
        model,
        input as { audio: { mimeType: string; dataBase64: string }; language?: string },
        timeoutMs,
      );
      return r.output;
    }
    if (capabilityKey === 'audio.synthesize') {
      const r = await callOpenAiSynthesize(
        conn,
        model,
        input as { text: string; voice?: string; format?: 'mp3' | 'wav' | 'opus' | 'aac'; speed?: number },
        timeoutMs,
      );
      return r.output;
    }
  }
  throw new AppError('CAPABILITY_NOT_FOUND', `适配器 ${conn.adapter} 不支持能力 ${capabilityKey}`);
}

async function recordCapabilityUsage(args: {
  tenantId: string;
  ctx: CapabilityCallContext;
  capabilityKey: string;
  meta: CapabilityCallMeta;
  conn: ConnectionRecord;
  usage: TokenUsage;
  latencyMs: number;
  inputData?: Record<string, unknown>;
  inputTokensFallback?: number;
  outputTokensFallback?: number;
  reservationId?: string | null;
  forceUnknownCost?: boolean;
  pendingReconcile?: boolean;
  callId: string;
  attemptId: string;
  failure?: boolean;
}): Promise<{ cost: number | null; costKnown: boolean; costCurrency: string | null; priceVersion: string | null }> {
  const { tenantId, ctx, capabilityKey, meta, usage, conn } = args;
  const inputTokens = Math.max(0, Math.floor(usage.inputTokens || args.inputTokensFallback || 0));
  const outputTokens = Math.max(0, Math.floor(usage.outputTokens || args.outputTokensFallback || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.floor(usage.totalTokens || 0));
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, Math.floor(usage.cacheInputTokens ?? 0)));
  const budgetCategory =
    ctx.taskType ?? (capabilityKey === 'llm.chat' ? 'conversation' : capabilityKey);
  const taskType = ctx.usageTaskType ?? budgetCategory;
  const inputData = args.inputData ?? {};
  const audioSeconds =
    typeof inputData.durationSeconds === 'number'
      ? inputData.durationSeconds
      : typeof (inputData.audio as Record<string, unknown> | undefined)?.durationSeconds === 'number'
        ? Number((inputData.audio as Record<string, unknown>).durationSeconds)
        : undefined;
  const imageCount =
    capabilityKey === 'vision.analyze'
      ? Math.max(1, Math.ceil(typeof inputData.imageCount === 'number' ? inputData.imageCount : 1))
      : undefined;
  const ttsCharacters = capabilityKey === 'audio.synthesize' ? String(inputData.text ?? '').length : undefined;
  const pricing = extractPricing(conn.config);
  const costInfo = args.forceUnknownCost || args.pendingReconcile
    ? {
        cost: null,
        costKnown: false,
        costCurrency: pricing?.currency ?? null,
        priceVersion: pricing?.version ?? null,
      }
    : computeUsageCost(pricing, {
        capabilityKey,
        inputTokens,
        outputTokens,
        cacheInputTokens: cachedInputTokens > 0 ? cachedInputTokens : undefined,
        imageCount,
        audioSeconds: capabilityKey === 'audio.transcribe' ? audioSeconds : undefined,
        characters: ttsCharacters,
      });
  const measurementSource = usage.estimated ? 'estimated' : 'provider';
  const resultStatus = args.pendingReconcile ? 'pending_reconcile' : args.failure ? 'failed' : 'succeeded';
  const insertSql = `INSERT INTO usage_records(
         id, tenant_id, agent_id, user_id, provider_id, connection_id, capability_key,
         model, task_type, budget_category, input_tokens, output_tokens, total_tokens, latency_ms, usage_estimated,
         cost, cost_currency, price_version, cost_known, correlation_id, budget_reservation_id, plugin_instance_id,
         call_id, attempt_id, goal_id, media_session_id, route_id, source,
         cache_input_tokens, image_count, audio_seconds, tts_characters, measurement_source, result_status,
         cognitive_tier, task_purpose, trace_id, task_id, reason_code, social_group_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
                 $22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40)
       ON CONFLICT (tenant_id, attempt_id) WHERE attempt_id IS NOT NULL DO NOTHING
       RETURNING id`;
  const values = [
    newId(),
    tenantId,
    ctx.agentId ?? null,
    ctx.userId ?? null,
    meta.connectionKey,
    meta.connectionId,
    capabilityKey,
    meta.model,
    taskType,
    budgetCategory,
    inputTokens,
    outputTokens,
    totalTokens,
    Math.max(0, Math.round(args.latencyMs)),
    usage.estimated,
    costInfo.cost,
    costInfo.costCurrency,
    costInfo.priceVersion,
    costInfo.costKnown,
    ctx.correlationId ?? args.callId,
    args.reservationId ?? null,
    ctx.pluginInstanceId ?? null,
    args.callId,
    args.attemptId,
    ctx.goalId ?? null,
    ctx.mediaSessionId ?? null,
    meta.routeId ?? ctx.routeId ?? null,
    ctx.source ?? null,
    cachedInputTokens > 0 ? cachedInputTokens : null,
    imageCount ?? null,
    audioSeconds ?? null,
    ttsCharacters ?? null,
    measurementSource,
    resultStatus,
    ctx.cognitiveTier ?? null,
    ctx.taskPurpose ?? null,
    ctx.traceId ?? null,
    ctx.taskId ?? null,
    ctx.reasonCode ?? null,
    ctx.socialGroupId ?? null,
  ];
  try {
    await withTransaction(async (client) => {
      // 同一 attemptId 只允许写入一笔用量并只结算一次（重复回执/重投不产生第二笔费用）。
      const inserted = await client.query(insertSql, values);
      if ((inserted.rowCount ?? 0) > 0 && args.reservationId) {
        await settleReservationInTx(client, {
          reservationId: args.reservationId,
          actualCost: costInfo.cost,
          costKnown: costInfo.costKnown,
          pendingReconcile: args.pendingReconcile === true,
        });
      }
    });
  } catch {
    // 用量落库失败不影响已完成的模型调用结果；若存在 reservationId，则预留保持 reserved/pending 由预算继续保守占用。
  }
  return costInfo;
}

function isUnknownExternalOutcome(err: AppError): boolean {
  if (err.code === 'PROVIDER_TIMEOUT' || err.code === 'UNKNOWN_EXTERNAL_OUTCOME' || err.code === 'EXPIRED' || err.code === 'CAPABILITY_CANCELLED') {
    return true;
  }
  if (err.code === 'PROVIDER_UNAVAILABLE') {
    const causeCode = (err.cause as { code?: string } | undefined)?.code;
    // 明确的连接拒绝/域名不存在说明请求未送达供应商：可判定未发送并释放预留。
    return causeCode !== 'ECONNREFUSED' && causeCode !== 'ENOTFOUND';
  }
  return false;
}
function extractUsage(output: unknown): TokenUsage {
  if (output && typeof output === 'object') {
    const u = (output as Record<string, unknown>).usage;
    if (u && typeof u === 'object') {
      const row = u as Record<string, unknown>;
      const inputTokens = Number(row.inputTokens ?? 0) || 0;
      const outputTokens = Number(row.outputTokens ?? 0) || 0;
      const totalTokens = Number(row.totalTokens ?? 0) || inputTokens + outputTokens;
      const cacheInputTokens =
        typeof row.cacheInputTokens === 'number' && Number.isFinite(row.cacheInputTokens) && row.cacheInputTokens >= 0
          ? Math.min(inputTokens, Math.floor(row.cacheInputTokens))
          : undefined;
      return {
        inputTokens,
        outputTokens,
        totalTokens,
        estimated: row.estimated !== false,
        ...(cacheInputTokens !== undefined ? { cacheInputTokens } : {}),
      };
    }
  }
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
}

/**
 * 统一能力调用：输入 Schema 校验 → 路由解析 → 逐候选连接/声明/数据策略/同意检查 →
 * 候选级原子预算预留 → adapter 调用 → 输出校验 → 结算预留并绑定连接维度用量记录；仅可重试错误且未输出时回退。
 */

export async function callCapability<T = unknown>(
  tenantId: string,
  ctx: CapabilityCallContext,
  capabilityKey: string,
  input: unknown,
  opts: { recordUsage?: boolean } = {},
): Promise<CapabilityCallResult<T>> {
  if (capabilityKey.startsWith('op.')) {
    const res = await callOperationCapability(tenantId, ctx, capabilityKey, input, { routeId: ctx.routeId });
    return {
      output: res.output as T,
      meta: {
        ...res.meta,
        connectionId: res.meta.connectionId,
        connectionKey: res.meta.connectionKey,
        model: res.meta.model,
        latencyMs: res.meta.latencyMs,
        finishReason: 'stop',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true },
      },
    } as unknown as CapabilityCallResult<T>;
  }
  const desc = getCapabilityDescriptor(capabilityKey);
  if (!desc) throw new AppError('CAPABILITY_NOT_FOUND', `未知能力：${capabilityKey}`);
  const effectiveSignal = withJobSignal(ctx.signal);
  const parsedInput = desc.inputZod.safeParse(input);
  if (!parsedInput.success) {
    throw new AppError(
      'CAPABILITY_INPUT_INVALID',
      `能力 ${capabilityKey} 输入参数不合法：${parsedInput.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const route = await resolveCapabilityRoute(tenantId, capabilityKey, ctx.taskType, ctx.routeId);
  const candidates = candidatesFromRoute(route);
  const timeoutMs =
    ctx.timeoutMs ??
    (typeof (route.constraints as Record<string, unknown>)?.timeoutMs === 'number'
      ? Number((route.constraints as Record<string, unknown>).timeoutMs)
      : undefined) ??
    desc.timeoutMs;
  const callId = ctx.callId ?? newId();
  let lastErr: AppError | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const attemptId = ctx.attemptId && candidates.length === 1 ? ctx.attemptId : newId();
    let conn: ConnectionRecord | null = null;
    let reservationId: string | null = null;
    let adapterInvoked = false;
    let started = Date.now();
    let effectiveInput: Record<string, unknown> = {};
    try {
      conn = await checkCandidate(tenantId, ctx, route, capabilityKey, candidate);
      if (effectiveSignal?.aborted) throw new AppError('EXPIRED', '生成已取消');
      const constraints = (route.constraints ?? {}) as Record<string, unknown>;
      const routeParams = candidate.params ?? {};
      const routeDefaultMaxOut =
        positiveIntOrNull(routeParams.defaultMaxOutputTokens) ??
        positiveIntOrNull(routeParams.maxOutputTokens) ??
        positiveIntOrNull(constraints.defaultMaxOutputTokens) ??
        positiveIntOrNull(constraints.maxOutputTokens);
      const mergedParams: Record<string, unknown> = {
        ...(routeDefaultMaxOut !== null ? { maxOutputTokens: routeDefaultMaxOut } : {}),
        ...(typeof constraints.temperature === 'number' ? { temperature: constraints.temperature } : {}),
        ...routeParams,
      };
      const explicitParams = parsedInput.data as Record<string, unknown>;
      effectiveInput = {
        ...explicitParams,
        ...(typeof mergedParams.maxOutputTokens === 'number' && explicitParams.maxOutputTokens === undefined
          ? { maxOutputTokens: mergedParams.maxOutputTokens }
          : {}),
        ...(typeof mergedParams.temperature === 'number' && explicitParams.temperature === undefined
          ? { temperature: mergedParams.temperature }
          : {}),
      };
      if (capabilityKey === 'llm.chat') {
        const declared = effectiveInput.maxOutputTokens;
        const valid = typeof declared === 'number' && Number.isFinite(declared) && declared > 0;
        // R04：预算估算与真实请求必须共享同一个显式输出上限。
        effectiveInput.maxOutputTokens = valid ? Math.floor(declared) : 1024;
        // F057：默认输出长度(1024)与不可突破硬上限(HARD_MAX_OUTPUT_TOKENS / 路由 / 模型上限)分离并逐候选封顶。
        effectiveInput.maxOutputTokens = Math.min(effectiveInput.maxOutputTokens as number, HARD_MAX_OUTPUT_TOKENS);
        const hardCap = resolveHardMaxOutputTokensCap(constraints, routeParams, conn);
        effectiveInput.maxOutputTokens = Math.min(effectiveInput.maxOutputTokens as number, hardCap);
      } else if (capabilityKey === 'vision.analyze' && typeof effectiveInput.maxOutputTokens === 'number') {
        const hardCap = resolveHardMaxOutputTokensCap(constraints, routeParams, conn);
        effectiveInput.maxOutputTokens = Math.min(Math.floor(effectiveInput.maxOutputTokens), hardCap);
      }
      const candidateModel =
        candidate.model ??
        (typeof routeParams.model === 'string' && routeParams.model.trim() ? routeParams.model.trim() : null);
      const model = normalizeModel(conn, capabilityKey, candidateModel);
      // 按候选检查全部适用预算：付费候选超预算抛 BUDGET_EXCEEDED 可回退到后续免费/本地候选；免费/本地直接放行。
      const reservation = await reserveBudgetForAttempt({
        tenantId,
        ctx: { ...ctx, callId },
        capabilityKey,
        conn,
        input: effectiveInput,
        callId,
        attemptId,
      });
      if (reservation?.duplicate) {
        throw new AppError('IDEMPOTENCY_CONFLICT', '相同 attemptId 已执行或正在执行，拒绝重复调用供应商', {
          retryable: false,
        });
      }
      reservationId = reservation?.id ?? null;
      const isLocal = isLocalOnlyConnection(conn);
      const localLimits = isLocal ? resolveLocalModelLimits(conn) : null;
      const callTimeoutMs = localLimits ? Math.min(timeoutMs, localLimits.maxDurationMs) : timeoutMs;
      let localSlot: AcquiredLocalSlot | null = null;
      if (localLimits) {
        localSlot = await acquireLocalModelSlot({
          tenantId,
          connectionId: conn.id,
          attemptId,
          limits: localLimits,
        });
      }
      started = Date.now();
      adapterInvoked = true;
      let rawOutput: unknown;
      try {
        rawOutput = await invokeAdapter(
          conn,
          capabilityKey,
          model,
          effectiveInput,
          callTimeoutMs,
          effectiveSignal,
        );
      } finally {
        if (localSlot) await releaseLocalModelSlot({ tenantId, attemptId: localSlot.attemptId });
      }
      const parsedOutput = desc.outputZod.safeParse(rawOutput);
      if (!parsedOutput.success) {
        throw new AppError(
          'CAPABILITY_OUTPUT_INVALID',
          `能力 ${capabilityKey} 输出格式不合法：${parsedOutput.error.issues.map((x) => x.path.join('.')).join(', ')}`,
        );
      }
      const output = parsedOutput.data as T;
      const meta: CapabilityCallMeta = {
        capabilityKey,
        connectionId: conn.id,
        connectionKey: conn.connection_key,
        adapter: conn.adapter,
        model,
        taskType: ctx.taskType ?? null,
        routeId: route.id,
        fallbackUsed: i > 0,
        callId,
        attemptId,
      };
      const usage = extractUsage(output);
      let costInfo: { cost: number | null; costKnown: boolean; costCurrency: string | null; priceVersion: string | null } = {
        cost: null,
        costKnown: false,
        costCurrency: null,
        priceVersion: null,
      };
      if (opts.recordUsage !== false) {
        costInfo = await recordCapabilityUsage({
          tenantId,
          ctx,
          capabilityKey,
          meta,
          conn,
          usage,
          inputData: effectiveInput,
          latencyMs: Date.now() - started,
          inputTokensFallback: estimateTokensFromText(JSON.stringify(parsedInput.data)).valueOf(),
          outputTokensFallback: estimateTokensFromText(JSON.stringify(output)).valueOf(),
          reservationId,
          callId,
          attemptId,
        });
        reservationId = null;
        meta.cost = costInfo.cost;
        meta.costKnown = costInfo.costKnown;
        meta.costCurrency = costInfo.costCurrency;
        meta.priceVersion = costInfo.priceVersion;
      } else {
        await releaseBudgetReservation(reservationId);
        reservationId = null;
      }
      return { output, meta };
    } catch (err) {
      const appErr =
        err instanceof AppError
          ? err
          : new AppError('PROVIDER_UNAVAILABLE', err instanceof Error ? err.message : '能力调用失败', { retryable: true });
      if (reservationId) {
        const causeCode = (appErr.cause as { code?: string } | undefined)?.code;
        const knownNotSent =
          appErr.code === 'POLICY_DENIED' ||
          appErr.code === 'CAPABILITY_INPUT_INVALID' ||
          appErr.code === 'CONSENT_REQUIRED' ||
          appErr.code === 'RESOURCE_BUDGET_EXCEEDED' ||
          (appErr.code === 'PROVIDER_UNAVAILABLE' && (causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND'));
        if (adapterInvoked && conn && !knownNotSent) {
          const pendingReconcile = isUnknownExternalOutcome(appErr);
          // 外部结果未知：保留 pending_reconcile 占用等待对账；模型已返回但输出非法：settled_unknown。
          // 两种情况都不能按 0 美元结算或盲目重发。
          try {
            await recordCapabilityUsage({
              tenantId,
              ctx,
              capabilityKey,
              meta: {
                capabilityKey,
                connectionId: conn.id,
                connectionKey: conn.connection_key,
                adapter: conn.adapter,
                model: normalizeModel(conn, capabilityKey, candidate.model ?? null),
                taskType: ctx.taskType ?? null,
                routeId: route.id,
                fallbackUsed: i > 0,
                callId,
                attemptId,
              },
              conn,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true },
              latencyMs: Date.now() - started,
              inputData: effectiveInput,
              reservationId,
              forceUnknownCost: true,
              pendingReconcile,
              failure: true,
              callId,
              attemptId,
            });
          } catch {
            // 保持 reserved/pending 保守占用
          }
        } else {
          // 明确未发送/本地前置校验失败：释放预留，不记为已花费。
          await releaseBudgetReservation(reservationId, knownNotSent ? 'not_sent' : 'before_invoke');
        }
        reservationId = null;
      }
      lastErr = appErr;
      await auditAttemptFailure(tenantId, ctx, capabilityKey, route, conn, candidate, appErr, i);
      const canFallback = i < candidates.length - 1 && isFallbackAllowedError(appErr);
      if (!canFallback) {
        if (i > 0 && appErr.code === 'CONNECTION_DISABLED' && lastErr) throw appErr;
        throw appErr;
      }
    }
  }
  throw lastErr ?? new AppError('CONNECTION_DISABLED', '没有可用连接', { retryable: false });
}

/** 前置检查：解析默认路由并验证首个可用候选（不发起实际模型调用）。 */
export async function preflightCapability(
  tenantId: string,
  ctx: CapabilityCallContext,
  capabilityKey: string,
  inputSample?: unknown,
): Promise<CapabilityCallMeta> {
  const desc = getCapabilityDescriptor(capabilityKey);
  if (!desc) throw new AppError('CAPABILITY_NOT_FOUND', `未知能力：${capabilityKey}`);
  if (inputSample !== undefined) {
    const parsed = desc.inputZod.safeParse(inputSample);
    if (!parsed.success) throw new AppError('CAPABILITY_INPUT_INVALID', '能力输入参数不合法');
  }
  const route = await resolveCapabilityRoute(tenantId, capabilityKey, ctx.taskType, ctx.routeId);
  const candidates = candidatesFromRoute(route);
  let lastErr: AppError | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    try {
      const conn = await checkCandidate(tenantId, ctx, route, capabilityKey, candidate);
      const model = normalizeModel(conn, capabilityKey, candidate.model);
      return {
        capabilityKey,
        connectionId: conn.id,
        connectionKey: conn.connection_key,
        adapter: conn.adapter,
        model,
        taskType: ctx.taskType ?? null,
        routeId: route.id,
        fallbackUsed: i > 0,
      };
    } catch (err) {
      const appErr =
        err instanceof AppError
          ? err
          : new AppError('CONNECTION_DISABLED', err instanceof Error ? err.message : '连接不可用', { retryable: true });
      lastErr = appErr;
      if (!(appErr.code === 'CONNECTION_DISABLED' && appErr.retryable) || i >= candidates.length - 1) {
        throw appErr;
      }
    }
  }
  throw lastErr ?? new AppError('ROUTE_NOT_CONFIGURED', '没有可用连接');
}

export async function completeChat(
  tenantId: string,
  ctx: CapabilityCallContext,
  args: {
    messages: ChatMessage[];
    taskType?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseSchema?: Record<string, unknown>;
  },
): Promise<{ text: string; finishReason: string; model: string; usage: TokenUsage; toolCalls?: Array<{ id: string; type: string; name: string; arguments: string }>; meta: CapabilityCallMeta }> {
  const result = await callCapability<{
    text: string;
    finishReason: string;
    model: string;
    usage: TokenUsage;
    toolCalls?: Array<{ id: string; type: string; name: string; arguments: string }>;
  }>(
    tenantId,
    { ...ctx, taskType: args.taskType ?? ctx.taskType, signal: args.signal, timeoutMs: args.timeoutMs ?? ctx.timeoutMs },
    'llm.chat',
    {
      messages: args.messages,
      taskType: args.taskType ?? ctx.taskType,
      maxOutputTokens: args.maxOutputTokens,
      temperature: args.temperature,
      ...(args.tools ? { tools: args.tools } : {}),
      ...(args.toolChoice !== undefined ? { toolChoice: args.toolChoice } : {}),
      ...(args.responseSchema ? { responseSchema: args.responseSchema } : {}),
    },
  );
  return { ...result.output, meta: result.meta };
}

export async function embedText(
  tenantId: string,
  ctx: CapabilityCallContext,
  text: string,
): Promise<{
  embedding: number[];
  model: string;
  usage: TokenUsage;
  meta: CapabilityCallMeta;
}> {
  const result = await callCapability<{
    vectors: number[][];
    model: string;
    dimensions: number;
    usage: TokenUsage;
  }>(tenantId, ctx, 'embedding', { texts: [text] });
  return {
    embedding: result.output.vectors[0] ?? [],
    model: result.output.model,
    usage: result.output.usage,
    meta: result.meta,
  };
}

/**
 * 聊天流式能力调用：首个 delta 之前允许在可重试错误上回退；一旦输出过 token 不再回退。
 * R-02：流式 usage 由网关统一记入 usage_records；断流/取消不伪造 done，也不记虚假用量。
 */
export async function streamChatCapability(
  tenantId: string,
  ctx: CapabilityCallContext,
  args: {
    messages: ChatMessage[];
    taskType?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxOutputTokens?: number;
    temperature?: number;
    tools?: unknown[];
    toolChoice?: unknown;
    responseSchema?: Record<string, unknown>;
  },
): Promise<CapabilityStreamHandle> {
  const desc = getCapabilityDescriptor('llm.chat')!;
  const inputParsed = desc.inputZod.safeParse({
    messages: args.messages,
    taskType: args.taskType ?? ctx.taskType,
    ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
    ...(args.tools !== undefined ? { tools: args.tools } : {}),
    ...(args.toolChoice !== undefined ? { toolChoice: args.toolChoice } : {}),
    ...(args.responseSchema !== undefined ? { responseSchema: args.responseSchema } : {}),
  });
  if (!inputParsed.success) throw new AppError('CAPABILITY_INPUT_INVALID', '对话输入参数不合法');
  const taskType = args.taskType ?? ctx.taskType ?? 'conversation';
  const route = await resolveCapabilityRoute(tenantId, 'llm.chat', taskType, ctx.routeId);
  const candidates = candidatesFromRoute(route);
  const timeoutMs =
    args.timeoutMs ??
    (typeof (route.constraints as Record<string, unknown>)?.timeoutMs === 'number'
      ? Number((route.constraints as Record<string, unknown>).timeoutMs)
      : undefined) ??
    desc.timeoutMs;
  const callId = ctx.callId ?? newId();
  const effectiveSignal = withJobSignal(args.signal ?? ctx.signal);
  let currentMeta: CapabilityCallMeta | null = null;
  let currentConn: ConnectionRecord | null = null;

  async function* run(): AsyncGenerator<StreamChunk> {
    let lastErr: AppError | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const attemptId = ctx.attemptId && candidates.length === 1 ? ctx.attemptId : newId();
      let conn: ConnectionRecord | null = null;
      let reservationId: string | null = null;
      try {
        conn = await checkCandidate(tenantId, ctx, route, 'llm.chat', candidate);
        if (effectiveSignal?.aborted) throw new AppError('EXPIRED', '生成已取消');
        const constraints = (route.constraints ?? {}) as Record<string, unknown>;
        const routeParams = candidate.params ?? {};
        const candidateModel =
          candidate.model ??
          (typeof routeParams.model === 'string' && routeParams.model.trim() ? routeParams.model.trim() : null);
        const model = normalizeModel(conn, 'llm.chat', candidateModel);
        const temperature =
          args.temperature ??
          (typeof routeParams.temperature === 'number' ? routeParams.temperature : undefined) ??
          (typeof constraints.temperature === 'number' ? constraints.temperature : undefined);
        const requestedMaxOutputTokens =
          args.maxOutputTokens ??
          positiveIntOrNull(routeParams.defaultMaxOutputTokens) ??
          positiveIntOrNull(routeParams.maxOutputTokens) ??
          positiveIntOrNull(constraints.defaultMaxOutputTokens) ??
          positiveIntOrNull(constraints.maxOutputTokens) ??
          undefined;
        // R04 + F057：流式与非流式统一执行默认长度 + 多来源硬上限取最小值（含所有回退候选），确保预留与实际请求同值封顶。
        const rawMaxOutputTokens =
          typeof requestedMaxOutputTokens === 'number' &&
          Number.isFinite(requestedMaxOutputTokens) &&
          requestedMaxOutputTokens > 0
            ? Math.floor(requestedMaxOutputTokens)
            : 1024;
        const hardCap = resolveHardMaxOutputTokensCap(constraints, routeParams, conn);
        const maxOutputTokens = Math.min(rawMaxOutputTokens, HARD_MAX_OUTPUT_TOKENS, hardCap);
        const meta: CapabilityCallMeta = {
          capabilityKey: 'llm.chat',
          connectionId: conn.id,
          connectionKey: conn.connection_key,
          adapter: conn.adapter,
          model,
          taskType,
          routeId: route.id,
          fallbackUsed: i > 0,
          callId,
          attemptId,
        };
        currentMeta = meta;
        currentConn = conn;
        const reservation = await reserveBudgetForAttempt({
          tenantId,
          ctx: { ...ctx, callId },
          capabilityKey: 'llm.chat',
          conn,
          input: {
            messages: args.messages,
            maxOutputTokens,
            ...(args.tools ? { tools: args.tools } : {}),
            ...(args.responseSchema ? { responseSchema: args.responseSchema } : {}),
          },
          callId,
          attemptId,
        });
        if (reservation?.duplicate) {
          throw new AppError('IDEMPOTENCY_CONFLICT', '相同 attemptId 已执行或正在执行，拒绝重复调用供应商', {
            retryable: false,
          });
        }
        reservationId = reservation?.id ?? null;
        const isLocal = isLocalOnlyConnection(conn);
        const localLimits = isLocal ? resolveLocalModelLimits(conn) : null;
        const callTimeoutMs = localLimits ? Math.min(timeoutMs, localLimits.maxDurationMs) : timeoutMs;
        let localSlot: AcquiredLocalSlot | null = null;
        const provider = toResolvedProvider(conn, 'llm.chat', model);
        const llm = getLlm(provider);
        let emittedDelta = false;
        let streamedText = '';
        const startedAt = Date.now();
        try {
          if (localLimits) {
            localSlot = await acquireLocalModelSlot({
              tenantId,
              connectionId: conn.id,
              attemptId,
              limits: localLimits,
            });
          }
          for await (const chunk of llm.streamChat({
            messages: args.messages,
            taskType,
            signal: effectiveSignal,
            timeoutMs: callTimeoutMs,
            ...(temperature !== undefined ? { temperature } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
            ...(args.tools ? { tools: args.tools } : {}),
            ...(args.toolChoice !== undefined ? { toolChoice: args.toolChoice } : {}),
            ...(args.responseSchema ? { responseSchema: args.responseSchema } : {}),
          })) {
            if (chunk.type === 'error') {
              const err = new AppError(
                (chunk.code as AppError['code']) || 'PROVIDER_UNAVAILABLE',
                chunk.message,
                { retryable: chunk.retryable },
              );
              throw err;
            }
            if (chunk.type === 'delta') {
              emittedDelta = true;
              streamedText += chunk.text ?? '';
              yield chunk;
            } else if (chunk.type === 'done') {
              const finalMeta = { ...meta, model: model || chunk.model };
              currentMeta = finalMeta;
              const costInfo = await recordCapabilityUsage({
                tenantId,
                ctx,
                capabilityKey: 'llm.chat',
                meta: finalMeta,
                conn,
                usage: chunk.usage,
                latencyMs: Date.now() - startedAt,
                inputData: { messages: args.messages },
                reservationId,
                callId,
                attemptId,
              });
              reservationId = null;
              finalMeta.cost = costInfo.cost;
              finalMeta.costKnown = costInfo.costKnown;
              finalMeta.costCurrency = costInfo.costCurrency;
              finalMeta.priceVersion = costInfo.priceVersion;
              yield { ...chunk, model: finalMeta.model };
              return;
            }
          }
          // 流意外结束（无 done/error）：断流不伪造完成与 usage。
          if (!emittedDelta) {
            throw new AppError('PROVIDER_UNAVAILABLE', '模型流式响应意外结束', { retryable: true });
          }
          throw new AppError('PROVIDER_UNAVAILABLE', '模型流式响应意外中断', { retryable: true });
        } catch (streamErr) {
          const appErr =
            streamErr instanceof AppError
              ? streamErr
              : new AppError('PROVIDER_UNAVAILABLE', streamErr instanceof Error ? streamErr.message : '模型流式调用失败', {
                  retryable: true,
                });
          lastErr = appErr;
          await auditAttemptFailure(tenantId, ctx, 'llm.chat', route, conn, candidate, appErr, i);
          // 已输出部分 token 后断流/取消：按已输出文本记录“估算”用量并结算预留，避免流式中断完全逃逸预算统计。
          if (emittedDelta) {
            try {
              const inTok = estimateTokensFromText(JSON.stringify(args.messages));
              const outTok = estimateTokensFromText(streamedText);
              await recordCapabilityUsage({
                tenantId,
                ctx,
                capabilityKey: 'llm.chat',
                meta,
                conn,
                usage: { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok, estimated: true },
                latencyMs: Date.now() - startedAt,
                inputData: { messages: args.messages },
                reservationId,
                callId,
                attemptId,
                failure: true,
              });
            } catch {
              /* 估算用量落库失败时预留保持 reserved 保守占用，不覆盖原始流错误 */
            }
            reservationId = null;
          } else {
            const causeCode = (appErr.cause as { code?: string } | undefined)?.code;
            const knownNotSent =
              appErr.code === 'POLICY_DENIED' ||
              appErr.code === 'CAPABILITY_INPUT_INVALID' ||
              appErr.code === 'CONSENT_REQUIRED' ||
              appErr.code === 'RESOURCE_BUDGET_EXCEEDED' ||
              (appErr.code === 'PROVIDER_UNAVAILABLE' && (causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND'));
            if (conn && !knownNotSent) {
              try {
                await recordCapabilityUsage({
                  tenantId,
                  ctx,
                  capabilityKey: 'llm.chat',
                  meta,
                  conn,
                  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true },
                  latencyMs: Date.now() - startedAt,
                  inputData: { messages: args.messages },
                  reservationId,
                  forceUnknownCost: true,
                  pendingReconcile: isUnknownExternalOutcome(appErr),
                  failure: true,
                  callId,
                  attemptId,
                });
              } catch {
                /* 保持占用 */
              }
            } else {
              await releaseBudgetReservation(reservationId, 'not_sent');
            }
            reservationId = null;
          }
          if (!emittedDelta && i < candidates.length - 1 && appErr.retryable) {
            continue;
          }
          yield { type: 'error', code: appErr.code, message: appErr.message, retryable: appErr.retryable };
          return;
        } finally {
          if (localSlot) await releaseLocalModelSlot({ tenantId, attemptId: localSlot.attemptId }).catch(() => undefined);
          // 消费者提前退出（routes-chat abort/断开 break）不会进入 catch，但会触发 generator.return()
          // 并执行 finally：此刻必须结算或释放仍挂着的预留，避免占用预算直到 UTC 日切。
          if (reservationId && conn) {
            try {
              const inTok = estimateTokensFromText(JSON.stringify(args.messages));
              const outTok = streamedText ? estimateTokensFromText(streamedText) : 0;
              await recordCapabilityUsage({
                tenantId,
                ctx,
                capabilityKey: 'llm.chat',
                meta,
                conn,
                usage: {
                  inputTokens: inTok,
                  outputTokens: outTok,
                  totalTokens: inTok + outTok,
                  estimated: true,
                },
                latencyMs: Date.now() - startedAt,
                inputData: { messages: args.messages },
                reservationId,
                forceUnknownCost: !emittedDelta,
                pendingReconcile: !emittedDelta,
                failure: true,
                callId,
                attemptId,
              });
              reservationId = null;
            } catch {
              // 结算失败时保留 reserved 继续保守占用，优先保证不逃逸预算统计。
            }
          }
        }
      } catch (err) {
        await releaseBudgetReservation(reservationId);
        reservationId = null;
        const appErr =
          err instanceof AppError
            ? err
            : new AppError('PROVIDER_UNAVAILABLE', err instanceof Error ? err.message : '模型连接不可用', { retryable: true });
        lastErr = appErr;
        await auditAttemptFailure(tenantId, ctx, 'llm.chat', route, conn, candidate, appErr, i);
        const canFallback =
          i < candidates.length - 1 && (appErr.retryable === true || appErr.code === 'BUDGET_EXCEEDED');
        if (canFallback) continue;
        yield { type: 'error', code: appErr.code, message: appErr.message, retryable: appErr.retryable };
        return;
      }
    }
    const err = lastErr ?? new AppError('ROUTE_NOT_CONFIGURED', '没有可用的对话连接');
    yield { type: 'error', code: err.code, message: err.message, retryable: err.retryable };
  }

  return {
    stream: run(),
    current: () => currentMeta,
    assertConsent: async () => {
      if (!currentMeta || !currentConn) return;
      await assertCapabilityConsent(tenantId, ctx.userId, currentConn, 'llm.chat');
    },
  };
}