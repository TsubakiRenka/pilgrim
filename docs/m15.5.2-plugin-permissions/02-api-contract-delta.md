# API 契约增量说明（M15.5.2 追加开发 FIX-057～065）

- 基线：`afe8a19`；本阶段实现提交：`01a1e55`
- 兼容性原则：原有路径、方法、DTO 字段未删除、未重命名、未改变既有语义；以下均为新增接口或向后兼容字段。
- 所有接口挂载在 `/api` 前缀下；除 GET 外沿用现有会话 Cookie + `X-CSRF-Token` 认证与 CSRF 机制；仅 `owner` 可修改权限/自主设置/日记审批（沿用既有 `requireOwner`）。

## 1. 新增插件权限接口

文件：`apps/server/src/http/routes-plugin-permissions.ts`。

| 方法 | 路径 | 说明 | 请求要点 | 响应要点 |
|---|---|---|---|---|
| GET | `/api/plugins/capabilities/catalog` | 能力目录（内置第一方 + 租户已安装 manifest 声明） | 无 | 数组；每项含 `key/title/description/accessType/implementationStatus/verificationStatus/verificationNote/supportsObjectPermission/supportsAutonomous/approvalRequirement/defaultPermission/configSwitch?/configFields?/uiTemplate?/uiComponent?/source: 'builtin'\|'manifest'` |
| GET | `/api/plugins/instances/:id/capabilities` | 指定实例的能力/有效权限查询 | query: `subjectType`（`global/account/group/contact/friend/owner/object` 兼容，`friend` 映射 contact 语义）、`subjectRef`（或 `friendId`）、`groupId` | `{ instanceId, pluginId, trustLevel, enabled, accountStatus, subject, capabilities, denialReasons, effectivePermissions, runtime }`；`runtime` 含 `pluginEnabled/approved/accountStatus/actionPolicyMode/lowRiskCapabilities/sleepMode/quietHoursEnabled/quietHoursStart/quietHoursEnd/quietHoursTimeZone` |
| GET | `/api/plugins/instances/:id/permissions` | 与 capabilities 同源的有效权限查询（保留独立路径） | 同上 | 同上（不含 `effectivePermissions`/`runtime` 包装） |
| PUT | `/api/plugins/instances/:id/permissions` | 写入全局/对象级策略（owner） | `{ capabilityKey \| action, subjectType?: 'global'\|'account'\|'group'\|'contact'\|'object'\|'friend', subjectRef?, mode: 'deny'\|'draft'\|'confirm'\|'allow_simulated'\|'allow', config?: object, expectedVersion?: number }` | `{ id, pluginInstanceId, subjectType, subjectRef, action, mode, config, version, updatedAt, note }` |
| GET | `/api/plugins/instances/:id/permission-objects` | QQ 对象管理列表：好友、群、拉黑，并带每项有效权限摘要 | query: `type=all\|friends\|groups\|blocks`（默认 all） | `{ friends: [...], groups: [...], blocks: [...], items?: [...] }`（分别来自 `qq_friend_permissions` / `social_group_settings` / `social_user_blocks`，含 effective 摘要） |
| POST | `/api/plugins/instances/:id/qq/friends/sync` | 从 OneBot 只读目录同步好友（owner） | 无 | 成功：`{ ok:true, status:'success', syncedCount, ownerCount, thirdPartyCount, items }`；失败：`{ ok:false, status, errorCode, message }`（如 `ONEBOT_CONNECTION_NOT_CONFIGURED`），不伪造成功，写审计 |
| GET | `/api/plugins/instances/:id/qq/friends` | 查看逐好友权限（owner；仅 QQ 实例） | 无 | `{ items: QqFriendPermissionView[] }` |
| PUT | `/api/plugins/instances/:id/qq/friends/:externalUserId` | 配置逐好友权限（owner） | `{ displayName?, receivePrivate?, replyPrivate?, initiatePrivate?, readQzone?, commentQzone?, replyQzoneComment?, expectedVersion? }`（布尔字段仅接受 boolean；qzone 任一 true 返回 403） | `QqFriendPermissionView`（id, externalUserId, displayName, relationship, isFriend, 六个可空权限字段, version, syncedAt, updatedAt） |
| POST | `/api/plugins/instances/:id/qq/friends/:externalUserId/initiate` | 生成主动私聊待审批草稿（owner） | `{ content, reason? }` | 成功：`{ status:'draft_created', delivered:false, requiresApproval:true, draft }`；权限拒绝：`status:'approval_required'\|'denied', delivered:false, requiresApproval:true, reasonCode, message`；永不直接外发 |

