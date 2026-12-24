# 前端集成交接说明（M15.5.2 第一阶段追加开发）

- 基线：`afe8a19`；后端实现提交：`01a1e55`；前端正式 UI 由 ChatGPT 负责，本阶段后端**未重构正式页面布局与公共样式**，仅提供数据与接口。
- 兼容性：既有路径/DTO 字段未删除或改语义；新增接口见 `02-api-contract-delta.md`。若前端已有基于 `afe8a19` 的插件管理/自主策略/日记审批视图，只需增量接入以下能力。

## 1. 核心数据模型与展示原则

后端把“能不能做”拆成 4 个独立维度，前端必须分别展示，不能用一个开关覆盖：

1. **用户配置权限**：`userConfigured`、`effectiveSource`（`config/object_override/global_default/owner_default/approved/denied/none`）、配置落库结果（策略行版本、好友记录、群设置）。
2. **实际有效权限**：`effectiveAllowed`、`requiresApproval`、`reasonCode`、`reason`、`checks[]`、`denialReasons[]`。
3. **平台/实现能力**：`implementationStatus`（`implemented/partial/draft_only/unsupported`）、`platformSupported`、`verificationNote`。
4. **真实环境验证状态**：`verificationStatus`（`verified_real/verified_controlled/unverified/blocked/unsupported`）；B站账号状态带 `capabilityStatus.realPlatformVerified`（当前为 false）。

推荐展示规则：
- `platformSupported=false`（如 QQ 空间、B站私信/投币/动态发布）：禁用开关并显示“平台暂不支持 / 接口未实现”，不允许提交允许配置（服务端也会 403 `CAPABILITY_UNSUPPORTED`）。
- `effectiveAllowed=false` 且有 `reasonCode`：在开关/按钮旁显示原因（用后端 `reason` 文案优先，前端可对核心码做本地化提示）。
- `requiresApproval=true`：清晰标注“需审批/需逐次确认”，不要渲染成“自动允许”。
- `implementationStatus='partial'`：显示“部分实现/受限感知”，不可表达为完整能力。

## 2. 推荐页面/组件数据流

### 2.1 插件能力目录与权限总览
- 能力目录：`GET /api/plugins/capabilities/catalog`，按 `source` 区分内置（`builtin`）与第三方声明（`manifest`）；显示 `title/description/accessType/implementationStatus/verificationStatus/defaultPermission/approvalRequirement`，`configFields` 仅用于元数据展示（敏感字段标“服务端不返回明文”）；不执行 manifest 中任意 `uiComponent` 代码，仅作为可选专属入口标识由白名单组件映射。
- 实例权限总览：`GET /api/plugins/instances/:id/capabilities`（建议同时展示 `effectivePermissions` 兼容别名与 `runtime`）。`runtime` 展示：
  - 插件运行状态：`pluginEnabled/approved/accountStatus`（如 B站登录态 `anonymous/valid/expired`；QQ `connection_bound/connection_unavailable/configured_unverified/first_party_default_unverified`）。
  - 策略状态：`actionPolicyMode`、`lowRiskCapabilities`、`sleepMode`、`quietHoursEnabled/Start/End/TimeZone`。
- 刷新时机：进入页面、保存权限/设置、自主策略更新、插件开关改变、手动刷新；操作被拒（403/409）后应刷新当前实例 capabilities 与对象列表，不要只更新本地开关。

### 2.2 策略编辑（全局/对象级）
- 读取已有策略：通过 `GET /permissions` 返回有效权限；当前未提供独立“列出全部 policy 行”的分页接口，若要编辑对象级策略，可从 `GET /permission-objects` 的对象条目（含有效权限摘要）或按对象重新查询 `GET /capabilities?subjectType=...&subjectRef=...` 得到当前模式；新增/覆盖用 `PUT /permissions`。
- 保存请求体 `{ capabilityKey, action: capabilityKey 同值, subjectType, subjectRef?, mode, config?, expectedVersion? }`：
  - `subjectType='global'` 不需对象；`friend` 自动映射 `contact`。
  - `action='*'` 只允许全局 `deny`。
  - 先带 `GET` 时记录的 `version` 作为 `expectedVersion` 提交；409 `VERSION_CONFLICT` 时展示“已被其他修改覆盖”，提供重新加载，不静默覆盖。
  - `maxPerHour` 0–1000、`maxPerDay` 0–10000、`cooldownSeconds` 0–86400；非法值后端返回 400。
