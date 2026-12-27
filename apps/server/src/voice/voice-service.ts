import { getCapabilityDescriptor } from '../capabilities/registry.js';
import { callCapability, preflightCapability } from '../capabilities/gateway.js';
import { storeMedia } from '../media/media-service.js';
import { executeWithInstance, findEnabledInstanceByProvider } from '../plugins/manager.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { newId } from '../lib/ids.js';

/** 生成一份合法的短静音 WAV（仅当 fake/上游返回非标准字节时兜底，保证媒体 magic 校验通过）。 */
export function createSilenceWav(durationMs = 120, sampleRate = 8000): Buffer {
  const samples = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

export interface VoiceResult {
  mediaId: string;
  mimeType: string;
  durationMs: number | null;
  url: string;
  viaPlugin: boolean;
}

async function loadStoredVoice(tenantId: string, mediaId: string): Promise<VoiceResult> {
  const { rows } = await query(
    `SELECT id, mime, duration_ms FROM media_objects WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [mediaId, tenantId],
  );
  if (!rows[0]) throw new AppError('MEDIA_NOT_FOUND', '语音媒体生成后不可用');
  return {
    mediaId: String(rows[0].id),
    mimeType: String(rows[0].mime),
    durationMs: rows[0].duration_ms !== null && rows[0].duration_ms !== undefined ? Number(rows[0].duration_ms) : null,
    url: `/api/media/${mediaId}`,
    viaPlugin: true,
  };
}

/**
 * 朗读：优先走启用的第一方 voice-output 插件（execute）；未安装/未启用时直接走 audio.synthesize 能力网关 + 媒体存储。
 * 策略/确认由 ActionGateway 在调用前完成；本函数只负责执行与落媒体。
 */
// C-11：未配置语音合成路由时短时熔断自动重复探测（15 秒），避免后台或界面轮询反复触发错误日志，同时保持明确可诊断提示。
const voiceRouteMissingUntil = new Map<string, number>();
export function clearVoiceRouteCircuitBreaker(tenantId?: string): void {
  if (tenantId) voiceRouteMissingUntil.delete(tenantId);
  else voiceRouteMissingUntil.clear();
}

export async function voiceSpeak(input: {
  tenantId: string;
  userId: string;
  agentId: string;
  text: string;
  messageId?: string | null;
  voice?: string;
  format?: 'mp3' | 'wav' | 'opus' | 'aac';
  correlationId?: string | null;
}): Promise<VoiceResult> {
  const text = input.text.trim();
  if (!text) throw AppError.validation('朗读文本不能为空');
  if (!getCapabilityDescriptor('audio.synthesize')) throw new AppError('CAPABILITY_NOT_FOUND', '语音合成能力不可用');

  const plugin = await findEnabledInstanceByProvider(
    input.tenantId,
    (m) => m.kind === 'output_executor' && (m.provides?.actions ?? []).includes('communication.voice'),
  );
  if (plugin) {
    try {
      // 统一权限门：语音合成插件动作执行前检查实例/能力状态（第一方兼容只读默认允许，全局禁止/停用即时生效）。
      const { assertPluginPermission } = await import('../plugins/permission-service.js');
      await assertPluginPermission({
        tenantId: input.tenantId, pluginInstanceId: plugin.instanceId, capabilityKey: 'communication.voice',
        subjectType: 'object', context: { mode: 'interactive', isOwner: true, userId: input.userId, agentId: input.agentId },
      });
      const res = await executeWithInstance(input.tenantId, plugin.instanceId, {
        invocationId: newId(),
        actionKind: 'communication.voice',
        payload: {
          text,
          ...(input.voice ? { voice: input.voice } : {}),
          ...(input.format ? { format: input.format } : {}),
          ...(input.messageId ? { messageId: input.messageId } : {}),
        },
        deadlineMs: plugin.manifest.permissions.maxExecutionMs ?? 60_000,
        context: { userId: input.userId, agentId: input.agentId },
      });
      if (res.status === 'succeeded' && typeof res.outputSummary.mediaId === 'string') {
        return loadStoredVoice(input.tenantId, res.outputSummary.mediaId);
      }
      if (res.status === 'unknown_external_outcome') {
        throw new AppError('UNKNOWN_EXTERNAL_OUTCOME', '语音输出结果未知，未自动重试');
      }
      throw new AppError((res.errorCode ?? 'PROVIDER_UNAVAILABLE') as never, '语音输出插件执行失败');
    } catch (err) {
      // 插件未绑定路由等配置问题：若是策略性拒绝直接抛出；其它执行错误也抛出，不静默换路径绕过绑定。
      if (err instanceof AppError && (err.code === 'POLICY_DENIED' || err.code === 'CONSENT_REQUIRED')) throw err;
      const message = err instanceof Error ? err.message : '语音插件执行失败';
      throw new AppError((err instanceof AppError ? err.code : 'PROVIDER_UNAVAILABLE') as never, message, { retryable: false });
    }
  }

  const blockedUntil = voiceRouteMissingUntil.get(input.tenantId) ?? 0;
  if (blockedUntil > Date.now()) {
    throw new AppError(
      'ROUTE_NOT_CONFIGURED',
      '尚未配置语音合成（TTS）服务路由；请在「设置 -> 模型与能力」中绑定语音模型或启用语音插件后再试。',
      { retryable: false },
    );
  }
  try {
    await preflightCapability(
      input.tenantId,
      {
        userId: input.userId,
        agentId: input.agentId,
        taskType: 'conversation',
        source: 'voice.output',
        correlationId: input.correlationId ?? null,
      },
      'audio.synthesize',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'ROUTE_NOT_CONFIGURED') {
      voiceRouteMissingUntil.set(input.tenantId, Date.now() + 15_000);
      throw new AppError(
        'ROUTE_NOT_CONFIGURED',
        '尚未配置语音合成（TTS）服务路由；请在「设置 -> 模型与能力」中绑定语音模型或启用语音插件后再试。',
        { retryable: false },
      );
    }
    throw err;
  }

  const res = await callCapability<{ audioBase64: string; mimeType: string; model: string }>(
    input.tenantId,
    {
      userId: input.userId,
      agentId: input.agentId,
      taskType: 'conversation',
      source: 'voice.output',
      correlationId: input.correlationId ?? null,
    },
    'audio.synthesize',
    { text: text.slice(0, 5000), ...(input.voice ? { voice: input.voice } : {}), ...(input.format ? { format: input.format } : {}) },
  );
  const raw = Buffer.from(res.output.audioBase64, 'base64');
  // fake 适配器输出的是合法 WAV（Phase 3 已升级）；若上游异常给出非音频字节，拒绝落库而非伪造。
  let durationMs: number | null = null;
  if (raw.length >= 44 && raw.subarray(0, 4).toString('ascii') === 'RIFF') {
    const byteRate = raw.readUInt32LE(28);
    if (byteRate) durationMs = Math.round((Math.max(0, raw.length - 44) / byteRate) * 1000);
  }
  const stored = await storeMedia({
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    buffer: raw,
    filename: 'voice.wav',
    retentionClass: 'session',
    sourceChannel: 'voice',
    trustedKind: 'audio',
    durationMs,
    metadata: { generated: true, messageId: input.messageId ?? null, model: res.output.model },
    correlationId: input.correlationId ?? null,
  });
  return {
    mediaId: stored.mediaId,
    mimeType: stored.mimeType,
    durationMs: stored.durationMs ?? durationMs,
    url: `/api/media/${stored.mediaId}`,
    viaPlugin: false,
  };
}