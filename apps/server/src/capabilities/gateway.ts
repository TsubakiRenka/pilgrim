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
import { getConfig } from '../config.js';
import { getCapabilityDescriptor, estimateTokensFromText, type TokenUsage } from './registry.js';
import { getLlm, type ChatMessage, type StreamChunk } from '../llm/gateway.js';
import type { ResolvedProvider } from '../settings/provider-service.js';
import { getCapabilityRouteRow, type CapabilityRouteRecord } from '../capability-routes/route-service.js';
import { callOperationCapability } from '../operations/operation-service.js';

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
  routeId?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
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
  return conn;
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
        signal,
      });
      return { text: res.text, finishReason: res.finishReason, model, usage: res.usage };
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
        signal,
      });
      return { text: res.text, finishReason: res.finishReason, model, usage: res.usage };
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
    if (capabilityKey === 'vision.analyze') {
      return callOpenAiVision(
        conn,
        model,
        input as { image: { mimeType: string; dataBase64: string }; prompt: string; detail?: string; maxOutputTokens?: number },
        timeoutMs,
      );
    }
    if (capabilityKey === 'audio.transcribe') {
      return callOpenAiTranscribe(
        conn,
        model,
        input as { audio: { mimeType: string; dataBase64: string }; language?: string },
        timeoutMs,
      );
    }
    if (capabilityKey === 'audio.synthesize') {
      return callOpenAiSynthesize(
        conn,
        model,
        input as { text: string; voice?: string; format?: 'mp3' | 'wav' | 'opus' | 'aac'; speed?: number },
        timeoutMs,
      );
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
}): Promise<{ cost: number | null; costKnown: boolean; costCurrency: string | null; priceVersion: string | null }> {
  const { tenantId, ctx, capabilityKey, meta, usage, conn } = args;
  const inputTokens = Math.max(0, Math.floor(usage.inputTokens || args.inputTokensFallback || 0));
  const outputTokens = Math.max(0, Math.floor(usage.outputTokens || args.outputTokensFallback || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.floor(usage.totalTokens || 0));
  const taskType =
    ctx.usageTaskType ?? ctx.taskType ?? (capabilityKey === 'llm.chat' ? 'conversation' : capabilityKey);
  const inputData = args.inputData ?? {};
  const audioSeconds =
    typeof inputData.durationSeconds === 'number'
      ? inputData.durationSeconds
      : typeof (inputData.audio as Record<string, unknown> | undefined)?.durationSeconds === 'number'
        ? Number((inputData.audio as Record<string, unknown>).durationSeconds)
        : undefined;
  const pricing = extractPricing(conn.config);
  const costInfo = args.forceUnknownCost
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
        imageCount: capabilityKey === 'vision.analyze' ? 1 : undefined,
        audioSeconds: capabilityKey === 'audio.transcribe' ? audioSeconds : undefined,
        characters: capabilityKey === 'audio.synthesize' ? String(inputData.text ?? '').length : undefined,
      });
  const insertSql = `INSERT INTO usage_records(
         id, tenant_id, agent_id, user_id, provider_id, connection_id, capability_key,
         model, task_type, input_tokens, output_tokens, total_tokens, latency_ms, usage_estimated,
         cost, cost_currency, price_version, cost_known, correlation_id, budget_reservation_id, plugin_instance_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`;
  const usageValues = [
    newId(),
    tenantId,
    ctx.agentId ?? null,
    ctx.userId ?? null,
    meta.connectionKey,
    meta.connectionId,
    capabilityKey,
    meta.model,
    taskType,
    inputTokens,
    outputTokens,
    totalTokens,
    Math.max(0, Math.round(args.latencyMs)),
    usage.estimated,
    costInfo.cost,
    costInfo.costCurrency,
    costInfo.priceVersion,
    costInfo.costKnown,
    ctx.correlationId ?? null,
  ];
  const valuesWithReservation = (reservationId: string | null) => [
    ...usageValues,
    reservationId,
    ctx.pluginInstanceId ?? null,
  ];
  try {
    if (args.reservationId) {
      // 记账与预留结算同事务提交：成功则 settled（实际成本）或 settled_unknown（保留保守占用）；
      // 失败时事务回滚、预留保持 reserved 继续计入预算（保守），避免漏记成本。
      await withTransaction(async (client) => {
        await client.query(insertSql, valuesWithReservation(args.reservationId ?? null));
        await client.query(
          `UPDATE usage_budget_reservations
              SET status=$2, final_cost=$3, settled_at=now()
            WHERE id=$1 AND status='reserved'`,
          [
            args.reservationId,
            costInfo.costKnown ? 'settled' : 'settled_unknown',
            costInfo.costKnown ? costInfo.cost : null,
          ],
        );
      });
    } else {
      await query(insertSql, valuesWithReservation(null));
    }
  } catch {
    // 用量落库失败不影响已完成的模型调用结果；若存在 reservationId，则预留保持 reserved 由预算继续保守占用。
  }
  return costInfo;
}

