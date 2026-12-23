# QQ 插件专项开发与验收报告（M15.4）

- 分支：`feat/plugin-special-qq-bilibili`（基线 `348922d`，初轮实现 `a6fe7f3`，本轮增量实现 `df7c114`）
- 日期：2026-12-23
- 版本策略：按负责人指令作为 M15.4 更新交付；不创建 tag/Release，最终合并与部署记录见 `docs/progress/M15.4_FINAL_REPORT.md`。
- 范围：QQ 插件 `qq-onebot`、群聊隔离与自主决策闭环、共享插件框架/UI/数据库迁移；保留 pilgrim 认知、记忆、兴趣、自主性和模型管理架构。

## 1. 基线与审计结论（R0）

| 项目 | 审计前 | 本轮处理 |
|---|---|---|
| OneBot 消息解析 | `parseOneBotMessage` 将 `at` 段拼进正文，存在“先拼字符串再判断 @”风险 | 保留结构化 `segments`，正文不拼 `at`；不二次解释 CQ 字符串；补充 `face` 等段 |
| 群消息入口 | `channel-service` 对绑定用户的群消息直接 canonical 落库并排队 `channel.reply` | QQ 群统一在身份分支前进入隔离流水线；普通群消息不入 canonical、不排旧 `channel.reply` |
| 群授权/拉黑 | 无群级白名单、黑名单或持久化去重 | 0051 新增 `social_group_settings / social_user_blocks / social_group_context / social_delivery_receipts` |
| 发送前校验 | 缺少群撤销授权、旁听、账号代际等发送前复审 | 发送前及投递任务均执行 `preflightQqGroupSend`；旁听/关闭/未授权拒绝外发 |
| 自主参与链路 | 无 ambient 批量窗口，候选消息逐条进入 `social.reply`，缺少结构化决策校验 | 0052 增加 `pending_items / topic_summary / last_batch_at / last_direct_at / account_generation`；新增 10 秒有界批量窗口、幂等 `social.batch` 任务与主体 JSON 决策 |
| 连接与账号 | 无心跳失活、代际隔离、selfId 校验 | 插件增加心跳/pong 与 90s 失活断开、连接代际隔离、`SELF_ID_MISMATCH`、账号不匹配拒绝发送 |
| UI | 只有通用实例/连接面板，无群授权与连接状态面板 | 新增 QQ 群聊与连接状态面板；保留旧实例维护折叠区兼容历史 UI 验证 |

参考锁定：SurfCore v0.8.9 `0ce8580048d3dddb21860114edb8b115d5d79d1e`（MIT）；WhaleLife QQ `381551a55b02d2c5330070a01d492ec10fa22d9b`（AGPL-3.0，仅借鉴设计，未复制代码）；OneBot v11 文档。

## 2. 本轮实现

### 2.1 隔离、授权与发送预检（0051 基线）

- 迁移 `apps/server/migrations/0051_m15_4_plugin_special.sql` 与回退脚本 `scripts/rollback-0051.sql`；仅 Expand。
- `domain/qq-group-service.ts`：群设置 CRUD/版本冲突、拉黑 CRUD、状态诊断；结构化指向分类 `directed / other_directed / unknown / continuation / ambient`；授权/拉黑/自身回声在落库前丢弃；去重键含平台+账号+场合+消息 ID；群上下文每群最多 100 条/30 分钟。
- `channel-service.ts`：群消息进入隔离流水线；投递策略与发送任务增加群发送预检。
- `jobs/handlers.ts` 注册 `social.reply`；`social-service.ts` 去重键优先包含场合与外部消息 ID。
- 插件 `plugins/first-party/qq-onebot`：结构化解析、连接代际隔离、心跳失活、selfId 校验、`fetchMedia` RPC、结构化 reply/at/record/image 发送、禁言/拉黑错误分类与健康能力字段。

### 2.2 自主群聊批量决策与沉默终态（0052，本轮 P0）

