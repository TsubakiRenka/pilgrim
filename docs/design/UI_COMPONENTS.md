# pilgrim UI 组件目录

从 apps/web/src/design/kit.tsx 导入基础控件。Pilgrim 会加载 tokens.css 和 design.css。逐页迁移时也要加载这两份样式，并使用 .pui 包裹页面、设置 data-theme。原生 dialog 在包裹层内渲染。预览打开“离线预览 → 组件与页面样板”可查看天气插件扩展示例、禁用、繁忙、加载、空态、错误与无权限。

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

尺寸与颜色遵循 tokens.css、design.css。主色 #365fd5，正文 15px，消息 16px，手机消息 15px，辅助文字 13px，时间 12px。所有辅助信息必须有中文含义。对接 Tailwind 后检查 .line、.page、.body、.panel、.status 的样式优先级。
