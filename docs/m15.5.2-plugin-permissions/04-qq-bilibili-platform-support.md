# QQ、B站实际支持能力清单（真实平台状态与验证边界）

- 基线：`afe8a19`；实现提交：`01a1e55`
- 本清单依据当前仓库实际代码与本地受控验证整理；**真实 QQ OneBot、真实 B站账号与真实网络未授权/不可用，相关项均标 BLOCKED，不将本地夹具结果写成真实平台验收通过。**

## 1. QQ OneBot 插件（`plugins/first-party/qq-onebot`）

| 能力 | 当前仓库实现 | 实现状态 | 真实平台验证 | 权限门/约束 |
|---|---|---|---|---|
| 接收好友私聊 | 宿主 `ingestChannelEnvelope` 私聊分支；第三方走隔离事件，主人走 canonical；调用 OneBot 入站事件由插件转发 | implemented（本地受控测试） | BLOCKED（无真实 OneBot 账号/网关） | `qq.private.receive`；逐好友/全局/安静时段/只读/频率；内容下载/模型/记忆前生效 |
| 回复好友私聊 | `social.private.reply`（第三方隔离）与 `channel.reply`（主人）经 OneBot 私有发送；有回执/幂等 | implemented（本地受控测试） | BLOCKED | `qq.private.reply`；执行/重试前重新校验；拒绝静默不伪造回执 |
| 主动发起好友私聊 | 仅创建 `social_drafts` 待审批草稿（`createQqPrivateInitiateDraft`），不自动外发 | partial | BLOCKED | `qq.private.initiate` + `confirm_each_time`；`delivered:false`；审批后派发仍需通过统一门，真实自动发送未接入 |
| 同步好友列表 | `syncQqFriends` 调用 `listQqOneBotFriends` 只读 `get_friend_list`（经已保存 OneBot 连接）；保留已有逐好友配置，识别 owner，失败写审计 | implemented（无连接/错误路径本地验证；成功路径受控单测由既有 m15.4.1 覆盖） | BLOCKED（无真实 OneBot 授权；本阶段测试仅验证未配置返回 `ONEBOT_CONNECTION_NOT_CONFIGURED`） | 只读目录；不保存凭据到权限表 |
| 逐好友权限 | `qq_friend_permissions` + API `GET/PUT /qq/friends` | implemented（本地真实 PG + HTTP 验证） | BLOCKED（真实好友同步） | 三态权限；主人/第三方区分；版本冲突；qzone 不可开启 |
| 接收/理解群消息 | `ingestQqGroupEnvelope`：授权/拉黑/回声/去重/指向分类/媒体过滤/频率预算；仅隔离事件与群上下文 | implemented（本地测试） | BLOCKED | `qq.group.receive` + `qq.group.perceive.text/image/audio`；关闭群不落库不进模型 |
| 群回复/主动参与 | `social.batch` 主体判断 + `social.reply` 发送；批量窗口；只观察/仅提及/自然/主动五模式 | implemented（本地测试） | BLOCKED | `qq.group.reply` / `qq.group.proactive`；发送前/重试/权限撤销重校验；不设强制发言指标 |
| 逐群媒体感知 | 文字段可进上下文；图片/语音仅保留受限句柄（`partial`，未下载/未视觉理解/未 ASR）；文件段丢弃 | 文字 implemented；图片/语音 partial | BLOCKED | 逐群 `allow_text/image/audio` + 能力门；未授权段在落库/模型前剥离 |
| 群/好友主动频率与预算 | 回执计数：逐群每小时/每日上限、冷却、每日 Token 预算（`usage_records` 按实例汇总）；通用对象/能力策略频率 | implemented（本地测试） | BLOCKED | 入队前/模型前/发送前生效；预算耗尽 `GROUP_TOKEN_BUDGET_EXCEEDED` |
| QQ 空间（读取动态/读评论/发布/评论/回复） | 未实现；OneBot v11 标准未定义空间接口；`plugins/first-party/qq-onebot/qzone.js` 为既有占位/不支持实现 | unsupported | UNSUPPORTED/BLOCKED | 内置目录 5 项全部 unsupported；API 禁止开启；不会伪造成功 |
| 真实消息发送回执 | 仅在实际 OneBot 调用返回成功后写回执；本地测试不伪造外部发送 | implemented（本地） | BLOCKED | 无连接/失败不写成功回执 |

### QQ 真实平台阻塞项
1. 无真实 QQ 账号、OneBot 网关地址与访问令牌，无法完成真实好友目录同步与真实 `send_private_msg` / 群消息收发验证。
2. QQ 空间无标准 OneBot 接口：即使有通用扩展网关，也属于平台/扩展未验证能力，本阶段明确 `unsupported`，不得通过前端开关伪装可用。
3. QQ 图片下载/语音 ASR 未在本阶段接入：群图片/语音只保留句柄段并受权限过滤，不宣称已理解内容。

## 2. B站插件（`plugins/first-party/bilibili`）

