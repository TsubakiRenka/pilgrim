# 摄影画面观察示例（photo-note-demo）

- 从源码测试：`npm test`（Node 内置测试，零外部依赖）。
- 打包：`node sdk/bin/pack.mjs . ../../dist/photo-note-demo-1.0.0.zip`；再用仓库 `node scripts/validate-plugin-zip.mjs <zip>` 验证。
- 模拟协议：`node scripts/plugin-mock-host.mjs plugins/examples/photo-note-demo`（仅模拟宿主，非真实容器）。
- 卸载：在插件管理页停用实例 → 解除 A4 路由绑定 → 等待后台任务结束 → 删除实例/安装（保留最小审计）。不会影响内置能力与已有聊天；再次启用前确认视觉能力路由未被拒绝。
- 处理边界：只描述画面可见内容；来源固定为模型推断；缺授权/媒体失效/超时/额度不足都返回明确错误，不直连外网、不修改宿主。