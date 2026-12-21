import { definePlugin, PluginError } from './sdk/index.js';

const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'template-input-processor', version: '1.0.0' }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true, details: { mode: 'template-input-processor' } }),
  async process(params) {
    const media = params?.mediaRef ?? params?.input?.media?.[0];
    if (!media?.mediaId) return { error: { code: 'VALIDATION_ERROR', message: '缺少获准媒体 mediaId' } };
    try {
      const cfg = await plugin.configGet().catch(() => ({ language: 'zh-CN' }));
      const file = await plugin.mediaGet(media.mediaId);
      const res = await plugin.capabilitiesCall('vision.analyze', {
        imageBase64: file.dataBase64,
        mimeType: file.mimeType,
        prompt: '只描述画面可见内容，用中文，不推测身份或不可见事实。',
        language: cfg.language ?? 'zh-CN',
      });
      const content = typeof res?.content === 'string' ? res.content : typeof res?.result?.content === 'string' ? res.result.content : '';
      if (!content.trim()) return { error: { code: 'CAPABILITY_OUTPUT_INVALID', message: '视觉能力未返回有效观察' } };
      return { content, observationType: 'image_description', model: res.model ?? res.result?.model ?? null };
    } catch (err) {
      const code = err?.code ?? 'PROVIDER_UNAVAILABLE';
      return { error: { code, message: err instanceof PluginError ? err.message : String(err?.message ?? err) } };
    }
  },
  shutdown: () => ({ ok: true }),
});
void plugin;