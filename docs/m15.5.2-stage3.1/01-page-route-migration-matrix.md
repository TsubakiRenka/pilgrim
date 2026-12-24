# 正式页面与路由迁移矩阵（M15.5.2 Stage 3.1）

基线：`dcdf5b9`（回滚 tag：`rollback/m15.5.2-stage3.1-baseline-dcdf5b9`）。范围：`apps/web/src/App.tsx` 中全部实际用户路由（27 条鉴权路由 + `/login`、`/setup`），以及全局导航、弹窗、通知、空/加载/错误/禁用/权限不足状态。所有页面统一使用 `.pui` 作用域、`design/tokens.css` + `design/design.css`（与交付包逐字节一致）、公共组件 `design/kit.tsx` / 宿主 facade `components/ui.tsx`、宿主语义样式 `apps/web/src/host.css`、纯布局工具 `apps/web/src/design/layout.css`；已移除 Tailwind/PostCSS/旧页面外壳。

“交付设计/公共组件”摘要：Frame=`Layout` + `.pui .desk/.sidebar/.mobile*`；PageHead=`PageHeader`；Panel=`Card/Panel`；Btn=`Button/IconButton`；Modal=`Modal`（含 `.modal-backdrop-hit`）；State=`Spinner/Empty/ErrorText/StatusBadge/Tag/Tabs`；Form=`Field/Input/Textarea/Select`。所有页面同时迁移了加载/空/错误/禁用样式，并保留原 API、控制器、state、testid 与业务文案。

