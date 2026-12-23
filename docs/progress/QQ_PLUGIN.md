# QQ 插件专项开发与验收报告（M15.4 增量分支）

- 分支：`feat/plugin-special-qq-bilibili`（基线 `348922d`，实现提交 `a6fe7f3`）
- 日期：2026-12-23
- 版本策略：按手册要求**未发布版本、未打 tag、未合并 main**；仅提交独立分支供验收。
- 范围：QQ 插件 `qq-onebot` 与共享插件框架/UI/数据库迁移；保留 pilgrim 既有认知、记忆、兴趣、自主性和模型管理架构。

## 1. 基线与审计结论

| 项目 | 审计前 | 本轮处理 |
|---|---|---|
| OneBot 消息解析 | `parseOneBotMessage` 将 `at` 段拼进正文，存在“先拼字符串再判断 @”风险 | 改为保留结构化 `segments`，正文不拼 `at`；不二次解释 CQ 字符串；补充 `face` 等段 |
| 群消息入口 | `channel-service` 对绑定用户的群消息直接 canonical 落库并排队 `channel.reply` | QQ 群统一在身份分支前进入新隔离流水线；普通群消息不入 canonical、不排旧 `channel.reply`，仅候选进入 `social.reply` |
| 群授权/拉黑 | 无群级白名单、黑名单或持久化去重 | 新增 `social_group_settings / social_user_blocks / social_group_context / social_delivery_receipts` |
| 发送前校验 | 缺少群撤销授权、旁听、账号代际等发送前复审 | 发送前及投递任务均执行 `preflightQqGroupSend`；旁听/关闭/未授权拒绝外发 |
| 连接与账号 | 无心跳失活、代际隔离、selfId 校验 | 插件增加心跳/pong 与 90s 失活断开、连接代际隔离、`SELF_ID_MISMATCH`、账号不匹配拒绝发送 |
| UI | 只有通用实例/连接面板，无群授权与连接状态面板 | 新增 QQ 群聊与连接状态面板；保留既有实例配置/维护区以兼容历史 UI 验证 |

参考锁定：SurfCore v0.8.9 `0ce8580048d3dddb21860114edb8b115d5d79d1e`（MIT）；WhaleLife QQ `381551a55b02d2c5330070a01d492ec10fa22d9b`（AGPL-3.0，仅借鉴设计，未复制代码）；OneBot v11 文档。

## 2. 本轮实现

- 迁移 `apps/server/migrations/0051_m15_4_plugin_special.sql` 与回退脚本 `scripts/rollback-0051.sql`；仅 Expand，不改旧表语义。
- `apps/server/src/domain/qq-group-service.ts`：
  - 群设置 CRUD、版本冲突、拉黑 CRUD、状态诊断；
  - 结构化指向分类：真实 at/引用本人 `directed`，引用他人 `other_directed`，未知/跨群/混合降级 `unknown`，已参与同话题+兴趣 `continuation`，普通消息 `ambient`；
  - 授权/拉黑/自身回声在落库前丢弃；去重键含平台+账号+场合+消息 ID；保留原始 `segments`；
  - 群上下文每群最多 100 条/30 分钟；候选进入 `social.reply`，普通消息不排旧 `channel.reply`；
  - `handleSocialReplyJob`：发送前复审授权/模式/3 分钟过期/账号代际/新消息；原子领取回执；仅真实回执更新参与状态，未知不自动重发。
- `channel-service.ts`：群消息进入隔离流水线；投递策略与发送任务增加群发送预检。
- `jobs/handlers.ts` 注册 `social.reply`；`social-service.ts` 去重键优先包含场合与外部消息 ID。
- 插件 `plugins/first-party/qq-onebot`：结构化解析、连接代际隔离、心跳失活、selfId 校验、`fetchMedia` RPC、结构化 reply/at/record/image 发送、禁言/拉黑错误分类与健康能力字段。
- Web UI：`apps/web/src/components/PluginSpecialPanels.tsx` 的 `QqGroupPanel` 接入 `Plugins.tsx`：群授权、模式（关闭/仅点名/自然参与/积极参与/仅旁听）、自然接续/主动话题/群语音开关（默认关）、拉黑管理、真实状态与未验证边界。

## 3. 测试与证据

