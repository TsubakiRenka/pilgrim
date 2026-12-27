# H 分支对接契约：`op.qzone.bridge`（Q-R1.1 修订版）

Q 插件只依赖进程内 Bridge 函数（`runtime/pilgrim-qzone/lib/bridge.js`）。线上实现通过宿主能力调用 H 提供的受控桥接能力；Q 不配置服务地址、令牌、Cookie 或身份。本文是 H 的对接面与验收要求，**Q-R1 起写入必须携带完整业务参数摘要 `operationDigest`，且宿主必须逐次校验审批记录与完整业务参数绑定；Q-R1.1 补充首次预览绑定预留、分页窗口说明与可见范围探测错误码统一**。

> 状态说明：当前宿主仍**没有** `op.qzone.bridge` 路由，Q 清单保持 `draft_only`、`defaultPermission=deny`、写操作 `blocked + confirm_each_time`、`supportsAutonomous=false`。本契约不代表真实联调已通过。

## 1. 能力声明与调用边界

- 清单声明 `requires.capabilities = ["op.qzone.bridge"]` 与 `permissions.capabilities` 同名；H 需实现该路由，或选定既有 `op.*` 键并同步修改 Q 清单后重新打包。
- 宿主 `manager.handleHostRequest` 要求：安装审批包含该能力、调用上下文为受信宿主调用（`host_call` 携带 `host_call_id` 与租户/实例上下文），并经过 `executePluginCapabilityCall` 的连接路由与策略门。
- 插件的 `confirm=true` **仅表示请求进入确认执行流程**，不是宿主审批/授权凭据。宿主不得因请求带有 `confirm=true` 或合法 `operationDigest` 就跳过审批校验。

## 2. 请求信封

插件经 `capabilities.call("op.qzone.bridge", payload, {timeoutMs})` 发送：

```json
{
  "schemaVersion": "1",
  "operation": "qzone.feed.list | qzone.comments.list | qzone.like.status | qzone.post.like | qzone.comment.create | qzone.post.create | qzone.health",
  "input": { },
  "operationId": "宿主提供的稳定操作编号；同一逻辑写操作跨重试/重启不变",
  "operationDigest": "64 位小写 hex SHA-256（写操作必填；读操作省略）",
  "deadlineMs": 9000
}
```

- `operationId` 仅取宿主顶层字段：优先 `params.operationId`，否则宿主已提供的 `params.invocationId`；模型/业务 `payload` 中的同名字段被严格 schema 拒绝或剥离。宿主必须为每次真实写入提供稳定编号；两者皆缺或为空白时 Q 在本地直接返回 `failed / MISSING_OPERATION_ID` 且零写入，**绝不使用随机数/时间戳生成替代编号**。
- 写操作（`qzone.post.like`、`qzone.comment.create`、`qzone.post.create`）的 `operationDigest` 由 Q 使用 `lib/idempotency.js` 的 `computeOperationDigest(action, businessArgs)` 计算：
  - 规范输入形如 `{"version":1,"action":"<动作>","args":{...}}`；
  - 递归按键名排序、字符串做 Unicode NFC、数组保持顺序、忽略 `undefined` 键、`null` 保留，然后对 UTF-8 JSON 做 SHA-256 小写 hex；
  - 业务参数集合：
    - `qzone.post.like`: `{ postId }`
    - `qzone.comment.create`: `{ postId, parentId, text }`（`parentId` 未传时为 `null`）
    - `qzone.post.create`: `{ text, mediaIds, audience }`（`text` 为去除首尾空白后的完整正文，`mediaIds` 保序，`audience` 为三选一原值）
  - `confirm`（流程开关）与 `operationId`（幂等键本身）不进入摘要；摘要覆盖动作、目标、正文、媒体 ID 列表与可见范围等全部会改变外部效果的字段。
- `deadlineMs` 是插件从本次执行的**绝对截止时间**换算出的剩余毫秒（多阶段操作共享同一截止点并逐段递减）；已过期时 Q 不再发起任何桥接调用。H 应继续向 onebot-qzone 传播超时/取消，不得把过期请求继续发出。
- **首次预览绑定预留（Q-R1.1）**：写动作（点赞/评论/回复/发布动态）在首次有效预览返回前，会在插件进程内原子保存 `operationId ↔ operationDigest` 绑定（`reserved` 状态），同编号同摘要允许重复预览与后续确认，同编号不同动作/目标/正文/媒体顺序/可见范围一律 `failed / IDEMPOTENCY_CONFLICT` 且零写入；并发预览/确认同样遵守，`reserved` 不代表执行成功或宿主审批通过。宿主无稳定编号时插件允许纯只读预览直达识别，但确认写入仍 `MISSING_OPERATION_ID`，且 H 不得把预览当作审批记录或授权凭据。

