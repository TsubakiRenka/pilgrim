import { definePlugin } from './sdk/index.js';

const seen = new Set();
const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'template-input-channel', version: '1.0.0', simulated: true }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true, details: { simulated: true, realIngestSupported: false } }),
  async deliver(params) {
    const externalMessageId = String(params?.externalMessageId ?? '');
    if (!externalMessageId) return { status: 'failed', errorCode: 'VALIDATION_ERROR', outputSummary: { reason: '缺少 externalMessageId' } };
    if (seen.has(externalMessageId)) {
      return { status: 'duplicate', simulated: true, receipt: { externalMessageId, duplicate: true, deliveryId: `mock-${externalMessageId}` } };
    }
    seen.add(externalMessageId);
    // 第三方示例只在模拟宿主运行；仅返回模拟入站消息与回执，不声明真实外部投递成功。
    return {
      status: 'simulated',
      simulated: true,
      incoming: {
        externalMessageId,
        sender: params?.envelope?.sender ?? { externalId: 'unbound-external-user' },
        text: String(params?.envelope?.text ?? ''),
        boundByHost: false,
      },
      receipt: { externalMessageId, duplicate: false, deliveryId: `mock-${externalMessageId}`, simulated: true },
    };
  },
  shutdown: () => ({ ok: true }),
});
void plugin;