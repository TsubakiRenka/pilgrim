# M15.5.2 第三阶段 · 正式前后端集成交付索引

- 分支：`feat/m15.5.2`（本地开发；完成后按用户追加授权合并 `main`、推送 GitHub、更新 NAS）
- 后端基线：`9bbee5f`；回滚点：`rollback/m15.5.2-stage3-baseline-9bbee5f`
- UI 基线：`pilgrim_M15.5.2_UI_9bbee5f_integration.zip`（最终 UI 包，取代旧分包/Rev.2/FINAL_candidate）
- 范围：FIX-001～065、UI-01～07、R01～R23（说明：原始清单未定义 FIX-047～049；实际编号为 001～046、050～065，共 62 项）
- 结论：正式工程已完成设计系统/规范/离线预览合入、新增真实宿主页面与插件权限面板、遗留后端修复及全量本地回归；真实 QQ OneBot、B站账号/写入、OpenAI、Mihomo、NAS 外部环境验收按 **BLOCKED/UNSUPPORTED** 如实标注，未以模拟结果冒充真实平台。

## 交付物

| 文档 | 内容 |
|---|---|
| `01-frontend-backend-integration-report.md` | 正式前后端集成报告、UI-01～07 验收 |
| `02-fix-001-065-acceptance-matrix.md` | FIX-001～065 逐项验收矩阵 |
| `03-r01-r23-review-closure-matrix.md` | R01～R23 复审关闭矩阵 |
| `04-api-delta-and-compatibility.md` | API 契约增量、错误码、向后兼容说明 |
| `05-build-and-test-report.md` | 编译、类型检查、单测、集成、浏览器、视觉回归证据 |
| `06-plugin-capability-permission-matrix.md` | 插件能力与权限矩阵（五维状态） |
| `07-qq-bilibili-platform-support.md` | QQ、B站实际支持能力清单 |
| `08-data-migration-and-rollback.md` | 0061 迁移、备份与回滚说明 |
| `09-remaining-issues-and-blockers.md` | 剩余问题与真实环境阻塞清单 |
| `10-ui-design-spec-and-component-guide.md` | 长期 UI 规范/组件开发指南与正式宿主映射 |
| `DELIVERY.md` | 本地提交、ZIP、校验值与交付说明（提交后生成） |

## 关键运行产物

- 离线交互预览：仓库根 `ui-preview/index.html`（重建，支持 #/growth/diary、#/plugins、#/settings/network、#/moments/register、#/memories、#/guide 等）
- 视觉基线：`ui-preview/baseline/`（77 张）
- 正式工程截图：`docs/screenshots/m15.5.2-stage3/`（8 张，桌面/移动/深色）
- 报告 JSON：`docs/progress/m15.5.2-stage3-integration-verify.json`、`docs/progress/m15.5.2-stage3-ui.json`、`docs/progress/m15.5.2-plugin-permissions-verify.json`
