# Pilgrim M15.5.2 第一阶段追加开发：FIX-057～065 源码审计与开发报告

- 开发基线：`afe8a19`（`feat/m15.5.2`）
- 本阶段实现提交：`01a1e55`（本地提交，未推送 GitHub / 未合并 main / 未部署 NAS）
- 范围：FIX-057～065，以及 UI 复审阻塞项「日记发布审批版本一致性」
- 验证边界：真实 PostgreSQL 16 + 真实 API 进程 + 本地受控服务/HTTP 调用；**不代表**真实 QQ OneBot、真实 B站账号或真实模型平台验收。真实平台项见 `07-test-results-and-blockers.md` 的 BLOCKED 清单。

## 1. 审计结论摘要

| 编号 | 原有实现 | 实际发现缺陷/缺口 | 是否修改 | 修改摘要 |
|---|---|---|---|---|
| FIX-057 | 有插件安装审批、实例启用、`plugin_social_policies`、社交审批、预算与配额 | 无统一细粒度权限判定入口；被动渠道入站、群/私聊回复、主体工具、语音、自主 B站活动各自为政；读取权限未必早于内容/模型/记忆写入 | 是 | 新增统一权限引擎 `plugins/permission-service.ts`，接入渠道入站/回复、群入站与 batch/reply、B站发现/感知/评论/互动/私信、主体插件动作、语音、社交草稿派发前校验；默认拒绝；统一错误码与审计 |
| FIX-058 | QQ 仅区分主人绑定用户与未绑定用户，无逐好友权限表 | 第三方私聊没有独立接收/回复/主动发起权限；主人与第三方边界只靠绑定判断 | 是 | 0060 新增 `qq_friend_permissions`（可空三态，NULL 继承）；新增好友同步/列表/逐好友配置接口；第三方私聊隔离事件与独立回复任务；主人默认仅 receive/reply；主动私聊仅生成待审批草稿 |
| FIX-059 | 已有五模式群设置、群上下文与批量窗口 | 缺逐群媒体开关、主动频率/冷却/每日 Token 预算；权限门未统一接入入站与发送前 | 是 | `social_group_settings` 扩展媒体/频率/预算列；入站前统一 `qq.group.receive` 与媒体段过滤；发送前/批量前重校验；频率与预算在入队、模型调用和发送前生效；保留五模式且不强制发言 |
| FIX-060 | QQ 适配器无空间接口 | 未显式声明不支持，配置面可能误以为可开启 | 是（声明与拒绝） | 目录中将 `qq.qzone.*` 五项全部标为 `unsupported`；任何非 deny 配置与 `readQzone=true` 均被服务端拒绝；不伪造空间读取/发布成功 |
| FIX-061 | B站已有发现、字幕、评论、点赞/收藏/关注与观看证据 | 能力开关粗粒度；读/写/资源权限未独立建模；投币/动态发布无显式 unsupported 目录；视觉下载缺统一门 | 是 | 扩展 B站设置与能力状态；新增 `biliGate` 接入发现/详情/字幕/评论/通知/评论写入/互动/自主活动/视觉 pipeline；投币始终 unsupported；读默认项保持旧实例默认开启 |
| FIX-062 | B站有 `allowDm` 与 `dmWrite` 粗状态 | 未区分私信读取/回复/主动发起；陌生人主动联系无硬拒绝；未显式返回真实能力状态 | 是 | 新增 `bilibili.dm.receive/reply/initiate` 三项 unsupported 能力（不伪造成功）；`sendBilibiliDirectMessage` 陌生人/未验证对象直接 `STRANGER_INITIATE_BLOCKED`；只有未来实现接口后才可能进入真实发送 |
| FIX-063 | 有 `autonomy_policy`（休眠、自主探索开关、后台预算）与 `submitSocialDraftForApproval` | 缺只读/逐次确认/低风险自主三档；缺安静时段；缺按能力/对象的通用频率配置；内容变化后审批失效仅靠草稿版本 | 是 | `autonomy_policy` 新增 `actionPolicyMode`、`lowRiskCapabilities`、安静时段字段；权限引擎实现三档策略、敏感内容强制确认、资源消耗强制确认、行动频率/冷却（策略 config `maxPerHour/maxPerDay/cooldownSeconds`）；社交草稿快照绑定 pluginInstanceId/版本/摘要/对象并在派发前重校验 |
| FIX-064 | 插件 manifest 有硬编码能力与 `provides` | 无第三方能力声明契约；无中文说明/实现状态/验证状态/对象权限/自主/审批/配置元数据；第三方可能自报默认放行 | 是 | `packages/contracts/src/capabilities.ts` 新增 `pluginCapabilityDeclarationSchema`、manifest 可选 `capabilityDeclarations`；校验重复 key、写/资源能力禁止 `approvalRequirement=none`、资源能力禁止默认 allow；权限引擎仅第一方或显式策略/授权放行，第三方声明不能绕过核心检查 |
| FIX-065 | 已有 `external_participants`/`social_inbound_events` 隔离事件与可见域字段 | 第三方私聊未隔离；权限撤销对排队/重试/待审批任务未统一重校验；版本升级/重启恢复策略未验证 | 是 | 第三方 QQ 私聊仅写隔离事件，不写 canonical messages/observations/memory/关系；群聊同样不写；所有排队、重试、审批派发前重新查库校验；撤销持久化在 DB，实例停用/启用与安装版本变更不恢复；测试验证计数无副作用 |
| 额外阻塞项 | 日记发布审批有 journal_version，但审批与最新日记的行锁/内容摘要校验不足 | 并发更新可能用旧版本/旧内容通过；前端刷新无法解决并发风险 | 是 | `life-growth-service.ts` 对同一 `local_date` 最新版本 `FOR UPDATE` 锁定；请求/审批均携带 `expectedJournalVersion`；新增 content hash；冲突返回 409 `JOURNAL_VERSION_CHANGED` / `JOURNAL_CONTENT_CHANGED`；`listJournalPublishRequests` 返回 `contentHash` |

