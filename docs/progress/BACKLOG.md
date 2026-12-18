# 遗留与待办清单（BACKLOG）

> 来源：`下一步编程计划.md` 第 0 节遗留项，阶段 0 登记。每条包含复现点 / 影响 / 目标阶段。

| # | 事项 | 复现点 | 影响 | 目标阶段 |
|---|---|---|---|---|
| BL-01 | `approveProposal` / `rejectProposal` 对 `user_id IS NULL` 的 Agent 级提案允许同租户任何用户审批 | `apps/server/src/domain/proposal-service.ts` 的 `approveProposal`/`rejectProposal` 中 `if (proposal.userId && proposal.userId !== userId)` | 当前单用户无影响；多用户租户下越权审批风险 | 多用户能力前（M8 安全复核或独立工单） |
| BL-02 | 删除任意 memory/conversation/observation 会把该用户全部 `context_packages` 替换为脱敏存根；`verifyNoRemaining` 未校验 context_packages/导出；删除 observation 只按 `source_refs` 撤回记忆（M8 已补 `agent` 删除类别及伙伴相关对账，其余粒度问题仍待处理） | `apps/server/src/privacy/deletion-service.ts` 的 `propagateDeletion`、`verifyNoRemaining` | 删除后上下文包粒度过粗（可用性）；残留校验不完整（合规） | M9 删除对账 / 保留策略 |
| BL-03 | 记忆向量检索依赖 Provider 配置 `embeddingModel`；未配置时 `memory.embed` 会进死信，UI 无提示/重试入口（M7 起：未配置默认嵌入路由/连接不可用时 `memory.embed` 跳过而非死信；仍缺 UI 提示与重试入口） | `apps/server/src/jobs/handlers.ts` `memory.embed` | 未配置嵌入模型时跳过嵌入、语义检索降级，用户难以理解原因 | M8 可观测性 |
| BL-04 | 仅 `web.fetch_readonly` 一个只读工具（`scheduler.tick` 空壳/主动循环已在 M6 补齐：租户调度扫描、`interest.review`/`goal.plan`/`proactive.message`） | `apps/server/src/policy/engine.ts` 工具注册表 | 多工具能力仍不足（目标规划当前只能引用单一网页抓取工具） | M9 工具扩展（按需） |
| BL-05 | 仓库 CI 流水线尚未建立（git 基线与 `scripts/verify.sh` 已在阶段 0 补齐） | 仓库根目录 | 无自动流水线校验 | M8 |