## 3. 响应信封（H 必须返回 BridgeResult）

宿主 `capabilities.call` 的 `{ output, meta }` 中，`output` 应为：

```json
{ "status": "succeeded", "outputSummary": { } }
```

或确定未产生外部副作用的失败：

```json
{ "status": "failed", "errorCode": "BRIDGE_DENIED", "outputSummary": { "message": "..." } }
```

或结果未知：

```json
{ "status": "unknown_external_outcome", "errorCode": "UPSTREAM_TIMEOUT", "outputSummary": { "outcomeUnknown": true } }
```

### 3.1 写操作结果分类（H 必须遵守）

- **确定失败 `failed`（请求未发出/确定未生效）**仅限：`BRIDGE_NOT_CONFIGURED`、`BRIDGE_DENIED`（含审批缺失/摘要不匹配/过期/撤权/对象越权，或宿主策略拒绝 `POLICY_DENIED` 映射）、`UPSTREAM_AUTH_EXPIRED`、`UPSTREAM_NOT_SUPPORTED`、`UPSTREAM_RATE_LIMITED`、`LIKE_STATE_UNKNOWN`、`MEDIA_NOT_AUTHORIZED`、`VALIDATION_ERROR`、`DEADLINE_EXCEEDED`、`MISSING_OPERATION_ID`。
- 写入请求一旦可能已发出，凡空响应、非结构化/非法 `status`、非法失败码、超时、连接中断、上游坏响应、未知异常，Q 与其他调用方统一按 `unknown_external_outcome` 处理（带 `outcomeUnknown:true`）；宿主也不得把此类情况谎报为 `failed` 诱导立即重发。
- 对 `unknown_external_outcome`，H 必须按 `(tenant, instance, plugin=id, operationId, operationDigest)` 持久化对账状态，并通过只读对账/查重确认上游是否已生效，不要自动重复提交写入。Q 进程内幂等表会挡住同进程重放与同编号不同摘要（`IDEMPOTENCY_CONFLICT`），但**跨重启的持久幂等与对账必须由 H 完成**。

## 4. 逐次审批记录与完整业务参数绑定（H 强制门）

H 在 `op.qzone.bridge` 服务端入口必须对**每一次**写 operation 调用执行以下校验，全部通过才允许向 onebot-qzone 发出请求；任意一项缺失/不匹配/过期/已撤销都返回确定失败（建议 `BRIDGE_DENIED`，不得调用上游）：

1. **身份与上下文**：租户、插件实例、调用主体、宿主审批记录存在且属于当前上下文。
2. **动作绑定**：审批记录中的动作（`qzone.post.like` / `qzone.comment.create` / `qzone.post.create`）与请求 `operation` 完全一致。
3. **operationId 绑定**：审批记录必须绑定本次宿主提供的稳定 `operationId`；不得把一次审批复用于另一个 `operationId`，也不得接受插件/模型自行改写的编号。
4. **摘要绑定**：宿主独立按第 2 节规范重新计算或从可信审批记录读取 `operationDigest`，并与请求中的 `operationDigest` 比对；同时核对完整业务参数（目标 `postId`/`parentId`、完整正文、`mediaIds` 列表与顺序、`audience` 原值）。摘要不一致即拒绝，禁止只校验摘要格式或只校验摘要前几位。
5. **逐次有效**：审批必须是一次性/逐次有效的（`confirm_each_time` 语义），每次实际写入都消耗或重新验证有效期；不得因上一次写入成功而缓存授权给下一次，不得因 Q 传入 `confirm=true` 而豁免。
6. **时效与撤权**：检查审批 `expiresAt` / 当前策略；过期或调用前被撤销、权限被收回时拒绝继续写入。插件侧 `deadlineMs` 过期同样不得写入。
7. **对象级授权**：按租户策略复核目标动态/评论对象可见性与归属（如主人、可见名单、租户白名单）。
8. **媒体单次授权**：`qzone.post.create` 的 `mediaIds` 每次写入仅经宿主 `media.get` 单次授权换取字节；禁止模型传 URL、禁止跨请求留存或复用媒体授权，换取失败返回 `MEDIA_NOT_AUTHORIZED`（确定失败，未发布）。
9. **可见范围独立保障**：`public`、`friends_only`、`private` 三者分别由桥接能力与上游映射明确保障；`audienceGuarantees` 必须显式给出三个布尔值，只有对应项严格为 `true` Q 才放行该 audience。未明确保障/探测失败（超时、非法响应、字段缺失、明确 false 或非布尔值）时 Q 统一返回 `failed / AUDIENCE_NOT_GUARANTEED`，在安全诊断字段 `causeCode` 保留原始原因（如 `UPSTREAM_TIMEOUT`、`BRIDGE_BAD_RESPONSE`、`AUDIENCE_GUARANTEE_MISSING`、`AUDIENCE_UNSUPPORTED`、`AUDIENCE_GUARANTEE_INVALID`）；若整次执行预算已经耗尽，优先返回 `DEADLINE_EXCEEDED`。以上均零写入并阻止发布，**禁止静默降级**到其它可见范围；H 也不得在上游映射时把某一范围悄悄改成另一范围。

