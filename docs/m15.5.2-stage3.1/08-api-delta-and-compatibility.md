# API 变更及兼容性说明（M15.5.2 Stage 3.1）

## 1. 结论

Stage 3.1 是正式前端 UI 全面集成，**后端 API 契约无新增、无删除、无重命名**；`dcdf5b9` 中 Stage 3 已交付的接口与错误语义原样保留，Stage 3.1 未扩大后端范围。既有客户端/旧调用保持兼容。唯一与接口相关的调整是前端对既有响应形状的稳健解包与错误文案统一，不改变线上 wire format。

## 2. 后端 API 契约沿用（第三阶段既有增量）

所有响应保持既有 envelope；错误统一 `{ error: { code, message, retryable, correlationId, details } }`。

### 2.1 插件权限与能力目录（owner）

| 接口 | 用途 / Stage 3.1 使用点 | 兼容性 |
|---|---|---|
| `GET /api/plugins/instances/:id/policy` | 查询单策略精确行（`action`/`capabilityKey` + `subjectType`/`subjectRef`），返回 `exists/inherited/mode/config/version`；正式插件权限面板读取实际配置值、有效权限、版本、配置字段的真实来源 | 已存在；不存在的策略返回 `exists:false, version:0` 而非 404；不破坏旧读取 |
| `GET /api/plugins/instances/:id/policies` | 批量读取实例显式策略行；正式插件页一次加载，避免逐对象请求 | 已存在，附加读取接口 |
| `GET /api/plugins/instances/:id/capabilities` | 正式插件页展示能力七维/五维状态：保留旧字段（`userConfigured` 等），新增 `configSwitch`、`configuredValue`、`effectiveConfigValue`、`configFields`、`uiTemplate`、`uiComponent`、`hasPolicy`、`policyMode`、`policyConfig`、`policyVersion`、`runtime.approved` | 向后兼容：仅追加字段，旧客户端忽略即可 |
| `PUT /api/plugins/instances/:id/permissions` | 正式 UI 保存全局/能力/对象策略，带 `expectedVersion` 乐观锁；未传 `config` 时保留既有配置 | 旧客户端只改 `mode` 不再丢频率/预算配置；冲突 409 `VERSION_CONFLICT`；`config` 非对象 400 |
| `PUT /api/plugins/instances/:id/qq/friends/:externalUserId` | 正式逐好友面板写三态（`true/false/null` 恢复继承），带 `expectedVersion` | 旧布尔调用兼容；`undefined` 保留原值、`null` 继承；冲突 409；owner 关系/displayName 保留 |
| 群策略/预算接口（既有） | 正式 QQ 逐群面板管理五模式、媒体权限、频率、冷却、逐群 Token 预算 | 0061 新增 `usage_records.social_group_id` 与索引，旧代码忽略可运行 |
| `PATCH /api/life/diary/:id/visibility` | 正式日记页/面板携带 `expectedJournalVersion`，原子校验版本；不匹配 409 `JOURNAL_VERSION_CHANGED` 并返回最新 ID/摘要 | 兼容旧可选版本参数；正式 UI 必传并处理冲突重读，不靠刷新掩盖并发 |
| `POST /api/life/publish-requests/:id/decision` | 正式待确认中心携带 `expectedContentHash` 与版本，审批绑定日记版本/内容摘要；内容变化 409 `JOURNAL_CONTENT_CHANGED` | 可选参数向后兼容；旧审批无法匹配新内容时服务端拒绝 |

Stage 3 完整字段定义、示例与既有错误码（`VERSION_CONFLICT`、`JOURNAL_VERSION_CHANGED`、`JOURNAL_CONTENT_CHANGED`、`CAPABILITY_UNSUPPORTED`、`POLICY_DENIED`、`APPROVAL_REQUIRED`、`RESOURCE_BUDGET_EXCEEDED`、`GROUP_TOKEN_BUDGET_EXCEEDED`、`IDEMPOTENCY_CONFLICT`、`PROVIDER_UNAVAILABLE`、`UNKNOWN_EXTERNAL_OUTCOME`）保持有效，详见 `docs/m15.5.2-stage3/04-api-delta-and-compatibility.md`。

## 3. Stage 3.1 前端集成层调整（非 API 契约变更）

1. **结果解包兼容**：`pages/Proposals.tsx` 草稿执行结果读取兼容 `outputSummary.summary.outputSummary ?? output.outputSummary ?? output.summary ?? output`，匹配既有服务端响应层级；仅当 `delivered===true` 且有外部消息 ID 时才显示已派发，其他情况展示真实 `simulated/unsupported` 回执且不置草稿为已发送。
2. **权限拒绝/冲突展示**：插件配置/权限/好友/群/日记/审批继续展示服务端返回的 `POLICY_DENIED`、`APPROVAL_REQUIRED`、`CAPABILITY_UNSUPPORTED`、`VERSION_CONFLICT`、`JOURNAL_VERSION_CHANGED`、`JOURNAL_CONTENT_CHANGED` 等原因，不在前端伪造成功或绕过后端有效权限。
3. **错误文案统一**：`components/ui.tsx` 的 `ErrorText` 将浏览器原生网络错误（`Failed to fetch`/`Load failed`/`NetworkError`）转换为中文“网络异常：读取失败，请检查连接后重试。”，`AbortError` 转换为“请求超时，请稍后重试。”；其余业务错误原文透传。纯前端展示层变更，不改变 API 响应。
4. **未实现能力**：`onebot-qzone`、QQ 空间、B 站私信/动态发布/投币等继续由能力目录返回 `unsupported`/禁用状态；前端显示禁用控件与原因，不提供无效开关。

## 4. Stage 3.1 收尾增量（无 API 变更）

- Chat 草稿持久化落在浏览器 `localStorage`（键前缀 `pilgrim:chat-draft:v1:`，按 `userId:agentId` 隔离），不新增/修改后端接口或数据库字段；退出登录/401 时前端清理。`localStorage` 不可用/配额异常时静默降级为页面内存草稿，不影响发送。
- QQ/B 站插件卡片的简明普通用户描述是 `Plugins.tsx` 展示层映射，manifest 原始 `description` 仍由 API 原样返回并保留在高级说明/开发者信息；未改插件 manifest 文件、能力目录或权限判定。
- `host.css` 复用整理仅前端 CSS/布局类归并，不涉及接口、数据或运行时契约。

## 5. 向后兼容结论

- 未修改任何数据库迁移（`0061` 为 Stage 3 既有）；未新增接口路径或字段；旧版客户端可继续调用既有 API。
- 新增/扩展字段均为向后兼容的可选读取；旧布尔好友权限、未传 `config` 的权限 PUT、旧日记可见性调用保持服务端兼容行为。
- 正式前端全部使用新的版本号校验与重读流程；旧客户端与新服务端混用时不扩大既有授权。
- API 契约差异：**无破坏性差异**；仅第 3 节前端展示/解包层修正，无需调用方改动。
