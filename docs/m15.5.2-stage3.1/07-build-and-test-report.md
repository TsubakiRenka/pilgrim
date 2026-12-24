# 编译及回归测试报告（M15.5.2 Stage 3.1 + 收尾复跑）

运行环境：Linux VM，PostgreSQL 127.0.0.1:5432（隔离空库），Node 本地真实进程，Chromium `/usr/local/bin/chromium`；`DATABASE_URL` 各脚本独立空库，正式前端静态资源为最终 `apps/web/dist`（含收尾后的 `host.css`/`layout.css`/`Chat.tsx`/`Plugins.tsx`/`auth.tsx`）。本报告第 1 节为 2026-12-25 Stage 3.1 收尾后的最新复跑结果，第 2 节为 Stage 3.1 原始专项结果（本轮未改后端，原始日志补交归档）。所有日志均保存在已跟踪的 `docs/m15.5.2-stage3.1/test-logs/`（`closeout/*.txt` 与 `stage3.1-original/*.txt`），JSON 报告位于 `docs/progress/`。

## 1. Stage 3.1 收尾复跑结果（最新）

| # | 命令 / 脚本 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | `npm run build`（contracts + server + web，含 `tsc -p apps/web --noEmit`） | PASS | 全部 workspace TypeScript 类型检查 + Vite 构建成功，0 error；`test-logs/closeout/build.txt` |
| 2 | `npm test`（Vitest） | PASS | **44 个测试文件、441 个测试全部通过**（49.29s）；新增 `apps/server/test/unit/chat-drafts.test.ts` 3 项（按用户+伙伴隔离、退出清理保留偏好、localStorage 不可用降级）；`test-logs/closeout/unit-vitest.txt` |
| 3 | `npm run replay` | PASS | `v03-phase6` 5/5 场景通过（identity-memory-goal、relationship、channel-cost、operation-r2-ssrf、deletion-retention）；`test-logs/closeout/replay.txt` |
| 4 | `node scripts/e2e-browser.mjs`（fresh DB `pilgrim_stage31_closeout_e2e`） | PASS | **94 项检查、0 失败**；新增 R09 真实页面切换回归：Chat 输入框草稿离开 `/chat`（点击 sidebar 四区导航）再返回、整页 reload 保留、伙伴 A/B 双向切换隔离、localStorage 键含 userId+agentId、退出登录清空草稿键且重新登录不恢复、成员账号使用自身 userId 槽位且退出清空；axe 桌面 21 路由 0 违规、375px 聊天页 0 违规、无 pageerror、无 API 5xx；`test-logs/closeout/browser-e2e.txt`、`docs/progress/m15.5.2-stage3.1-closeout-e2e.json` |
| 5 | `node scripts/run-integration.mjs`（fresh DB `pilgrim_stage31_closeout_int`，`INTEGRATION_SKIP_BUILD=1`） | PASS | 全链路集成回归通过（setup/login、SSE/幂等、行动提案执行/冲突、Worker outbox/Job、反馈闭环、M6 自主性、M7 能力中心、M8 伙伴/人设/记忆/导出/删除传播）；`test-logs/closeout/backend-integration.txt` |
| 6 | `node scripts/m15.5.2-stage3.1-ui-full-verify.mjs`（fresh DB `pilgrim_stage31_closeout_uifull`，最终构建） | PASS | **11/11 checks、0 failed、295 张正式运行截图**；27 路由 × 10 视口/主题组合（1440/1024/768/390/320 × 深浅）= 270 次路由审计，其中 1024/768/320 深色 81 次（`UI31-DARK-SMALL`）；认证页 `/login`、`/setup` 扩展至五视口双主题；`UI31-PLUGIN-COPY` 验证 QQ/B 站卡片简明描述与高级说明；错误/加载/禁用/权限状态均验证；`test-logs/closeout/ui-full-verify.txt`、`docs/progress/m15.5.2-stage3.1-ui-full.json` |
| 7 | `CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs` | PASS | 离线预览 **252 views / 76 screens / 24 actions / errors [] / different []**；`ui-preview/baseline/` 77 张未被覆盖；`test-logs/closeout/ui-preview-verify.txt` |

