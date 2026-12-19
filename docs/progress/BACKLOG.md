# 遗留与待办清单（BACKLOG）

> 来源：`下一步编程计划.md` 第 0 节遗留项，阶段 0 登记。每条包含复现点 / 影响 / 目标阶段。

| # | 事项 | 复现点 | 影响 | 目标阶段 |
|---|---|---|---|---|
| BL-01 | `approveProposal` / `rejectProposal` 对 `user_id IS NULL` 的 Agent 级提案允许同租户任何用户审批 | `apps/server/src/domain/proposal-service.ts` 的 `approveProposal`/`rejectProposal` 中 `if (proposal.userId && proposal.userId !== userId)` | 当前单用户无影响；多用户租户下越权审批风险 | 多用户能力前（M8 安全复核或独立工单） |
| BL-02 | 删除任意 memory/conversation/observation 会把该用户全部 `context_packages` 替换为脱敏存根；`verifyNoRemaining` 未校验 context_packages/导出；删除 observation 只按 `source_refs` 撤回记忆（M8 已补 `agent` 删除类别及伙伴相关对账，其余粒度问题仍待处理） | `apps/server/src/privacy/deletion-service.ts` 的 `propagateDeletion`、`verifyNoRemaining` | 删除后上下文包粒度过粗（可用性）；残留校验不完整（合规） | M9 删除对账 / 保留策略 |
| BL-03 | 记忆向量检索依赖 Provider 配置 `embeddingModel`；未配置时 `memory.embed` 会进死信，UI 无提示/重试入口（M7 起：未配置默认嵌入路由/连接不可用时 `memory.embed` 跳过而非死信；仍缺 UI 提示与重试入口） | `apps/server/src/jobs/handlers.ts` `memory.embed` | 未配置嵌入模型时跳过嵌入、语义检索降级，用户难以理解原因 | M8 可观测性 |
| BL-04 | 仅 `web.fetch_readonly` 一个只读工具（`scheduler.tick` 空壳/主动循环已在 M6 补齐：租户调度扫描、`interest.review`/`goal.plan`/`proactive.message`） | `apps/server/src/policy/engine.ts` 工具注册表 | 多工具能力仍不足（目标规划当前只能引用单一网页抓取工具） | M9 工具扩展（按需） |
| BL-05 | 仓库 CI 流水线尚未建立（git 基线与 `scripts/verify.sh` 已在阶段 0 补齐） | 仓库根目录 | 无自动流水线校验 | M8 |
| BL-06 | （Phase7 更新 BL-05）`.github/workflows/ci.yml` 已新增（build/test/replay/插件语法 + pgvector 集成 job），但**未在托管 CI 实际跑过**；依赖/镜像扫描尚未接入 | `.github/workflows/ci.yml` | CI 绿灯状态未验证 | lead 复核/隔离环境验证 |
| BL-07 | **真实 PostgreSQL 迁移与集成未验证**：0016–0027 从未在真实库执行；`run-integration.mjs`/`verify-data-migrations.sql` 未补 0024–0027 断言；`v03-semantic-reclassify-v1` 完整规则需复核 | `apps/server/migrations/`、`scripts/run-integration.mjs`、`scripts/verify-data-migrations.sql` | 发布门未满足；数据迁移/幂等/约束可能在实际库暴露问题 | lead 在隔离库 `companion_test` 执行 |
| BL-08 | **备份/恢复/保留期未演练**：`backup.sh`/`restore.sh`/`restore-drill.sh` 未真实执行；Retention dry-run/apply 未在真实库验证（外键/派生数据风险，特别是 messages/audit 删除）；导出磁盘文件清理需与 retention 联动 | `scripts/{backup,restore,restore-drill}.sh`、`ops/retention-service.ts` | 恢复能力与保留期策略未验证；不可直接用于生产 | lead 在隔离环境演练并确认默认天数 |
| BL-09 | **K-01~K-12 多项端到端未验证**（详见 `V03_FINAL_REPORT.md` 第 5 节）：缺 30 天成长场景 FakeClock+Fake Provider 回放以及真实 DB 集成（知识链、群聊隔离、删除传播、Provider 切换连续性等） | K 验收矩阵/回放脚本 | 不能声明 v0.3 发布门通过 | lead 复核 + 后续集成/回放补强 |
| BL-10 | R2+ 动态操作能力未接 ActionGateway 确认执行（当前网关一律 `POLICY_DENIED`）；R1 直调未建 Action 记录 | `operations/operation-service.ts`、`actions/gateway.ts` | 操作能力仅 R0/R1 可直调，R2+ 功能未闭环 | 后续迭代（需 lead 决策安全边界） |
| BL-11 | 渠道限制：QQ OneBot 未 fake 网关/真机端到端；无群聊 @/命令过滤、心跳/重连/分片/CQ 码解析；出站仅文本；投递策略未落 action_requests/action_results | `plugins/experimental/qq-onebot/`、`channels/channel-service.ts` | 真实渠道可用性与验收 K-09 不足 | 后续阶段/lead 决策 |
| BL-12 | 消息反馈未显式映射 goal/reflection；注意力仅生成 interest 提案；`world_entries` 无独立审批 UI（现有 world_state 提案走 `/proposals`）；`expression.play` 用服务端内置执行器而非子进程插件；`fake-device` 未运行 | `domain/message-feedback-service.ts`、`autonomy/`、`policy/engine.ts` | 功能覆盖与插件化不完全 | 后续迭代 |
| BL-13 | 产品壳未做浏览器自动化 E2E/PWA 安装/375px/axe；D-19 旧路由仍保留直达；`deploy/Caddyfile.https.example` 未实跑；0027 文件名/合并范围与权威表建议不同待确认；0028 为全注释草稿未执行 | `apps/web/`、`deploy/`、`0027_ops_vision.sql`、`0028_contract_draft.sql` | 产品体验/部署未验证；契约迁移待 lead 决策 | lead 复核 |
## 复核门禁轮次更新（本轮）

