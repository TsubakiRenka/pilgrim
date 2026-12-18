# 遗留与待办清单（BACKLOG）

> 来源：`下一步编程计划.md` 第 0 节遗留项，阶段 0 登记。每条包含复现点 / 影响 / 目标阶段。

| # | 事项 | 复现点 | 影响 | 目标阶段 |
|---|---|---|---|---|
| BL-01 | `approveProposal` / `rejectProposal` 对 `user_id IS NULL` 的 Agent 级提案允许同租户任何用户审批 | `apps/server/src/domain/proposal-service.ts` 的 `approveProposal`/`rejectProposal` 中 `if (proposal.userId && proposal.userId !== userId)` | 当前单用户无影响；多用户租户下越权审批风险 | 多用户能力前（M8 安全复核或独立工单） |
| BL-02 | 删除任意 memory/conversation/observation 会把该用户全部 `context_packages` 替换为脱敏存根；`verifyNoRemaining` 未校验 context_packages/导出；删除 observation 只按 `source_refs` 撤回记忆 | `apps/server/src/privacy/deletion-service.ts` 的 `propagateDeletion`、`verifyNoRemaining` | 删除后上下文包粒度过粗（可用性）；残留校验不完整（合规） | M8 删除对账 / 保留策略 |
| BL-03 | 记忆向量检索依赖 Provider 配置 `embeddingModel`；未配置时 `memory.embed` 会进死信，UI 无提示/重试入口 | `apps/server/src/jobs/handlers.ts` `memory.embed` | 未配置嵌入模型时产生死信噪声，用户难以理解 | M8 可观测性（或 M6 前 UI 提示） |
| BL-04 | 仅 `web.fetch_readonly` 一个只读工具；反思/反馈/主动循环尚未实现；`scheduler.tick` 为空壳 | `apps/server/src/policy/engine.ts` 工具注册表、`apps/server/src/jobs/worker.ts` `scheduler.tick`、`apps/server/src/domain/*` | 自主性与学习闭环缺失 | M5.6（反馈/反思，本轮实现）→ M6（调度/主动循环） |
| BL-05 | 仓库未初始化 git / CI | 仓库根目录 | 无法回溯基线、无自动验证 | 阶段 0（已补 git 基线与 `scripts/verify.sh`；CI 流水线仍待 M8） |