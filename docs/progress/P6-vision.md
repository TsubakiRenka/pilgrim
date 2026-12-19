# Phase 6：运维加固、产品壳与旧 P6 未覆盖项（P6-vision / V03_HARDENING）

> 对应 `v0.3_完整实施设计指引.md` Phase 6（`0027`）与 `全量实施设计指引.md` §8–§10。
> 本地无 PostgreSQL / 无 Docker 运行态；本文档严格区分“已验证（构建/单测/逻辑回放/静态断言）”与“未验证（真实 DB/浏览器/E2E）”，不代为宣称发布门通过。

## 1. 运维加固（0027）

- **迁移** `apps/server/migrations/0027_ops_vision.sql`（可重复执行）：
  - `observations` 增加 `attention_score/attention_reason/attention_evaluated_at` 与 0..1 约束、索引；
  - outbox/jobs/audit/usage/dead_letters/messages/observations 运维查询索引；
  - `retention_runs` 保留期执行回执表（dry-run 不写回执；apply 写回执）；
  - `privacy_exports.expires_at` 补充列（仅加列，不删旧列）。
- **Retention Worker** `apps/server/src/ops/retention-service.ts`：
  - 内置 12 条规则，覆盖用量/审计/导出/死信/已结束 Job/已投递 outbox/上下文包/历史消息/观察/临时来源/已归档知识/临时会话媒体；默认天数：180/365/7/30/30/30/14/365/180/90/180/30；可用 `RETENTION_DAYS_<RULE_ID>` 覆盖（非法值回落默认）。
  - 固定白名单 SQL + advisory lock + dry-run 统计；apply 删除并写 `retention_runs` + 审计 `ops.retention_run`；事务内失败回滚。
  - 删除对账 `reconcileDeletionResiduals`：统计删除 Job 状态、已软删知识残留 evidence/embedding、已删除来源仍被 evidence 引用、待清理软删媒体。
  - API：`GET /api/ops/health`（DB 延迟/队列积压/24h 失败/用量）、`GET /api/ops/retention`（规则与最近回执）、`POST /api/ops/retention/run`（默认 dryRun=true；显式 false 才删除）、`GET /api/ops/deletion-reconcile`；均 owner + CSRF。
- **可观测性/日志脱敏**：
  - `lib/log-redaction.ts` 提供 `redactLogString/redactForLog/summarizeErrorForLog` 与 `LOG_REDACT_PATHS`；
  - Fastify logger 配置 `redact` 路径（Authorization/Cookie/CSRF/密码/令牌/反馈原文等）；错误摘要截断脱敏；
  - 结构化请求日志沿用 pino，correlation id 已由 onRequest 钩子贯穿响应头；任务/事件/用量/成本/健康面板由 Ops 页与 `/api/ops/health` 提供。
- **备份/恢复/演练脚本**：
  - `scripts/backup.sh`：`pg_dump --format=custom`、可选 `BACKUP_ENCRYPTION_KEY`（openssl aes-256-cbc PBKDF2）、sha256 校验、按保留天数清理旧备份、目录 700/文件 600；
  - `scripts/restore.sh`：目标库名默认必须含 test/restore/drill（否则需显式 `RESTORE_ALLOW_NON_TEST=1`）；支持 `RESTORE_CONFIRM` 双确认、校验 sha256、支持解密、`pg_restore --clean --if-exists`；
  - `scripts/restore-drill.sh`：逻辑备份 → 建隔离库 `companion_restore_drill` → 恢复 → 核心表计数对比 → 清理；
  - **未执行**：本地 Windows 无 PostgreSQL/pg_dump，未做真实恢复演练；需在隔离 Linux/容器环境执行 `SOURCE_DATABASE_URL=... ADMIN_DATABASE_URL=... ./scripts/restore-drill.sh`。
- **CI / 验证**：
  - `.github/workflows/ci.yml`：Node 22、`npm ci`、build、test、replay、插件语法/脚本语法检查；job `integration` 使用 `pgvector/pgvector:pg16` 服务跑 `npm run test:integration`（未在本地运行）；
  - `scripts/verify.sh`：build/test/replay/插件语法；设置 `DATABASE_URL` 时跑集成；再具备 `ADMIN_DATABASE_URL` 与 pg 工具时跑恢复演练，否则明确输出“未验证”。