## 5. 各 operation 的 input / outputSummary 约定

### qzone.health
- input：`{}` 或 `{probe:"capabilities"}`
- output：`{ cookieValid, selfUin?, upstream:"onebot-qzone", audienceGuarantees:{public:boolean, friends_only:boolean, private:boolean} }`
- Q 在每次 `qzone.post.create`（预览或确认）都会探测能力；`audienceGuarantees[audience] === true` 才允许对应 audience。三项缺失、false、非布尔值或探测失败（超时/非法响应）时 Q 统一 `AUDIENCE_NOT_GUARANTEED`（`causeCode` 保留原因）并零写入；整次预算耗尽优先 `DEADLINE_EXCEEDED`。不得把缺省视为允许。

### qzone.feed.list
- input：`{ cursor?: string, limit: number }`（cursor 为 Q 包装后的上游游标字符串；首页无）
- output：`{ items: Array<{feedId, authorUin?, authorName?, summary, publishedAt?}>, hasMore:boolean, nextCursor?:string|null, availability? }`
- Q 的游标为 v2 不透明 token，绑定动作作用域 `qzone.feed.list`，长度硬上限 2048 字符且不无限扩大；始终优先保留上游分页位置，去重窗口仅保留最近至多 200 个 ID（且须满足 token≤2048，容量不足时从最旧 ID 丢弃；超出窗口的旧 ID 可能在后续页重现，文档与输出行为一致）。H 只需按上游游标语义透传/归一，不解析 Q 游标。
- 上游返回 `hasMore=true`（或 `has_more=true`）却缺少有效下一页位置、下一页位置类型/长度非法，或仅保留上游位置仍无法编码到 2048 token 时，Q 返回 `failed / PAGINATION_INCOMPLETE`（`outputSummary.reason` 为 `UPSTREAM_NEXT_CURSOR_MISSING` / `UPSTREAM_NEXT_CURSOR_INVALID` / `CURSOR_TOKEN_CAPACITY_EXCEEDED`），成功响应绝不出现 `hasMore=true` 且 `nextCursor=null`，不伪造末页。当前无需宿主短期分页状态存储；若未来要求超出有限窗口仍严格去重，H 需新增短期分页状态能力（当前**未实现、未依赖**）。

### qzone.comments.list
- input：`{ postId:string, cursor?:string, limit:number }`
- output：`{ items: Array<{commentId, authorUin?, authorName?, summary, parentId?, publishedAt?}>, hasMore, nextCursor?, availability:"embedded"|"partial"|"not_embedded"|"unknown" }`
- Q 游标绑定作用域 `qzone.comments.list:<postId>`，同样采用 2048 字符硬上限、优先保留上游位置与最近至多 200 个 ID 的有限去重窗口，跨页过滤窗口内重复 `commentId`；超出窗口的旧 ID 可能重现。上游 `hasMore=true` 但位置缺失/非法/不可编码时与动态列表同样返回 `PAGINATION_INCOMPLETE` 结构化诊断；H 应保证 `commentId` 稳定、对象级授权在服务端复核。

