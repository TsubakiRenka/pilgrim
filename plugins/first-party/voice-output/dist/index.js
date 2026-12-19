import { definePlugin } from '../../../sdk/index.js';

let config = { voice: '', format: 'wav' };
let info = {};

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { name: 'voice-output', apiVersion: '1', actions: ['communication.voice'] };
  },
  health() {
    return { status: 'ok', pluginId: info.pluginId ?? 'voice-output' };
  },
  configure(params) {
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { configured: true };
  },
  async execute(params) {
    const payload = params?.payload ?? params ?? {};
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) return { status: 'failed', errorCode: 'VALIDATION_ERROR', message: '缺少待朗读文本' };
    const voice = payload.voice || config.voice || undefined;
    const format = payload.format || config.format || 'wav';
    const timeoutMs = Math.max(1000, Math.min(60000, Number(params?.deadlineMs) || 60000));
    const result = await plugin.capabilitiesCall(
      'audio.synthesize',
      { text: text.slice(0, 5000), ...(voice ? { voice } : {}), format },
      { timeoutMs },
    );
    const out = result?.output ?? result ?? {};
    if (!out.audioBase64) return { status: 'failed', errorCode: 'PROVIDER_UNAVAILABLE', message: '语音合成无输出' };
    const stored = await plugin.mediaPut({
      kind: 'audio',
      mimeType: out.mimeType || 'audio/wav',
      dataBase64: out.audioBase64,
      retentionClass: 'session',
      durationMs: out.durationMs,
    });
    return {
      status: 'succeeded',
      outputSummary: {
        mediaId: stored.mediaId,
        mimeType: stored.mimeType,
        durationMs: stored.durationMs ?? null,
        messageId: payload.messageId ?? null,
        voice: voice ?? null,
      },
    };
  },
  shutdown() {
    return { ok: true };
  },
});