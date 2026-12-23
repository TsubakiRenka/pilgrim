import { definePlugin } from '../../../sdk/index.js';
import { describeCapabilities } from '../lib/catalog.js';

// B站插件入口：第一方可选版本。当前仅离线导入/模拟/草稿，不发起真实平台网络请求，不假报外发成功。
const plugin = definePlugin({
  initialize: () => ({
    protocolVersion: 1,
    apiVersion: '1',
    pluginId: 'bilibili',
    version: '1.0.0',
    simulated: true,
    capabilities: describeCapabilities(),
  }),
  configure: () => ({ ok: true }),
  health: () => ({
    ok: true,
    status: 'degraded',
    details: {
      simulated: true,
      offlineImportReady: true,
      realPlatformWriteEnabled: false,
      hostAdapter: 'server-side-bilibili-service',
      realPlatformVerified: false,
      capabilityStatus: {
        publicRead: 'implemented_not_verified_on_real_platform',
        authenticatedRead: 'credential_required_not_verified',
        commentWrite: 'approval_and_switch_required_not_verified',
        dmWrite: 'draft_only_unsupported',
        historySync: 'unsupported',
      },
      reason: '未核实目标账号获准使用 B 站开放接口写入评论/私信或读取任意视频流；保留离线导入、草稿与模拟。',
    },
  }),
  async deliver(params) {
    const externalMessageId = String(params?.externalMessageId ?? params?.idempotencyKey ?? '');
    if (!externalMessageId) return { status: 'failed', errorCode: 'VALIDATION_ERROR', outputSummary: { reason: '缺少外部消息/幂等标识' } };
    return {
      status: 'simulated',
      simulated: true,
      outputSummary: {
        delivered: false,
        action: String(params?.action ?? params?.kind ?? 'unknown'),
        externalMessageId,
        note: 'B站插件第一版仅生成草稿/模拟回执，不宣称平台已发送。',
      },
      receipt: { deliveryId: `simulated-bili-${externalMessageId}`, simulated: true },
    };
  },
  shutdown: () => ({ ok: true }),
});
void plugin;