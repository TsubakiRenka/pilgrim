# pilgrim · 项目负责人交接指令

开发 Agent 请先阅读 [PILGRIM-REPAIR.md](PILGRIM-REPAIR.md)。

1. **将项目名称和软件名称统一修改为小写 `pilgrim`。** 将本包的改名差异合并到实际开发分支，在根包、工作区、网页标题、登录和初始化、主界面、关于页、PWA、导出下载名、文档与新部署配置逐项核实。已有同等改动时直接验证。远端仓库名称和 NAS 实例属于单独的运维项，按指引报告实际状态。
2. 保留用户定义的伙伴名称、身份快照、单一长期主对话及场合隔离。旧数据库、部署 ID、密钥、数据目录、Cookie、插件协议与数据库锁键不得批量替换。不要用本包直接覆盖更新过的工作树。
3. 按 A2、A1、A4、A7、A3、A5、A6 修复。将改名与业务修复分开提交。保留 M0–M8 进度与原验收覆盖。每批先复现，再提交修改和复测证据。不得改写已执行的迁移，不得启用 0028 草稿。
4. 将 scripts/pilgrim-regression.mjs 接入独立空库测试。保留原集成脚本，补齐实际审批结果、回滚、反馈、轮次、失败重放和下一轮上下文断言。回报每批修改、数据影响、回退方式和剩余问题。没有全部通过前，保持开发状态。

## M15.5.2 以后的 Web 改动

先读 docs/design/UI_STANDARD.md 及同目录组件、模板和扩展手册。优先复用 apps/web/src/design。所有变更保留鉴权、主对话、可见域、撤权、旧地址与审批。ui-preview 只用于演示和测试，禁止作为生产数据来源。按 ui-preview/contracts.mjs 和 verify.cjs 验证样板，再验证真实集成页。报告列出交互路径、截图差异、接口证据、未测项与回退点。未经评审不要用新图覆盖旧基准。

## M15.5.2 Stage 3.1 正式 UI 集成约定

- 自 Stage 3.1 起，正式工程所有用户可见页面、弹窗、全局导航和状态均由交付的 Pilgrim UI v2 设计系统统一渲染：根节点 `.pui`，公共组件 `apps/web/src/design/kit.tsx` 与宿主 facade `apps/web/src/components/ui.tsx`，语义样式 `apps/web/src/host.css`，布局 utility `apps/web/src/design/layout.css`。`design/tokens.css` 与 `design/design.css` 保持与交付 UI 包逐字节一致；`layout.css` 只允许布局类工具，禁止颜色/圆角/阴影/表面。已彻底移除 Tailwind/PostCSS，禁止重新引入或写旧 utility 视觉类，禁止形成第二套长期 UI 体系。
- 新增页面直接复用 `design/` 公共组件、`design/layout.css` 的布局工具/原语与 `host.css` 语义类；`host.css` 不得再重复定义 layout utility 或另建第二套视觉层。
- 保留既有 API、业务控制器、状态管理、权限、文案语义与信息架构；不得删除/隐藏既有功能，不得用模拟数据、无效开关或占位页冒充正式能力。插件未实现能力保持禁用并明确标注；权限/策略/日记/审批写入必须带服务端版本并处理 409 冲突，成功后重读服务端。
- 插件卡片/普通页面先用简明用户目标与授权范围描述；协议、网关、适配器、验证边界等实现细节放入可展开“高级说明”或开发者信息。Chat 等输入框草稿需要持久化时，按 `userId + agentId` 隔离存储并在退出登录/401 时清理，不持久化失效的本地附件预览（参考 `apps/web/src/lib/chat-drafts.ts`）。
- 正式宿主挂载覆盖 `App.tsx` 全部 27 条鉴权路由与 `/login`、`/setup`：Chat、Growth/Diary/Moments、Knowledge、Cognition（兴趣/目标/关系）、SharedMemories（记忆/经历/相册）、Proposals 待确认中心、Governance（consents/actions/privacy/audit/todos）、Settings/System/Network/Media/Capabilities/Plugins/Channels 等；逐路由证据见 `docs/m15.5.2-stage3.1/01-page-route-migration-matrix.md`。
- 权限界面必须区分“功能已实现 / 平台支持 / 用户授权 / 当前有效 / 真实环境验证”五维状态；真实 QQ 空间、B站私信、投币、动态发布保持 unsupported/禁用，不接 `onebot-qzone`，不启动 M15.6；真实平台未验收项在文档中标注 BLOCKED，模拟测试不得冒充真实平台验收。
- 验证基线：正式工程执行 `npx tsc -p apps/web --noEmit`、`npm run build`、`npm test`、`npm run replay`、`npm run test:e2e`、`scripts/run-integration.mjs`、`scripts/m15.5.2-stage3.1-ui-full-verify.mjs` 等；全路由 UI 审计覆盖 1440/1024/768/390/320 五视口 × 深浅双主题（10 组合）与 1024/768/320 深色专项检查。离线预览 `ui-preview/build.mjs`/`contracts.mjs`/`verify.cjs` 的 252 视图/76 截图/24 交互与正式工程测试分别统计；未经评审不得用 `--write` 覆盖 `ui-preview/baseline/`。
- Stage 3.1 交付索引：`docs/m15.5.2-stage3.1/README.md`（收尾增量见 `14-stage3.1-closeout-incremental-report.md`，原始测试日志在 `test-logs/`）；回滚点 `rollback/m15.5.2-stage3.1-baseline-dcdf5b9`（`dcdf5b9`）。阶段三历史报告保留于 `docs/m15.5.2-stage3/`，不再代表当前 UI 状态。