- 对 `qq.private.*`/`qq.qzone.*` 策略必须带好友 `subjectRef`；对 `qq.group.*` 带群 `groupId` 或 `subjectRef`；推荐 QQ 优先用逐好友/逐群专门接口，策略页用于全局兜底与自定义对象。

### 2.3 QQ 逐好友权限页
- 数据：`GET /api/plugins/instances/:id/qq/friends`；对象总览：`GET /permission-objects?type=friends|blocks`。
- 同步按钮：`POST /.../qq/friends/sync`。
  - 只有 `ok:true` 才提示同步成功并刷新列表；`ok:false` 时显示后端 `message/errorCode`（本地/未配置真实 OneBot 时通常为 `ONEBOT_CONNECTION_NOT_CONFIGURED`），不得提示“已同步”。
  - 同步中显示 loading；完成后保留已有覆盖权限（后端保证）。
- 每个好友项展示：`relationship`（`owner`=主人 / `third_party`），`isFriend`，六个三态权限（`receivePrivate/replyPrivate/initiatePrivate/readQzone/commentQzone/replyQzoneComment`）：
  - 三态控件建议“继承/允许/拒绝”；值为 null 表示继承。也可简化为“允许/拒绝/默认”，但必须能看出继承。
  - `readQzone/commentQzone/replyQzoneComment` 任何非默认/允许均不可用（平台 unsupported），应禁用并标注不支持。
  - 保存带 `expectedVersion`；409 提示冲突并刷新该好友。
- 主动发起：`POST /.../qq/friends/:externalUserId/initiate` 仅创建待审批草稿。UI 文案必须是“提交审批/生成草稿”，成功响应的 `delivered:false`、`requiresApproval:true` 要显示给用户，禁止显示“已发送”。若 `status='denied'/'approval_required'` 按 `reasonCode/message` 展示，不显示成功。

### 2.4 QQ 逐群设置页
- 数据：`GET /permission-objects?type=groups`（或既有群设置列表接口）。
- 编辑字段：既有 `mode`（`close/listen/mention/natural/active`）+ 新增 `allowText/allowImage/allowAudio`、`proactiveMaxPerHour/proactiveMaxPerDay/proactiveCooldownSeconds/dailyTokenBudget/expectedVersion`，`PUT /api/plugins/instances/:id/qq/groups/:groupId`。
- 交互说明：
  - `close`：说明“不接收、不送入模型、不记忆”；`listen`：说明“仅潜水观察，不对外发言”；`mention`：说明“仅回应@/回复，不主动插话”。
  - 图片/语音开关：标注“受限感知（仅保留句柄，未下载/未ASR）”，不可写成“可看图/可听语音”；开启后是否实际理解取决于平台能力实现状态。
  - 频率与每日 Token 预算留空表示默认/不限额（`dailyTokenBudget:null`）；数字输入做范围校验并以后端 400 为准。
  - 版本冲突 409 后刷新群设置。

### 2.5 自主行动与审批策略
- 读取/保存：沿用 `GET/PUT /api/settings/autonomy-policy`，新增字段 `actionPolicyMode`、`lowRiskCapabilities`、`quietHoursEnabled/quietHoursStart/quietHoursEnd/quietHoursTimeZone`。
- 控件建议：
  - 三档单选：`read_only`“只读模式（禁止自主写入）”、`confirm_each_write`“对外写入逐次确认”、`low_risk_auto`“低风险清单内自主执行”。
  - 低风险能力多选：从能力目录筛出 `accessType='write'`、`implementationStatus='implemented'`、非资源能力；默认清单不可用于绕过敏感/资源/审批约束。
  - 安静时段：启用开关 + 起止 `HH:mm` + 时区选择（默认 `Asia/Shanghai`）；提交后提示“只阻断后台自主/主动行为，主人主动对话不受影响”。
  - 说明文字：`confirm_each_write` 下普通非交互写入仍需带 `approvalConfirmed` 才能通过；资源消耗与 `sensitive=true` 永远需审批，低风险授权不能绕过。
- 既有休眠/自主探索/预算字段继续沿用，不改变其含义。

