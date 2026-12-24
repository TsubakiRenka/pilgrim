# Stage 3.1 原始测试日志与收尾复跑日志

> 补交说明：原 Stage 3.1 交付把日志放在 `docs/m15.5.2-stage3.1/logs/`，但仓库 `.gitignore` 忽略 `logs/` 与 `*.log`，因此旧源码 ZIP（`acf0556`/`93b174b`）未包含原始日志。本目录以 `.txt` 跟踪保存原始日志（未改写内容），并按收尾复跑结果单独存放，避免与旧结果混淆。

## Stage 3.1 原始运行（`stage3.1-original/`，实现提交 `acf0556` / 交付提交 `93b174b`）

| 文件 | 当时结果 |
|---|---|
| `stage3.1-original/build.txt` | `npm run build` PASS（contracts/server/web tsc + Vite） |
| `stage3.1-original/unit-vitest.txt` | Vitest 43 文件 / 438 测试通过 |
| `stage3.1-original/replay.txt` | `v03-phase6` 5/5 场景通过 |
| `stage3.1-original/browser-e2e.txt` | 浏览器 E2E 93 项检查 / 0 失败（axe、移动端、权限/插件/日记等） |
| `stage3.1-original/backend-integration.txt` | `scripts/run-integration.mjs` 全链路通过 |
| `stage3.1-original/phase1-verify.txt` | Phase1 46/46 |
| `stage3.1-original/closeout-verify.txt` | Closeout 41/41 |
| `stage3.1-original/memory-quality-verify.txt` | 长期记忆质量 33/33 |
| `stage3.1-original/plugin-permissions-verify.txt` | 插件权限 20/20 |
| `stage3.1-original/stage3-integration-verify.txt` | Stage3 接口/派发/版本 5/5 |
| `stage3.1-original/ui-full-verify.txt` | UI 全路由审计 9/9 checks、202 张截图 |
| `stage3.1-original/ui-preview-verify.txt` | 离线预览 252 views / 76 screens / 24 actions / 0 errors / 0 different |
| `stage3.1-original/migration-0061.txt` | 0061 迁移升级/回滚/重升级通过 |
| `stage3.1-original/restore-drill.txt` | 隔离库 dump/restore 133 张表、9 张关键表计数一致 |

## Stage 3.1 收尾复跑（`closeout/`，2026-12-25，仅本地隔离环境）

| 文件 | 本轮结果 |
|---|---|
| `closeout/build.txt` | `npm run build` PASS（contracts/server/web tsc + Vite） |
| `closeout/unit-vitest.txt` | Vitest 44 文件 / 441 测试通过（新增 `chat-drafts.test.ts` 3 项） |
| `closeout/replay.txt` | `v03-phase6` 5/5 场景通过 |
| `closeout/browser-e2e.txt` | 浏览器 E2E **94 项检查 / 0 失败**（新增 R09 Chat 输入框草稿真实页面切换/重载/伙伴与用户隔离/退出清理；axe 桌面 21 路由 0 违规、375px 聊天页 0 违规） |
| `closeout/backend-integration.txt` | `scripts/run-integration.mjs` 全链路集成复跑（后端未改，作为回归保护） |
| `closeout/ui-full-verify.txt` | UI 全路由审计 **11/11 checks、0 failed、295 张截图**（27 路由 × 10 视口/主题组合 = 270，含 1024/768/320 深色 81；认证页五视口双主题；插件卡片文案/高级说明检查） |
| `closeout/ui-preview-verify.txt` | 离线预览 **252 views / 76 screens / 24 actions / errors [] / different []**，`ui-preview/baseline/` 77 张未覆盖 |

对应 JSON 报告：`docs/progress/m15.5.2-stage3.1-ui-full.json`、`docs/progress/m15.5.2-stage3.1-closeout-e2e.json`，以及原专项 `docs/progress/m15.5.2-*.json`。

## 外部环境边界

真实 QQ OneBot、QQ 空间、B 站真实账号/写操作、OpenAI、Mihomo、真实第三方插件容器在本轮隔离环境中仍为 **BLOCKED / UNSUPPORTED**，以上日志全部是本地/隔离环境真实运行结果，不代表真实平台验收。
