import { definePlugin } from './sdk/index.js';

const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'template-tool', version: '1.0.0' }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true }),
  async execute(params) {
    const names = [params?.actionKind,params?.toolName,params?.name].filter(v=>v!==undefined);
    const toolName = names[0];
    if (names.some(n=>n!==toolName)) return {status:'failed',errorCode:'VALIDATION_ERROR',outputSummary:{}};
    if (toolName !== 'local.note') return { status: 'failed', errorCode: 'UNKNOWN_METHOD', outputSummary: { reason: '未声明的工具名' } };
    const args = params?.payload?.args ?? params?.payload ?? params?.arguments ?? {};
    if (Object.keys(args).some(k=>k!=='text') || (params?.payload && params?.arguments)) return {status:'failed',errorCode:'VALIDATION_ERROR',outputSummary:{}};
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