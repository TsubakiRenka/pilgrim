# API 契约增量与兼容性说明（M15.5.2 第三阶段）

所有响应保持既有 envelope；错误统一 `{ error: { code, message, retryable, correlationId, details } }`。以下改动均为新增字段/接口或向后兼容的可选参数，未删除、未重命名既有字段。

## 1. 新增接口（owner）

### `GET /api/plugins/instances/:id/policy`
查询单个精确策略行（有效配置来源）。Query：
- `action` 或 `capabilityKey`（二选一）
- `subjectType`：`global|account|group|contact|friend|owner|object`（`friend`/`owner` 映射 `contact`；`group` 自动加 `group:` 前缀）
- `subjectRef` 或 `groupId`（group 默认 `*`）

响应：
```json
{ "exists": false, "inherited": true, "mode": null, "config": {}, "version": 0,
  "action": "qq.group.reply", "subjectType": "global", "subjectRef": "*" }
```
存在时返回 `exists:true`、`mode: deny|confirm|allow`、`config`（保留的 JSON 对象）、`version`、`inherited:false`。不存在策略不报 404，明确 `version:0` 表示可从 0 开始乐观锁创建。

### `GET /api/plugins/instances/:id/policies`
返回该实例全部显式策略行：`{ items: [{ action, subjectType, subjectRef, mode, config, version, updatedAt }] }`，供宿主/审计读取，避免按对象多次查询。

## 2. 扩展既有接口

### `GET /api/plugins/instances/:id/capabilities`（兼容扩展）
在既有能力视图上新增：
- `configSwitch`：插件原生配置开关存在性/原始值语义；
- `configuredValue`：用户显式配置值（未配置为 `null`，B站兼容默认不伪装为用户配置）；
- `effectiveConfigValue`：按兼容规则计算的实际生效值；
- `configFields`：Manifest 声明配置字段（类型/校验/敏感标记）；
- `uiTemplate`、`uiComponent`：通用模板/专属组件入口标识；
- `hasPolicy`、`policyMode`、`policyConfig`、`policyVersion`：精确 subject/action 匹配到的显式策略；
- `runtime.approved`：真实安装审批布尔值（不再以“声明存在”代替）。

兼容性：旧字段 `userConfigured` 保留原语义（配置存在性，不等同允许）；新增字段均为附加字段。

### `PUT /api/plugins/instances/:id/permissions`
- 未传 `config` 时保留该策略行既有 `config`（旧客户端只改 mode 不再清空频率/预算配置）；
- 传入非对象 `config` 返回 400 `VALIDATION_ERROR`；
- 策略版本不匹配返回 409 `VERSION_CONFLICT`。

### `PUT /api/plugins/instances/:id/qq/friends/:externalUserId`
- 好友权限字段（`receivePrivate/replyPrivate/initiatePrivate/readQzone/commentQzone/replyQzoneComment`）支持：
  - `undefined`（未传）：保留原值；
  - `boolean`：显式允许/拒绝；
  - `null`：清除覆盖，恢复继承全局默认（新增能力，旧客户端传布尔不受影响）。
- 事务 + `pg_advisory_xact_lock` + `FOR UPDATE` 校验 `expectedVersion`；版本冲突 409；记录不存在且 `expectedVersion≠0` 返回 409；保留 owner 关系与 `displayName`。
- 响应含 `version` 与各权限当前值（`null` 表示继承）。

### `PATCH /api/life/diary/:id/visibility`
- 请求新增 `expectedJournalVersion`（兼容别名 `expectedVersion`）；正式 UI 始终发送。
- 事务内锁最新日记，校验 ID/版本；不匹配返回 409 `JOURNAL_VERSION_CHANGED`，`details` 含 `expected`、`actual`、`latestJournalId`、`actualContentHash`。
- 成功后版本 +1，撤销绑定旧版本/旧内容摘要的 pending/approved 审批；`public→private` 额外撤销已批准公开。
- 响应新增 `{ id, visibility, version, publishedAt }`；旧响应字段兼容。

### `POST /api/life/publish-requests/:id/decision`
- 新增可选 `expectedContentHash`；审批动作绑定版本/内容摘要，与最新日记不一致返回 409 `JOURNAL_CONTENT_CHANGED`。
- 保留既有 `decision: approve|reject|revoke`、`expectedJournalVersion`/`expectedVersion`。

## 3. 行为级变更（不改变接口形状）

- `POST /api/actions/:id/execute`：执行社交草稿前动态调用 `verifyDraftForDispatch`（统一权限、审批快照、全局暂停复核）；失败不伪造成功，状态/回执如实记录 `UNKNOWN_EXTERNAL_OUTCOME`。
- `policy/engine.ts` 的 `social.publish.execute`：QQ 主动私聊调用真实派发 `dispatchQqPrivateInitiateDraft`；其他平台/动作返回 `{ simulated:false, delivered:false, unsupported:true }`，不伪报已发送。
- 自主策略默认值改为 `confirm_each_write`、`lowRiskCapabilities=[]`；旧存储缺失字段按同默认回退，不沿用旧 `low_risk_auto` 清单扩大授权。

## 4. 新增/明确错误码

| HTTP | code | 场景 |
|---|---|---|
| 409 | `VERSION_CONFLICT` | 策略/好友/群/草稿版本不一致 |
| 409 | `JOURNAL_VERSION_CHANGED` | 日记可见范围修改的预期版本不匹配 |
| 409 | `JOURNAL_CONTENT_CHANGED` | 日记审批绑定内容摘要与当前内容不一致 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同 clientMessageId 不同内容/附件（既有） |
| 403 | `CAPABILITY_UNSUPPORTED` | 未实现/平台不支持能力被尝试授权或调用 |
| 403 | `POLICY_DENIED` / `APPROVAL_REQUIRED` | 权限拒绝或需审批 |
| 429/402 | `RESOURCE_BUDGET_EXCEEDED` / `GROUP_TOKEN_BUDGET_EXCEEDED` | 预算/群 Token 预算超限（reasonCode） |
| 502/503 | `PROVIDER_UNAVAILABLE` / `UNKNOWN_EXTERNAL_OUTCOME` | 真实平台派发失败/外部结果未知，不标记 sent |

## 5. 向前兼容结论

- 旧前端未使用 `policy/policies` 时仍可读取 `capabilities` 旧字段；PUT 未传 `config` 不再丢配置，传旧形状仍可工作。
- 好友接口仍接受布尔值；旧客户端不传 `expectedVersion` 时沿用原服务端行为，但正式 UI 全部携带版本。
- 日记接口不带 `expectedJournalVersion` 时保持旧调用兼容（服务端仍锁定最新行）；正式 UI 必传并处理 409，不允许仅靠前端刷新掩盖并发。
- 数据库迁移 0061 仅新增可空列与部分索引，旧代码读写不依赖该列时可正常回滚/升级。