| 分组 | 页面路径 | 交付设计 / 公共组件 | 现有业务能力（保留） | 本次迁移内容 | 实际修改文件 | 验收状态 |
|---|---|---|---|---|---|---|
| 全局框架 | 全局壳与导航（所有受守卫路由） | Frame、全局待确认入口、伙伴切换、移动底栏/头部、主题切换、账户菜单 | 鉴权守卫、角色导航、伙伴切换、路由与深链接、待确认角标、主题持久化、全局通知 | 移除旧壳与 Tailwind 类；接入 `host.css` 侧栏/移动壳语义样式；isMobile 监听避免隐藏按钮重复 testid；Modal 背景热区修复 | `components/Layout.tsx`、`components/ui.tsx`、`styles.css`、`host.css`、`design/layout.css`、`main.tsx` | PASS（全路由截图 + 权限态） |
| 认证 | `/login` | Frame 外壳、Form、Btn、ErrorText、`.auth-*` | 登录、错误反馈、主题跟随、跳转 | 全页迁移到设计令牌与语义类 | `pages/AuthPages.tsx`、`auth/auth.tsx` | PASS（5 视口 × 2 主题截图） |
| 认证 | `/setup` | Frame 外壳、Form、Btn、ErrorText、`.auth-*` | 首次初始化管理员、校验与错误反馈 | 同上 | `pages/AuthPages.tsx`、`auth/auth.tsx` | PASS（5 视口 × 2 主题截图） |
| 全局待确认 | `/proposals` | PageHead、Panel、Btn、Modal、Tabs/筛选、State、Badge | 待确认筛选、批准/拒绝/撤销、草稿派发回执、日记公开审批版本与内容摘要绑定、自动策略说明 | 全页语义迁移；修复审批/执行结果解包 `outputSummary.summary.outputSummary`；模拟/不支持回执诚实展示不标已发送；保留 409 冲突处理 | `pages/Proposals.tsx` | PASS（UI 截图 + S3i 5/5 + e2e） |
| 全局待确认 | `/todos` | 同 `/proposals` | 待办/待确认复用 `Proposals`（路由保留） | 随 `Proposals.tsx` 整体迁移 | `pages/Proposals.tsx` | PASS（UI 截图） |
| 陪伴 | `/chat/:id?` | Frame、Chat、ChatMessage、Field/Textarea、Btn、Modal、Empty/Spinner/ErrorText、附件菜单 | SSE 主对话、伙伴切换、历史加载、搜索/筛选、附件（图/视频/文件/录音）、多媒体消息、媒体采集/会话面板、工具调用状态 | 主对话与消息组件全部迁移；修复移动端发送按钮触控与圆角、附件菜单被 dock 裁剪、输入区布局与对比度；保留 SSE 控制器与接口 | `pages/Chat.tsx`、`pages/ChatMessage.tsx`、`components/MediaCapturePanel.tsx`、`components/MediaSessionPanel.tsx` | PASS（全视口截图 + e2e 93/93） |
| 她的世界 | `/growth` | PageHead、Tabs、Panel、Btn、Empty/Spinner/ErrorText | 今天/最近日记/足迹、成长与日记入口、关系约定摘要、联系控制 | 全页语义迁移；移除旧视觉类；保留现有查询与交互 | `pages/Growth.tsx` | PASS（UI 截图） |
| 她的世界 | `/growth/diary` | PageHead、日记模板、Panel、Btn、Modal、Form、State | 日期索引、日记正文、版本、可见范围、公开申请、生成/编辑 | `DiaryJournalPanel` 与 `Growth` 迁移到设计系统；可见范围写入携带预期版本并处理 409 | `pages/Growth.tsx` | PASS（UI 截图 + S3i + e2e） |
| 她的世界 | `/growth/moments` | PageHead、时间线模板、Panel、Btn、State | 成长瞬间列表、真实变化与时间、来源/候选、隐藏/derive | 全页重写为统一 v2 页面模板，保留真实接口与空/错/加载态 | `pages/GrowthMoments.tsx` | PASS（UI 截图 + e2e） |
| 她的世界 | `/knowledge` | PageHead、探索/知识模板、Panel、Tabs/筛选、Btn、Field、Modal、State | 探索与知识库、候选/未核实/支持/冲突/已核实、证据与来源管理 | 旧 Tailwind 页面全量迁移；保留知识/探索接口、筛选与来源外链 | `pages/KnowledgeBase.tsx` | PASS（UI 截图） |
| 她的世界 | `/companion` | PageHead、Form、Panel、Btn、State、Modal | 伙伴人物资料、基本设定与保存 | 全页迁移；保留伙伴资料接口与字段 | `pages/Cognition.tsx` | PASS（UI 截图） |
| 她的世界 | `/goals` | PageHead、目标模板、Panel、Btn、Modal、Form、State | 目标创建/编辑/进度/计划触发/重试/改期、完成证据提示 | 全页迁移；新增 `goal-card` testid 兼容 E2E；保留目标规划控制器 | `pages/Cognition.tsx` | PASS（UI 截图 + e2e A2） |
| 她的世界 | `/interests` | PageHead、兴趣模板、Panel、Btn、Modal、Form、State | 兴趣添加/编辑/归属/近期变化/尝试与探索计数 | 全页迁移；保留兴趣与探索接口 | `pages/Cognition.tsx` | PASS（UI 截图） |
| 她的世界 | `/relationship` | PageHead、关系模板、Panel、Btn、Modal、State | 关系状态、暂停/恢复、相处约定、历史记录 | 全页迁移；保留关系状态机接口与确认弹窗 | `pages/Cognition.tsx` | PASS（UI 截图） |
| 共同回忆 | `/memories` | PageHead、记忆模板、Panel、Btn、Modal、Form、Tabs/筛选、State | 她记住的事、筛选/搜索、添加、展开来源、修订/撤回、删除请求（异步墓碑） | 全页迁移；修复网络错误中文可重试提示；保留删除影响说明与来源隔离 | `pages/Cognition.tsx`、`components/ui.tsx` | PASS（UI 截图 + 错误态） |
| 共同回忆 | `/memories/experiences` | PageHead、共同经历模板、Panel、Btn、State | 已提炼共同经历、证据引用与空/错/加载态 | 旧页面全量迁移到 v2 模板；保留真实 `experiences` 接口 | `pages/SharedMemories.tsx` | PASS（UI 截图） |
| 共同回忆 | `/memories/album` | PageHead、相册/Library 模板、MediaManager、State | 相册收藏媒体、授权原件/说明/模型理解/删除影响、筛选 | 全页迁移；媒体卡片与预览沿用真实资产接口 | `pages/SharedMemories.tsx`、`components/MediaManager.tsx` | PASS（UI 截图） |
| 设置 | `/settings` | PageHead、模型与能力模板、Panel、Btn、Form、State、Modal | 添加/编辑模型服务商、用途分配、调用策略、预算与策略卡片 | 全页迁移；保留所有模型/策略控制器与真实接口 | `pages/Settings.tsx`、`pages/ModelCapabilities.tsx`、`pages/System.tsx` | PASS（UI 截图） |
| 设置 | `/capabilities` | 同 `/settings`（兼容别名路由） | 模型与能力设置全部能力 | 与 `/settings` 共用迁移结果 | `pages/Settings.tsx`、`pages/ModelCapabilities.tsx` | PASS（UI 截图） |
| 设置 | `/system` | PageHead、账户安全模板、Panel、Btn、Form、State | 查看账户、修改密码、退出登录、成员权限说明 | 迁移到 v2 页面模板；保留账户安全接口 | `pages/SystemHub.tsx`、`pages/Settings.tsx` | PASS（UI 截图） |
| 设置 | `/settings/network` | PageHead、NetworkPage 模板、Panel、Btn、Field/Select、Modal、State | 当前路线、节点健康/延迟/测速、故障转移、订阅刷新/删除、受控组 | 全量迁移到设计系统；URL 密钥只写/只回显 urlHint；保留真实 `/network/mihomo/*` 接口 | `pages/NetworkSettings.tsx` | PASS（UI 截图 + S3i） |
| 设置 | `/settings/media` | PageHead、Library 模板、MediaManager、State | 照片/语音/视频记录筛选、原件授权、说明、删除影响 | 全页迁移；媒体库与设备模拟器分离保持 | `pages/Settings.tsx`、`components/MediaManager.tsx` | PASS（UI 截图） |
| 设置 | `/plugins` | PageHead、Plugins 模板、PluginCard、PluginPermissionPanel、PluginSchemaForm、PluginSpecialPanels、Modal、State | QQ/B站/第三方插件实例、启用/停用、配置、扫码/连接、权限策略、逐好友/逐群、能力目录与五维状态 | 全页迁移；插件实例/权限/配置面板统一 v2 组件；记录 `plugin-instance-card` testid；未实现能力禁用标注 | `pages/Plugins.tsx`、`components/PluginPermissionPanel.tsx`、`components/PluginSchemaForm.tsx`、`components/PluginSpecialPanels.tsx`、`components/OperationCapabilities.tsx` | PASS（UI 截图 + 权限验证 20/20 + e2e） |
| 设置 | `/channels` | PageHead、Panel、ChannelConnectionPanel、State | 渠道兼容入口、连接状态与配置（实验性） | 全页迁移到统一 v2 组件；保留原渠道 API 与提示 | `pages/Channels.tsx`、`components/ChannelConnectionPanel.tsx` | PASS（UI 截图） |
| 伙伴 | `/partners` | PageHead、伙伴模板、CharacterAppearancePanel、Panel、Btn、Modal、Form、State | 伙伴列表、创建/选择、人设版本、形象与声音配置 | 全页迁移；tabs 改用 `aria-pressed` 保持按钮角色兼容 E2E；表情/标签触控 44px 与对比度修复 | `pages/Partners.tsx`、`components/CharacterAppearancePanel.tsx` | PASS（UI 截图 + e2e） |
| 治理 | `/consents` | PageHead、授权模板、Panel、Btn、Form、Modal、State | 授权列表、范围/用途/处理位置/提供方/保留期、授予/撤销 | 全页迁移；保留授权范围与云端处理位置校验 | `pages/Governance.tsx` | PASS（UI 截图） |
| 治理 | `/actions` | PageHead、操作模板、ActionCard、ResultBlock、Modal、Form、State | 操作请求筛选/确认/授权/执行/取消、手动工具提案、真实回执 | 全页迁移；`confirm/authorize/execute/cancel` 控制器与结果块保留 | `pages/Governance.tsx` | PASS（UI 截图） |
| 治理 | `/privacy` | PageHead、Panel、Btn、Modal、State | 隐私与数据导出 JSON、立即墓碑 + 异步传播删除 | 全页迁移；保留导出/删除接口与影响说明 | `pages/System.tsx` | PASS（UI 截图） |
| 治理 | `/audit` | PageHead、列表模板、Panel、State（ownerOnly） | 审计日志查看（认证、授权、确认、执行、删除） | 全页迁移；保留 owner 路由守卫与日志接口 | `pages/System.tsx` | PASS（UI 截图 + 成员权限态） |
| 治理 | `/ops` | PageHead、诊断模板、Panel、State（ownerOnly） | 后台任务、死信队列、模型 Token 用量 | 全页迁移；保留运行/用量接口与 owner 守卫 | `pages/System.tsx` | PASS（UI 截图） |
| 全局状态 | 弹窗/通知/空/加载/错误/禁用/权限不足 | Modal、State、ErrorText、`.notice`、`.state`、`.tag` | 所有页面真实状态机、SSE/查询错误、服务端拒绝原因、owner 守卫 | 统一弹窗遮罩热区/焦点、错误中文提示、空态与加载占位、unsupported 禁用控件、成员无权限页 | `components/ui.tsx`、`host.css`、`design.css`（未改，原样） | PASS（`UI31-STATE-*` / UI 脚本） |

## 路由完整性核对

- 27 条鉴权路由：`/chat`、`/partners`、`/proposals`、`/growth`、`/growth/moments`、`/growth/diary`、`/knowledge`、`/channels`、`/consents`、`/actions`、`/todos`、`/settings/network`、`/settings/media`、`/settings`、`/capabilities`、`/plugins`、`/privacy`、`/audit`、`/ops`、`/system`、`/companion`、`/memories`、`/goals`、`/interests`、`/relationship`、`/memories/experiences`、`/memories/album`。
- 认证页：`/login`、`/setup`；根路径 `/` 与兜底 `*` 重定向至 `/chat`（保留既有行为）。
- 未新增路由、未删减页面；所有正式页面均已使用统一 `.pui` 设计系统与语义类，无 Tailwind/PostCSS 配置或旧 utility 视觉类残留（`UI31-LEGACY-VISUAL` 验证）。
- 实际截图证据：`docs/screenshots/m15.5.2-stage3.1/`（27 路由 × 7 视口/主题组合 + 认证页 + 状态截图）。