| 层级 | 命令/文件 | 结果 |
|---|---|---|
| 单元测试 | `npx vitest run apps/server/test/unit/m15-4-plugin-special.test.ts` | 9/9 通过（证据 `docs/progress/m15.4-plugin-special-unit.txt`） |
| 迁移/回退 | `node scripts/test-migration-0051-upgrade.mjs` | 通过：旧配置保留、表/约束存在、rollback、再升级（证据 `docs/progress/m15.4-migration-0051.json`） |
| 服务集成（真实 PostgreSQL） | `node scripts/m15.4-plugin-special-verify.mjs` | 通过：未授权群/拉黑/回声零副作用、手打@不误判、真实@、去重、引用本人/他人/未知、模式、私聊保留旧路径、发送预检策略（证据 `docs/progress/m15.4-plugin-special-verify.json`） |
| 浏览器真实点击（真实 PG + API/Worker + Chromium） | `node scripts/m15.4-plugin-special-ui-verify.mjs` | 9/9 通过：QQ 面板显示、授权群落库、切仅旁听版本递增、拉黑落库、B站面板与移动端（证据 `docs/progress/m15.4-plugin-special-ui-verify.json`） |
| 全量回归 | `bash scripts/verify.sh`（无浏览器）+ 既有 `npm run test:e2e`、`m15.3.1/2/3-ui-verify.mjs` | 通过：93 项 E2E、23 项 UI、31 项 M15.3.2、42 项 M15.3.3，均 0 失败 |

## 4. QQ01–QQ17 验收状态

| ID | 状态 | 证据/缺口 |
|---|---|---|
| QQ01 | 服务集成通过（非真实平台） | 未授权群、拉黑、自身回声零事件/任务/缓存副作用；未验证真实网关 |
| QQ02 | 服务集成通过（非真实平台） | 普通群消息不排队旧 `channel.reply`；真实 @ 与手打 @ 用例通过 |
| QQ03 | 单元+服务通过 | 引用本人/他人/未知/跨群分类与降级 |
| QQ04 | 服务集成部分通过 | 候选筛选与沉默不重试逻辑已测；主体真实决策未接真实模型 |
| QQ05 | 服务集成部分通过 | 同话题自然接续有单测/服务断言；跨话题过期恢复仅逻辑覆盖 |
| QQ06 | 服务集成通过（逻辑隔离） | 两群上下文/状态隔离、私聊保留旧路径；高负载私聊资源保留未压测 |
| QQ07 | 仅离线 | 沿用 `m15.3-social-replay.mjs` 万条回放通过；未形成 QQ 专项真实 token/调用/漏判报告 |
| QQ08 | 部分服务集成 | 去重约束、回执原子领取、未知不重发已实现/测试；断线重放、崩溃恢复真实进程级未验证 |
| QQ09 | 服务集成部分通过 | 群消息不进 canonical 主对话；真实 QQ/Web 双向未验证 |
| QQ10 | 受阻 | 无真实 OneBot 网关/QQ 账号，真实文字、引用、@ 双向收发未验证 |
| QQ11 | 受阻/未实现 | 媒体 RPC 与降级路径已接；真实图片理解、语音转写及原生播放未验证，真实 TTS 未验证 |
| QQ12 | 服务集成通过（逻辑） | 禁言/撤销授权/换号/过时阻断逻辑已实现；真实平台错误码回归受限 |
| QQ13 | 未实现/受阻 | 空间能力明确 `unsupported`/草稿；真实空间读写未验证 |
| QQ14 | 未实现/受阻 | B站分享只创建审批草稿，未接真实 QQ 收件人/卡片回执 |
| QQ15 | 部分通过 | 插件启停/配置持久化/群面板/390px 移动端真实点击通过；手册要求的“唯一卡片、普通用户不管理实例/Manifest、启用自动建实例、开发者模式隔离”尚未完全重构（为兼容旧 UI 验证保留实例维护区） |
| QQ16 | 仅离线/部分 | 既有模型禁用、预算、密钥脱敏回归通过；注入攻击、跨群引用、真实预算耗尽专项未单独实测 |
| QQ17 | 未运行/受阻 | 无 24 小时真实运行与 7 天观察环境 |

## 5. 已知问题与未完成事项

1. **真实平台完全未验证**：真实 OneBot v11 网关、真实 QQ 群/账号、禁言/风控/真实回执、真实图片/语音均未验收；不得将服务集成或模拟回执写作“真实通过”。
2. **UI 简化未完全收口**：仍保留旧实例配置/高级维护区以兼容 `m15.3.2-ui-verify.mjs`；尚未实现“启用自动创建实例、默认唯一卡片、开发者模式才见实例/Manifest/原始路由”的最终形态。
3. **Q5 空间与跨插件分享**：Qzone 仅明确不支持/草稿；QQ 语音真实合成/播放、B站分享真实投递未闭环。
4. **Q3 成本与调度**：多群公平调度、高负载停普通观察、点名合并队列等只实现基础约束，未做真实 24h 压测与指标面板。
5. **模型/TTS 真实边界**：本轮所有测试不含真实模型、真实账单与真实 TTS。

## 6. 回滚与操作说明

- 迁移回退：`psql "$DATABASE_URL" -f scripts/rollback-0051.sql`（会移除 0051 新增表与台账；不回滚旧表数据）。
- 配置保留：停用插件不删除配置；升级仅新增表/字段，不自动启用或扩大授权。
- 用户操作：插件中心 → QQ插件 → 配置 → 群聊与连接状态中授权群、设置模式/开关；默认所有写能力与主动发言关闭，真实发送依赖 OneBot 网关与真实回执。