### 1.1 策略 `mode` 语义与配置字段

- `subject_type` 存储取值受既有表约束：`account/group/contact/object/global`；接口接受 `friend` 自动映射为 `contact`，`owner` 映射为 `contact`。
- `mode`：`deny` 拒绝；`draft`/`confirm` 需要审批（`requiresApproval=true`）；`allow_simulated`/`allow` 允许（`allow_simulated` 仍不代表真实平台成功，真实写入能力另有实现状态约束）。
- `action='*'` 仅允许 `subjectType=global` 且 `mode='deny'`；用于全实例硬禁止。
- 未实现/平台不支持能力（`platformSupported=false`）不允许以非 `deny` 配置开启，返回 403 `POLICY_DENIED`、`details.reasonCode='CAPABILITY_UNSUPPORTED'`、能力实现/验证状态。
- 对 `qq.private.*` / `qq.qzone.*` 已声明能力，`subjectRef` 必填 QQ 好友 ID。
- 策略 `config` 可用行动频率字段（非交互写入/资源能力）：
  - `maxPerHour`: 0..1000 整数
  - `maxPerDay`: 0..10000 整数
  - `cooldownSeconds`: 0..86400 整数
  - 无效值返回 400 `VALIDATION_ERROR`；计数来源：QQ 发送回执、QQ 主动草稿、B站写操作记录、第三方插件成功 `plugin_call_logs`；对象级策略优先于全局策略。

### 1.2 错误与冲突契约

| HTTP | error.code | 场景 | details |
|---|---|---|---|
| 409 | `VERSION_CONFLICT` | 策略 `expectedVersion` 不匹配（含不存在却传非 0） | `currentVersion`, `expectedVersion`（路由错误体） |
| 409 | `VERSION_CONFLICT` | QQ 好友权限 `expectedVersion` 不匹配 | `currentVersion` 等（服务层 conflict） |
| 403 | `POLICY_DENIED` | 权限门拒绝 | `reasonCode`、`reason`、`capabilityKey`、`pluginInstanceId`、`implementationStatus`、`verificationStatus` |
| 403 | `POLICY_DENIED` | 不支持能力试图开启 / qzone=true | `reasonCode:'CAPABILITY_UNSUPPORTED'` |
| 409 | `JOURNAL_VERSION_CHANGED` | 日记审批预期版本过期/日记已有更新版本/审批绑定非最新日记 | `expectedJournalVersion`, `actualJournalVersion`, `latestJournalId`, `latestVersion`, `approvalId`, `approvalVersion` 等 |
| 409 | `JOURNAL_CONTENT_CHANGED` | 日记同版本内容被改写，与审批 contentHash 不符 | `expectedContentHash`, `actualContentHash` 等 |
| 409 | `VERSION_CONFLICT` | 群设置 `expectedVersion` 冲突 | 既有契约 |
| 400 | `VALIDATION_ERROR` | 参数校验失败（布尔、范围、正整数等） | — |

### 1.3 统一权限拒绝原因码（`details.reasonCode` / 权限接口 `reasonCode`）

