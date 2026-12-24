# FIX-001～065 验收矩阵（M15.5.2 Stage 3.1 重核）

说明：原始清单未定义 FIX-047～049（实际编号 001～046、050～065 共 62 项）；下表逐项重核。Stage 3.1 以 `dcdf5b9` 为基线，保留全部既有后端修复并在正式工程完成全页面 UI 迁移；Stage 3.1 收尾重新执行 `npm run build`、`npm test`（44 文件/441 测试）、`npm run replay`、`npm run test:e2e`（94/94，含新增 R09 对话输入框草稿真实页面切换回归）、`run-integration` 与全路由 UI 审计（11/11、295 张截图，含 1024/768/320 深色）；后端权限/记忆/Stage3 专项为 Stage 3.1 原始运行结果并保留原始日志（本轮未改后端）。详见 `07-build-and-test-report.md` 与 `14-stage3.1-closeout-incremental-report.md`。真实 QQ/B 站/OpenAI/Mihomo 尚未运行的环境仍标 BLOCKED/UNSUPPORTED，不用模拟测试冒充真实平台验收。


说明：原始清单未定义 FIX-047～049（阶段一 001～046 共 46 项、050～056 共 7 项、057～065 共 9 项，合计 62 个编号）；下表逐项列出，缺失编号明确标注“未定义”。证据中的阶段一/权限/第三阶段脚本均为本地真实 PostgreSQL + API 进程/受控调用运行结果；真实外部平台见阻塞清单。