- **安全加固**：
  - 后端响应头保持 CSP/HSTS(HTTPS)/nosniff/no-referrer/X-Frame-Options DENY/Permissions-Policy；Caddy CSP 增加 `worker-src 'self'; manifest-src 'self'`；
  - `deploy/Caddyfile.https.example` 提供 HTTPS 反代示例（HSTS、屏蔽 `/internal/*`、`tls internal` 仅测试）；
  - 依赖/镜像扫描：当前环境无扫描器，未执行真实扫描（文档记录为人工/待 CI 补，不伪造结果）；
  - 密钥轮换说明见 README 部署/运维章节；owner 权限矩阵与 CSRF/限流沿用既有实现并有旧测试覆盖。

## 2. 产品壳（旧指引 §9）

- **导航 IA（D-19）** `Layout.tsx`：分组调整为 对话（对话/伙伴与人设卡）、记忆与成长（成长总览/身份/记忆/目标/兴趣/关系/提案）、能力与插件（模型与能力/知识与来源/插件管理/渠道与消息）、治理（授权同意/行动网关）、数据与系统（隐私与数据/系统与账户/审计/运维）；`nav aria-label="主导航"`。旧路径 `/settings` 保留并新增 `/capabilities` 等价入口；`/growth`、`/system` 新页面，旧 `/goals` 等原页面仍可直达。
- **首次使用/伙伴切换**：沿用 M8 已有实现（`/setup` 只建 owner 不强制建伙伴；`/partners?onboarding=1` 空态引导；侧栏伙伴切换器与 `user_agent_preferences` 持久化），本轮未破坏。
- **Growth 页**：汇聚记忆/目标/兴趣/提案/关系入口；owner 可见主动行为设置（复用 `ProactiveSettingsCard`）；只读展示世界模型候选与观察注意力评估。
- **SystemHub 页**：运维/审计/账户与模型设置/隐私入口。
- **Ops 页增强**：健康摘要徽标（状态/DB 延迟/待处理 Job/24h 失败/24h 用量）、保留期规则标签、dry-run 与执行按钮（执行前 `window.confirm` 确认）、删除对账残留显示。
- **敏感确认**：保留期真实删除与既有动作确认/危险操作均需显式确认；非 owner 前端隐藏写入口、后端仍强制 owner 校验（路由层 requireOwner）。
- **PWA**：
  - `apps/web/public/manifest.webmanifest`（standalone、start_url `/chat`、zh-CN、icon.svg）；
  - `apps/web/public/sw.js`：仅缓存应用壳 `/`、`/index.html`、manifest、icon 与 `/assets/*`；明确跳过 `/api/*` 与 `/healthz`，导航网络优先失败回退壳；不缓存对话/媒体/用户数据；
  - `main.tsx` 仅在 `PROD && isSecureContext` 注册；HTTPS/反代说明见 `deploy/Caddyfile.https.example`。
- **可访问性/移动端**：主导航 aria-label、表情状态 `aria-live="polite"`、按钮/表单沿用语义标签；移动端响应式与横向滚动导航沿用既有布局；未做浏览器自动化 axe/Playwright 检查（未验证）。

## 3. 旧 P6 未覆盖项（旧指引 §10.4–10.5）

- **感知注意力** `perception/attention-service.ts`：
  - 纯规则 `computeObservationSalience`：基线 0.15；显式 @/指令（高分保底 0.75）、问题 +0.15、图片/音频/视频 +0.25、目标/兴趣线索 +0.2、2h 重复内容 -0.45、空/噪声/过短 -0.2；分数 clamp 0..1 并记录 reason 标签；
  - `evaluateObservationAttention`：按 observationId 或 messageId 定位，幂等（`attention_evaluated_at IS NULL` 才更新），写 `observations.attention_*`、审计 `observation.attention_evaluated`（不含正文）；分数 ≥ 阈值（默认 0.75，`ATTENTION_PROACTIVE_THRESHOLD`）且存在 user 时幂等入队 `proactive.message`（`attention-proactive:<obsId>`）；M6 执行阶段仍复检主动开关/关系/频控/预算；
  - 规则分仅用于调度排序，不作为事实，不调用 LLM，不写知识/身份/目标；
  - 接线：消息事件消费者入队 `attention.observation`（幂等 `attention-observation:<aggregate_id>`）；Job handler 调用评估；
  - API 只读：`GET /api/autonomy/attention`；Growth 页展示。