## 2. 关键实现说明

### 2.1 统一权限引擎（FIX-057）
- 入口 `evaluatePluginPermission` / `assertPluginPermission`（`apps/server/src/plugins/permission-service.ts`）。
- 顺序：实例存在/启用 → 安装已批准 → 能力已声明 → 实现状态可用 → 账号/凭据状态 → 全局硬拒绝（含 `*` global deny）→ 自主总策略/休眠/安静时段 → 结构化配置（B站开关 / QQ 群 / QQ 好友）→ 对象级 `plugin_social_policies` → 行动频率/冷却 → 审批/低风险策略 → 允许或拒绝。
- 全局 `deny` 永久优先，局部允许不能突破；局部 `false` 可覆盖全局默认允许；主人实时交互（`mode=interactive`）不受安静时段/只读策略阻断，但仍受全局硬拒绝与隐私/账号/能力实现状态约束。
- 所有入口使用同一错误语义：需要审批返回 `APPROVAL_REQUIRED`，资源预算耗尽返回 `RESOURCE_BUDGET_EXCEEDED`，不可用插件返回 `PLUGIN_NOT_ALLOWED`，其余拒绝为 `POLICY_DENIED` 且 `details.reasonCode` 为精确原因（如 `GLOBAL_POLICY_DENIED`、`FRIEND_OVERRIDE_DENIED`、`GROUP_LISTEN_ONLY`、`ACTION_POLICY_READ_ONLY`、`QUIET_HOURS_ACTIVE`、`ACTION_COOLDOWN_ACTIVE`、`ACTION_RATE_LIMITED`）。
- 已接入入口：主对话插件动作（`plugins/manager.ts:executeSubjectPluginAction`，含配额预留前校验及 `plugin_call_logs` 留痕）、语音输出（`voice/voice-service.ts` 的 `communication.voice`）、QQ 私聊入站/回复/主动草稿、QQ 群入站/批量任务/回复任务、B站发现/详情/字幕/评论读取/通知/评论写入/点赞收藏关注/自主活动/视觉 pipeline、社交草稿提交后派发前复核。