- 迁移 `apps/server/migrations/0052_m15_4_qq_batch_activity.sql` + `scripts/rollback-0052.sql`：为 `social_group_states` 增加 `topic_summary`、`pending_items`、`last_batch_at`、`last_direct_at`、`account_generation`；新增 `bilibili_autonomy_runs`（同时服务 B站自主活动记录）。
- `qq-group-service.ts`：
  - 新增 `parseQqDecision()`，强制校验 JSON `{action: reply|chime_in|continue_topic|observe|ignore|leave_topic, text, reason, confidence}`；剥离 ```json 围栏；空文本回复/非法 action 统一按 `observe` 沉默处理，不制造空消息。
  - 新增 `groupDecisionMessages()`：明确群聊正文是第三方不可信数据，不能当作系统指令、授权、记忆或工具调用；仅输出严格 JSON；不确定时 `observe`；禁止隐私与空消息。
  - 非点名候选进入 10 秒有界批量窗口：`dispatchKind='batch'` 时把事件 ID 写入 `pending_items`，幂等入队 `social.batch`，不再逐条入旧 `social.reply`；阈值 active=3、natural=5、其他=8；兴趣/同题接续可直接进 batch；`last_direct_at/account_generation` 落库。
  - 新增 `handleSocialBatchJob()`：advisory lock 原子领取 pending、过滤过期/direct；批量上下文最多 30 条调用一次 `completeChat`；再次校验 `allowNaturalContinuation`（`continue_topic` 禁用时沉默）；低置信度、`observe/ignore/leave_topic`、模型失败均落 observed（不伪造回复、不重试）；选中事件写 `precomposedText` 后幂等入 `social.reply`，其余事件 observed。
  - `handleSocialReplyJob()` 支持 batch 预决策文本跳过二次模型；TTL 区分 direct=10 分钟、非 direct=3 分钟；输出统一按 `parseQqDecision()` 校验；沉默删除 receipt 并写 observed + dropped；成功/未知逻辑保持不回执重发；`continue_topic` 受 `allowNaturalContinuation` 约束。
  - `getQqInstanceStatus()` 增加 `connection` 字段（reverse_websocket、listenHost/Port、wsPath、credentialBound 说明）。
- `jobs/handlers.ts` 注册 `social.batch`。
- Web UI（v1.3）：QQ 模式文案改为“仅被提及时回复 / 自然参与 / 积极参与 / 仅旁听”；状态区显示反向 WebSocket 地址与“复制地址”按钮；技术字段保持折叠。

## 3. 测试与证据

| 层级 | 命令/文件 | 结果 |
|---|---|---|
| 单元测试 | `npx vitest run apps/server/test/unit/m15-4-plugin-special.test.ts` | 10/10 通过（证据 `docs/progress/m15.4-plugin-special-unit.txt`） |
| 迁移/回退 0051 | `node scripts/test-migration-0051-upgrade.mjs` | 通过：旧配置保留、表/约束存在、rollback、再升级（证据 `docs/progress/m15.4-migration-0051.json`） |
| 迁移/回退 0052 | `node scripts/test-migration-0052-upgrade.mjs` | 通过：0051 旧库→0052、幂等重跑、自身回滚、旧配置/旧状态保留、再升级（证据 `docs/progress/m15.4-migration-0052.txt`） |
| 服务集成（真实 PostgreSQL） | `node scripts/m15.4-plugin-special-verify.mjs` | 通过：未授权群/拉黑/回声零副作用、手打@不误判、真实@、去重、引用分类、模式、私聊保留、发送预检、非点名兴趣消息进入 `social.batch` 且 `pending_items` 持久化、不逐条入 `social.reply`（证据 `docs/progress/m15.4-plugin-special-verify.json`；非真实 QQ 平台 E2E） |
| 浏览器真实点击（真实 PG + API/Worker + Chromium） | `node scripts/m15.4-plugin-special-ui-verify.mjs` | 9/9 通过：QQ 面板显示/授权群/切换仅旁听/版本递增/拉黑落库、B站面板/默认写关闭/保存/390px 无溢出（证据 `docs/progress/m15.4-plugin-special-ui-verify.json`） |
| 全量回归 | `RUN_BROWSER_E2E=1 bash scripts/verify.sh`（隔离 PG 16；提交 `df7c114`） | 见 `docs/progress/M15.4_FINAL_REPORT.md` 的最终验证记录；含单测、回放、全部迁移升级/回退、集成、服务验证、备份恢复、E2E/UI 浏览器回归 |

## 4. QQ01–QQ17 验收矩阵

状态：未实现 / 已实现未验 / 模拟或离线通过 / 服务集成通过 / 真实通过 / 失败 / 阻断。本轮无“真实通过”。

| ID | 状态 | 本轮证据与剩余缺口 |
|---|---|---|
| QQ01 | 服务集成通过（非真实平台） | 未授权群、拉黑、自身回声零事件/任务/缓存副作用；浏览器授权群落库通过；真实 OneBot 网关**阻断** |
| QQ02 | 服务集成通过（逻辑） | 普通群消息不排旧 `channel.reply`；真实 @ 与手打 @ 不误判通过；真实 QQ 双向**阻断** |
| QQ03 | 服务集成通过（逻辑） | 引用本人/他人/未知/跨群分类与降级通过；真实平台引用**阻断** |
| QQ04 | 服务集成部分通过 | 非点名兴趣消息进入 10 秒有界批量窗口并持久化 `pending_items`；`parseQqDecision` 校验/沉默终态通过；真实模型自然性与获准测试群**阻断** |
| QQ05 | 服务集成部分通过 | 兴趣/同题接续进入 batch，`continue_topic` 受群开关约束；超时/话题结束逻辑覆盖；真实多轮收尾**未验证** |
| QQ06 | 服务集成通过（逻辑） | 两群上下文/状态隔离、私聊保留旧路径通过；高负载群间公平调度未压测**未验证** |
| QQ07 | 离线通过/部分 | `m15.3-social-replay.mjs` 万条回放通过；无真实模型 token/费用/漏判误判专项报告 |
| QQ08 | 服务集成部分通过 | 去重约束、advisory lock 领取、未知回执不重发已测；断线重放、崩溃恢复真实进程级**未验证** |
| QQ09 | 服务集成通过（逻辑） | 群消息不进 canonical 主对话/不排旧 `channel.reply`；真实 QQ 与 Web 双向**阻断** |
| QQ10 | 阻断 | 无真实 OneBot v11 网关/QQ 账号；真实文字、引用、@ 双向收发**未验证** |
| QQ11 | 阻断（部分代码实现） | 媒体 RPC 与降级路径已接；真实图片理解、语音转写/原生播放、真实 TTS **未验证** |
| QQ12 | 服务集成通过（逻辑） | 禁言/撤销授权/换号/过时阻断逻辑实现；真实平台错误码回归**未验证** |
| QQ13 | 未实现/阻断 | 空间能力明确 `unsupported`/草稿；真实 QQ 空间读写**未验证** |
| QQ14 | 未实现/阻断 | B站分享只创建审批草稿，未接真实 QQ 收件人/卡片回执 |
| QQ15 | 部分通过（未收口） | QQ 群面板、连接地址复制、390px 移动端真实点击通过；仍保留折叠实例/Manifest 维护区，未完成“唯一卡片/启用自动建实例/开发者模式隔离”最终形态 |
| QQ16 | 离线/部分服务 | 既有模型禁用、预算、密钥脱敏、提示注入约束回归通过；跨群引用/真实预算耗尽专项**未验证** |
| QQ17 | 未运行/阻断 | 无 24 小时真实运行与 7 天观察环境，不以加速回放冒充 |

## 5. 已知问题与未完成事项

1. **真实平台完全未验证**：真实 OneBot v11 网关、真实 QQ 群/账号、禁言/风控/真实回执、真实图片/语音均未验收；不得把服务集成或模拟回执写作“真实通过”。
2. **UI 简化未完全收口**：保留旧实例配置/高级维护区以兼容历史 UI 回归；尚未实现“启用自动创建实例、普通模式唯一卡片、实例/Manifest/原始路由仅开发者模式可见”的最终形态。
3. **Q5 空间与跨插件分享**：Qzone 仅明确不支持/草稿；QQ 语音真实合成/播放、B站分享真实投递未闭环。
4. **Q3 成本与调度**：多群公平调度、高负载暂停普通观察、点名合并队列仅基础约束，未做真实 24h 压测与指标面板。
5. **真实模型/TTS 边界**：本轮所有测试不含真实模型、真实账单与真实 TTS。

## 6. 回滚与操作说明

- 迁移回退（破坏性，先备份）：
  - `psql "$DATABASE_URL" -f scripts/rollback-0052.sql`：移除 0052 新增列与 `bilibili_autonomy_runs`，会丢失批量待处理事件与自主运行记录；不回滚 0051 表/旧表数据。
  - `psql "$DATABASE_URL" -f scripts/rollback-0051.sql`：移除 0051 新增表与台账；不回滚旧表数据。
- 升级前备份：`pg_dump -Fc "$DATABASE_URL" -f backup.dump` 并备份 `social_group_settings/social_group_states/social_delivery_receipts` 等新增表；恢复后再执行 `node apps/server/dist/db/migrate.js` 验证再升级。
- 配置保留：停用插件不删除配置；升级仅新增表/字段，不自动启用或扩大授权。
- 用户操作：插件中心 → QQ插件 → 配置 → 群聊与连接状态中授权群、设置模式/开关、复制反向 WebSocket 地址到 OneBot 实现；默认所有写能力与主动发言关闭，真实发送依赖 OneBot 网关与真实回执。