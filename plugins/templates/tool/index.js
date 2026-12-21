import { definePlugin } from './sdk/index.js';

const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'template-tool', version: '1.0.0' }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true }),
  async execute(params) {
    const toolName = params?.toolName ?? params?.name;
    if (toolName !== 'local.note') return { status: 'failed', errorCode: 'UNKNOWN_METHOD', outputSummary: { reason: '未声明的工具名' } };
    const args = params?.arguments ?? params?.payload ?? {};
    if (typeof args.text !== 'string' || args.text.length > 2000) {
      return { status: 'failed', errorCode: 'VALIDATION_ERROR', outputSummary: { reason: 'text 必须为不超过 2000 字的字符串' } };
    }
    try {
      await plugin.log('info', 'local.note executed', { length: args.text.length });
    } catch {
      /* 日志失败不影响无副作用工具结果 */
    }
    return { status: 'succeeded', outputSummary: { note: args.text.trim(), sideEffects: false } };
  },
  shutdown: () => ({ ok: true }),
});
void plugin;