- **世界状态提案**：`runWorldExtractJob` 写入 `world_entries(candidate)` 后同步调用 `createProposal(targetType='world_state', operation='add', confidence=0.4, actorType='agent_runtime', idempotencyKey='world-proposal:<entryId>')`，进入既有 ReflectionProposal 审批流；仍不直接修改 `world_states/identity/goals`；提案失败不影响候选条目。
- **主动只读探索闭环** `autonomy/exploration-service.ts`：
  - `extractExplorationUrl` 仅提取文本中首个 `http(s)` URL，终止中文标点；
  - `canRunReadonlyExploration` 纯门禁：主动设置开启、关系 active（`canInitiateProactiveContact`）、非静默时段、consent 有 `web.fetch`、每日探索预算未耗尽（默认 3 次/天，`EXPLORATION_DAILY_LIMIT` 可调，按当日 `action_requests(tool_name='web.fetch_readonly')` 计数）；
  - `runScheduledReadonlyExploration`：门禁失败写拒绝审计并返回 skipped；通过后调用 `proposeAction`（`actorType='agent_runtime'`, `toolName='web.fetch_readonly'`, 幂等键含 goal/url/日期）→ 策略评估（R0 allow）→ `executeAction`；不直接 `fetch`，不绕过 ActionGateway/Policy/consent 复核；结果经既有 `recordReadonlyFetch` 进入来源/观察/知识候选与用量记录；
  - 调度器接入：当主动设置启用且非静默时段，扫描 active 目标描述中含 http URL 且关系 active 的目标，按本地日期幂等入队 `exploration.readonly`；Job handler 调用服务；API `POST /api/autonomy/explore`（owner + CSRF）可手动触发，仍走全部安全门禁。
- **expression.play / device.control / 参考插件**（详 `docs/plugins/expression-device.md`）：
  - Policy 工具注册表：`expression.play`（`local_reversible`，参数枚举/强度/时长）返回 `outputSummary{expression,intensity,durationMs,renderer}`；`device.control`（`physical`）始终 deny（即便 `hasUserConfirmation=true`），执行器双保险拒绝；
  - 第一方插件 `plugins/first-party/web-expression`（output_executor、无网络、无敏感配置）与 `plugins/first-party/fake-device`（tool 模拟器、无网络、control 返回 POLICY_DENIED、status 返回 simulated:true）；
  - Chat UI 每 8 秒轮询 `GET /api/actions/effects/latest?limit=1`（仅当前用户成功 `expression.play` 结果），展示表情符号/状态 6 秒，`aria-live`；无新原生客户端/桌宠（后续项）；
  - 不接入真实门锁/电源/车辆；设备状态输入沿用 observations 接口，未新增真实设备采集插件。
- **评估回放**：`scripts/replay.mjs` + `scripts/fixtures/replay-v03.json`：
  - FakeClock 固定时间序列，覆盖聚合（身份版本/记忆验证遗忘/目标激活）、关系不变量（调用编译后的真实 `relationship-guards`）、渠道去重/unknown 不重试/成本未知 fail-closed 投影、策略（调用编译后的 `policy/engine` 验证 device.control deny 与 expression allow_with_constraints）、删除传播/保留期计数；
  - 结果：`npm run replay` 5/5 通过；
  - 局限：逻辑层回放，不连 DB/Worker/HTTP，不等于真实集成的 30 天成长场景回放；未实现 30 天逐日 Fake Provider 全场景回放（未验证）。

## 4. 命令与结果（本地实际执行）

| 命令 | 结果 |
| --- | --- |
| `npm run build`（contracts→server→web） | 通过；web 产物 `apps/web/dist/assets/index-pqSG9pGe.js`、`index-B6bGpJ6c.css`，public 增加 manifest/sw/icon |
| `npm test` | 16 test files / 178 tests 全部通过（含新增 `m76.test.ts` 9 tests） |
| `npm run replay` | 5 个回放场景全部通过（FakeClock：2026-01-01T00:05:15Z） |
| `node --check plugins/first-party/{web-expression,fake-device}/dist/index.js` | 通过 |
| `npm run test:integration` | **未运行**（本地无 PostgreSQL / 未设置隔离 DATABASE_URL） |
| `scripts/restore-drill.sh` | **未运行**（本地无 pg_dump/pg_restore 与隔离库） |
| Docker 镜像构建 | **未运行**（本轮未要求部署/构建镜像；Dockerfile 已复制整个 plugins 目录） |

