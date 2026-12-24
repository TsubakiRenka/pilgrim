# 编译及回归测试报告（M15.5.2 Stage 3.1）

运行环境：Linux VM，PostgreSQL 127.0.0.1:5432（隔离库），Node/pwsh 本地真实进程，Chromium `/usr/local/bin/chromium`；`DATABASE_URL` 各脚本独立空库，前端静态资源为最终 `apps/web/dist`（含 `host.css` 与 `ErrorText` 修正）。所有结果为本轮最终代码实际运行；原始日志归档于 `docs/m15.5.2-stage3.1/logs/`，JSON 报告位于 `docs/progress/`。

## 1. 结果汇总

| # | 命令 / 脚本 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | `npx tsc -p apps/web --noEmit` | PASS | 前端类型检查 0 error（`npm run build` 内联运行 `tsc --noEmit && vite build`） |
| 2 | `npm run build`（contracts + server + web） | PASS | 全部 workspace tsc + Vite 构建成功；`logs/build.log` |
| 3 | `npm test`（Vitest） | PASS | 43 个测试文件、438 个测试全部通过（48.24s）；`logs/unit-vitest.log` |
| 4 | `npm run replay` | PASS | `v03-phase6` 5/5 场景通过；`logs/replay.log` |
| 5 | `npm run test:e2e`（fresh DB `pilgrim_stage31_final_e2e`） | PASS | **93 项检查、0 失败**；axe 桌面 21 路由 0 违规、375px 聊天页 0 违规、无 pageerror、无 API 5xx；`logs/browser-e2e.log` |
| 6 | `node scripts/run-integration.mjs`（fresh DB `pilgrim_stage31_final_int`，`INTEGRATION_SKIP_BUILD=1`） | PASS | 全链路集成通过（含 setup/login、SSE/幂等、行动提案、Worker、M5.6/M6/M7/M8、导出/删除传播）；`logs/backend-integration.log` |
| 7 | `node scripts/m15.5.2-phase1-verify.mjs`（fresh DB） | PASS | **46/46** 第一阶段后端验收通过；`logs/phase1-verify.log` |
| 8 | `node scripts/m15.5.2-closeout-verify.mjs`（fresh DB） | PASS | **41/41** 收尾闭环通过（生活/成长/探索/日记、Mihomo 受控、OpenAI 兼容、预算审计）；`logs/closeout-verify.log` |
| 9 | `node scripts/m15.5.2-memory-quality-verify.mjs`（fresh DB） | PASS | **33/33** 长期记忆质量断言通过（FIX-050～056，MQ-050～056）；`logs/memory-quality-verify.log` |
| 10 | `node scripts/m15.5.2-plugin-permissions-verify.mjs`（fresh DB） | PASS | **20/20** 插件权限验证通过（FIX-057～065、EXTRA-diary-approval-version-http）；`logs/plugin-permissions-verify.log` |
| 11 | `node scripts/m15.5.2-stage3-integration-verify.mjs`（fresh DB） | PASS | **5/5** Stage 3 接口/派发/版本闭环通过；`logs/stage3-integration-verify.log` |
| 12 | `node scripts/m15.5.2-stage3.1-ui-full-verify.mjs`（fresh DB `pilgrim_stage31_uifull`，最终构建） | PASS | **9/9 checks、0 failed、202 张正式截图**；全 27 路由×7 视口/主题无溢出/异常/旧视觉类；错误/加载/禁用/权限状态均验证；`logs/ui-full-verify.log`、`docs/progress/m15.5.2-stage3.1-ui-full.json` |
| 13 | `node scripts/test-migration-0061-group-budget.mjs`（隔离库） | PASS | 旧库升级到 0061、历史 5 行/3634 tokens 保留、索引存在、回滚仅删除列/索引、重升级通过；`logs/migration-0061.log` |
| 14 | `bash scripts/restore-drill.sh`（隔离源库+恢复库） | PASS | `pg_dump`/`pg_restore` 恢复 133 张表，9 张关键表计数与源库一致，演练后已清理；`logs/restore-drill.log` |

## 2. 离线 HTML 预览（与正式工程分开统计）

| 命令 | 结果 | 说明 |
|---|---|---|
| `node ui-preview/contracts.mjs` | PASS | 设计隔离与适配检查通过（拦截网络请求 15 项检查）；设计目录无越界依赖 |
| `node ui-preview/build.mjs` | PASS | 重建 `ui-preview/index.html`（自包含离线文件，无外网请求） |
| `CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs` | PASS | **252 views / 76 screens / 24 actions / errors [] / different []**；`logs/ui-preview-verify.log`；`ui-preview/baseline/` 77 张基线未被覆盖 |

> 统计口径：`ui-preview` 的 252 视图/76 截图/24 交互属于**离线原型样例**，不抵扣正式工程测试；正式工程结果见第 1 节（93 项 E2E、202 张全路由运行截图等）。

## 3. 需求覆盖矩阵

| 验收要求 | 覆盖证据 |
|---|---|
| 完整 TypeScript 类型检查及正式工程构建 | 第 1、2 项；`npm run build` 三 workspace 全部 tsc/Vite 成功 |
| 全量单元测试、集成测试及端到端测试 | 第 3、5、6 项 + Phase1/Closeout/MQ/Plugin 专项（第 7～11 项） |
| FIX-001～065 逐项验收 | `05-fix-001-065-acceptance-matrix.md`；第 7～11 项重跑证据 |
| R01～R23 逐项关闭验证 | `06-r01-r23-review-closure-matrix.md`；全量回归 + UI 审计 |
| 全页面桌面/移动端视觉回归 | `04-ui-screenshot-catalog.md`：202 张、五视口、深浅主题；前后对照见 `03-before-after-screenshots.md` |
| 深浅色主题及响应式测试 | `UI31-ROUTES`（1440/390 双主题 + 1024/768/320 亮色）、`UI31-OVERFLOW`；e2e axe 检查 |
| 权限撤销、并发冲突、任务恢复及插件自动恢复 | 插件权限 20/20（FIX057/058/059/063/065、EXTRA 日记版本冲突）+ S3i 5/5（派发撤销/未配置失败不伪造 sent）+ Phase1 46/46（插件自动恢复/安装） |
| 第三方数据隔离与长期记忆质量回归 | 插件权限 FIX065-third-party-isolation/group-isolation（20/20）+ 记忆质量 33/33 全部通过 |
| 数据库迁移、备份及回滚测试 | 第 13、14 项（0061 升级/回滚/重升级；隔离库 dump/restore 计数校验） |
| 真实环境测试 | 真实 QQ OneBot、QQ 空间、B站账号/Cookie/写入、OpenAI、Mihomo 等 **BLOCKED/UNSUPPORTED**，未运行，未以模拟代替；见 `13-remaining-issues-design-diffs-and-blockers.md` |

## 4. 未执行/限制说明

- 未执行真实外部平台测试（环境/授权不可用，标 BLOCKED/UNSUPPORTED）。
- 未执行生产 NAS 部署/生产库备份恢复/生产数据清理；仅执行隔离库迁移/回滚与备份恢复演练。
- `scripts/verify.sh` 的全量聚合入口未整体重跑；已用上述专项脚本、构建、单测、E2E、UI 审计与迁移演练覆盖本次要求；Stage 3.1 没有新增迁移脚本。
- 未对 `m15.5.1-verify.mjs` 单独重跑（其覆盖项已包含在 `npm test`、Phase1、Closeout 与 UI 审计中）。