function roundUsd6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function budgetExempt(conn: ConnectionRecord, capabilityKey: string): boolean {
  if (conn.adapter === 'fake') return true;
  const policy = (conn.data_policy ?? {}) as Record<string, unknown>;
  const location = String(policy.processingLocation ?? policy.processing_location ?? '');
  if (location === 'local_only') return true;
  const pricing = extractPricing(conn.config);
  if (!pricing || !pricing.version || !pricing.currency) return false;
  const zero = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v === 0;
  switch (capabilityKey) {
    case 'llm.chat':
      return zero(pricing.inputPer1k) && zero(pricing.outputPer1k);
    case 'embedding':
      return zero(pricing.inputPer1k);
    case 'vision.analyze':
      return zero(pricing.perImage);
    case 'audio.transcribe':
      return zero(pricing.perAudioSecond);
    case 'audio.synthesize':
      return zero(pricing.perCharacter);
    default:
      return false;
  }
}

/** 估算候选调用需要预留的预算上限；缺价格/缺计费量时退回保守 unknown 预留，绝不按 0 处理。 */
export function estimateBudgetReserve(
  conn: ConnectionRecord,
  capabilityKey: string,
  input: unknown,
): { reserveUsd: number; pricingKnown: boolean } {
  const unknownReserve = getConfig().PAID_UNKNOWN_COST_RESERVE_USD;
  const fallback = { reserveUsd: unknownReserve, pricingKnown: false };
  const pricing = extractPricing(conn.config);
  if (!pricing || !pricing.version || !pricing.currency) return fallback;
  const data = (input ?? {}) as Record<string, unknown>;
  const positiveNum = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  try {
    switch (capabilityKey) {
      case 'llm.chat': {
        if (typeof pricing.inputPer1k !== 'number' || typeof pricing.outputPer1k !== 'number') return fallback;
        const inTokens = Math.max(1, estimateTokensFromText(JSON.stringify(data.messages ?? data)).valueOf());
        const maxOut = positiveNum(data.maxOutputTokens) ?? 1024;
        return {
          reserveUsd: roundUsd6((inTokens / 1000) * pricing.inputPer1k + (maxOut / 1000) * pricing.outputPer1k),
          pricingKnown: true,
        };
      }
      case 'embedding': {
        if (typeof pricing.inputPer1k !== 'number') return fallback;
        const text = Array.isArray(data.texts) ? data.texts.map(String).join(' ') : String(data.text ?? '');
        const tokens = Math.max(1, estimateTokensFromText(text).valueOf());
        return { reserveUsd: roundUsd6((tokens / 1000) * pricing.inputPer1k), pricingKnown: true };
      }
      case 'vision.analyze': {
        if (typeof pricing.perImage !== 'number') return fallback;
        const count = Math.max(1, Math.ceil(positiveNum(data.imageCount) ?? 1));
        return { reserveUsd: roundUsd6(count * pricing.perImage), pricingKnown: true };
      }
      case 'audio.transcribe': {
        if (typeof pricing.perAudioSecond !== 'number') return fallback;
        const audio = data.audio && typeof data.audio === 'object' ? (data.audio as Record<string, unknown>) : null;
        const seconds = positiveNum(data.durationSeconds) ?? positiveNum(audio?.durationSeconds);
        if (seconds === null) return fallback;
        return { reserveUsd: roundUsd6(seconds * pricing.perAudioSecond), pricingKnown: true };
      }
      case 'audio.synthesize': {
        if (typeof pricing.perCharacter !== 'number') return fallback;
        if (typeof data.text !== 'string') return fallback;
        return { reserveUsd: roundUsd6(data.text.length * pricing.perCharacter), pricingKnown: true };
      }
      default:
        return fallback;
    }
  } catch {
    return fallback;
  }
}

