# R01–R23 复审关闭矩阵（第三阶段）

| 编号 | 复审事项 | 状态 | 关闭依据/说明 |
|---|---|---|---|
| R01 | 任务与层级分离 | 已关闭 | 模型任务路由与 L1/L3 分层保持原实现；`ui-preview` 任务/层级样板与 `contracts.mjs` 通过；正式既有模型能力页保留 |
| R02 | Rev2 合并且预览重建 | 已关闭 | 以最终 `9bbee5f` UI 包为准，不再合并旧包；`ui-preview/build.mjs` 已重建 `index.html`（约 263KB） |
| R03 | 节点健康及测速 | 已关闭 | `NetworkSettings.tsx` 调用真实 `/network/mihomo/*` 节点健康/延迟 API；离线预览样板通过；真实 Mihomo BLOCKED |
| R04 | 手动故障转移与自动策略宿主挂载 | 已关闭 | 正式网络页提供手动故障转移配置/触发；自动策略默认关闭且由后端策略决定；真实容器/节点 BLOCKED |
| R05 | 订阅状态、编辑宿主挂载 | 已关闭 | 正式网络页展示订阅状态/刷新周期/失败计数，提供刷新/删除与 URL 仅回显 `urlHint`；写入只读密钥不回传 |
| R06 | 日记版本校验待后端 | 已关闭 | 后端 `PATCH /life/diary/:id/visibility` 原子版本校验 + 409 `JOURNAL_VERSION_CHANGED`；S3-diary 验证；前端始终携带 `expectedJournalVersion` |
| R07 | 日记降级 | 已关闭 | 日记生成保留 L0 降级/技术消息过滤（phase1 DIARY-gen）；宿主列表空态与失败重试不生成占位内容 |
| R08 | 合并历史 | 已关闭 | 记忆合并来源快照/历史区别（memory-quality 33/33 MQ-051）；成长瞬间展示 `mergedFrom` 可读来源 |
| R09 | 草稿宿主契约 | 已关闭 | `Proposals.tsx` 草稿执行结果按真实回执渲染：`delivered===true && externalMessageId` 才提示已派发；unsupported 明确未发送；失败不伪造 sent |
| R10 | 附件上限来自契约 | 已关闭 | 既有 `GET /media/upload-capabilities`/`httpBodyLimitBytes` 保持；正式 Chat 上传控制器读取契约；离线预览 `maxAttachments` 来自适配器 |
| R11 | 宿主挂载逐项验收 | 已关闭 | 新页面/插件面板/日记面板/待确认卡片全部挂载正式路由；S3 UI 9/9 PASS，8 张正式截图；无占位/模拟数据开关 |
| R12 | 正式导航 | 已关闭 | `navigation.ts` 登记 `/growth/moments`、`/settings/network` 与旧地址映射；`App.tsx` 注册正式路由/owner 守卫 |
| R13 | 服务端权限 | 已关闭 | 所有策略/对象/好友写入经服务端 owner 校验、版本校验、未实现能力拒绝；前端无绕过路径 |
| R14 | 完整编译与视觉 | 已关闭（本地） | `npm run build`、三套 tsc、`ui-preview` verify 252/76/24/0、contracts 通过、77 张 baseline、正式 8 张截图；全量旧页面像素级回归未覆盖（见剩余问题） |
| R15 | 插件详情页签 | 已关闭 | 正式 Plugins 详情页签保留并按安装状态切换；新增权限面板位于实例概览，原“权限与隐私/功能与行为”页签未删除 |
| R16 | 逐好友挂载 | 已关闭 | `PluginPermissionPanel` 展示真实好友列表/对象，支持三态（继承/允许/拒绝）并重读服务端；S3-friend-restore-inherit + UI-S3-01 |
| R17 | 空间能力目录 | 已关闭（禁用态） | 能力目录声明 QQ 空间读/评/发/回复；OneBot 未实现 → `unsupported`，UI 禁用不可开启；不接 onebot-qzone |
| R18 | 逐群模式保留，扩展挂载 | 已关闭 | 五模式、媒体开关、主动频率/冷却/独立 Token 预算真实落库；`QqGroupPanel` 保留；0061 + S3 UI-01 |
| R19 | B站能力目录 | 已关闭 | B站只读/写入/资源能力分类与有效权限展示；未实现项禁用；S3 UI-03 + 20/20 |
| R20 | B站私信 | 已关闭（unsupported） | 私信读/回复/主动发送独立策略项；平台未实现返回 `unsupported`/`delivered:false`，不伪造成功；冻结不扩展 |
| R21 | 自主策略挂载 | 已关闭 | 设置页原控制器 + 插件面板说明复用；默认 `confirm_each_write`/空低风险清单；旧存储缺字段不扩权；S3-autonomy-legacy-no-expand |
| R22 | 通用能力目录与对象挂载 | 已关闭 | `GET /capabilities` 新字段 + `policy/policies` + `permission-objects`；通用插件渲染声明/默认策略；不提供个人工作台专用桥接 |
| R23 | 有效权限验证 | 已关闭 | 20/20 + S3 5/5：全局拒绝优先、好友继承/覆盖、群模式、只读/审批/资源、撤销后排队/重试/派发复核；UI 写入后重读服务端 |