| 能力 | 当前仓库实现 | 实现状态 | 真实平台验证 | 权限门/约束 |
|---|---|---|---|---|
| 视频浏览/详情 | `getBilibiliVideoDetail` / 发现流水线；`biliGate('bilibili.video.browse')` | implemented | BLOCKED（无真实账号/网络验收） | `allowBrowse` 默认开；受全局/对象策略/安静/只读约束 |
| 搜索/推荐/热门 | `discoverBilibiliVideos` 按 mode 映射 `bilibili.video.search/recommend/popular`，无登录/降级保留既有行为 | implemented | BLOCKED | 各开关默认开；统一门在请求前生效 |
| 关注动态视频 | following 分支要求登录；`biliGate('bilibili.video.following')` | implemented | BLOCKED | 无有效登录返回 `LOGIN_REQUIRED` |
| 动态阅读 | `pollBilibiliNotifications`（`bilibili.dynamic.read`） | implemented | BLOCKED | `allowFeedRead` 默认开；第三方内容不默认写入主人私域记忆 |
| 评论区阅读 | `listBilibiliComments`（`bilibili.comment.read`） | implemented | BLOCKED | `allowCommentRead` 默认开 |
| 字幕感知 | `getBilibiliSubtitles` / `verifyAndStoreBilibiliSubtitleTrack`（`bilibili.perceive.subtitle`）；保留既有 `SUBTITLES_DISABLED` 优先 | implemented | BLOCKED | `allowSubtitles` 默认开；先原有检查再权限门 |
| 图片/视频关键帧视觉感知 | `bilibili-activity-pipeline.ts` 在媒体下载/抽帧/视觉调用前 `biliGate('bilibili.perceive.image')`；拒绝时降级并带真实 reasonCode | implemented | BLOCKED（视觉模型/真实平台未验收） | `allowVision` 默认 false；受预算/路由/权限门 |
| 视频音频感知 | 未接入 ASR | unsupported | UNSUPPORTED/BLOCKED | `bilibili.perceive.audio` 标记 unsupported，`allowAudio` 默认 false |
| 评论视频 / 回复评论 | `writeBilibiliComment`：原有开关→登录→暂停→草稿校验顺序保留；读取详情前与 POST 前各 gate 一次；要求 `approvalConfirmed` | implemented（本地受控测试未覆盖真实 POST） | BLOCKED | `allowComment` 默认 false；`confirm_each_time`；无真实登录/POST 不执行 |
| 点赞/收藏/关注 | `executeBilibiliSocialAction`：实际写前与写后各 gate 一次；B站写操作表记录 | implemented | BLOCKED | `allowLike/allowFavorite/allowFollow` 默认 false；需登录/开关/权限；真实平台调用未验收 |
| 发布 B站动态 | 未实现真实接口 | unsupported | UNSUPPORTED/BLOCKED | `bilibili.dynamic.publish` 显式 unsupported，`allowDynamic` 默认 false；不伪造成功 |
| 投币（资源消耗） | 未实现/未验收；`executeBilibiliSocialAction('bilibili.coin')` 始终返回 `status:'unsupported', errorCode:'UNSUPPORTED_BILIBILI_COIN'` | resource + unsupported | UNSUPPORTED/BLOCKED | `allowCoin` 默认 false；资源能力永不通过低风险自动授权；API 禁止开启；即使手工打开 config 仍 unsupported |
| 阅读 B站私信 | `readBilibiliDirectMessages` 返回 `status:'unsupported'`, `items:[]`, `realPlatformVerified:false` | read + unsupported | UNSUPPORTED/BLOCKED | `bilibili.dm.receive` 默认 deny；API 禁止开启 |
| 回复 B站私信 | `sendBilibiliDirectMessage(mode='reply')` 返回 unsupported，`delivered:false` | write + unsupported | UNSUPPORTED/BLOCKED | `bilibili.dm.reply` 默认 deny；`confirm_each_time` |
| 主动 B站私信 | `sendBilibiliDirectMessage(mode='initiate')`：陌生人/未验证对象先返回 `status:'blocked', errorCode:'STRANGER_INITIATE_BLOCKED', delivered:false`；已知对象仍 unsupported | write + unsupported | UNSUPPORTED/BLOCKED | `bilibili.dm.initiate` 默认 deny；陌生人默认禁联；即使授权也不伪造发送 |
| 能力状态自描述 | `getBilibiliAccountStatus.capabilityStatus` 增加 dmRead/dmReply/dmInitiate/coin/dynamicRead/commentRead/likeFavoriteFollow/browseSearchRecommendPopular/followingRead/realPlatformVerified 等 | implemented | 本地服务验证 | 明确区分 `unsupported`/`blocked_login_required`/`credential_present_not_verified` 等真实状态 |

### B站真实平台阻塞项
1. 无真实 B站账号 Cookie/扫码授权与真实网络，评论/点赞/收藏/关注/字幕/视频详情的真实接口回读与写入均未验收（BLOCKED）。
2. 私信读取/回复/主动发起、投币、动态发布未实现真实平台接口：本阶段保持 `unsupported`，不得以本地测试/mock 结果写成真实可用。
3. 真实视觉模型路由与真实 B站媒体下载未在本阶段验收；仅完成权限门与预算路径验证。

## 3. 前端必须展示的真实状态维度

权限接口与能力目录返回四类独立维度，不得合并成单一开关：
1. **用户配置权限**（是否显式配置/配置来源）：`effectiveSource`、`userConfigured`、配置开关值。
2. **实际有效权限**：`effectiveAllowed`、`requiresApproval`、`reasonCode`、`denialReasons`。
3. **平台/实现能力**：`implementationStatus`、`platformSupported`、`verificationNote`。
4. **真实环境验证状态**：`verificationStatus`（`unverified/blocked/unsupported/verified_controlled/verified_real`）与 B站 `capabilityStatus.realPlatformVerified=false`。

前端不得允许把 `implementationStatus='unsupported'` 的项配置为开启；服务端也会以 `CAPABILITY_UNSUPPORTED` 拒绝，双保险防止“开关伪装可用”。