import { definePlugin } from '../../../sdk/index.js';

const ALLOWED = new Set(['happy', 'smile', 'sad', 'thinking', 'surprised', 'apologetic', 'calm', 'excited']);
let config = { defaultDurationMs: 4000 };
let info = {};

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { name: 'web-expression', apiVersion: '1', actions: ['expression.play'] };
  },
  health() {
    return { status: 'ok', pluginId: info.pluginId ?? 'web-expression' };
  },
  configure(params) {
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { configured: true };
  },
  async execute(params) {
    const payload = params?.payload ?? params ?? {};
    const expression = typeof payload.expression === 'string' ? payload.expression : '';
    if (!ALLOWED.has(expression)) {
      return { status: 'failed', errorCode: 'VALIDATION_ERROR', message: '不支持的表情标识' };
    }
    const intensityRaw = Number(payload.intensity ?? 0.6);
    const intensity = Number.isFinite(intensityRaw) ? Math.max(0, Math.min(1, intensityRaw)) : 0.6;
    const durationRaw = Number(payload.durationMs ?? config.defaultDurationMs ?? 4000);
    const durationMs = Number.isFinite(durationRaw) ? Math.max(500, Math.min(30000, Math.trunc(durationRaw))) : 4000;
    return {
      status: 'succeeded',
      outputSummary: { expression, intensity, durationMs, renderer: 'web-expression' },
    };
  },
  shutdown() {
    return { ok: true };
  },
});

export default plugin;