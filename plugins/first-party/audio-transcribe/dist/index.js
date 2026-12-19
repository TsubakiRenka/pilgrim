import { definePlugin } from '../../../sdk/index.js';

let config = { language: '' };
let info = {};

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { name: 'audio-transcribe', apiVersion: '1', capabilities: ['audio.transcribe'] };
  },
  health() {
    return { status: 'ok', pluginId: info.pluginId ?? 'audio-transcribe' };
  },
  configure(params) {
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { configured: true };
  },
  async process(params) {
    const ref = params?.mediaRef ?? params?.media;
    const mediaId = ref?.mediaId ?? params?.mediaId;
    if (!mediaId) return { error: { code: 'VALIDATION_ERROR', message: '缺少 mediaRef' } };
    const media = await plugin.mediaGet(mediaId);
    const language = params?.hints?.language || config.language || undefined;
    const timeoutMs = Math.max(1000, Math.min(90000, Number(params?.deadlineMs) || 90000));
    const result = await plugin.capabilitiesCall(
      'audio.transcribe',
      { audio: { mimeType: media.mimeType, dataBase64: media.dataBase64 }, ...(language ? { language } : {}) },
      { timeoutMs },
    );
    const out = result?.output ?? result ?? {};
    const text = typeof out.text === 'string' ? out.text : '';
    return {
      observationType: 'transcript',
      modality: 'audio',
      content: text,
      provenanceType: 'inference',
      sourceRef: mediaId,
      confidence: 0.7,
      usage: out.usage,
      model: out.model,
      candidates: [
        {
          schemaVersion: '1',
          kind: 'media',
          content: { text },
          source: { pluginInstanceId: info.instanceId ?? null, capabilityKey: 'audio.transcribe' },
          confidence: 0.7,
          provenance: 'inference',
          evidenceRefs: [],
        },
      ],
    };
  },
  shutdown() {
    return { ok: true };
  },
});