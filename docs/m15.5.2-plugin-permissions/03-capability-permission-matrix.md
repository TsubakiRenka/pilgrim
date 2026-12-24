# 插件能力与权限矩阵（FIX-057～065）

- 基线：`afe8a19`；实现提交：`01a1e55`
- 权限引擎：`apps/server/src/plugins/permission-service.ts`（`BUILTIN_CAPABILITY_CATALOG` + manifest `capabilityDeclarations`）
- 说明：`verificationStatus` 的 `unverified` 表示仅完成本地受控夹具/服务层验证，**不代表**真实 QQ/B站账号、真实网络或真实平台验收。

## 1. QQ 插件（`qq-onebot`）

| 能力 Key | 中文说明 | 类型 | 实现状态 | 验证状态 | 默认权限 | 对象权限 | 可自主 | 审批要求 | 配置开关/约束 |
|---|---|---|---|---|---|---|---|---|---|
| `qq.private.receive` | 接收并理解好友私聊 | read | implemented | unverified | deny（主人默认 allow） | 是（逐好友） | 否 | policy | 逐好友 `receive_private`；第三方默认拒绝；仅隔离事件，不写 canonical/记忆 |
| `qq.private.reply` | 回复好友私聊 | write | implemented | unverified | deny（主人默认 allow） | 是 | 否 | policy | 逐好友 `reply_private`；执行/重试前重新校验；OneBot `send_private_msg`（真实发送未验收） |
| `qq.private.initiate` | 主动发起好友私聊 | write | partial | unverified | deny | 是 | 是 | confirm_each_time | 逐好友 `initiate_private`；仅生成待审批草稿 `delivered:false`，真实自动派发未接入 |
| `qq.qzone.read` | 阅读好友 QQ 空间动态 | read | unsupported | unsupported | deny | 是 | 否 | policy | OneBot v11 无空间接口；禁止开启 |
| `qq.qzone.read_comments` | 阅读 QQ 空间评论 | read | unsupported | unsupported | deny | 是 | 否 | policy | 同上 |
| `qq.qzone.publish` | 发布 QQ 空间动态 | write | unsupported | unsupported | deny | 是 | 是 | confirm_each_time | 同上 |
| `qq.qzone.comment` | 评论好友空间动态 | write | unsupported | unsupported | deny | 是 | 是 | confirm_each_time | 同上 |
| `qq.qzone.reply` | 回复 QQ 空间评论 | write | unsupported | unsupported | deny | 是 | 是 | confirm_each_time | 同上 |
| `qq.group.receive` | 接收群消息 | read | implemented | unverified | deny（需逐群授权） | 是 | 否 | policy | 群模式非 close、群已授权；关闭群不落库/不进模型 |
| `qq.group.perceive.text` | 理解群文字消息 | read | implemented | unverified | allow（仅授权群内） | 是 | 否 | policy | 逐群 `allow_text`（默认 true） |
| `qq.group.perceive.image` | 感知群图片 | read | partial | unverified | deny（群内默认 false） | 是 | 否 | policy | 逐群 `allow_image`；仅保留受限句柄，未下载/未视觉理解 |
| `qq.group.perceive.audio` | 感知群语音 | read | partial | unverified | deny（群内默认 false） | 是 | 否 | policy | 逐群 `allow_audio`；仅保留受限句柄，未下载/未 ASR |
| `qq.group.reply` | 回复群聊 | write | implemented | unverified | deny（群模式控制） | 是 | 否 | policy | listen 禁止、mention 仅回复真实点名；入站回复与发送前各校验；受群预算/频率约束 |
| `qq.group.proactive` | 主动参与群聊 | write | implemented | unverified | deny（群模式控制） | 是 | 是 | policy | 仅 natural（需 allowNaturalContinuation）/active；受主体判断、频率、冷却、每日 Token 预算约束，无强制发言指标 |

### QQ 逐好友默认与覆盖规则
- 主人（`channel_identity_bindings` 绑定到 `users.role='owner'`）：无逐好友记录时默认允许 `qq.private.receive`/`qq.private.reply`；其余（含 `initiate`、qzone）默认拒绝。
- 第三方：无逐好友记录时全部拒绝。
- 逐好友三态：`NULL` 继承；`true` 局部允许（可覆盖系统默认拒绝，但**不能突破全局 `deny`、拉黑、平台不支持**）；`false` 局部拒绝（可覆盖 global allow/confirm）。
- 全局 `plugin_social_policies`：`global + deny` 永久最高优先；`global + allow/confirm` 作为显式默认，仍可被逐好友 `false` 覆盖；对象级策略（`contact/group/object/account`）不能绕过结构化配置的拒绝（返回 `OBJECT_POLICY_CANNOT_BYPASS`）。