async function releaseBudgetReservation(reservationId: string | null): Promise<void> {
  if (!reservationId) return;
  try {
    await query(
      `UPDATE usage_budget_reservations SET status='released', settled_at=now()
        WHERE id=$1 AND status='reserved'`,
      [reservationId],
    );
  } catch {
    // 释放失败时保持 reserved 继续保守占用预算，后续不再影响正确性。
  }
}

/**
 * 原子预算预留：短事务 + advisory lock(tenant, UTC day) 串行化同租户当日预算检查与预留。
 * 免费/fake/本地能力直接放行不占预算；付费调用按候选估算预留（价格未知按保守配置），
 * 已结算 known 成本 + 历史 unknown 调用保守成本 + 活跃预留 不得超过日预算。
 */
async function reserveDailyBudget(
  tenantId: string,
  capabilityKey: string,
  conn: ConnectionRecord,
  input: unknown,
): Promise<string | null> {
  const budget = getConfig().PAID_DAILY_BUDGET_USD;
  if (!Number.isFinite(budget) || budget <= 0) return null;
  if (budgetExempt(conn, capabilityKey)) return null;
  const unknownReserve = getConfig().PAID_UNKNOWN_COST_RESERVE_USD;
  const estimate = estimateBudgetReserve(conn, capabilityKey, input);
  const reserveUsd = Math.max(0, estimate.reserveUsd);
  return withTransaction(async (client) => {
    const dayRes = await client.query<{ day: string }>(
      `SELECT (now() AT TIME ZONE 'UTC')::date::text AS day`,
    );
    const day = dayRes.rows[0]!.day;
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))`, [tenantId, day]);
    const spentRes = await client.query<{ spent: number }>(
      `SELECT COALESCE(sum(CASE
           WHEN u.cost_known=true AND u.cost IS NOT NULL THEN u.cost
           ELSE $2::numeric
         END),0)::float8 AS spent
         FROM usage_records u
         LEFT JOIN connections c ON c.id = u.connection_id AND c.tenant_id = u.tenant_id
        WHERE u.tenant_id=$1
          AND u.created_at >= (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
          AND NOT (
            COALESCE(c.adapter, '') = 'fake'
            OR COALESCE(c.data_policy->>'processingLocation', c.data_policy->>'processing_location', '') = 'local_only'
            OR (
              c.config->'pricing'->>'version' IS NOT NULL
              AND c.config->'pricing'->>'currency' IS NOT NULL
              AND CASE u.capability_key
                WHEN 'llm.chat' THEN
                  jsonb_typeof(c.config->'pricing'->'inputPer1k') = 'number'
                  AND (c.config->'pricing'->>'inputPer1k')::numeric = 0
                  AND jsonb_typeof(c.config->'pricing'->'outputPer1k') = 'number'
                  AND (c.config->'pricing'->>'outputPer1k')::numeric = 0
                WHEN 'embedding' THEN
                  jsonb_typeof(c.config->'pricing'->'inputPer1k') = 'number'
                  AND (c.config->'pricing'->>'inputPer1k')::numeric = 0
                WHEN 'vision.analyze' THEN
                  jsonb_typeof(c.config->'pricing'->'perImage') = 'number'
                  AND (c.config->'pricing'->>'perImage')::numeric = 0
                WHEN 'audio.transcribe' THEN
                  jsonb_typeof(c.config->'pricing'->'perAudioSecond') = 'number'
                  AND (c.config->'pricing'->>'perAudioSecond')::numeric = 0
                WHEN 'audio.synthesize' THEN
                  jsonb_typeof(c.config->'pricing'->'perCharacter') = 'number'
                  AND (c.config->'pricing'->>'perCharacter')::numeric = 0
                ELSE false
              END
            )
          )`,
      [tenantId, unknownReserve],
    );
    const reservedRes = await client.query<{ reserved: number }>(
      `SELECT COALESCE(sum(reserved_usd),0)::float8 AS reserved
         FROM usage_budget_reservations
        WHERE tenant_id=$1 AND budget_day=$2::date AND status='reserved'`,
      [tenantId, day],
    );
    const spent = Number(spentRes.rows[0]?.spent ?? 0);
    const reserved = Number(reservedRes.rows[0]?.reserved ?? 0);
    if (spent + reserved + reserveUsd > budget + 1e-9) {
      throw new AppError(
        'BUDGET_EXCEEDED',
        `今日付费能力预算不足（已用 $${spent.toFixed(4)}，进行中预留 $${reserved.toFixed(4)}，本次需预留 $${reserveUsd.toFixed(4)}，日预算 $${budget.toFixed(2)}）。`,
        {
          details: {
            capabilityKey,
            spent,
            reserved,
            requested: reserveUsd,
            budget,
            pricingKnown: estimate.pricingKnown,
            unknownReserve,
          },
        },
      );
    }
    const id = newId();
    await client.query(
      `INSERT INTO usage_budget_reservations(
         id, tenant_id, budget_day, connection_id, capability_key, reserved_usd, status
       ) VALUES ($1,$2,$3::date,$4,$5,$6,'reserved')`,
      [id, tenantId, day, conn.id, capabilityKey, reserveUsd],
    );
    return id;
  });
}
function extractUsage(output: unknown): TokenUsage {
  if (output && typeof output === 'object') {
    const u = (output as Record<string, unknown>).usage;
    if (u && typeof u === 'object') {
      const row = u as Record<string, unknown>;
      const inputTokens = Number(row.inputTokens ?? 0) || 0;
      const outputTokens = Number(row.outputTokens ?? 0) || 0;
      const totalTokens = Number(row.totalTokens ?? 0) || inputTokens + outputTokens;
      return { inputTokens, outputTokens, totalTokens, estimated: row.estimated !== false };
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
  let lastErr: AppError | null = null;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    let conn: ConnectionRecord | null = null;
    let reservationId: string | null = null;
    let adapterInvoked = false;
    let started = Date.now();
    let effectiveInput: Record<string, unknown> = {};
    try {
      conn = await checkCandidate(tenantId, ctx, route, capabilityKey, candidate);
      const constraints = (route.constraints ?? {}) as Record<string, unknown>;
      const routeParams = candidate.params ?? {};
      const mergedParams: Record<string, unknown> = {
        ...(typeof constraints.maxOutputTokens === 'number' ? { maxOutputTokens: constraints.maxOutputTokens } : {}),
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
      const candidateModel =
        candidate.model ??
        (typeof routeParams.model === 'string' && routeParams.model.trim() ? routeParams.model.trim() : null);
      const model = normalizeModel(conn, capabilityKey, candidateModel);
      // 按候选检查预算：付费候选超预算抛 BUDGET_EXCEEDED 可回退到后续免费/本地候选；免费/本地直接放行。
      reservationId = await reserveDailyBudget(tenantId, capabilityKey, conn, effectiveInput);
      started = Date.now();
      adapterInvoked = true;
      const rawOutput = await invokeAdapter(
        conn,
        capabilityKey,
        model,
        effectiveInput,
        timeoutMs,
        ctx.signal,
      );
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
      if (reservationId) {
        if (adapterInvoked && conn) {
          // 模型已返回但后续校验/处理失败：仍按估算结算，避免已产生费用逃逸预算统计。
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
              },
              conn,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true },
              latencyMs: Date.now() - started,
              inputData: effectiveInput,
              reservationId,
              // 模型已返回但输出校验/解析失败：按“未知成本”保守结算为 settled_unknown，
              // 不能以 0 tokens 误算为 0 美元从而绕过预算。
              forceUnknownCost: true,
            });
          } catch {
            // 保持 reserved 保守占用
          }
        } else {
          await releaseBudgetReservation(reservationId);
        }
        reservationId = null;
      }
      const appErr =
        err instanceof AppError
          ? err
          : new AppError('PROVIDER_UNAVAILABLE', err instanceof Error ? err.message : '能力调用失败', { retryable: true });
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
  },
): Promise<{ text: string; finishReason: string; model: string; usage: TokenUsage; meta: CapabilityCallMeta }> {
  const result = await callCapability<{
    text: string;
    finishReason: string;
    model: string;
    usage: TokenUsage;
  }>(
    tenantId,
    { ...ctx, taskType: args.taskType ?? ctx.taskType, signal: args.signal, timeoutMs: args.timeoutMs ?? ctx.timeoutMs },
    'llm.chat',
    {
      messages: args.messages,
      taskType: args.taskType ?? ctx.taskType,
      maxOutputTokens: args.maxOutputTokens,
      temperature: args.temperature,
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
  },
): Promise<CapabilityStreamHandle> {
  const desc = getCapabilityDescriptor('llm.chat')!;
  const inputParsed = desc.inputZod.safeParse({
    messages: args.messages,
    taskType: args.taskType ?? ctx.taskType,
    ...(args.maxOutputTokens !== undefined ? { maxOutputTokens: args.maxOutputTokens } : {}),
    ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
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
  let currentMeta: CapabilityCallMeta | null = null;
  let currentConn: ConnectionRecord | null = null;

  async function* run(): AsyncGenerator<StreamChunk> {
    let lastErr: AppError | null = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      let conn: ConnectionRecord | null = null;
      let reservationId: string | null = null;
      try {
        conn = await checkCandidate(tenantId, ctx, route, 'llm.chat', candidate);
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
        const maxOutputTokens =
          args.maxOutputTokens ??
          (typeof routeParams.maxOutputTokens === 'number' ? routeParams.maxOutputTokens : undefined) ??
          (typeof constraints.maxOutputTokens === 'number' ? constraints.maxOutputTokens : undefined);
        const meta: CapabilityCallMeta = {
          capabilityKey: 'llm.chat',
          connectionId: conn.id,
          connectionKey: conn.connection_key,
          adapter: conn.adapter,
          model,
          taskType,
          routeId: route.id,
          fallbackUsed: i > 0,
        };
        currentMeta = meta;
        currentConn = conn;
        reservationId = await reserveDailyBudget(tenantId, 'llm.chat', conn, {
          messages: args.messages,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        });
        const provider = toResolvedProvider(conn, 'llm.chat', model);
        const llm = getLlm(provider);
        let emittedDelta = false;
        let streamedText = '';
        const startedAt = Date.now();
        try {
          for await (const chunk of llm.streamChat({
            messages: args.messages,
            taskType,
            signal: args.signal,
            timeoutMs,
            ...(temperature !== undefined ? { temperature } : {}),
            ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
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
              });
            } catch {
              /* 估算用量落库失败时预留保持 reserved 保守占用，不覆盖原始流错误 */
            }
            reservationId = null;
          } else {
            await releaseBudgetReservation(reservationId);
            reservationId = null;
          }
          if (!emittedDelta && i < candidates.length - 1 && appErr.retryable) {
            continue;
          }
          yield { type: 'error', code: appErr.code, message: appErr.message, retryable: appErr.retryable };
          return;
        } finally {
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