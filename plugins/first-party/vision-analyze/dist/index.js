import { definePlugin } from '../../../sdk/index.js';

let config = { prompt: '请客观描述这张图片中可见的内容，不猜测未显示的信息。', language: 'zh-CN' };
let info = {};

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { name: 'vision-analyze', apiVersion: '1', capabilities: ['vision.analyze'] };
  },
  health() {
    return { status: 'ok', pluginId: info.pluginId ?? 'vision-analyze' };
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
    const prompt = params?.hints?.prompt || config.prompt || '请客观描述图片内容。';
    const timeoutMs = Math.max(1000, Math.min(60000, Number(params?.deadlineMs) || 60000));
    const result = await plugin.capabilitiesCall(
      'vision.analyze',
      { image: { mimeType: media.mimeType, dataBase64: media.dataBase64 }, prompt, detail: 'auto' },
      { timeoutMs },
    );
    const out = result?.output ?? result ?? {};
    const text = typeof out.text === 'string' ? out.text : '';
    return {
      observationType: 'vision_description',
      modality: 'image',
      content: text,
      provenanceType: 'inference',
      sourceRef: mediaId,
      confidence: 0.6,
      usage: out.usage,
      model: out.model,
      candidates: [
        {
          schemaVersion: '1',
          kind: 'media',
          content: { text },
          source: { pluginInstanceId: info.instanceId ?? null, capabilityKey: 'vision.analyze' },
          confidence: 0.6,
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