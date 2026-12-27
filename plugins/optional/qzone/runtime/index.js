// pilgrim-qzone 入口：仅使用仓库 plugins/sdk 的 definePlugin 协议封装。
// stdout 只允许输出 JSON-RPC 协议帧（由 SDK 写入），业务代码禁止 console.log。

import { definePlugin } from './sdk/index.js';
import { createQzoneHandlers } from './lib/plugin.js';
import { createHostBridge, BRIDGE_CAPABILITY_KEY } from './lib/bridge.js';

let hostBridge = null;

const handlers = createQzoneHandlers({
  // 延迟绑定：capabilitiesCall 由 definePlugin 在实例上提供，execute 发生在 initialize 之后。
  bridge: (request) => {
    if (!hostBridge) {
      // plugin 由下方 const 初始化；调用时必然已完成初始化。
      hostBridge = createHostBridge(plugin, { timeoutMs: 12000 });
    }
    return hostBridge(request);
  },
});

const plugin = definePlugin({
  ...handlers,
  async initialize(params) {
    const result = await handlers.initialize(params);
    // 配置可能在 initialize 中下发；桥接超时随之更新。
    const timeoutMs = params?.config?.bridgeTimeoutMs;
    if (Number.isInteger(timeoutMs)) {
      hostBridge = createHostBridge(plugin, { timeoutMs: Math.min(25000, Math.max(1000, timeoutMs)) });
    }
    plugin.log?.('info', 'pilgrim-qzone initialized', { bridgeCapability: BRIDGE_CAPABILITY_KEY });
    return result;
  },
  async configure(params) {
    const result = await handlers.configure(params);
    const timeoutMs = result?.config?.bridgeTimeoutMs;
    if (Number.isInteger(timeoutMs)) {
      hostBridge = createHostBridge(plugin, { timeoutMs });
    }
    return result;
  },
});

export default plugin;