### 2.2 QQ 逐好友与第三方私聊隔离（FIX-058 / FIX-065）
- 新表 `qq_friend_permissions`：`receive_private/reply_private/initiate_private/read_qzone/comment_qzone/reply_qzone_comment` 均为可空三态（NULL=继承，true/false=覆盖）；默认：主人仅 `receive/reply` 允许，第三方全部拒绝。
- 同步：`syncQqFriends` 调用既有 `listQqOneBotFriends` 只读目录，保留已有逐好友配置，识别主人绑定；失败写审计并返回真实 `status/errorCode`。无真实 OneBot 连接时返回 `ONEBOT_CONNECTION_NOT_CONFIGURED`，不伪造同步成功。
- 第三方私聊：`ingestQqThirdPartyPrivateEvent` 仅在 `qq.private.receive` 允许时写 `external_participants` + `social_inbound_events`（`isolatedFromOwner=true`），不写 canonical 会话、observations、memory 或关系状态；回复权限允许时入队 `social.private.reply`，失败/拒绝静默观察。
- 主动私聊：`createQqPrivateInitiateDraft` 仅生成 `social_drafts` 待审批草稿（`delivered:false`），无自动外发；即使局部允许仍需 `confirm_each_time` 审批。
- 主人 QQ 私聊保留既有 canonical 路径，但入站与回复前均过 `qq.private.receive/reply`；历史/夹具会话 ID 非 `private:<id>` 时通过 `channel_identity_bindings` 解析绑定 QQ 身份，避免误当第三方对象。

### 2.3 QQ 逐群策略（FIX-059）
- 扩展列：`allow_text`（默认 true）、`allow_image`/`allow_audio`（默认 false）、`proactive_max_per_hour`（2）、`proactive_max_per_day`（10）、`proactive_cooldown_seconds`（0）、`daily_token_budget`（NULL）。
- 关闭群：入站前拒绝，不落任何事件/上下文/模型调用；仅观察：只能入站观察，发送预检与权限门均拒绝外发；仅提及：仅真实 @/回复入队，不允许主动插话；自然/主动：由主体判断且受频率、冷却、每日 Token 预算、全局/对象策略约束。
- 媒体段过滤：未授权图片/语音/文件在落库与模型调用前剥离；剥离后无允许内容时只写 `observed` 决策 `content_not_allowed`，不进入模型；图片/语音仅保留受限句柄元数据（真实下载/ASR 仍为未验证，不宣称已理解）。
- 频率/预算：发送回执计数支持每小时/每日上限与冷却；`usage_records` 按插件实例自然日汇总对比每日 Token 预算；预算耗尽返回 `GROUP_TOKEN_BUDGET_EXCEEDED`/`RESOURCE_BUDGET_EXCEEDED`，`handleSocialBatchJob` 在模型调用前拒绝并返回 `modelCalls:0`。

### 2.4 B站能力隔离（FIX-061 / FIX-062）
- B站设置扩展保留旧字段兼容：只读默认 `allowBrowse/allowSearch/allowRecommend/allowPopular/allowFollowing/allowFeedRead/allowCommentRead=true`（旧实例未写入 config 时由统一门按默认开启处理），写类默认关闭；新增 `allowDmReceive/allowDmReply/allowDmInitiate/allowCoin=false`，保留 legacy `allowDm`。
- 统一门覆盖：发现（按 mode 映射 browse/search/recommend/popular）、详情（browse）、关注视频（following，需登录）、字幕（subtitle，先保留原有 `SUBTITLES_DISABLED` 再 gate）、评论读取（comment.read）、通知（dynamic.read）、评论写入（comment.create/reply，开关→登录→暂停→草稿校验顺序保留，读取详情前和 POST 前各 gate 一次且需审批确认）、点赞/收藏/关注（写前后各 gate 一次）、自主活动（`bilibili.video.<mode>`，受休眠/安静时段/只读模式约束）、视觉 pipeline（下载/抽帧前 gate `bilibili.perceive.image`，拒绝则降级并返回真实 reasonCode）。
- 不伪造：投币、动态发布、私信读取/回复/主动发起、音频感知保持 `unsupported`；`sendBilibiliDirectMessage` 对陌生人/未验证对象硬拒绝 `STRANGER_INITIATE_BLOCKED`，已知对象仍返回 `unsupported` 且 `delivered:false`。
- 能力状态 `getBilibiliAccountStatus.capabilityStatus` 增补 dmRead/dmReply/dmInitiate/coin/dynamicRead/commentRead/likeFavoriteFollow/browseSearchRecommendPopular/followingRead/realPlatformVerified 等真实字段。

