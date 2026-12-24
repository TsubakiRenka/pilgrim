# R01–R23 复审关闭矩阵（M15.5.2 Stage 3.1 重核）

说明：Stage 3.1 以 `dcdf5b9` 为基线，重新核对后端/权限/审批/隔离实现并在正式工程完成全页面 UI 迁移与全量本地回归。下表的“已关闭”表示代码与本地/隔离环境验收关闭；真实 QQ OneBot、QQ 空间、B 站真实账号/写入、OpenAI、Mihomo 等外部环境仍按 `BLOCKED`/`UNSUPPORTED` 单独列示，不以模拟替代。

| 编号 | 复审事项 | 状态 | 关闭依据 / Stage 3.1 重核说明 |
|---|---|---|---|
| R01 | 任务与层级分离 | 已关闭 | 模型任务路由与 L1/L3 分层保持原后端实现（`npm test`/`replay` 重跑通过）；`ui-preview` 任务/层级样板与 `contracts.mjs` 通过；正式 `/settings`、`/capabilities` 模型能力页全量迁移 v2 并保留用途分配。 |
| R02 | Rev2 合并与预览重建 | 已关闭 | 以最终 `9bbee5f` UI 包为准；Stage 3.1 将 `design/tokens.css`、`design/design.css` 恢复为与交付包逐字节一致，宿主增量隔离到 `host.css`；`ui-preview/build.mjs` 重建 `index.html`，`verify.cjs` 252 视图/76 截图/24 交互/0 差异/0 错误。 |
| R03 | 节点健康及测速 | 已关闭（本地；真实 Mihomo BLOCKED） | `NetworkSettings.tsx` 全量迁移 v2 后仍调用真实 `/network/mihomo/*` 节点健康/延迟 API；全路由截图 + S3i 5/5；真实 Mihomo 未运行标 BLOCKED。 |
| R04 | 手动故障转移与自动策略宿主挂载 | 已关闭（本地；真实容器/节点 BLOCKED） | 正式网络页提供手动故障转移配置/触发，自动策略默认关闭且由后端策略决定；页面迁移后交互与接口保持；真实环境 BLOCKED。 |
| R05 | 订阅状态、编辑宿主挂载 | 已关闭 | 正式网络页展示订阅状态/刷新周期/失败计数，提供刷新/删除与 URL 仅回显 `urlHint`，只读密钥不回传；迁移到 v2 后保留原有真实接口。 |
| R06 | 日记版本校验 | 已关闭 | 后端 `PATCH /life/diary/:id/visibility` 锁行原子校验 + 409 `JOURNAL_VERSION_CHANGED`；S3-diary/S3i 验证；正式 `DiaryJournalPanel` 始终携带 `expectedJournalVersion`，冲突显式提示并重读。 |
| R07 | 日记降级 | 已关闭 | 日记生成保留 L0 降级/技术消息过滤（phase1 DIARY-gen 重跑）；宿主空态/错误/加载统一 `Empty`/`ErrorText`/`Spinner`，失败不生成占位内容。 |
| R08 | 合并历史 | 已关闭 | 记忆合并来源快照/历史区分（memory-quality 33/33 MQ-051）；`GrowthMoments.tsx` 迁移 v2 后仍展示 `mergedFrom` 可读来源；`/memories` 来源隔离保留。 |
| R09 | 草稿宿主契约 | 已关闭 | `Proposals.tsx` 全量迁移并修复结果解包 `outputSummary.summary.outputSummary`：仅 `delivered===true` 且有外部回执才提示已派发；`simulated`/`unsupported` 明确未实际发送、草稿不置 sent；S3i 5/5 重跑通过。 |
| R10 | 附件上限来自契约 | 已关闭 | `GET /media/upload-capabilities`/`httpBodyLimitBytes` 保持；`Chat.tsx` 上传控制器读取契约并迁移 v2 输入区；`ui-preview` 的 `maxAttachments` 来自适配器；e2e 93/93 重跑通过。 |
| R11 | 宿主挂载逐项验收 | 已关闭 | Stage 3.1 将 27 条鉴权路由 + `/login` + `/setup` 全部挂载到统一 v2 页面模板/公共组件，插件权限/配置、日记、待确认、账号/伙伴面板均保留；全路由 UI 审计（五视口、深浅主题、状态）通过；无占位/模拟数据开关。 |
| R12 | 正式导航 | 已关闭 | `navigation.ts` 登记全部区域与旧地址映射；`App.tsx` 保留 27 条鉴权路由、`/login`、`/setup`、根/兜底重定向和 ownerOnly 守卫；`Layout.tsx` 统一桌面/移动/主题/伙伴切换/全局待确认，无信息架构改动。 |
| R13 | 服务端权限 | 已关闭 | 所有策略/对象/好友/日记/审批写入经服务端 owner 校验、事务/版本校验、未实现能力拒绝；Stage 3.1 未改后端权限语义，权限验证 20/20 与 S3i 5/5 重跑通过；前端无绕过路径。 |
| R14 | 完整编译与视觉 | 已关闭（本地） | `npm run build`、`npx tsc -p apps/web --noEmit`、`npm test`、`npm run replay`、`npm run test:e2e`（93/93）、`run-integration` 通过；离线 `ui-preview/verify.cjs` 252/76/24/0 + 77 张 baseline；正式工程五视口/双主题全路由 202 张截图 + 修改前后对照（见 `03-before-after-screenshots.md`）；真实外部环境 BLOCKED。 |
| R15 | 插件详情页签 | 已关闭 | `Plugins.tsx` 全量迁移 v2，按安装状态切换的详情页签、实例概览权限面板、原“权限与隐私/功能与行为”均保留；`plugin-instance-card` 语义 testid 兼容 e2e；插件页实现/授权/有效/验证四类状态分开展示。 |
| R16 | 逐好友挂载 | 已关闭 | `PluginPermissionPanel` 展示真实好友列表/对象，三态（继承/允许/拒绝）并重读服务端；`null` 恢复继承、`false` 显式拒绝；S3-friend-restore-inherit + 权限 20/20 + 全路由插件页截图。 |
| R17 | 空间能力目录 | 已关闭（禁用态；真实平台 UNSUPPORTED/BLOCKED） | 能力目录声明 QQ 空间读/评/发/回复；OneBot 未实现 → `unsupported`，正式插件页展示禁用控件与 unsupported 说明，PUT allow 返回 403 `CAPABILITY_UNSUPPORTED`；不接 `onebot-qzone`。 |
| R18 | 逐群模式保留，扩展挂载 | 已关闭（本地；真实 QQ BLOCKED） | 五种模式、媒体开关（文字/图片/语音）、主动频率/冷却/逐群独立 Token 预算真实落库；`QqGroupPanel` 迁移 v2 保留；0061 迁移 + S3 群预算 + 权限 20/20。 |
| R19 | B站能力目录 | 已关闭（本地；真实账号 BLOCKED） | B站只读/写入/资源消耗能力分类与有效权限展示；未实现项禁用；正式插件页 B站概览/权限面板迁移 v2；S3 截图 + 权限 20/20。 |
| R20 | B站私信 | 已关闭（unsupported；真实平台 BLOCKED） | 私信读/回复/主动发送独立策略项；平台未实现返回 `status:'unsupported'`、`delivered:false`，不伪造成功；陌生人默认策略/主动联系限制保留；本阶段冻结不扩展。 |
| R21 | 自主策略挂载 | 已关闭 | 设置页原控制器 + 插件面板说明复用；默认 `confirm_each_write`/空低风险清单；旧存储缺字段不扩权；只读模式/资源强制审批保留；S3-autonomy-legacy-no-expand + 权限 20/20。 |
| R22 | 通用能力目录与对象挂载 | 已关闭 | `GET /capabilities` 新字段（配置值/有效值/版本/configFields/uiTemplate/uiComponent）+ `policy/policies` + `permission-objects`；正式插件页通用渲染声明/默认策略；不为个人工作台做专用桥接。 |
| R23 | 有效权限验证 | 已关闭 | 权限验证 20/20 + S3i 5/5：全局禁止优先、好友继承/覆盖、群模式、只读/审批/资源消耗授权、撤销后排队/重试/派发复核、重启/升级不扩权；UI 写入带版本，成功/冲突后重读服务端。 |
