# 编译与测试报告（M15.5.2 第三阶段）

## 1. 环境

- Linux VM，Node v22.24.0；真实 PostgreSQL 16（本地 `5432`，数据目录 `/home/user/pgdata-m153`）；Chromium `/usr/local/bin/chromium`。
- 测试库通过 `scripts/m15.4.2-isolated-run.mjs --script ...` 使用临时数据库（迁移到最新，包含 0057～0061）。
- 真实 QQ OneBot、B站账号/写入、OpenAI、Mihomo、容器环境不可用或未授权：相关项标 BLOCKED/UNSUPPORTED。

## 2. 构建与类型检查

| 命令 | 结果 |
|---|---|
| `npm run build`（contracts/server/web） | PASS；server tsc 通过；web `tsc --noEmit && vite build` 165 modules，产物 `index-BVjlWJpU.css` / `index-DrnSfGHo.js`（仅既有 >500KB chunk 提示） |
| `npx tsc -p apps/web/tsconfig.json --noEmit` | PASS |
| `npx tsc -p apps/server/tsconfig.json --noEmit` | PASS |
| `npx tsc -p ui-preview/tsconfig.json` | PASS |

## 3. 单元、回放、集成

| 测试 | 结果 |
|---|---|
| `npm test` | PASS：43 test files / 438 tests |
| `npm run replay` | PASS（exit 0；GS 用例全部 ok） |
| `scripts/run-integration.mjs`（隔离库；`INTEGRATION_SKIP_BUILD=1`） | PASS：setup/login、SSE/幂等、行动提案→同意→执行、Worker outbox/job、反馈/反思、受控自主性、能力中心、伙伴系统、导出、删除传播 |
| `npm run test:integration` 直连持久测试库 | 复现既有测试非隔离问题：同一规范会话累积旧消息导致断言误报第 2 条；改用隔离库后 PASS。非产品缺陷，记录以便 CI 使用空库 |

## 4. 专项与回归脚本（本轮实际运行）

| 脚本 | 结果 |
|---|---|
| `scripts/m15.5.2-stage3-integration-verify.mjs`（新增，隔离库） | PASS 5/5：策略读取/config 保留/版本冲突；好友 null 继承与重启升级；旧自治默认不扩权；日记原子版本/409/审批失效/内容摘要冲突；主动私聊审批后派发失败与撤销阻断 |
| `scripts/m15.5.2-stage3-ui-screenshots.mjs`（新增，隔离库 + Chromium） | PASS 9/9；正式工程 8 张截图（桌面/移动/深色），页面无未捕获脚本错误 |
| `scripts/m15.5.2-plugin-permissions-verify.mjs` | PASS 20/20（FIX-057～065 原专项，含 0061 逐群预算语义） |
| `scripts/test-migration-0061-group-budget.mjs`（新增） | PASS：旧库升级/幂等/回滚/历史用量保留（5 行 3634 tokens）/部分索引存在 |
| `scripts/test-migration-0057-upgrade.mjs` ～ `0060` | 全部 PASS（升级/幂等/回滚/历史保留） |
| `scripts/m15.5.2-memory-quality-verify.mjs` | PASS 33/33 |
| `scripts/m15.5.2-phase1-verify.mjs` | PASS 46/46 |
| `scripts/m15.5.2-closeout-verify.mjs` | PASS 41/41 |
| `scripts/m15.4-plugin-special-verify.mjs` | PASS |
| `scripts/m15.3-integration.mjs`（隔离库） | PASS（`ok:true`，含 h2 隔离、s2 成长、s6 社交、h3 outbox） |
| `scripts/m15.4.1-plugin-service-verify.mjs` | PASS 14/14 |
| `scripts/m15.4.1-persona-version-verify.mjs` | PASS 15 项 0 失败 |
| `scripts/m15.4.2-message-output-verify.mjs` | PASS 21/21 |
| `scripts/m15.4.2-closeout-security-verify.mjs` | PASS 7/7 |
| `scripts/m15.5-closeout-runtime-verify.mjs` | PASS 8/8 |
| `scripts/m15.5-cognitive-verify.mjs` | PASS 21/21 |
| `scripts/m15.5.1-verify.mjs` | PASS（A01–A25） |
| `node ui-preview/verify.cjs` | PASS：`views 252 screens 76 actions 24 errors [] different []` |
| `node ui-preview/contracts.mjs` | PASS：Design isolation and adapter checks passed. Intercepted requests: 15 |
| `ui-preview` baseline | 已用 `--write` 生成新基线 77 张（含新页面/状态） |

## 5. 真实环境阻塞（不计作通过）

- 真实 QQ OneBot：好友目录同步、私聊/群聊实际发送与回执、空间接口、图片/语音下载与理解 → BLOCKED / UNSUPPORTED。
- 真实 B站：账号登录、评论/回复/点赞/收藏/关注/投币/动态发布、私信读取与发送、真实弹幕/字幕/视频关键帧 → BLOCKED / UNSUPPORTED（目录与禁用态已验收）。
- 真实 OpenAI/云模型、真实 Mihomo 控制器/容器、真实代理/订阅外网连通、NAS 生产部署 → BLOCKED（未授权真实写操作）。
- 生产历史数据扫描/迁移/清理未执行（仅隔离库演练）。
