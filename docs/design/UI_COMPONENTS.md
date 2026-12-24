# pilgrim UI 组件目录

公共基础控件位于 `apps/web/src/design/kit.tsx`，正式宿主统一通过 `apps/web/src/components/ui.tsx` facade 导出使用。页面以 `.pui` 包裹并由根节点设置 `data-theme`；`design/tokens.css` 与 `design/design.css` 是交付 UI 包原样冻结的标准样式，不直接修改；宿主增量样式置于 `apps/web/src/host.css`，纯布局工具类置于 `apps/web/src/design/layout.css`。原生 dialog 在包裹层内渲染。预览打开“离线预览 → 组件与页面样板”可查看天气插件扩展示例、禁用、繁忙、加载、空态、错误与无权限。

| 组件 | 输入及用途 | 约束 |
|---|---|---|
| Pilgrim | pathname、theme、toggle、data、port、state | 由已鉴权父组件提供。切换伙伴、会话时换 key。utility 和 extension 只供样板或受控扩展。 |
| PageTitle / Panel | title、description、action / children | 页面说明一行优先，标题与主动作互不挤压。 |
| Button / Tool | variant、busy / 图标、可访问标题 | 表单外默认为 button。危险操作二次确认。 |
| Field / Search | label、hint、单个原生输入框 / value、change、hint | Field 自动关联标签和说明。Search 默认过滤已加载数据。 |
| Status / State / Boundary | tone、label / kind、text、retry / state | 错误用 alert，空态不显示虚构数据。 |
| Modal / useAction | title、close、busy / confirm、modal | 通过 showModal 约束焦点。把 modal 渲染在当前详情之后，提交中禁重复点击。失败后重新读取再确认。 |
| Filter / Facts / List | 受控分类 / 标签值行 / Note 数组与渲染函数 | 按钮表示筛选，真实路由表示切页。不要把内部枚举当文案。 |
| PluginCard / PluginIcon | 通用插件卡片 / QQ、B站、普通图标 | 简单功能复用 PluginCard，双状态账号使用 Settings 中的插件布局。 |
| Picture / Library | 授权 Asset / 相册或媒体视图 | 音频视频使用浏览器播放器，文件提供下载，图片支持预览与重试。 |
| Chat | messages、limits、streaming、chatTools、send、stop | 保留原 SSE 控制器。最多 4 个附件，大小与类别按服务端返回值校验。 |
| Life / Journal / Memories | Topic、Diary、Memory | 数据映射在外部完成。禁止将原始日志直接用作正文。 |
| Plugins / Privacy / Preferences / NetworkPage | PageData、Port | 账号表单、安装、扫码、渠道、权限审批等由真实宿主提供。 |

纯布局工具与跨页布局原语（`split`/`grid2`/`grid3`/`cols-main`/`cols-2`/`cols-3`/`card-grid`/`cluster`/`between`/`inline-actions`/`panel-head`/`stack-*`/`span-all`）统一在 `apps/web/src/design/layout.css` 定义，新页面直接复用，不在 `host.css` 重复定义；宿主语义外观在 `host.css` 内按 `.pui` 作用域覆盖。

尺寸与颜色遵循 tokens.css、design.css，宿主增量在 host.css 内按 `.pui` 作用域覆盖：主色 #365fd5，正文 15px，消息 16px，手机消息 15px，辅助文字 13px，时间 12px。所有辅助信息必须有中文含义。Stage 3.1 已移除 Tailwind/PostCSS：不要再写旧 utility 视觉类，也不要新增第二套样式作用域。

### 宿主 facade 与共享状态（Stage 3.1 落地）

| 导出 | 用途 / 约定 |
|---|---|
| `PageTitle` / `Panel` / `Section` | 页面 title/description/actions 与卡片容器；语义类由 host.css 定义并走 token。 |
| `Button` / `IconButton` | 统一最小高度 40px（移动端 44px）；`variant="primary/danger/secondary"`；写操作保留 busy 态防重复提交。 |
| `Field` / `Input` / `Textarea` / `Select` | 原生控件统一 token 边框/焦点环/错误提示，标签与说明可访问关联。 |
| `Modal` | 基于原生 dialog；包含 `.modal-backdrop-hit` 外部点击关闭层；Esc/焦点/滚动锁定沿用原逻辑。 |
| `ErrorText` | `role="alert"`；网络失败统一中文提示并提示重试，Abort 显示超时提示，其余透传业务错误文案。 |
| `Empty` / `Spinner` / `StatusBadge` / `Tag` | 空、加载、状态标签与低对比度修复（`.tag`/`.tag-inline` 使用 muted/text color-mix 通过 axe）。 |
| `Tabs` | `aria-selected` 驱动，支持横向滚动与键盘方向键；业务按钮若既有 E2E 依赖 `role=button` 则使用 `aria-pressed` 而非 tab role。 |

所有正式页面公共组件映射见 `docs/m15.5.2-stage3.1/01-page-route-migration-matrix.md`。
