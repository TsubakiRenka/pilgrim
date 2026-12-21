# 插件 API 与协议参考

## 传输

- 子进程 stdin/stdout 逐行 JSON-RPC 2.0（UTF-8，最大行 1 MiB）。标准输出只允许协议帧。
- 宿主→插件请求有唯一递增 ID；插件→宿主回调也使用唯一 ID（SDK 前缀 `p-`）。
- 默认超时 30s（可在 manifest 限制内调整）；超时/取消/撤销/实例停止后许可收回，迟到帧忽略。
- SDK 常量：`PLUGIN_PROTOCOL_VERSION=1`、`PLUGIN_PROTOCOL_LIMITS`。

## 宿主调用插件的方法

| 方法 | 适用类型 | 请求示例 | 响应示例 |
|-|-|-|-|
| `initialize` | 全部 | `{protocolVersion:1,apiVersion:"1",pluginId,pluginVersion,limits}` | `{protocolVersion:1,apiVersion:"1",pluginId,version}` |
| `configure` | 全部 | `{config:{language:"zh-CN"}}` | `{ok:true}` |
| `health` | 全部 | `{}` | `{ok:true,details:{}}` |
| `process` | `input_processor` | `{mediaRef:{mediaId,mimeType,kind},modality:"image",hints:{},actor:{...},deadlineMs}` | `{content,observationType,model}` 或 `{error:{code,message}}` |
| `execute` | `output_executor`/`tool` | `{action|toolName,payload|arguments,invocationId,deadlineMs}` | `{status:"succeeded"|"failed"|"unknown_external_outcome",outputSummary,errorCode?}` |
| `deliver` | `input_channel` | `{externalMessageId,envelope:{text,sender},binding}` | 模拟：`{status:"simulated",simulated:true,receipt,incoming}` |
| `shutdown` | 全部 | `{}` | `{ok:true}` 后退出 |

未声明或不适用方法返回 `-32601`；`capabilities.stream` 本版不可用。

## 插件回调宿主

| 回调 | SDK 方法 | 信任/约束 | 已实现范围 |
|-|-|-|-|
| `capabilities.call` | `capabilitiesCall(key,input,{timeoutMs?})` | 仅 manifest 声明且当前绑定允许；宿主绑定用户/伙伴/媒体/授权/预算，单请求隔离 | `vision.analyze` 等非流式能力；流式不支持 |
| `media.get` | `mediaGet(mediaId)` | 仅本次调用绑定的媒体；过期/无权返回 `MEDIA_NOT_FOUND/MEDIA_EXPIRED` | 返回 `mimeType/dataBase64/sha256` |
| `media.put` | `mediaPut(media)` | 派生对象标记 `plugin_derived`，遵守保留期 | 返回 `{mediaId,derived:true}` |
| `log` | `log(level,message,meta)` | 仅协议通知帧，禁止敏感内容 | 宿主日志 |
| `healthReport` | `healthReport(report)` | 不构成可信执行回执 | 宿主记录健康状态 |
| `config.get` | `configGet()` | 只返回当前实例已审批配置 | `{...}` |
| `ingest` | `ingest(envelope)` | 仅受信任第一方渠道真实接入；第三方模拟 | 返回 `{accepted,receiptId,dedupKey}` |
| `capabilities.stream` | `capabilitiesStream()` | 固定拒绝 `UNSUPPORTED` | 不可用 |

## 错误码建议

`VALIDATION_ERROR`、`CONSENT_REQUIRED`、`MEDIA_UNAVAILABLE`、`CAPABILITY_NOT_BOUND`、`CAPABILITY_TIMEOUT`、`QUOTA_EXCEEDED`、`BUDGET_EXCEEDED`、`PRICE_NOT_CONFIGURED`、`POLICY_DENIED`、`UNKNOWN_METHOD`。插件不能伪造身份、可信级别或执行回执。