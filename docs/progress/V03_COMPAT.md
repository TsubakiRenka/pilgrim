# v0.3 Phase 2 — 兼容基础（迁移 0017–0020）

## 内容
- **0017_data_migrations.sql**：新增 `data_migrations` 与 `data_migration_items` 台账，支持 dry-run / apply / resume / status 与逐条失败记录。
- **0018_provenance_expand.sql**：`observations`、`memory_records` 增加 `provenance_source`、`provenance_processing jsonb`、`epistemic_status` 与约束/GIN 索引；保留旧 `provenance_type`。新增 `v03_fill_provenance_axes()` BEFORE INSERT/UPDATE 触发器，作为双写兼容层：旧代码未写新列时按固定映射自动补齐。
- **0019_visibility_scope.sql**：`messages` 增加 `visibility_scope`（private/group/public/shared/internal）、`owner_user_id`、`group_id`、`audience_user_ids`、`external_thread_id`；`observations`/`memory_records` 增加 `visibility_scope` 与 `group_id`；保留旧 `privacy_scope`；`v03_fill_message_owner()` 触发器从所属会话回填 owner。
- **0020_goal_relationship_ext.sql**：`goals` 增加 `motivation`、`initiated_by`、`interest_refs`；`relationship_states` 状态集合新增 `ended_by_system`；`v03_fill_goal_fields()` 触发器按 origin 自动补齐新字段。
- **数据迁移工具** `scripts/data-migrate.mjs`：`--id <id> --dry-run|--apply|--status [--resume]`，支持 `v03-provenance-backfill-v1`、`v03-visibility-backfill-v1`、`v03-goal-fields-backfill-v1`、`v03-semantic-reclassify-v1`（0023 未安装时标记 skipped/needs_review，Phase 4 后启用真实重分类），规则版本 `v03-backfill-1`，逐条写台账、失败不中断。
- **验收 SQL** `scripts/verify-data-migrations.sql`：检查缺失 provenance / message owner 不一致 / 非法可见域 / goal 字段缺失 / 关系状态非法，所有计数应为 0。
- 运行时库：`apps/server/src/lib/provenance.ts`（映射、归一化、标签）与 `apps/server/src/lib/visibility.ts`（消息/知识可见域判定与派生不变量）。

## 已验证
- 类型构建与全部单元测试（含新增 `apps/server/test/unit/m72.test.ts`：映射矩阵、脚本与运行时一致性、跨用户可见域、迁移文件检查）。
- 未在本地连接 PostgreSQL；0017–0020 的实际迁移执行与数据回填待在隔离库 `companion_test` 演练（最终报告如实注明）。

## 兼容性说明
- 0001–0015 未修改；0016–0020 均为纯新增（Expand），旧代码可继续运行；触发器只做缺失值补齐，不覆盖显式新值。
- `v03-semantic-reclassify-v1` 在 Phase 4 完成后仍需在隔离库实际运行并改造成生成 knowledge candidate + evidence（当前仅完成台账化外部语义记忆状态切换骨架）。