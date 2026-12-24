# M15.5.2 Stage 3.1 · 正式工程 UI 全面集成收尾交付索引（含最终小型收尾）

- 开发基线：`dcdf5b9`（保留全部 Stage 3 后端修复）；回滚 tag：`rollback/m15.5.2-stage3.1-baseline-dcdf5b9`
- 工作分支：`feat/m15.5.2-stage3.1`（仅本地提交，未推送 GitHub、未合并 main、未部署 NAS）
- 时间：2026-12-25（UTC+8）
- 目标/结论：以交付的 Pilgrim UI v2 设计系统为唯一体系，已完成正式工程全部 27 条鉴权路由 + `/login` + `/setup` 及全局导航/弹窗/通知/状态迁移，彻底移除 Tailwind/PostCSS，保留全部业务 API/控制器/权限/真实功能；2026-12-25 完成最终小型收尾（Chat 输入框草稿持久化/隔离/退出清理、R09 重核、1024/768/320 深色正式页面、QQ/B站卡片简明描述与高级说明、原始测试日志补交、host.css 复用整理与五视口双主题重跑），实现提交 `42ff520a935f7c6576e56121d179b003bec146f8ffc39f35a6791aaca3e9a41b`；本地编译、单测、E2E、专项后端验收、全路由 UI 审计、迁移/备份恢复演练完成；真实外部平台验证按 BLOCKED/UNSUPPORTED 如实列示；最终源码/功能/视觉复审交由 ChatGPT。

## 交付物索引

| 文档 | 内容 |
|---|---|
| `01-page-route-migration-matrix.md` | 全部正式页面与 27+2 路由迁移矩阵（当前路径/交付设计组件/既有业务/迁移内容/实际文件/验收状态） |
| `02-ui-full-integration-report.md` | 正式前后端/UI 全面集成报告、架构边界、真缺陷修复、测试隔离说明 |
| `03-before-after-screenshots.md` | 修改前后截图对照说明（54 组同路由同视口 + 2 张联系表） |
| `04-ui-screenshot-catalog.md` | 正式工程全页面运行截图目录与 11 项 UI 审计证据（295 张，含 1024/768/320 深色） |
| `05-fix-001-065-acceptance-matrix.md` | FIX-001～065 逐项验收矩阵（Stage 3.1 重核） |
| `06-r01-r23-review-closure-matrix.md` | R01～R23 复审关闭矩阵（Stage 3.1 重核） |
| `07-build-and-test-report.md` | 完整编译、类型检查、单元/集成/E2E/专项验证、迁移/恢复演练报告（收尾复跑 + Stage 3.1 原始归档，离线与正式分开统计） |
| `08-api-delta-and-compatibility.md` | API 变更及兼容性说明（Stage 3.1 无后端 API 破坏性变更） |
| `09-plugin-capability-permission-matrix.md` | 插件能力与权限矩阵（五维状态） |
| `10-qq-bilibili-platform-support.md` | QQ、B 站实际支持能力清单（冻结态） |
| `11-data-migration-and-rollback.md` | 数据迁移、回滚与 Stage 3.1 无新增迁移说明 |
| `12-updated-ui-spec-and-component-guide.md` | 更新后的长期 UI 设计规范及组件开发指南索引 |
| `13-remaining-issues-design-diffs-and-blockers.md` | 剩余问题、设计差异（含原因）及 BLOCKED/UNSUPPORTED 清单 |
| `14-stage3.1-closeout-incremental-report.md` | Stage 3.1 最终小型收尾增量修复报告（草稿/R09/深色小视口/插件文案/host.css/测试证据） |
| `test-logs/` | 已跟踪原始测试日志补交：`stage3.1-original/`（14 份原日志）+ `closeout/`（7 份收尾复跑日志）+ `README.md` 索引 |
| `DELIVERY.md` | 本地提交、源码 ZIP、校验值与交付说明 |

## 关键运行产物

- 正式工程全页面运行截图：`docs/screenshots/m15.5.2-stage3.1/`（295 张，五视口 × 深浅双主题 + 认证页 + 5 种状态）
- 修改前后对照：`docs/screenshots/m15.5.2-stage3.1-compare/`（before/after 各 54 张 + `contact-1440.png`、`contact-390.png`）
- 离线 HTML 交互预览：`ui-preview/index.html`（已重建；`ui-preview/baseline/` 77 张未覆盖）
- UI 全路由审计报告：`docs/progress/m15.5.2-stage3.1-ui-full.json`（11/11、295 张）
- 收尾 E2E 报告：`docs/progress/m15.5.2-stage3.1-closeout-e2e.json`（94/94，含 R09）
- 原始/收尾日志索引：`docs/m15.5.2-stage3.1/test-logs/README.md`
- 专项/后端报告：`docs/progress/m15.5.2-{phase1-verify,closeout-verify,memory-quality-verify,plugin-permissions-verify,stage3-integration-verify}.json`
- 长期规范：`AGENTS.md`、`docs/design/UI_STANDARD.md`、`UI_COMPONENTS.md`、`UI_PAGE_PATTERNS.md`、`UI_EXTENSION_GUIDE.md`
- 新验证脚本：`scripts/m15.5.2-stage3.1-ui-full-verify.mjs`