`GLOBAL_POLICY_DENIED`、`USER_BLOCKED`、`FRIEND_NOT_AUTHORIZED`、`FRIEND_OVERRIDE_DENIED`、`OWNER_CAPABILITY_NOT_GRANTED`、`GROUP_NOT_AUTHORIZED`、`GROUP_CLOSED`、`GROUP_LISTEN_ONLY`、`GROUP_MENTION_ONLY`、`GROUP_PROACTIVE_DISABLED`、`GROUP_MEDIA_TEXT_DISABLED`、`GROUP_MEDIA_IMAGE_DISABLED`、`GROUP_MEDIA_AUDIO_DISABLED`、`GROUP_TOKEN_BUDGET_EXCEEDED`、`CAPABILITY_DISABLED`、`CAPABILITY_UNSUPPORTED`、`CAPABILITY_DRAFT_ONLY`、`CAPABILITY_NOT_DECLARED`、`PLUGIN_DISABLED`、`PLUGIN_NOT_APPROVED`、`ACCOUNT_UNAVAILABLE`、`LOGIN_REQUIRED`、`ACTION_POLICY_READ_ONLY`、`QUIET_HOURS_ACTIVE`、`SLEEP_MODE`、`APPROVAL_REQUIRED`、`ACTION_COOLDOWN_ACTIVE`、`ACTION_RATE_LIMITED`、`OBJECT_POLICY_DENIED`、`OBJECT_POLICY_CANNOT_BYPASS`、`THIRD_PARTY_NOT_GRANTED`、`TARGET_REQUIRED`、`GROUP_REQUIRED` 等。

## 2. 自主行动策略增量

既有路径 `GET/PUT /api/settings/autonomy-policy`（owner）。

新增/扩展请求与响应字段（均可选，缺省保持默认/旧值）：

- `actionPolicyMode`: `'read_only' | 'confirm_each_write' | 'low_risk_auto'`（默认 `low_risk_auto`）
- `lowRiskCapabilities`: `string[]`（默认 `['bilibili.like','bilibili.favorite','bilibili.follow','qq.group.reply','qq.group.proactive']`，仅非敏感写入且不在清单/入站回复例外时需审批）
- `quietHoursEnabled`: boolean（默认 false）
- `quietHoursStart` / `quietHoursEnd`: `HH:mm` 字符串
- `quietHoursTimeZone`: IANA 时区字符串（默认 `Asia/Shanghai`）
- 既有字段（`autonomousActivityEnabled`、`allowProactiveShare`、`explorationPreference`、`sleepMode`、后台预算字段）语义不变。

安静时段判断：非交互入口在区间内拒绝并返回 `QUIET_HOURS_ACTIVE`；`mode=interactive` 的主对话/主人实时回复不受影响，但全局硬拒绝仍生效。

## 3. QQ 群设置增量

既有路径 `PUT /api/plugins/instances/:id/qq/groups/:groupId`、`DELETE`、`GET /api/plugins/instances/:id/qq/groups`（既有）。

新增可选字段（camelCase）：

- `allowText?: boolean`（默认 true）
- `allowImage?: boolean`（默认 false）
- `allowAudio?: boolean`（默认 false）
- `proactiveMaxPerHour?: number`（0..120，默认 2）
- `proactiveMaxPerDay?: number`（0..1000，默认 10）
- `proactiveCooldownSeconds?: number`（0..86400，默认 0）
- `dailyTokenBudget?: number | null`（0..100000000，null 表示不限额）
- `expectedVersion?: number`（既有乐观锁）

响应为群设置 DTO（含上述字段，保留既有 `mode/enabled/allowNaturalContinuation/allowProactiveTopic/allowVoice/version` 等）。`mode` 仍为 `close/listen/mention/natural/active`。

## 4. 日记发布审批增量

沿用既有路径：

- `POST /api/life/diary/:id/publish-request`
  - 新增可选 `expectedJournalVersion?: number`（兼容别名 `expectedVersion`；正整数）。不传仍兼容旧客户端，但服务端仍锁定最新版本并校验 journal 是否最新；版本不一致返回 409 `JOURNAL_VERSION_CHANGED`。
  - 响应新增 `contentHash`（在审批 DTO 与列表项中；与 DB `content_hash` 对应）。