### qzone.like.status
- input：`{ postId }`
- output 二选一：
  - `{ liked:boolean }`（H 已基于自身 uin 与完整明细判定）；或
  - `{ selfUin:string, likes:Array<{uin}>, availability }`，由 Q 推导；`partial/not_embedded` 时 Q 按未知处理并返回 `LIKE_STATE_UNKNOWN`，不写入。

### qzone.post.like
- input：`{ postId }`；output：`{ liked:true, changed?:boolean }`
- Q 仅在“确认当前未赞 + confirm=true + 幂等预检通过”后调用；桥接请求必须带 `operationDigest`。H 仍须做逐次审批、对象授权、幂等与对账。

### qzone.comment.create
- input：`{ postId, parentId?:string|null, text:string }`
- output：`{ commentId:string|null, idExtracted:boolean }`
- 桥接请求带 `operationDigest`（绑定 postId/parentId/完整正文）。H 负责：逐次审批记录与摘要复核、`parentId → reply_comment_id/reply_uin` 补全、上游 `send_comment` 调用、`comment_id` 提取与持久幂等。

### qzone.post.create
- input：`{ text:string, mediaIds:string[], audience:"public"|"friends_only"|"private" }`
- output：`{ feedId?:string, tid?:string, mediaCount:number }`
- 桥接请求带 `operationDigest`（绑定完整正文、mediaIds 列表与 audience）。H 负责：
  1. 在每次发布前确认 `audienceGuarantees[audience] === true` 并按 `who_can_see` 映射（0/1/2，私密同时 `secret=1`），保障失败直接拒绝而非降级；
  2. 按第 4.8 条对 `mediaIds` 做单次授权换取字节；
  3. 调用 `send_private_msg`（图片段使用服务端可访问的数据/内网地址）或 `upload_image` 后发布；
  4. 审批摘要绑定文本、图片列表与数量、可见范围，并保存 `operationId + operationDigest` 持久幂等/对账记录。

## 6. Q 插件侧已实现的保护（Q-R1 + Q-R1.1，H 需知晓）

- 幂等键：`operationId` 全局绑定规范业务参数摘要；同编号不同动作/目标/正文/媒体顺序/可见范围一律 `failed / IDEMPOTENCY_CONFLICT`，绝不复用原成功结果；首次有效预览返回前原子 `reserve` 绑定（`reserved` 仅占用编号，不代表成功/审批通过），同摘要允许重复预览与确认，并发预览/确认不得绑定两份摘要。
- 宿主稳定编号：真实写入（`confirm=true`）缺少宿主 `operationId`/`invocationId` 返回 `failed / MISSING_OPERATION_ID` 且零写入；无编号纯预览允许但不保存绑定、不构成授权；读操作可无编号。
- 写后不确定：桥接空响应/非法响应/非法 status/非法 failed 码/抛出非确定失败类异常统一 `unknown_external_outcome`（`outputSummary.outcomeUnknown=true`），单次执行不自动重试；同摘要重放直接返回缓存终态，不再触达桥接。
- 截止时间：单次 execute 建立绝对截止点，多阶段读（能力探测/点赞状态查询）与写共享同一截止点并递减剩余时间；过期禁止继续任何调用/写入（`DEADLINE_EXCEEDED`）。
- 可见范围：`public`、`friends_only`、`private` 逐项校验 `audienceGuarantees[audience] === true`，探测失败/超时/非法响应/字段缺失/false 统一 `AUDIENCE_NOT_GUARANTEED` + `causeCode`，预算耗尽优先 `DEADLINE_EXCEEDED`，均零写入且不降级。
- 审批提示与计数（Q-R1.1）：所有写动作输出（预览、确认成功/失败、重放、结果不确定、冲突、缺编号等）统一在 `outputSummary` 提供 `requiresHostApproval:true`、`confirmationNotice:"confirm=true 仅表示请求进入确认执行流程，不代表宿主已授权或审批通过。"`、准确 `readCalls`/`writeCalls`，可获得时返回 `operationId`/`operationDigest`；这些插件维护字段不可被桥接返回值同名字段覆盖。审批提示表示要求，不代表审批结果（审批结果仍由宿主逐次校验与 status/errorCode/审计体现）。
- 预览与分页：发说说预览返回完整正文、完整 `mediaIds`/图片清单、`audience`、摘要；游标 v2 保留完整作用域/版本/结构/长度校验，采用优先上游位置 + 有限去重窗口（最多 200 个且 token≤2048），无法安全续页时返回 `PAGINATION_INCOMPLETE` 诊断而不静默中断。