## 5. 未验证 / 已知限制（需 lead 复核）

- `0023`–`0027` 未在真实 PostgreSQL 执行；`scripts/verify-data-migrations.sql`、`scripts/run-integration.mjs` 未补 0024–0027 的集成断言。
- Retention 的 `messages` 规则可能受外键/派生数据影响（如知识证据引用消息、conversation 最新消息投影）；未在真实库演练，生产执行前必须隔离库 dry-run + apply 验证；审计保留 365 天后删除需符合合规要求；`privacy_exports` 数据库记录删除不会删除磁盘导出文件（应配合既有 `cleanupExpiredExports`）。
- 删除对账只读统计基于现有表结构，未对真实删除流程跑端到端残留对账。
- 备份/恢复脚本未在真实环境执行；`backup.sh` 依赖 `sha256sum`/`openssl`（Linux/容器）；加密备份密钥需通过安全渠道保存（丢失无法恢复）。
- CI 配置未在 GitHub 托管环境实际跑过；`integration` job 使用 `scripts/run-integration.mjs`，是否自动执行全部 0001–0027 迁移需 lead 在隔离库确认（脚本本身只使用既有迁移流程）。
- 注意：`run-integration.mjs` 和 `scripts/verify-data-migrations.sql` 仍是 Phase 4 版本，未为 Phase 5/6 新表写断言。
- 产品壳未做浏览器自动化 E2E（Playwright/axe）；PWA 离线壳、manifest 安装、375px 移动端未做真实浏览器验证；HTTPS 反代示例未运行 Caddy 验证。
- 世界状态提案：`world_entries` 仍无独立审批状态同步（审批在 `proposal-service` 的 world_state 提案中进行）；`world-entries` 列表只读。
- 自主只读探索：调度器依赖目标 `description` 中的 URL（不支持从对话/兴趣自动提炼 URL）；每日预算按全局当日 `action_requests` 计数而非 GoalUsage 字段；探索失败/重试由 ActionGateway/Job 既有机制处理；未做 30 天真实模拟回放。
- Attention 规则评分简单，未接入可选 LLM 分类；阈值/重复检测只在文本内容字段 `content->>'text'` 上做；高显著度仅入队 `proactive.message`（会被 M6 设置关闭/静默时段/每日上限抑制）。
- Expression 插件仅为接口参考；ActionGateway 执行 `expression.play` 使用服务端内置执行器而非子进程调用 `web-expression` 插件；如需完全插件化需后续接入插件执行路由。
- Device 模拟器未加载运行；真实设备控制非目标。
- 日志脱敏采用键名与正则混合，无法保证所有未知嵌套字段完全不泄露；日志中仍应避免主动记录正文。

## 6. 产物清单

- 迁移：`apps/server/migrations/0027_ops_vision.sql`
- 服务/库：`apps/server/src/ops/retention-service.ts`、`lib/log-redaction.ts`、`perception/attention-service.ts`、`autonomy/exploration-service.ts`；修改 `ops/ops-service.ts`、`policy/engine.ts`、`actions/gateway.ts`、`autonomy/autonomy-service.ts`、`jobs/handlers.ts`、`domain/scheduler-service.ts`、`http/app.ts`、`http/routes-ops.ts`、`http/routes-governance.ts`、新增 `http/routes-autonomy.ts`。
- 前端：`pages/Growth.tsx`、`pages/SystemHub.tsx`；修改 `App.tsx`、`Layout.tsx`、`Chat.tsx`、`System.tsx`、`main.tsx`、`index.html`；`public/manifest.webmanifest`、`public/sw.js`、`public/icon.svg`。
- 插件：`plugins/first-party/web-expression/{plugin.json,dist/index.js}`、`plugins/first-party/fake-device/{plugin.json,dist/index.js}`；文档 `docs/plugins/expression-device.md`。
- 运维/验证：`scripts/backup.sh`、`scripts/restore.sh`、`scripts/restore-drill.sh`、`scripts/replay.mjs`、`scripts/fixtures/replay-v03.json`；修改 `scripts/verify.sh`、`package.json`；`.github/workflows/ci.yml`；`deploy/Caddyfile` + `deploy/Caddyfile.https.example`。
- 测试：`apps/server/test/unit/m76.test.ts`（9 tests）。
- 文档：本文件。