> 收尾改动仅涉及前端 `Chat.tsx`/`auth.tsx`/`Plugins.tsx`/`lib/chat-drafts.ts`/`host.css`/`design/layout.css`、E2E/UI 审计脚本、测试与文档；后端 API/迁移未改。`run-integration` 作为回归保护已复跑通过。真实外部平台测试仍按第 4 节 BLOCKED/UNSUPPORTED。

## 2. Stage 3.1 原始专项结果（`test-logs/stage3.1-original/`，实现提交 `acf0556`）

以下为 Stage 3.1 原始交付运行结果，原始日志现已补交并以 `.txt` 形式纳入源码包（原 `logs/` 目录与 `*.log` 被 `.gitignore` 忽略，旧 ZIP 未包含；本轮未改写原始日志内容）。

| # | 脚本 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | `m15.5.2-phase1-verify.mjs`（fresh DB） | PASS | 46/46 第一阶段后端验收；`stage3.1-original/phase1-verify.txt` |
| 2 | `m15.5.2-closeout-verify.mjs`（fresh DB） | PASS | 41/41 收尾闭环（生活/成长/探索/日记、Mihomo 受控、OpenAI 兼容、预算审计）；`stage3.1-original/closeout-verify.txt` |
| 3 | `m15.5.2-memory-quality-verify.mjs`（fresh DB） | PASS | 33/33 长期记忆质量断言（FIX-050～056、MQ-050～056）；`stage3.1-original/memory-quality-verify.txt` |
| 4 | `m15.5.2-plugin-permissions-verify.mjs`（fresh DB） | PASS | 20/20 插件权限验证（FIX-057～065、EXTRA-diary-approval-version-http）；`stage3.1-original/plugin-permissions-verify.txt` |
| 5 | `m15.5.2-stage3-integration-verify.mjs`（fresh DB） | PASS | 5/5 Stage 3 接口/派发/版本闭环；`stage3.1-original/stage3-integration-verify.txt` |
| 6 | `test-migration-0061-group-budget.mjs`（隔离库） | PASS | 旧库升级 0061、历史 5 行/3634 tokens 保留、索引存在、回滚仅删除列/索引、重升级通过；`stage3.1-original/migration-0061.txt` |
| 7 | `bash scripts/restore-drill.sh`（隔离源库+恢复库） | PASS | `pg_dump`/`pg_restore` 恢复 133 张表，9 张关键表计数与源库一致，演练后已清理；`stage3.1-original/restore-drill.txt` |
| 8 | 旧版 E2E / UI 全路由 / 离线预览 / 构建 / 单测 / replay | PASS | 旧版 E2E 93/93、UI 审计 9/9 + 202 张截图、离线预览 252/76/24/0、单测 43 文件 438 测试；对应 `stage3.1-original/{browser-e2e,ui-full-verify,ui-preview-verify,build,unit-vitest,replay}.txt` |

## 3. 离线 HTML 预览与正式工程分开统计

| 命令 | 结果 | 说明 |
|---|---|---|
| `node ui-preview/contracts.mjs` | PASS（Stage 3.1 原始） | 设计隔离与适配检查通过（拦截网络请求 15 项检查）；设计目录无越界依赖 |
| `node ui-preview/build.mjs` | PASS（Stage 3.1 原始） | 重建 `ui-preview/index.html`（自包含离线文件，无外网请求） |
| `CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs` | PASS（收尾复跑） | **252 views / 76 screens / 24 actions / errors [] / different []**；`test-logs/closeout/ui-preview-verify.txt`；`ui-preview/baseline/` 77 张基线未被覆盖 |

> 统计口径：`ui-preview` 的 252 视图/76 截图/24 交互属于**离线原型样例**，不抵扣正式工程测试；正式工程结果见第 1 节（94 项 E2E、295 张全路由运行截图、44 文件 441 单测等）。

