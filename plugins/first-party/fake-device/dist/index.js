import { definePlugin } from '../../../sdk/index.js';

let config = { simulatedDevices: ['sim-light-1', 'sim-lock-1'] };
let info = {};

const plugin = definePlugin({
  initialize(params) {
    info = params || {};
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { name: 'fake-device', apiVersion: '1', actions: ['device.status', 'device.control'] };
  },
  health() {
    return { status: 'ok', pluginId: info.pluginId ?? 'fake-device' };
  },
  configure(params) {
    if (params?.config && typeof params.config === 'object') config = { ...config, ...params.config };
    return { configured: true };
  },
  async execute(params) {
    const payload = params?.payload ?? params ?? {};
    const action = params?.action ?? payload.action ?? 'device.status';
    if (action === 'device.control') {
      // 模拟器同样不执行写控制：真实高风险设备不接入，策略层 R4 默认拒绝。
      return {
        status: 'failed',
        errorCode: 'POLICY_DENIED',
        message: '设备控制默认拒绝；当前仅为离线模拟器契约接口',
      };
    }
    return {
      status: 'succeeded',
      outputSummary: {
        simulated: true,
        devices: Array.isArray(config.simulatedDevices) ? config.simulatedDevices.slice(0, 20) : [],
        note: '模拟数据，不来自真实设备',
      },
    };
  },
  shutdown() {
    return { ok: true };
  },
});

export default plugin;