### 2.5 自主行动与审批（FIX-063）
- `AutonomyPolicy` 新增：`actionPolicyMode: read_only | confirm_each_write | low_risk_auto`（默认 `low_risk_auto`，低风险默认清单保持既有自然群聊/可逆B站互动兼容）、`lowRiskCapabilities`、`quietHoursEnabled/Start/End/TimeZone`。
- 规则：只读模式拒绝所有非交互写入/资源操作；逐次确认模式要求非交互写入带 `approvalConfirmed=true`；低风险模式仅对清单内且非敏感的能力自动允许；`sensitive=true` 始终要求审批；资源消耗始终要求审批；安静时段/休眠仅阻断非交互，主人实时交互优先。
- 通用行动频率：策略行 `config` 支持 `maxPerHour`/`maxPerDay`/`cooldownSeconds`（0..1000/10000/86400 校验）；按插件实例+能力（global 策略）或对象（对象级策略）计数：QQ 回执、QQ 主动草稿、B站写操作、第三方 `plugin_call_logs`；非交互写入/资源操作生效，超限返回 `ACTION_RATE_LIMITED` / `ACTION_COOLDOWN_ACTIVE`。上限是安全天花板，不是必须完成的活动指标。
- 审批绑定：`submitSocialDraftForApproval` 快照增加 `pluginInstanceId`；`verifyDraftForDispatch` 比对版本、内容摘要、插件实例范围，缺失快照/审批被清空拒绝；派发前对映射到的 QQ/B站能力以 `mode=autonomous, approvalConfirmed=true` 重新过统一门，撤销立即返回 `permission_denied:<reasonCode>`。

### 2.6 日记发布审批版本一致性（额外阻塞项）
- 请求时按 `(tenant_id, agent_id, user_id, local_date)` 锁定最新版本；`expectedJournalVersion` 不匹配或 journal 已非最新（journal_id/version 不一致）返回 409 `JOURNAL_VERSION_CHANGED` 且不写审批。
- 审批表保存 `content_hash`（正文+facts+feelings+speculation+evidence_refs 稳定 JSON SHA-256）；审批时事务内锁定审批行与最新同日日记，原子校验 `expectedJournalVersion`、`latest.id === approval.journal_id`、`approval.journal_version === latest.version`、`content_hash` 一致；版本冲突 `JOURNAL_VERSION_CHANGED`，内容被改写 `JOURNAL_CONTENT_CHANGED`，均 409。
- 审批/发布更新带状态与版本条件防并发；合法批准后公开可见并返回关联；撤回恢复私密。`GET /life/publish-requests` 返回 `contentHash` 供前端展示/比对。

## 3. 影响范围与兼容性
- 数据库仅追加迁移 0060（新表/新列/约束），不改 0057/0058/0059；回滚只删除 0060 新增对象，保留既有群设置、日记审批与历史数据。见 `06-data-migration-and-rollback.md`。
- API 向后兼容：既有路径/DTO 未删除或重命名；新增字段/接口见 `02-api-contract-delta.md`。`expectedVersion` 保持可选（兼容旧客户端），但传递时必须匹配；建议前端总是传最新版本。
- 第一方旧渠道夹具（`trust_level=first_party` 且 `provides.channel=qq/bilibili` 但 plugin_id 非内置值）映射到内置能力目录，避免破坏历史测试/安装；第三方插件不能借此冒充内置目录（仅 `first_party` 映射）。
- 未修改正式 UI 布局/公共样式；未新增独立记忆/认知/调度系统；未扩大模型权限；未修改既有可见域隔离。

## 4. 测试与未解决问题
- 新增专项验证：`scripts/m15.5.2-plugin-permissions-verify.mjs`（20/20 PASS，报告 `docs/progress/m15.5.2-plugin-permissions-verify.json`）；迁移 0060 测试 `scripts/test-migration-0060-plugin-permissions.mjs` PASS。
- 回归全量结果与 BLOCKED 项见 `07-test-results-and-blockers.md`。
- 尚未验证/未实现：真实 QQ OneBot 好友同步与真实私聊/群发送；QQ 空间真实接口（平台/标准 OneBot 不支持，保持 unsupported）；真实 B站账号登录后的真实评论/互动/私信/投币；真实模型/云平台。均不得以本地夹具结果冒充真实平台通过。