## 4. 需求覆盖矩阵

| 验收要求 | 覆盖证据 |
|---|---|
| 完整 TypeScript 类型检查及正式工程构建 | 第 1 节第 1 项；`npm run build` 三 workspace 全部 tsc/Vite 成功；`npx tsc -p apps/web --noEmit` 在 web build 内执行 |
| 全量单元测试、集成测试及端到端测试 | 第 1 节第 2、4、5 项（44 文件/441 测试、94 项 E2E、run-integration）；第 2 节 Phase1/Closeout/MQ/Plugin 专项原始记录 |
| FIX-001～065 逐项验收 | `05-fix-001-065-acceptance-matrix.md`；收尾复核 007/002/003/004/005 等项并保留第 2 节重跑证据 |
| R01～R23 逐项关闭验证 | `06-r01-r23-review-closure-matrix.md`；**R09 以 Chat 对话输入框草稿实测关闭**（E2E R09 + `chat-drafts.test.ts` 3 项 + `UI31`），不再以 Proposals 主动私聊草稿派发替代 |
| 全页面桌面/移动端视觉回归 | `04-ui-screenshot-catalog.md`：295 张、五视口、深浅双主题、认证页与 5 种状态；前后对照见 `03-before-after-screenshots.md` |
| 深浅色主题及响应式测试 | `UI31-ROUTES`（27 路由 × 10 组合 = 270）、`UI31-DARK-SMALL`（1024/768/320 深色 81 次）、`UI31-OVERFLOW`、`UI31-PAGEERRORS`；E2E axe 检查 |
| 插件普通描述与高级说明 | `UI31-PLUGIN-COPY` + `UI31-STATE-DISABLED`：QQ/B 站卡片简明摘要、`<details>` 高级说明含技术实现与 manifest 原始说明、真实禁用/unsupported 仍在 |
| 权限撤销、并发冲突、任务恢复及插件自动恢复 | 第 2 节插件权限 20/20（FIX057/058/059/063/065、EXTRA 日记版本冲突）+ S3i 5/5（派发撤销/未配置失败不伪造 sent）+ Phase1 46/46（插件自动恢复/安装）；本轮 `run-integration` 回归通过 |
| 第三方数据隔离与长期记忆质量回归 | 第 2 节插件权限 FIX065-third-party-isolation/group-isolation（20/20）+ 记忆质量 33/33；收尾新增草稿按用户+伙伴隔离单测 3 项与 R09 成员账号 E2E 实测 |
| 数据库迁移、备份及回滚测试 | 第 2 节第 6、7 项（0061 升级/回滚/重升级；隔离库 dump/restore 计数校验）；收尾未新增迁移 |
| 真实环境测试 | 真实 QQ OneBot、QQ 空间、B 站账号/Cookie/写入、OpenAI、Mihomo、第三方插件容器等 **BLOCKED/UNSUPPORTED**，未运行，未以模拟代替；见 `13-remaining-issues-design-diffs-and-blockers.md` |

## 5. 未执行/限制说明

- 未执行真实外部平台测试（环境/授权不可用，标 BLOCKED/UNSUPPORTED）。
- 未执行生产 NAS 部署/生产库备份恢复/生产数据清理；仅执行隔离库迁移/回滚与备份恢复演练。
- `scripts/verify.sh` 的全量聚合入口未整体重跑；已用上述专项脚本、构建、单测、E2E、UI 审计与迁移演练覆盖本次要求；收尾没有新增迁移脚本。
- 收尾只前端改动，未重跑 `phase1/closeout/memory-quality/plugin-permissions/stage3-integration/migration-0061/restore-drill` 专项；它们以 Stage 3.1 原始日志归档（`test-logs/stage3.1-original/`），不冒充收尾新结果。
- 真实外部环境测试不可执行，保持 BLOCKED；未推送 GitHub、未合并 main、未部署 NAS、未进行真实平台写操作。
