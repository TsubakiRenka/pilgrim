# Q 分支接口调研与映射记录（onebot-qzone）

- 调研日期：2026-12-26
- 上游参照：[`Gu-Heping/onebot-qzone`](https://github.com/Gu-Heping/onebot-qzone)
- 参照版本：默认分支 HEAD `e2c6da0ffea8937adac690352647bb023c312759`（仓库最近推送 2026-10-19）
- 调研方式：GitHub API + 只读拉取 `src/bridge/server.ts`、`src/bridge/actions.ts`、`src/qzone/infra/errors.ts`、`doc/*.md`、`.env.example` 到临时目录核对；未复制上游代码进交付包。
- 部署边界：onebot-qzone 是**独立服务**（持有 QQ 登录态/Cookie、轮询与本地缓存）。pilgrim-qzone ZIP 内**不含**该服务、账号、Cookie、数据库或进程编排；由 H 分支实现宿主受控桥接并由管理员绑定固定路由。

## 1. 上游 HTTP 服务事实

| 项 | 实际行为（e2c6da0） |
|---|---|
| 入口 | `src/bridge/server.ts`：`POST /:action`（OneBot v11 风格 JSON-RPC-over-HTTP），`GET /health`、`GET /status` |
| 鉴权 | `Authorization: Bearer <ONEBOT_ACCESS_TOKEN>` 或 `?access_token=`；未配置 token 时不鉴权（部署必须配置，由 H/管理员在服务侧保证） |
| 请求体上限 | 默认 64 MiB（`ONEBOT_MAX_REQUEST_BODY_BYTES`），超限 retcode `1400` |
| 统一响应 | `{ status, retcode, data, message, echo }`；成功 `retcode=0` |
| 登录态 | Cookie 字符串（`QZONE_COOKIE_STRING`，需含 `uin/p_uin/skey/p_skey`）或扫码（`QZONE_ENABLE_QR=1`）；失效抛 `AuthError/SessionExpired` |
| 监听 | `ONEBOT_HOST`（默认 `0.0.0.0`）、`ONEBOT_PORT`（代码默认 8080，`.env.example` 为 5700） |
| 错误分类 | `src/qzone/infra/errors.ts`：`AuthError`、`SessionExpiredError`、`RateLimitError`、`AntiCrawlError`、`ApiBusinessError`、`ParseError`、`NetworkError` |
| 桥接 retcode | 认证 `1401`；参数 `1400`；URL 白名单/禁止 `1403`；不支持 `1404`；限流 `1429`；处理异常 `1500`；解析缺失 `1502`；上游结构变更 `1503`（见 `actions.ts:164-168` 与各 action） |

> 插件不保存、不接收、不转发 Cookie。鉴权令牌属于 H 宿主路由/连接配置，不进入插件 `configSchema`。

## 2. Q 动作 → 上游 action 映射

| pilgrim 动作 | 上游 action（POST 路径） | 关键入参 | 上游 data | 分页/语义 | 缺口与 Q 侧保护 |
|---|---|---|---|---|---|
| `qzone.feed.list` | `get_friend_feeds`（`actions.ts:887`）；本人/指定 host 动态可用 `get_emotion_list`（`:475`） | `cursor`（不透明字符串）、`num`（1–200，默认 50）、`fast_mode`、`include_image_data` | `msglist[]`、`has_more`、`next_cursor` | 游标分页；好友流由 feeds3/ic2 多源降级，上游已做一轮去重 | Q 默认 5、上限 20；Q 游标为 v2 不透明 token（2048 字符硬上限），优先保留上游分页位置并携带最近至多 200 个 ID（受 token 容量约束，超出窗口的旧 ID 可能重现）；上游 `hasMore=true` 但位置缺失/非法/不可编码时返回 `PAGINATION_INCOMPLETE`；只输出摘要，不回传图片二进制 |
| `qzone.comments.list` | `get_comment_list`（`:623`） | `tid`、`user_id`（动态作者 uin，可由服务端帖子元数据缓存补全，兜底当前登录号）、`num=20`、`pos=0`、`fast_mode` | `commentlist`/`comments`/`data`、`availability`、`identity` | **offset 分页**（`pos/num`），非游标；Q 用不透明游标包装 `pos` | 老帖可能 `not_embedded`（有计数但 HTML 无评论区）。Q 明确返回 `availability`，不伪造空列表；Q 游标绑定 `qzone.comments.list:<postId>`，采用 2048 token 上限 + 最近至多 200 个 ID 的有限去重窗口，上游声明还有下一页但无有效位置时返回 `PAGINATION_INCOMPLETE`；对象级授权由 H 宿主策略负责 |
| `qzone.post.like`（状态） | `get_like_list`（`:654`） | `tid`、`user_id?` | `list`/`likes[]`、`availability`、`identity` | 点赞明细可能 `not_embedded` 或 `available_partial`（明细少于计数） | **上游无直接“我是否已赞”布尔字段**。Q 用自身 uin 在点赞列表中判定；`partial/not_embedded/缺自身 uin` 一律视为状态未知 |
| `qzone.post.like`（写入） | `send_like`（`:356`）；另有 `unlike`（`:373`）但 Q v1 不提供取消赞 | `tid`、`user_id?`（作者 uin）、`abstime/appid/typeid/unikey/curkey`（可由服务端缓存/默认值补全） | 成功 `data=null`，`retcode=0` | 点赞接口在 QZone 语义上可能是切换；**重复调用存在反向取消风险** | Q 先查状态：已赞→不写；未知→`LIKE_STATE_UNKNOWN` 停止；未赞且显式确认才写；按 `operationId` 幂等 |
| `qzone.comment.create` | `send_comment`（`:389`） | `target_tid`/`tid`、`content`、`target_uin`/`user_id?`、`reply_comment_id?`、`reply_uin?`、`appid?`、`abstime?` | `{ comment_id }` 或 `null`（从返回 HTML 正则提取，可能提取失败） | 回复需要父评论 ID 与被回复人 uin | Q 入参仅 `postId/parentId/text`；**`reply_uin` 需 H/服务端按 parentId 查评论补全**，补全失败按确定失败处理，不猜 uin。`comment_id=null` 时返回 `idExtracted=false`，不编造 ID |
| `qzone.post.create` | `send_private_msg`（等价 `send_msg`，`:311-338`） | `message`（字符串或 OneBot 消息段；图片段 `{type:'image',data:{url|file}}`）、`who_can_see` | `{ message_id, tid, pic_ids }` | `who_can_see`：`0` 所有人 / `1` 仅好友 / `2` 仅自己（同时 `secret=1`），见 `doc/emotion-api.md:187-193` | **必须显式 audience**；Q-R1/Q-R1.1 对 `public→0`、`friends_only→1`、`private→2(+secret=1)` 三类映射逐项要求 H 能力探测显式返回 `audienceGuarantees.<audience>=true`；探测超时/非法响应/字段缺失/false 统一 `AUDIENCE_NOT_GUARANTEED`（`causeCode` 保留原始原因），整次预算耗尽优先 `DEADLINE_EXCEEDED`，均阻止发布且不得静默降级；图片只接受宿主一次性 `mediaIds`，由 H 换链/上传，不接受模型 URL |
| 连接/登录态自检 | `GET /health`、`get_status`（`:261`）、`check_cookie`（`:271`）、`probe_capabilities`（`:880`） | — | 登录状态/能力探测报告 | — | Q `health` 经桥接 `qzone.health` 输出 未配置/离线/登录失效/正常；不要求插件处理扫码 |

## 3. 上游可用性枚举（原值 → Q 桥接契约归一值）

`doc/social-api.md` 记录的原值：

- 评论：`available_full` / `available_partial` / `not_embedded`
- 点赞：明细缺失但计数 >0 为 `not_embedded`；明细少于计数为 `available_partial`

H 桥接层必须转换为 Q 输出 schema 的 `embedded | partial | not_embedded | unknown`。Q 的状态保护逻辑只依赖归一值：`partial/not_embedded` 下“列表中没有自己”**不能**证明未赞，点赞写入一律停止。

## 4. 明确缺失/受限能力（不得伪造成功）

1. **无直接点赞状态查询**：只能由点赞列表推断，且老帖/风控页可能不可得；不可得时不执行点赞切换。
2. **评论/点赞明细不保证完整**：`not_embedded`、`available_partial` 是正常返回，不是异常；Q 以 `availability` 显式呈现。
3. **回复所需 `reply_uin`**：Q 契约不向模型索取 uin；依赖 H/独立服务的帖子元数据与评论缓存补全，补全链路未验证前，回复能力标记为联调风险。
4. **图片发布链路**：上游接受 URL/base64 并自行拉取（且有 QZone CDN 白名单 `fetch_image`）。Q 不接受模型给 URL；H 需用宿主 `media.get` 单次授权换取字节并以服务端凭据上传（可参考上游 `upload_image` action `:804`），媒体不跨调用缓存。
5. **可见范围保证**：`who_can_see=1` 的“仅好友”语义来自接口文档，未在真实账号做可见性核验；Q-R1.1 对 `public/friends_only/private` 三类范围分别校验 `audienceGuarantees` 对应项严格为 `true`，探测超时/非法响应/字段缺失/明确不支持统一 `AUDIENCE_NOT_GUARANTEED` 并用 `causeCode` 保留原因（预算耗尽优先 `DEADLINE_EXCEEDED`），零写入且禁止静默降级为其他范围。
6. **写后 ID 提取不保证**：评论 ID 依赖返回 HTML 正则，可能为 `null`；此时写操作本身可能已成功，Q 返回 `idExtracted=false`，不得用本地假 ID 冒充。
7. **通知/轮询/自主行为**：上游具备事件轮询与上报，但 Q 插件不提供 ingest、不开启通知、不做自主发说说/自主评论；`supportsAutonomous=false`。
8. **删除/转发/相册/访客等**：上游虽有 `delete_comment`、`delete_msg`、相册等 action，但不在 Q 分支本期 5 个动作内，清单不声明、execute 拒绝。

## 5. 错误码建议映射（H 桥接 → Q `errorCode`）

| 上游/宿主情形 | H 桥接 errorCode | Q 行为 |
|---|---|---|
| `1401`、`AuthError`、`SessionExpired` | `UPSTREAM_AUTH_EXPIRED` | 确定失败；提示管理员在独立服务侧重登，插件不收 Cookie |
| `1429`、`RateLimitError`、`AntiCrawlError` | `UPSTREAM_RATE_LIMITED` | 确定失败、可重试；由宿主调度退避 |
| `1404`/`not_supported`、对象不存在或无权 | `UPSTREAM_NOT_SUPPORTED` | 确定失败 |
| `1502`/`1503`、`ParseError`、异常 HTML | `UPSTREAM_BAD_RESPONSE` | 读：确定失败（结构变更/风控页）；写请求发出后收到此结果：按 Q-R1 归入 `unknown_external_outcome`（不得假设未生效而盲目重试） |
| 写后空响应/非法 status/未知失败码/连接异常 | `UPSTREAM_BAD_RESPONSE` / 原始错误码（`outcomeUnknown:true`） | Q-R1 写操作统一 `unknown_external_outcome`，按 `operationId + operationDigest` 由宿主对账 |
| 网络/超时/5xx | 读：`UPSTREAM_UNAVAILABLE`/`UPSTREAM_TIMEOUT`；**写：`unknown_external_outcome`** | 写不自动盲重试，凭同一 `operationId` 查远端或由 H 幂等存储重放 |
| 宿主能力未绑定/未审批/撤权 | `BRIDGE_NOT_CONFIGURED` / `BRIDGE_DENIED` | 确定失败，提示安装审批与连接绑定 |
| 媒体换取失败/过期/非本次授权 | `MEDIA_NOT_AUTHORIZED` | 确定失败，零发布 |
| 分页：上游 `hasMore=true` 但下一页位置缺失/非法/超出游标容量 | `PAGINATION_INCOMPLETE`（outputSummary.reason = `UPSTREAM_NEXT_CURSOR_MISSING`/`UPSTREAM_NEXT_CURSOR_INVALID`/`CURSOR_TOKEN_CAPACITY_EXCEEDED`） | 读动作结构化失败诊断；不伪造末页、不静默返回 `hasMore=true + nextCursor=null` |
| 分页：100+ 长 ID / 超过 200 个 ID | 正常续页；去重窗口为最近至多 200 个 ID 且 token≤2048 | 优先保留上游位置；容量不足从最旧 ID 丢弃；超窗旧 ID 允许重现（与文档一致） |
| 发布前能力探测异常（超时/坏响应/字段缺失/false） | 原始 `causeCode`（如 `UPSTREAM_TIMEOUT` / `BRIDGE_BAD_RESPONSE` / `AUDIENCE_GUARANTEE_MISSING` / `AUDIENCE_UNSUPPORTED`） | 统一 `AUDIENCE_NOT_GUARANTEED` + `causeCode`，零写入；整次预算耗尽优先 `DEADLINE_EXCEEDED`；不静默降级 |
| 写动作预览/确认/冲突/重放/unknown | 插件固定输出元数据 | 统一 `requiresHostApproval:true`、固定 `confirmationNotice`、准确 `readCalls`/`writeCalls`、可获得时 `operationId`/`operationDigest`；桥接同名字段不得覆盖；首次有效预览原子绑定编号与摘要（`reserved` 非成功/非授权） |