| FIX | 事项 | 最终状态 | 本轮/既有证据 |
|---|---|---|---|
| 001 | 插件自动恢复 | PASS | `m15.5.2-phase1-verify.mjs`；受控插件重启/停用/恢复 |
| 002 | B站界面可读性 | PASS（正式全页+离线样板） | `PluginPermissionPanel`/Plugins 正式页能力分类与五维状态；收尾将 B 站卡片普通用户描述简化为目标说明，协议/适配器/未验证边界移入可展开“高级说明”；`UI31-PLUGIN-COPY` 通过；全路由截图；`ui-preview` 252 视图 |
| 003 | 插件中心排版 | PASS（正式全页迁移） | `Plugins.tsx` 全量迁移 v2 模板，保留原配置/权限/扫码面板；QQ/B 站卡片普通用户描述简化、技术细节入高级说明；全路由截图 + 权限验证 20/20 + `UI31-PLUGIN-COPY` |
| 004 | 统一组件库 | PASS（正式全站唯一体系） | `design/` 公共组件 + `components/ui.tsx` facade + `host.css` 语义类；收尾将 `host.css` 中可复用的布局原语（stack/cols/panel-head/inline-actions/grid helpers）归并到 `design/layout.css`，删除与 layout.css 重复的 utility 覆盖；Tailwind/PostCSS 已移除；全路由 `UI31-LEGACY-VISUAL` 通过 |
| 005 | 视觉回归 | PASS（离线+正式分别统计） | 离线 `ui-preview/verify.cjs` 252/76/24/0、baseline 77 张；正式工程全路由五视口双主题 295 张（含 1024/768/320 深色）+ 修改前后对照（见 `03-before-after-screenshots.md`、`04-ui-screenshot-catalog.md`） |
| 006 | 图片粘贴拖拽 | PASS（契约+既有界面） | phase1 MEDIA-upload-consent-contract；正式聊天页保留 |
| 007 | 输入框 | PASS（正式全页迁移+收尾修复） | `Chat.tsx` 输入控制器保留并迁移 v2；修复附件菜单裁剪/发送命中/移动端布局；收尾修复输入框文字草稿在页面切换/组件卸载/重载后丢失，按用户+伙伴隔离持久化、退出登录清理（`chat-drafts.ts` + `auth.tsx`），新增真实页面切换 R09 E2E 与 3 项单测 |
| 008 | 多媒体消息 | PASS | phase1 MEDIA-meta-description/upload-video/delete |
| 009 | 授权中心 | PASS | phase1 consent scope；不扩大旧授权 |
| 010 | 对话布局 | PASS（正式全页迁移） | `Chat.tsx`/`ChatMessage.tsx`/Layout 全量迁移 `.pui` 消息/输入区/移动壳；e2e 94/94 + 全路由截图 |
| 011 | 主体插件调用（P0） | PASS（Web/受控插件；真实 QQ 入站 BLOCKED） | phase1 FIX-011-* |
| 012 | 视觉理解（P0） | PASS（受控视觉；真实云视觉 BLOCKED） | phase1 FIX-012-*；M15.5.1 A22/A23 |
| 013 | 日记生成 | PASS | phase1 DIARY-gen/list；真实云模型质量未验证 |
| 014 | 日记与活动分离 | PASS | phase1 DIARY-list + 独立活动接口 |
| 015 | 日记版本与可见性 | PASS | 本轮原子版本/审批绑定：S3-diary + EXTRA-diary-approval-version-http |
| 016 | 兴趣归属 | PASS | M15.5 cognitive D04 / M15.5.1 A20 |
| 017 | 兴趣页面 | PASS（正式全页迁移） | `Cognition.tsx` 兴趣页迁移 v2 模板，保留真实兴趣字段/接口；全路由截图 |
| 018 | 兴趣证据一致性（P0） | PASS | phase1 FIX-018-interest-schedule + M15.5.1 A20/A21 |
| 019 | 兴趣行为联动 | PASS | M15.5 cognitive / M15.5.1 A20/A21 |
| 020 | 探索页面 | PASS（正式全页迁移） | `KnowledgeBase.tsx` 探索视图迁移 v2，保留 `/exploration/findings`；全路由截图 + `ui-preview` |
| 021 | 知识证据管理分离 | PASS（正式全页） | `KnowledgeBase.tsx` 正式页迁移 v2，复用真实知识库接口与 findings 分类；全路由截图 |
| 022 | 探索知识联动 | PASS（本地） | findings 未核实不标事实；空分类 E2E；真实内容源 BLOCKED |
| 023 | 成长时间线 | PASS（正式全页） | `GrowthMoments.tsx` 真实接口 + v2 迁移；全路由截图覆盖五视口/深浅主题 |
| 024 | 成长事件筛选 | PASS（本地） | 创建/列表/隐藏/derive 接口；UI 页面；复杂模型 derive 受控 |
| 025 | 日志与成长分离 | PASS | phase1 过滤 technicalOnly/tool/状态机；阶段一收尾回归 41/41 |
| 026 | 她的世界架构 | PASS | `navigation.ts` 路由/旧地址兼容；Growth/Diary/Moments/Knowledge/Companion/Goals/Interests/Relationship 全部正式页迁移并通过全路由审计 |
| 027 | 共同经历页面 | PASS（正式全页迁移） | `SharedMemories.tsx` 迁移 v2 页面模板，保留 `/life/shared-experiences` 与 Growth 入口；全路由截图 |
| 028 | 共同经历提炼 | PASS（本地） | 创建/列表/merge 边界在 phase1/closeout 回归；复杂解析失败不完成 |
| 029 | 记忆污染排查（P0） | PASS（未操作生产数据） | phase1 FIX-029-*；生产扫描 BLOCKED |
| 030 | 共同回忆架构 | PASS | 复用 Growth/记忆/可见域；无新重复系统 |
| 031 | 网络代理页面 | PASS（正式全页迁移） | `NetworkSettings.tsx` 全量迁移 v2，保留真实 `/network/mihomo/*` 接口；全路由截图 + S3i 5/5；真实 Mihomo BLOCKED |
| 032 | 代理持久化 | PASS | phase1 FIX-032-*；密文/脱敏 |
| 033 | 模型代理分配 | PASS | phase1 FIX-033/034；M15.5 proxy 6/6 |
| 034 | Mihomo 控制接口 | PASS（受控） | phase1 FIX-039-*；真实 Mihomo BLOCKED |
| 035 | 代理诊断 | PASS（受控）/ BLOCKED（真实网络） | 页面测试按钮调用真实 API；真实目标连通未授权 |
| 036 | 旧代理迁移 | PASS（隔离库） | phase1 FIX-034-legacy-migrate/rollback；页面显式确认+回滚 |
| 037 | 订阅导入更新 | PASS（样本） | phase1 FIX-036-subscription-url-guard；真实订阅 BLOCKED |
| 038 | 可选 Mihomo 容器 | 契约/部分；BLOCKED | `managed:false` 明确不代启容器；本环境无 Docker |
| 039 | 节点选择与切换 | PASS（受控） | phase1 FIX-040-*；页面节点切换/延迟/故障转移 |
| 040 | 订阅安全（P0） | PASS（受控样本） | phase1 URL guard/parser/脱敏；真实外网 BLOCKED |
| 041 | 代理正式 UI | PASS（正式全页迁移） | `NetworkSettings.tsx` 正式路由/守卫/五视口深色截图 + S3i；真实节点 BLOCKED |
| 042 | 模型配置简化 | PASS（正式全页迁移） | `Settings.tsx`/`ModelCapabilities.tsx` 全量迁移 v2 并保留真实接口；新增 `model-route-row` testid；全路由截图 + e2e |
| 043 | 媒体库 | PASS（正式全页迁移） | `/settings/media` 与相册页迁移 `MediaManager` v2，保留 `/media` 字段/筛选/授权/删除影响；全路由截图 |
| 044 | 媒体详情 | PASS（正式全页迁移；真实云视觉 BLOCKED） | `MediaManager.tsx` 详情/说明/删除影响迁移 v2；phase1 MEDIA 回归；真实云视觉 BLOCKED |
| 045 | 设备模拟器迁移 | PASS（正式全页迁移） | 模拟器/插件实例接口与面板迁移 v2，媒体库已分离至 `/settings/media`；不开发真实设备控制 |
| 046 | 媒体相册存储联动 | PASS（后端） | phase1 impact/confirm+fingerprint；真实 OSS 未接入 |
| 047 | — | 未定义 | 原始清单无 FIX-047 |
| 048 | — | 未定义 | 原始清单无 FIX-048 |
| 049 | — | 未定义 | 原始清单无 FIX-049 |
| 050 | 记忆长期价值治理 | PASS | memory-quality 33/33（MQ-050-*） |
| 051 | 去重合并巩固 | PASS | memory-quality MQ-051-* |
| 052 | 语义类型隔离 | PASS | memory-quality MQ-052-* |
| 053 | 候选生命周期与注入（P0） | PASS | memory-quality MQ-053-* |
| 054 | 记忆与关系边界（P0） | PASS | memory-quality MQ-054-* |
| 055 | 主体视角表达与接口 | PASS（后端） | memory-quality MQ-055-* |
| 056 | 记忆质量与资源回归 | PASS（合成受控） | memory-quality 33/33；真实账单/长期分布 BLOCKED |
| 057 | 统一插件细粒度权限（P0） | PASS | plugin-permissions 20/20（统一门/默认拒绝/主对话/队列/重试/群隔离） |
| 058 | QQ 逐好友权限 | PASS | 20/20 + 本轮 S3-friend-restore-inherit（null 继承、false 独立、版本冲突、owner 区分） |
| 059 | QQ 逐群参与策略 | PASS | 20/20（五模式/媒体过滤/频率/冷却/逐群预算）+ 0061 迁移 + S3 群预算 |
| 060 | QQ 空间感知与互动 | PASS（能力目录/禁用）；真实平台 UNSUPPORTED/BLOCKED | 5 项 unsupported 不可开启，403 `CAPABILITY_UNSUPPORTED`；未接入 onebot-qzone |
| 061 | B站探索与内容互动权限 | PASS（能力目录/权限门）；真实写入 BLOCKED | 20/20 FIX061-062 + 只读/写入/资源分类；S3 UI-03 |
| 062 | B站私信与社交权限 | PASS（目录/真实 unsupported）；真实平台 UNSUPPORTED/BLOCKED | 返回 `status:'unsupported'`、`delivered:false`，陌生人主动限制 |
| 063 | 自主行动与审批策略（P0） | PASS | 20/20 FIX063-* + S3-autonomy-legacy-no-expand（默认 `confirm_each_write`、低风险空清单、资源强制审批、审批内容/对象/版本绑定） |
| 064 | 通用插件能力声明契约 | PASS | 20/20 FIX064-*；capabilities 新字段/configFields/uiTemplate/uiComponent；策略读接口 |
| 065 | 数据隔离与权限撤销（P0） | PASS | 20/20 FIX065-* + S3 撤销/重启/升级/派发复核；群第三方数据不进入主人 canonical/记忆/关系 |
