# 页面模板与信息层次

| 任务 | 模板与入口 | 用户先看到 | 展开以后 |
|---|---|---|---|
| 连续聊天 | Chat，/chat/:id? | 消息、附件和输入框 | 时间打开来源与范围，加号打开附件与采集 |
| 了解近况 | Life，/growth | 此刻、最近日记和当日足迹 | 关系与约定、历史日记 |
| 理解偏好 | Life，/interests | 归属和最近变化 | 尝试、有效探索、证据分别计数 |
| 查找结论 | Life，/knowledge | 疑问、未核实、支持、冲突、已核实 | 来源详情、单独证据管理 |
| 查看计划 | Life，/goals | 目标与进度 | 目标详情，避免无证据自动完成 |
| 阅读日记 | Journal，/growth/diary | 日期索引、正文和可见范围 | 版本与公开申请 |
| 回看成长 | Life，/growth/moments | 真实变化与发生时间 | 支撑来源 |
| 整理记忆 | Memories，/memories | 已确认、待确认、有冲突、历史 | 原文、修订、撤回、同范围合并 |
| 共同经历 | Life，/memories/experiences | 提炼后的经历 | 同一请求与结果的引用 |
| 照片与存储 | Library，/memories/album、/settings/media | 相册仅收藏，媒体库可筛类型 | 授权原件、说明、模型理解、删除影响 |
| 联系偏好 | Life，/relationship | 是否暂停、相处约定 | 既有关系状态机 |
| 账户与伙伴 | Preferences，/system、/partners | 当前账户、伙伴 | 退出、密码、人设版本与切换由原面板提供 |
| 模型与能力 | Preferences，/settings | 用途与有效网络路线 | 原模型连接与分级策略 |
| 代理 | NetworkPage，/settings/network | 当前路线 | 节点、分配、订阅、受控组 |
| 插件 | Plugins，/plugins | 插件名、运行与连接状态 | 按群参与、扫码、预检、恢复与诊断 |
| 权限 | Privacy，/consents | 每个功能的用途和状态 | 处理方、期限、保留和撤销 |
| 系统与待确认 | Life，/audit、/todos | 诊断摘要或待决定事项 | 开发者设备模拟、原审批详情 |
| 组件样板 | ui-preview，#/guide | 新增插件的最小样例 | 仅供开发检查，不注册到正式路由 |

保持一条主会话。导航层不创建会话，不合并第三方和主人的上下文。路由守卫与服务端权限分别生效。加载或刷新时如果伙伴变化，立即取消旧任务、回收旧媒体并清空旧视图。

## Stage 3.1 正式宿主页面模板

以下分组对应 `apps/web/src/App.tsx` 实际路由（27 条鉴权路由 + `/login`、`/setup`），所有页面统一使用 `.pui` 与 `host.css` 语义类，公共组件由 `components/ui.tsx` facade 提供：

- **全局框架**：`Layout.tsx` 侧栏/移动底栏/移动头部、伙伴切换、全局待确认入口、账户菜单、主题切换；`AuthPages.tsx`（`/login`、`/setup`）。
- **陪伴**：`/chat/:id?`（`Chat.tsx`、`ChatMessage.tsx`：主对话、附件、多媒体消息、历史筛选与采集面板）。
- **她的世界**：`/growth`、`/growth/diary`、`/growth/moments`（`Growth.tsx`、`GrowthMoments.tsx`、`DiaryJournalPanel`）；`/knowledge`（`KnowledgeBase.tsx`）；`/companion`、`/goals`、`/interests`、`/relationship`（`Cognition.tsx`）。
- **共同回忆**：`/memories`、`/memories/experiences`、`/memories/album`（`Cognition.tsx`、`SharedMemories.tsx`、`MediaManager.tsx`）。
- **设置**：`/settings`、`/capabilities`、`/system`（`Settings.tsx`/`ModelCapabilities.tsx`/`SystemHub.tsx`/`System.tsx`）；`/settings/network`（`NetworkSettings.tsx`）；`/settings/media`（`MediaManager.tsx`）；`/plugins`、`/channels`（`Plugins.tsx`、`PluginSpecialPanels.tsx`、`PluginPermissionPanel.tsx`、`PluginSchemaForm.tsx`、`ChannelConnectionPanel.tsx`、`OperationCapabilities.tsx`）。
- **伙伴与人格**：`/partners`（`Partners.tsx`、`CharacterAppearancePanel.tsx`）。
- **全局待确认与治理**：`/proposals`（`Proposals.tsx`：审批、草稿派发、日记公开版本绑定）；`/consents`、`/actions`、`/privacy`、`/audit`、`/ops`、`/todos`（`Governance.tsx`）。

各页面的加载/空/错误/禁用/权限不足状态模板统一由 `Empty`、`Spinner`、`ErrorText`、`StatusBadge`、`.notice` 呈现；`/plugins?plugin=...&tab=overview` 对 unsupported 能力展示禁用控件与说明。每新增页面须在该表与 `navigation.ts` 登记，并补齐五视口/双主题验证。