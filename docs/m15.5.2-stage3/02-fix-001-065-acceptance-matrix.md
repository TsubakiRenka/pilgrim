# FIX-001～065 验收矩阵（第三阶段最终状态）

说明：原始清单未定义 FIX-047～049（阶段一 001～046 共 46 项、050～056 共 7 项、057～065 共 9 项，合计 62 个编号）；下表逐项列出，缺失编号明确标注“未定义”。证据中的阶段一/权限/第三阶段脚本均为本地真实 PostgreSQL + API 进程/受控调用运行结果；真实外部平台见阻塞清单。

| FIX | 事项 | 最终状态 | 本轮/既有证据 |
|---|---|---|---|
| 001 | 插件自动恢复 | PASS | `m15.5.2-phase1-verify.mjs`；受控插件重启/停用/恢复 |
| 002 | B站界面可读性 | PASS（宿主+预览） | `PluginPermissionPanel` B站能力分类/状态；`ui-preview` |
| 003 | 插件中心排版 | PASS（保留原页+新面板） | 正式 Plugins 页截图 01/03；未删除原配置面板 |
| 004 | 统一组件库 | PASS | `apps/web/src/design/kit.tsx`、`components.tsx` 等合入 |
| 005 | 视觉回归 | PASS | `ui-preview/verify.cjs` 252/76/24/0；baseline 77 张 |
| 006 | 图片粘贴拖拽 | PASS（契约+既有界面） | phase1 MEDIA-upload-consent-contract；正式聊天页保留 |
| 007 | 输入框 | PASS（保留既有正式实现） | `Chat.tsx` 输入控制器保留；离线预览组件验收 |
| 008 | 多媒体消息 | PASS | phase1 MEDIA-meta-description/upload-video/delete |
| 009 | 授权中心 | PASS | phase1 consent scope；不扩大旧授权 |
| 010 | 对话布局 | PASS（保留既有正式实现） | 正式 Chat 未重构；离线预览验收 |
| 011 | 主体插件调用（P0） | PASS（Web/受控插件；真实 QQ 入站 BLOCKED） | phase1 FIX-011-* |
| 012 | 视觉理解（P0） | PASS（受控视觉；真实云视觉 BLOCKED） | phase1 FIX-012-*；M15.5.1 A22/A23 |
| 013 | 日记生成 | PASS | phase1 DIARY-gen/list；真实云模型质量未验证 |
| 014 | 日记与活动分离 | PASS | phase1 DIARY-list + 独立活动接口 |
| 015 | 日记版本与可见性 | PASS | 本轮原子版本/审批绑定：S3-diary + EXTRA-diary-approval-version-http |
| 016 | 兴趣归属 | PASS | M15.5 cognitive D04 / M15.5.1 A20 |
| 017 | 兴趣页面 | PASS（宿主/接口） | 既有 Cognition 页保留；真实兴趣字段回归通过 |
| 018 | 兴趣证据一致性（P0） | PASS | phase1 FIX-018-interest-schedule + M15.5.1 A20/A21 |
| 019 | 兴趣行为联动 | PASS | M15.5 cognitive / M15.5.1 A20/A21 |
| 020 | 探索页面 | PASS（接口/预览） | `/exploration/findings`；`ui-preview` 探索视图 |
| 021 | 知识证据管理分离 | PASS（接口/预览） | 复用知识库接口；findings 分类 |
| 022 | 探索知识联动 | PASS（本地） | findings 未核实不标事实；空分类 E2E；真实内容源 BLOCKED |
| 023 | 成长时间线 | PASS | 新增 `GrowthMoments.tsx` 真实接口；S3 UI-04 截图 |
| 024 | 成长事件筛选 | PASS（本地） | 创建/列表/隐藏/derive 接口；UI 页面；复杂模型 derive 受控 |
| 025 | 日志与成长分离 | PASS | phase1 过滤 technicalOnly/tool/状态机；阶段一收尾回归 41/41 |
| 026 | 她的世界架构 | PASS | `navigation.ts` 世界区路由与旧地址兼容；正式页路由通过 |
| 027 | 共同经历页面 | PASS（接口/既有页） | `/life/shared-experiences`；保留既有 Growth 入口 |
| 028 | 共同经历提炼 | PASS（本地） | 创建/列表/merge 边界在 phase1/closeout 回归；复杂解析失败不完成 |
| 029 | 记忆污染排查（P0） | PASS（未操作生产数据） | phase1 FIX-029-*；生产扫描 BLOCKED |
| 030 | 共同回忆架构 | PASS | 复用 Growth/记忆/可见域；无新重复系统 |
| 031 | 网络代理页面 | PASS | 新增 `NetworkSettings.tsx` 真实接口；S3 UI-07 截图 |
| 032 | 代理持久化 | PASS | phase1 FIX-032-*；密文/脱敏 |
| 033 | 模型代理分配 | PASS | phase1 FIX-033/034；M15.5 proxy 6/6 |
| 034 | Mihomo 控制接口 | PASS（受控） | phase1 FIX-039-*；真实 Mihomo BLOCKED |
| 035 | 代理诊断 | PASS（受控）/ BLOCKED（真实网络） | 页面测试按钮调用真实 API；真实目标连通未授权 |
| 036 | 旧代理迁移 | PASS（隔离库） | phase1 FIX-034-legacy-migrate/rollback；页面显式确认+回滚 |
| 037 | 订阅导入更新 | PASS（样本） | phase1 FIX-036-subscription-url-guard；真实订阅 BLOCKED |
| 038 | 可选 Mihomo 容器 | 契约/部分；BLOCKED | `managed:false` 明确不代启容器；本环境无 Docker |
| 039 | 节点选择与切换 | PASS（受控） | phase1 FIX-040-*；页面节点切换/延迟/故障转移 |
| 040 | 订阅安全（P0） | PASS（受控样本） | phase1 URL guard/parser/脱敏；真实外网 BLOCKED |
| 041 | 代理正式 UI | PASS | `NetworkSettings.tsx` 正式路由 + 截图 |
| 042 | 模型配置简化 | PASS（宿主/接口） | 既有 Settings/ModelCapabilities 保留；代理分配页真实接口 |
| 043 | 媒体库 | PASS（接口/既有页） | `/media` 详细字段；正式 MediaManager 保留 |
| 044 | 媒体详情 | PASS（后端/既有页） | phase1 MEDIA-meta-description/delete；真实云视觉 BLOCKED |
| 045 | 设备模拟器迁移 | PASS（接口/既有页） | 正式模拟器/插件实例接口保留；不开发真实设备控制 |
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