- BL-06/07/08/09 仍为未关闭：本机与云主机均缺 Docker/PostgreSQL/pg 工具。
- 已补：Critical 真实库 schema 修复（0029）、隐私安全高危修复、保留期/备份恢复/日志脱敏/操作契约/TTS/预算/提案原子性修复；`run-integration.mjs` 已补 0024–0029 断言与迁移幂等重跑；新增 `m77.test.ts`。
- 仍未验证：真实 PG16+pgvector 0016–0029 两次迁移幂等、真实聊天/多模态/数据迁移 smoke、K-01~K-12（重点 K-09/10/03/07/08）、Docker 构建、备份恢复演练、CI 实际执行、浏览器 E2E。
- 待办：在隔离库执行集成与演练、浏览器 E2E；0028 不批准不执行；v0.3 不标记完成。

## 主干收尾轮次待办（2026-12-19）

| 事项 | 状态/说明 |
| --- | --- |
| 知识验证 ACL、操作能力 PATCH、robots、descriptor 声明校验 | 代码与行为单测已补；真实 DB 跨用户 ACL 集成未跑 |
| QQ OneBot/渠道 | 移至 `plugins/experimental/qq-onebot/`，入口隐藏；修复 `plugin.mediaPut` 上下文、fake 网关、分片/心跳、CQ 码、出站媒体、投递策略落库、渠道索引去重与页面引导均延后 |
| 真实 PG16+pgvector 空库/升级/幂等迁移与集成 | 未验证（本机/云主机无 PG/Docker）；待隔离库执行 |
| 备份恢复演练、Docker 构建、浏览器 E2E、CI 实跑 | 未验证（缺 pg_dump/restore/Docker/Playwright） |
| R2+ 动态行动、第三方插件沙箱 token | 本轮未实现/延后，文档与验收矩阵明确标注 |

## Phase 2 真实环境门禁执行结果（2026-12-19，云主机）

| 事项 | 状态/说明 |
| --- | --- |
| 真实 PG16.16 + pgvector 1.0.0 空库 `0001→0029`（0028 排除） | **PASS**：应用 28 个迁移，二次幂等 0 个 |
| 旧版升级迁移 + 四条数据迁移 dry-run→apply | **PASS**：`0001–0015` 旧库升级应用 `0016–0029` 13 个，数据迁移 `fail=0`，`verify-data-migrations.sql` 11 项全 0 |
| `scripts/verify.sh`（全新隔离库）与 0024–0029 集成断言、多用户知识 ACL | **PASS**：build、19/196 单测、replay、插件 syntax、集成、drill 全通过；真实库修复 5 处脚本/服务问题并已入库 |
| Retention 12 条规则真实 dry-run/apply | **PASS**：回执/审计/软删清文本/媒体文件删除生效；`reconcileDeletionResiduals` 仍报 1 个软删来源引用与 1 个待清理软删媒体，属软删设计保留残留，生产自动清理前需 lead 确认默认值与口径 |
| 实际备份/恢复与 `restore-drill.sh` | **PASS**：checksum 校验、600 权限、隔离库计数一致、生产库名拒绝、篡改 dump 拒绝；drill 已补 `drill.dump.sha256` 并验证通过 |
| 浏览器 E2E / PWA / 375px / axe 无障碍 | **PASS**：Playwright+Chromium 72 项检查全通过，19 路由、聊天发送、375px 无横向溢出、SW 仅缓存壳可离线、10 页面 axe 0 违规（修复 3 处 critical 标签缺失与低对比度） |
| Docker 构建/运行 | **未通过（环境阻塞）**：云主机嵌套容器无 CAP_SYS_ADMIN/cgroup 只读，rootful 与 rootless（20.10）均可启动 daemon 但 runc 挂载 `/proc` 报 EPERM，无法执行 `docker build` RUN 与 `docker run`；需正常 Docker 宿主机/CI 执行 |
| GitHub Actions 托管 CI 实跑 | **未验证**：未触发托管 CI；等价步骤已在云主机直接执行 |
| BL-13 其他残留 | D-19 旧路由直达仍保留；`deploy/Caddyfile.https.example` 未实跑（`deploy/Caddyfile` 已 `caddy validate`）；0028 仍不批准不执行 |
| 门禁结论 | **不标记主干完成、不打正式标签**：待补 Docker 构建/运行与 CI 托管实跑（及 lead 复核）后再决定 |

