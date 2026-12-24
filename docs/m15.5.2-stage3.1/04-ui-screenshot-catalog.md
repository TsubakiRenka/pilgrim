# 正式工程全页面运行截图目录（M15.5.2 Stage 3.1）

截图均由正式工程 `apps/web/dist` + 真实本地 API/Worker + 隔离 PostgreSQL 数据库（`pilgrim_stage31_uifull`）运行生成，脚本 `scripts/m15.5.2-stage3.1-ui-full-verify.mjs`；报告：`docs/progress/m15.5.2-stage3.1-ui-full.json`（`checks=9, failed=0, shots=202`）。离线 HTML 预览的 76 张基线截图另存放于 `ui-preview/baseline/`，不混入本统计。

## 统计

| 目录 | 视口/主题 | 张数 | 说明 |
|---|---|---:|---|
| `docs/screenshots/m15.5.2-stage3.1/light-1440` | 1440×900 亮色 | 29 | 27 鉴权路由 + `/login` + `/setup` |
| `docs/screenshots/m15.5.2-stage3.1/dark-1440` | 1440×900 深色 | 29 | 27 鉴权路由 + 2 认证页 |
| `docs/screenshots/m15.5.2-stage3.1/light-390` | 390×844 亮色 | 29 | 27 鉴权路由 + 2 认证页 |
| `docs/screenshots/m15.5.2-stage3.1/dark-390` | 390×844 深色 | 29 | 27 鉴权路由 + 2 认证页 |
| `docs/screenshots/m15.5.2-stage3.1/light-1024` | 1024×768 亮色 | 27 | 27 鉴权路由 |
| `docs/screenshots/m15.5.2-stage3.1/light-768` | 768×1024 亮色 | 27 | 27 鉴权路由 |
| `docs/screenshots/m15.5.2-stage3.1/light-320` | 320×720 亮色 | 27 | 27 鉴权路由 |
| `docs/screenshots/m15.5.2-stage3.1/state-disabled` | 390 状态 | 1 | 插件页 B 站 unsupported 禁用控件 |
| `docs/screenshots/m15.5.2-stage3.1/state-empty` | 390 状态 | 1 | 相册空态 |
| `docs/screenshots/m15.5.2-stage3.1/state-error` | 390 状态 | 1 | 记忆接口失败中文错误态 |
| `docs/screenshots/m15.5.2-stage3.1/state-loading` | 390 状态 | 1 | 记忆接口延迟加载态 |
| `docs/screenshots/m15.5.2-stage3.1/state-permission` | 390 状态 | 1 | 成员访问 owner-only `/settings` 无权限态 |
| **合计** | — | **202** | 正式工程实际运行截图 |

27 条鉴权路由文件名：`actions`、`audit`、`capabilities`、`channels`、`chat`、`companion`、`consents`、`goals`、`growth`、`growth-diary`、`growth-moments`、`interests`、`knowledge`、`memories`、`memories-album`、`memories-experiences`、`ops`、`partners`、`plugins`、`privacy`、`proposals`、`relationship`、`settings`、`settings-media`、`settings-network`、`system`、`todos`；认证页：`auth-login`、`auth-setup`。

## 自动检查（9/9 PASS）

| 检查 ID | 结果 | 证据摘要 |
|---|---|---|
| `UI31-ROUTES` | PASS | 27 路由 × 7 视口/主题组合 = 189 次主路由审计，截图完整 |
| `UI31-OVERFLOW` | PASS | 所有路由/视口/主题无文档或主容器横向溢出 |
| `UI31-ERRORS` | PASS | 无页面异常/白屏/错误边界 |
| `UI31-LEGACY-VISUAL` | PASS | 无旧 Tailwind 背景/文字/边框/阴影 utility 视觉类残留 |
| `UI31-STATE-PERMISSION` | PASS | 成员访问 owner-only `/settings` 显示无权限说明（`owner-only-denied`） |
| `UI31-STATE-DISABLED` | PASS | `/plugins?plugin=bilibili&tab=overview` 存在真实禁用控件并明确标注 unsupported/未实现 |
| `UI31-STATE-ERROR` | PASS | 拦截 `/api/memories` 失败时显示“网络异常：读取失败，请检查连接后重试。”，非白屏 |
| `UI31-STATE-LOADING` | PASS | `/api/memories` 延迟时显示加载态 |
| `UI31-PAGEERRORS` | PASS | 全流程无未捕获前端异常 |

## 修改前后对照

54 组同路由/同视口前后截图与 12 个关键页并排联系表见 `docs/screenshots/m15.5.2-stage3.1-compare/`，说明见 `03-before-after-screenshots.md`。