## 7. 安全与权限边界（H 验收点）

1. 租户/实例/动作到 onebot-qzone 服务地址与访问令牌的固定绑定；模型与插件均不能指定 base URL、token、Cookie、QQ 号。
2. 每次调用服务端重新校验：租户、实例、能力审批、对象级授权（postId/作者）、写操作的逐次审批记录、`operationId` 与 `operationDigest` 的完整业务参数绑定；不得信任插件侧 `confirm=true` 或仅检查摘要格式。
3. 审批记录缺失、摘要/动作/目标/正文/媒体/可见范围不匹配、过期、已撤销或对象越权 → 返回确定失败（`BRIDGE_DENIED` 等）且不调用上游；不得按未知结果继续尝试。
4. 写操作通过审批并发往上游后若超时/坏响应/结果不明 → `unknown_external_outcome`，H 按 `operationId + operationDigest` 提供对账（查评论/点赞/说说是否已存在），不要自动重复提交。
5. 限流与风控退避由 H 调度；Q 不做轮询、不做事件 ingest、不开启自主发布/评论/通知。
6. 审计记录 `operationId、operationDigest、postId、audience、mediaCount、审批记录 ID/校验结果、结果状态、上游 retcode`，不记录 Cookie、令牌、媒体内容或完整敏感正文（按宿主审计规范）。

## 8. H 验收用例建议（真实联调前必须覆盖）

- 同 `operationId` 同摘要重复写：只产生一次上游副作用；同 `operationId` 改正文/改目标/改 audience/改 mediaIds/换动作：被 Q 或 H 拒绝为冲突/策略拒绝，不复用旧成功。
- 缺少宿主稳定 operationId 的写请求：Q 零写入 `MISSING_OPERATION_ID`；伪造在 payload 中的编号被 schema 拒绝。
- 写请求不带 `operationDigest`、摘要格式对但业务参数被篡改、审批记录对应另一 operationId/另一个人的会话、审批过期或已撤销：H 均拒绝且上游零调用。
- `public/friends_only/private` 分别仅有对应 `audienceGuarantees=true` 时通过；对应项为 false/缺失时 Q 阻止且无降级发布。
- 写发出后注入空响应/非法 JSON/非法 status/超时/连接重置：统一 `unknown_external_outcome`，上游最多一次调用，重放同编号同摘要不产生第二次写入，并可通过对账收敛。
- 评论跨页重复 `commentId` 在有限窗口内被过滤；用 100+ 个长 ID 连续翻页与超过 200 个 ID 时须保持上游分页位置不中断、窗口外旧 ID 重现符合文档；上游 `hasMore=true` 但缺有效位置/不可编码时返回 `PAGINATION_INCOMPLETE`；跨动作/跨动态/篡改/旧版本/超长游标均被拒绝；`deadlineMs<=0` 或阶段间耗尽后零后续调用。
- 首次预览绑定：同编号预览 A 后确认/预览 B 必须 `IDEMPOTENCY_CONFLICT` 零写入；同编号预览 A 后确认 A 成功且仅一次写；并发预览/确认不得绑定两份摘要；无编号纯预览成功但确认仍 `MISSING_OPERATION_ID`。
- 可见范围探测：分别对 `timeout`/非法响应/字段缺失/false 注入，三种 audience 均 `AUDIENCE_NOT_GUARANTEED` + `causeCode` 且零写入；探测耗尽预算优先 `DEADLINE_EXCEEDED`。
- 审批提示/统计：所有写结果分支包含统一 `requiresHostApproval:true`、固定 `confirmationNotice`、准确 `readCalls/writeCalls`、规范的 `operationId/operationDigest`；模拟桥接返回同名字段不得覆盖。

## 9. 未完成联调前的宿主表现

- Q 清单 5 个能力均为 `implementationStatus=draft_only`、`defaultPermission=deny`、写操作 `approvalRequirement=confirm_each_time`、`supportsAutonomous=false`。
- 当前宿主权限门对 `draft_only` 会直接拒绝执行（`CAPABILITY_DRAFT_ONLY`），这是预期的 fail-closed 行为；H 完成桥接与真实账号受控验证后，Q 需在后续版本按验证结果调整为 `partial/implemented` 与 `verificationStatus`，不得在本交付中提前标记 `verified_real`。