- `POST /api/life/publish-requests/:id/decision`
  - 请求：`{ decision: 'approve'|'reject'|'revoke', reason?, expectedJournalVersion?: number }`（别名 `expectedVersion`）。
  - `approve` 时原子校验版本/内容摘要/审批绑定最新日记；冲突 409（见上表）。`revoke` 不改写审批版本语义，只对匹配的 journal 版本撤回公开状态。
- `GET /api/life/publish-requests`
  - 列表项新增 `contentHash`（历史审批可能为 null）。

## 5. 插件 Manifest 能力声明契约（FIX-064）

文件：`packages/contracts/src/capabilities.ts`。

- `pluginManifestSchema` 新增可选 `capabilityDeclarations?: PluginCapabilityDeclaration[]`（最多 80 项，严格对象，拒绝未知字段）。
- 单条声明字段：
  - `key`: 点分小写命名空间（`^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*){1,6}$`，≤160 字符，同清单内唯一）
  - `title`: 中文说明，必填 1..120
  - `description?`: ≤600
  - `accessType`: `'read' | 'write' | 'resource'`
  - `implementationStatus`: `'implemented' | 'partial' | 'draft_only' | 'unsupported'`
  - `verificationStatus`: `'verified_real' | 'verified_controlled' | 'unverified' | 'blocked' | 'unsupported'`
  - `supportsObjectPermission`: boolean（默认 false）
  - `supportsAutonomous`: boolean（默认 false）
  - `approvalRequirement`: `'none' | 'policy' | 'confirm_each_time'`（默认 `policy`；write/resource 禁止 `none`）
  - `defaultPermission`: `'allow' | 'confirm' | 'deny'`（默认 `deny`；resource 禁止 `allow`）
  - `configFields?`: `[{ key, label, type: 'boolean'|'string'|'number'|'select', required?, validation?, sensitive?, description?, options? }]`（≤40）
  - `uiTemplate?`、`uiComponent?`（通用模板标识与可选专属组件入口，仅元数据，不执行前端代码）
- 约束：重复 key 拒绝；`approvalRequirement='none'` 仅允许 read 类；`accessType='resource'` 且默认 allow 被拒；第三方声明 `defaultPermission='allow'` 不自动授权，必须全局/对象策略显式允许；内置第一方目录优先，第三方不能覆盖内置 key。

## 6. 内部/渠道契约增量

- `IngestResult`（渠道 ingest 返回）新增可选 `reasonCode?: string`；QQ 群拒绝/观察时返回真实原因（如 `group_closed`、`group_not_authorized`、`global_policy_denied`、`content_not_allowed`）。
- 渠道回复载荷 `channel.reply` 与群 `social.reply`/`social.batch` 支持 `attempts` 字段用于重试入口权限重校验（缺省 1）。
- `social.private.reply` 为新注册 job 类型（QQ 第三方私聊隔离回复，载荷 `{tenantId, eventId, pluginInstanceId, agentId, accountRef, externalUserId, conversationRef}`）。
- `GET /api/plugins/instances/:id/capabilities` 中 `effectivePermissions` 与 `capabilities` 同内容（为前端明确命名提供别名字段）；`denialReasons` 仅列出未允许能力及原因。

## 7. 兼容性与破坏性变更说明

- 无删除、无重命名、无既有字段语义变更。
- 新增的权限拒绝可能使原先未授权但可执行的路径返回 `POLICY_DENIED`/`APPROVAL_REQUIRED`（这是 FIX-057 安全目标，不属于契约破坏）；前端应展示 `error.details.reasonCode`。
- `GET /api/plugins/instances/:id/capabilities` 与 `PUT /api/plugins/instances/:id/permissions` 为新增，旧客户端无需改动。
- 旧 B站实例未写入只读开关时，服务端按 `bilibili-service` 既有默认值（读类默认开启）处理，避免升级回退；写类一律默认关闭。