### QQ 逐群五模式
| 模式 | 入站落库/上下文 | 模型/发言人 | 对外发言 |
|---|---|---|---|
| `close` | 拒绝，无任何落库 | 否 | 否 |
| `listen` | 可观察入站（受媒体开关过滤） | 不发言；发送预检/权限门拒绝 | 否（`GROUP_LISTEN_ONLY`） |
| `mention` | 可入站；仅真实 @/回复入队 | 主体仅处理点名 | 禁止自主插话（`GROUP_MENTION_ONLY`） |
| `natural` | 入站按主体判断/批量窗口 | 允许自然接续（`allowNaturalContinuation`）与主体判断 | 受频率/冷却/预算/权限门 |
| `active` | 入站按主体判断/批量窗口 | 允许主动参与 | 受频率/冷却/预算/权限门 |

## 2. B站插件（`bilibili`）

| 能力 Key | 中文说明 | 类型 | 实现状态 | 验证状态 | 默认权限/开关 | 对象权限 | 可自主 | 审批要求 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| `bilibili.video.browse` | 浏览视频详情 | read | implemented | unverified | 默认开（`allowBrowse`，旧实例缺省按开） | 否 | 是 | policy | 真实平台未验收 |
| `bilibili.video.search` | 搜索视频 | read | implemented | unverified | 默认开（`allowSearch`） | 否 | 是 | policy | |
| `bilibili.video.recommend` | 推荐视频流 | read | implemented | unverified | 默认开（`allowRecommend`） | 否 | 是 | policy | |
| `bilibili.video.popular` | 热门视频 | read | implemented | unverified | 默认开（`allowPopular`） | 否 | 是 | policy | |
| `bilibili.video.following` | 关注动态视频 | read | implemented | unverified | 默认开（`allowFollowing`，需登录） | 否 | 是 | policy | 未登录返回 `LOGIN_REQUIRED` |
| `bilibili.dynamic.read` | 阅读 B站动态 | read | implemented | unverified | 默认开（`allowFeedRead`） | 否 | 是 | policy | 第三方内容不默认注入主人私域记忆 |
| `bilibili.comment.read` | 阅读评论区 | read | implemented | unverified | 默认开（`allowCommentRead`） | 否 | 是 | policy | |
| `bilibili.perceive.subtitle` | 字幕感知 | read | implemented | unverified | 默认开（`allowSubtitles`） | 否 | 是 | policy | 保留原有 `SUBTITLES_DISABLED` 优先 |
| `bilibili.perceive.image` | 图片/关键帧视觉感知 | read | implemented | unverified | 默认关（`allowVision=false`） | 否 | 是 | policy | 下载/抽帧前 gate；拒绝时降级并记录真实原因 |
| `bilibili.perceive.video_frames` | 视频关键帧采样 | read | implemented | unverified | 默认关（`allowVision=false`） | 否 | 是 | policy | 同上 |
| `bilibili.perceive.audio` | 视频音频感知 | read | unsupported | unsupported | 默认关（`allowAudio=false`） | 否 | 否 | policy | ASR 未接入 |
| `bilibili.comment.create` | 评论视频 | write | implemented | unverified | 默认关（`allowComment=false`） | 是 | 否 | confirm_each_time | 需有效登录+开关+草稿审批确认；真实平台未验收 |
| `bilibili.comment.reply` | 回复评论 | write | implemented | unverified | 默认关（`allowComment=false`） | 是 | 否 | confirm_each_time | 同上 |
| `bilibili.like` | 点赞视频 | write | implemented | unverified | 默认关（`allowLike=false`） | 是 | 是 | policy | 需有效登录+开关；低风险清单可含 |
| `bilibili.favorite` | 收藏视频 | write | implemented | unverified | 默认关（`allowFavorite=false`） | 是 | 是 | policy | 需有效登录+开关 |
| `bilibili.follow` | 关注创作者 | write | implemented | unverified | 默认关（`allowFollow=false`） | 是 | 是 | policy | 需有效登录+开关 |
| `bilibili.dynamic.publish` | 发布 B站动态 | write | unsupported | unsupported | 默认关（`allowDynamic=false`） | 否 | 是 | confirm_each_time | 平台接口未实现，显式拒绝 |
| `bilibili.coin` | 投币（资源消耗） | resource | unsupported | unsupported | 默认关（`allowCoin=false`） | 是 | 否 | confirm_each_time | 资源消耗永不自动；返回 `UNSUPPORTED_BILIBILI_COIN`，即使打开开关也不可用 |
| `bilibili.dm.receive` | 阅读 B站私信 | read | unsupported | unsupported | 默认关（`allowDmReceive=false`） | 是 | 否 | policy | 接口未实现，返回 `unsupported`/`items:[]` |
| `bilibili.dm.reply` | 回复 B站私信 | write | unsupported | unsupported | 默认关（`allowDmReply=false`） | 是 | 否 | confirm_each_time | 返回 `UNSUPPORTED_BILIBILI_DM_REPLY`，`delivered:false` |
| `bilibili.dm.initiate` | 主动发起 B站私信 | write | unsupported | unsupported | 默认关（`allowDmInitiate=false`） | 是 | 是 | confirm_each_time | 陌生人/未验证对象先拒绝 `STRANGER_INITIATE_BLOCKED`；已知对象仍 `unsupported` |

