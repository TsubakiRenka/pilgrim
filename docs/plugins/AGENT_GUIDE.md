# 给编程 Agent 的中文任务（C5 可复制）

> 只使用本仓库交付的插件开发文档、SDK（`plugins/sdk/`）和模板（`plugins/templates/`），在一个**空目录**制作 `photo-note-demo` 摄影画面观察插件。收到获准图片时，通过宿主读取该图片并调用已绑定的 `vision.analyze`，返回一段只描述画面可见内容的中文观察；对缺授权、媒体失效、超时、额度不足给出明确错误；不得直连外网、读取任意主机路径或修改宿主。交付源代码、测试报告、可安装 ZIP 和卸载说明。

## 必须遵守

1. 从 `plugins/templates/input-processor` 复制到空目录（包含其中 `sdk/`，不要改成 `../../../sdk/index.js`）。
2. 清单 `plugin.json` 使用 `manifestVersion:1`、`apiVersion:"1"`、`kind:"input_processor"`、`entry: {type:"process",command:"node",args:["index.js"]}`、`permissions.network:false`、`permissions.storage:"plugin"`；`requires.capabilities` 与 `permissions.capabilities` 同时声明 `vision.analyze`。
3. 处理核心放 `lib/handler.js`，便于不启动 stdio 的单元测试；入口 `index.js` 只封装 `definePlugin`。
4. `capabilitiesCall('vision.analyze', {...})` 只调用一次；输出 `content`（中文可见观察）、`provenance:'inference'`、`sourceRef` 为输入媒体 ID；媒体只通过 `mediaGet` 读取。
5. 错误映射：`CONSENT_REQUIRED`→缺授权，`MEDIA_NOT_FOUND/MEDIA_EXPIRED`→媒体失效，`CAPABILITY_TIMEOUT/TIMEOUT`→超时，`BUDGET_EXCEEDED/PRICE_NOT_CONFIGURED/QUOTA_EXCEEDED`→额度不足；不得吞错返回空观察。
6. 测试至少覆盖：成功（媒体读取 1 次、能力调用 1 次、来源 inferred）、缺授权、媒体失效、超时、额度不足。测试用合成图片与模拟视觉响应。
7. 打包 `node sdk/bin/pack.mjs . ../out.zip`，在 pilgrim 仓库根运行：
   - `node scripts/validate-plugin-zip.mjs ../out.zip`
   - `node scripts/plugin-mock-host.mjs <pluginDir>`
8. 在测试报告里明确区分“模拟宿主协议通过”与“真实容器/真实模型未验证”，并写明卸载步骤。

## 验收人员复做清单

- 验证 ZIP 根含 `plugin.json`、实际入口、SDK，无仓库外引用、无凭据/符号链接/可执行文件。
- 使用合成图片与模拟视觉路由：模型调用增量 1，观察来源为推断，用量归属到该插件实例。
- 撤权/拒绝路由后重试：模型调用增量为 0，返回明确阻断原因。
- 没有真实容器证据时只能写“模拟协议通过”，不得写成“第三方容器运行已验证”。