# 插件清单规范（plugin.json）

`manifestVersion` 固定 `1`，`apiVersion` 固定 `"1"`。真实解析器为 `packages/contracts/src/capabilities.ts` 的 `pluginManifestSchema`；验证器直接加载构建后的同一契约。

| 字段 | 必填 | 说明/默认 |
|-|-|-|
| `manifestVersion` | 是 | 必须为 `1` |
| `id` | 是 | `[a-z0-9][a-z0-9-]{1,63}`，安装内唯一 |
| `name` | 是 | 1–120 字符 |
| `version` | 是 | semver，如 `1.0.0` |
| `apiVersion` | 是 | 必须 `"1"` |
| `kind` | 是 | `input_channel` / `input_processor` / `output_executor` / `tool` |
| `description` / `author` | 否 | 最长 1000 / 120 |
| `entry` | 是 | `{type:"process", command:"node", args:["index.js"]}`；本版验证器仅允许 `node` 命令 |
| `requires.capabilities` | 是 | 数组，每项 `{key, schemaVersion?}`；必须是 `permissions.capabilities` 子集 |
| `permissions.capabilities` | 是 | 允许的能力键数组，最多 50 |
| `permissions.network` | 是 | 必须为 `false` |
| `permissions.storage` | 是 | 必须为 `"plugin"` |
| `permissions.maxConcurrentCalls` | 是 | 1–32，默认建议 1 |
| `permissions.maxExecutionMs` | 否 | 100–120000 |
| `configSchema` | 否 | JSON Schema 对象，默认 `{}`；`additionalProperties:false` 时严格校验配置 |
| `limits` | 否 | `{maxInputBytes?, timeoutMs?}`；timeoutMs 100–120000 |
| `provides.actions` | 输出执行器 | 动作名数组；未声明动作会被宿主拒绝 |
| `provides.tools` | 工具 | `{name, description?, inputSchema?, outputSchema?, riskLevel?}` |
| `provides.channel` | 渠道 | 渠道标识；第三方仅模拟 |

## 版本协商与兼容

- `initialize` 请求带 `protocolVersion:1`、`apiVersion:"1"`、插件 id/version、宿主限制；响应必须回显协议版本。
- 未知方法返回 JSON-RPC `-32601`；`shutdown` 后进程退出。
- 更新必须使用新版本独立校验与权限差异审批；新增权限不会自动生效。
- 禁止在清单/入口中嵌入密钥、远程资源或本地绝对路径。