### B站补充规则
- 旧设置字段 `allowDm` 保留兼容；写类设置默认值不变：`allowComment=false`、`allowDm=false`、`allowHistorySync=false`、`allowQqShare=false`。
- 资源消耗（`bilibili.coin`）即使配置 `allowCoin=true` 也先命中实现状态 `unsupported`；任何非 deny 配置接口也会拒绝开启。
- 登录状态、开关与能力实现状态分别独立呈现于 `getBilibiliAccountStatus.capabilityStatus` 与权限接口 `capabilities/effectivePermissions`，前端不得将“开关为 true”直接视作“真实可用”。

## 3. 通用第三方插件能力声明

- Manifest `capabilityDeclarations` 每项字段见 `02-api-contract-delta.md` 第 5 节。
- 访问类型：`read` / `write` / `resource`；实现状态：`implemented/partial/draft_only/unsupported`；验证状态：`verified_real/verified_controlled/unverified/blocked/unsupported`。
- 默认策略：第三方未显式授权一律 `THIRD_PARTY_NOT_GRANTED`（即使声明 `defaultPermission='allow'`）；可声明对象级/自主/审批/配置字段/UI 模板/组件元数据。
- 禁止：第三方声明 `approvalRequirement='none'` 绕过写/资源审批；资源能力默认 `allow`；第三方覆盖内置第一方能力目录；第三方通过 `defaultPermission` 自我授权。

## 4. 统一权限检查入口与范围
- 主对话/主体工具：`executeSubjectPluginAction` 在配额预留与执行前过门，拒绝写 `plugin_call_logs`（status=`denied`）与审计。
- 语音输出：`voice-service.ts` 的 `communication.voice` 前过门。
- QQ 私聊：入站 `qq.private.receive`、回复任务 `qq.private.reply`、主动草稿 `qq.private.initiate`；重试/事件模式、静默时段、全局禁止在每次执行前重查。
- QQ 群：入站 `qq.group.receive` + 媒体感知段能力；`social.batch` 走 `qq.group.proactive`；`social.reply` 对 direct 走 `qq.group.reply`、非 direct 走 `qq.group.proactive`，在预检后和最终发送前各 gate 一次；重试带入 `attempts`。
- B站：发现/详情/字幕/评论/通知/评论写入/互动/自主活动/视觉 pipeline 统一过 `biliGate`（底层调用 `evaluatePluginPermission`）。
- 社交草稿：提交审批快照绑定 pluginInstanceId/版本/摘要/对象；`verifyDraftForDispatch` 执行前重新过门并校验快照。
- 自主策略：`read_only` 禁非交互写入/资源；`confirm_each_write` 需 `approvalConfirmed`；`low_risk_auto` 仅清单内非敏感允许；`sensitive`/resource 强制审批；安静时段/休眠阻断非交互；主人实时交互优先；行动频率由策略 `config.maxPerHour/maxPerDay/cooldownSeconds` 生效。

## 5. 默认拒绝矩阵摘要

| 场景 | 结果 |
|---|---|
| 未声明/不存在的第三方能力 | `CAPABILITY_NOT_DECLARED` / `PERMISSION_DENIED` |
| 第三方声明 default allow 但无策略授权 | `THIRD_PARTY_NOT_GRANTED` |
| 全局 `deny` 与局部 `true` 并存 | `GLOBAL_POLICY_DENIED` |
| 第三方 QQ 好友默认私聊 | `FRIEND_NOT_AUTHORIZED`（入站无绑定时渠道层仍抛既有 `CHANNEL_USER_UNBOUND`，details 带真实原因码） |
| 群 close/listen/mention 越权发言 | `GROUP_CLOSED` / `GROUP_LISTEN_ONLY` / `GROUP_MENTION_ONLY` |
| 未开启 B站写开关 | `CAPABILITY_DISABLED`（已登录场景）或 `LOGIN_REQUIRED`（未登录且该能力需登录） |
| 投币/动态发布/B站私信/QZone | `CAPABILITY_UNSUPPORTED` 或服务返回 `unsupported`，不伪造成功 |
| 非交互只读模式写操作 | `ACTION_POLICY_READ_ONLY` |
| 安静时段/休眠非交互动作 | `QUIET_HOURS_ACTIVE` / `SLEEP_MODE` |
| 频率/冷却超限 | `ACTION_RATE_LIMITED` / `ACTION_COOLDOWN_ACTIVE` |
| 资源消耗未确认 | `APPROVAL_REQUIRED`（且实现 unsupported 先拒绝） |