### 2.6 B站权限与状态页
- 能力状态来自 `GET /api/plugins/instances/:id/capabilities` 与既有 B站账号状态接口的 `capabilityStatus`。
- 设置开关映射（通过既有 `PUT /api/plugins/instances/:id` 的 `config` 保存；`config` 为替换式写入，请先读取实例当前 `config` 后合并新开关，并携带实例 `expectedVersion`；也可用 `PUT /permissions` 按能力写对象/全局策略覆盖）：
  - 读：`allowBrowse/allowSearch/allowRecommend/allowPopular/allowFollowing/allowFeedRead/allowCommentRead/allowSubtitles`（旧实例缺省按 true 展示，但以 capabilities 的 `effectiveAllowed` 为准）；`allowVision=false`、`allowAudio=false`。
  - 写：`allowComment/allowLike/allowFavorite/allowFollow/allowDm/allowDmReceive/allowDmReply/allowDmInitiate/allowCoin/allowDynamic=false`。
  - 注意：`plugins/first-party/bilibili/plugin.json` 的 `configSchema` 目前只列了旧有字段（`allowSubtitles/allowVision/allowAudio/allowComment/allowDm/allowLike/allowFavorite/allowFollow/allowDynamic/allowHistorySync/allowQqShare` 等）；新字段请以能力目录中每项 `configSwitch` 与 `02-api-contract-delta.md` 为准构建控件，不要仅依赖 `configSchema` 自动渲染，否则新增开关不会出现。
- unsupported 项（投币、动态发布、B站私信读/回/主动、音频感知）必须 disable 并显示“接口未实现/未验证”，不能因为开关存在而显示可用。
- 评论写入仍需要草稿与审批；前端审批页展示草稿内容/对象/版本，提交派发后若后端返回 `permission_denied:<reason>` 或 `approval_invalidated`，提示“审批已失效/权限已变更”，引导重新生成草稿并重新审批。
- 评论/点赞/收藏/关注返回结果可能是 `status:'unsupported'|'blocked'|'failed'|'ok'`：只有 `ok`（或真实平台成功明确结构）才显示成功，其余按真实 status/errorCode 展示。

### 2.7 日记发布审批（版本冲突 UI）
- 发起：`POST /api/life/diary/:id/publish-request` 传当前日记 `version` 作为 `expectedJournalVersion`；捕获 409：
  - `JOURNAL_VERSION_CHANGED`：提示“日记已被更新，请刷新后重新发起审批”；用返回的 `actualJournalVersion/latestVersion` 更新本地。
  - 无冲突成功：展示审批项的 `contentHash`（短哈希可用于确认内容快照）。
- 审批列表：`GET /api/life/publish-requests` 每项展示 `journalVersion`、`contentHash`、状态、发起时间与关联日记。
- 决策：`POST /api/life/publish-requests/:id/decision` 传 `decision` 与 `expectedJournalVersion`（当前日记版本），捕获：
  - `JOURNAL_VERSION_CHANGED`（409）：版本已变，审批/发布未执行；刷新列表与日记内容，关闭旧弹窗。
  - `JOURNAL_CONTENT_CHANGED`（409）：同版本内容被改写导致审批内容不符；必须重新发起审批，不得仅刷新页面后复用旧审批。
- 不依赖“前端先刷新”解决并发：所有冲突以服务端 409 为准；提交按钮在请求期间防重，但不得以禁用按钮替代服务端校验。

## 3. 错误与文案约定
- API 错误 envelope：`{ error: { code, message, retryable, correlationId, details } }`；权限/冲突优先读 `error.details.reasonCode`、`currentVersion`、`actualJournalVersion` 等。
- 禁止将 `POLICY_DENIED` 简单显示为“网络错误”；应显示 `message` + 可操作提示（去权限页开启/调整审批/等待安静时段结束/同步账号等）。
- 列表/详情中可出现 `unsupported`、`blocked`、`draft_created`、`observed` 等真实状态，前端需有对应徽标，不要统一映射为成功或失败二元。

## 4. 前端待办与边界
- 后端未提供全量策略行分页列表接口；如 UI 需要“策略清单管理”，可基于 `GET /capabilities` 的 `userConfigured/effectiveSource` + 对象页逐项查询，或后续版本追加只读列表接口（需向后兼容）。
- manifest `uiComponent` 目前仅元数据字段，前端可建立白名单映射表；不要动态执行插件提供的前端代码。
- 真实 QQ/B站账号状态与真实平台结果在后端仍为 BLOCKED/UNSUPPORTED；UI 不得用本地测试状态冒充真实可用。
- 本阶段未改动正式 UI；前端集成时请保留既有布局/公共样式，按上述接口增量接入。