# v0.3 迁移台账（V03_MIGRATIONS）

> 重要：本地开发环境无 PostgreSQL；以下“已提交/本地验证”仅指代码与迁移文件已入库、构建/单测/静态断言通过。**0016–0027 均未在真实 PostgreSQL（包括 NAS 隔离库 `companion_test`）执行；0028 仅草稿绝不执行。** 生产/集成执行前必须备份并在隔离库演练。

## 1. 迁移列表

| 编号 | 文件 | Phase / Commit | 内容摘要 | 本地验证状态 | 真实 PG 执行状态 |
| --- | --- | --- | --- | --- | --- |
| 0001–0015 | 既有 M0–M8 迁移 | 基线 `44fb524` 及之前 | 认证/事件队列/对话/认知/动作策略/隐私导出/修复/插件扩展/伙伴系统等 | 既有 14→16 测试文件通过 | 既有历史未在本轮核对/未执行 |
| 0016 | `0016_usage_cost.sql` | Phase 1 `cb68513` / `v03-phase1` | 用量价格/币种/成本 `cost_known` 等预算 fail-closed 基础 | 构建/单测通过（`m7.test.ts` 等） | **未执行** |
| 0017 | `0017_data_migrations.sql` | Phase 2 `942f049` / `v03-phase2` | 数据迁移台账 `data_migrations`/`data_migration_items` | 构建/单测通过（`m72.test.ts`） | **未执行** |
| 0018 | `0018_provenance_expand.sql` | Phase 2 | 双轴 provenance + epistemic_status，兼容触发器双写 | 构建/单测通过 | **未执行** |
| 0019 | `0019_visibility_scope.sql` | Phase 2 | 消息/观察/记忆可见域字段与索引，owner 回填触发器 | 构建/单测通过 | **未执行** |
| 0020 | `0020_goal_relationship_ext.sql` | Phase 2 | goal motivation/initiated_by/interest_refs；relationship `ended_by_system` | 构建/单测通过 | **未执行** |
| 0021 | `0021_media.sql` | Phase 3 `862e59c` / `v03-phase3` | 媒体对象库 `media_objects` | 构建/单测通过（`m73.test.ts`） | **未执行** |
| 0022 | `0022_plugins.sql` | Phase 3 | 插件安装/实例/路由绑定 | 构建/单测通过 | **未执行** |
| 0023 | `0023_knowledge_engine.sql` | Phase 4 `6f065c6` / `v03-phase4` | 知识引擎五表、约束与索引 | 构建/单测通过（`m74.test.ts`） | **未执行** |
| 0024 | `0024_operation_capabilities.sql` | Phase 5 `1aa585d` / `v03-phase5` | `operation_capabilities` DDL + `connections.ws_url` | 构建/单测通过（`m75.test.ts`） | **未执行** |
| 0025 | `0025_channels.sql` | Phase 5 | 外部会话引用/身份绑定/投递回执 + messages 外部字段/唯一索引 | 构建/单测通过 | **未执行** |
| 0026 | `0026_attention_feedback.sql` | Phase 5 | attention_evaluations / message_feedback / world_entries | 构建/单测通过 | **未执行** |
| 0027 | `0027_ops_vision.sql` | Phase 6 `a861e01` / `v03-phase6` | observations attention 字段/约束/索引；运维索引；`retention_runs` 回执表；`privacy_exports.expires_at` | 构建/单测通过（`m76.test.ts`）；文件命名与设计建议 `0027_ops_hardening` 不同（内容合并，见最终报告偏差） | **未执行** |
| 0028 | `0028_contract_draft.sql` | Phase 7（仅草稿） | Contract 草案：移除兼容触发器/收紧 NOT NULL/删除旧 provenance_type 列（全部注释，不执行） | 仅静态检查（无任何可执行 SQL 语句）；**不加入迁移执行** | **绝不执行** |

说明：
- 0001–0015 未被本轮修改；0016–0028 编号连续且未重用。
- 0016–0027 全部按“可重复执行（IF NOT EXISTS / DO 块）”编写；但**未在真实 PostgreSQL 验证幂等执行**，不能据此声称已幂等通过。
- 0027 文件名与权威表建议的 `0027_ops_hardening.sql` 不同：实际将旧 P6 感知注意力字段（原旧指引 `0022_vision_extras` 对应新编号延迟并入）与运维支撑/保留期回执合并为 `0027_ops_vision.sql`，编号不变、未改 0001–0026；需 lead 确认。

## 2. 数据迁移工具与验证 SQL（Phase 2 产出）

- `scripts/data-migrate.mjs` 支持：`--id <migration_id> --dry-run | --apply | --status [--resume]`；迁移 ID：
  - `v03-provenance-backfill-v1`
  - `v03-visibility-backfill-v1`
  - `v03-goal-fields-backfill-v1`
  - `v03-semantic-reclassify-v1`
- `scripts/verify-data-migrations.sql` 验收断言（provenance 缺失、message owner 不一致、非法可见域、goal 字段缺失、关系状态非法计数应为 0）。
- 说明：Phase 4 后 `v03-semantic-reclassify-v1` 的完整“外部来源语义记忆→knowledge candidate + evidence + derived_from + retracted/superseded”规则是否已完整接入 `data-migrate.mjs` 需 lead 复核（Phase 2 文档曾标注为台账化骨架）；本轮 Phase 6/7 未在真实库运行数据迁移，未修改其执行结果。
- 本轮未补充 `scripts/run-integration.mjs` 与 `verify-data-migrations.sql` 对 0016–0027 新表的集成断言（明确遗留项，见最终报告 BACKLOG）。

## 3. Lead 在隔离库的执行建议顺序（未执行，待复核）

```bash
# 1) 备份（必须先执行；隔离环境示例）
DATABASE_URL="$TEST_DB_URL" BACKUP_DIR=/tmp/backup ./scripts/backup.sh

# 2) 启动 API 自动迁移或执行迁移脚本（实际命令以仓库 db:migrate/部署启动方式为准）
DATABASE_URL="$TEST_DB_URL" npm run db:migrate

# 3) 数据回填 dry-run / apply / status（隔离库 companion_test）
DATABASE_URL="$TEST_DB_URL" node scripts/data-migrate.mjs --id v03-provenance-backfill-v1 --dry-run
DATABASE_URL="$TEST_DB_URL" node scripts/data-migrate.mjs --id v03-provenance-backfill-v1 --apply
DATABASE_URL="$TEST_DB_URL" node scripts/data-migrate.mjs --id v03-visibility-backfill-v1 --apply
DATABASE_URL="$TEST_DB_URL" node scripts/data-migrate.mjs --id v03-goal-fields-backfill-v1 --apply
DATABASE_URL="$TEST_DB_URL" node scripts/data-migrate.mjs --id v03-semantic-reclassify-v1 --dry-run
# 4) 断言 SQL
psql "$TEST_DB_URL" -f scripts/verify-data-migrations.sql
# 5) 集成测试
DATABASE_URL="$TEST_DB_URL" npm run test:integration
# 6) 恢复演练
SOURCE_DATABASE_URL="$TEST_DB_URL" ADMIN_DATABASE_URL="$ADMIN_URL" ./scripts/restore-drill.sh
```

> 以上命令为建议流程，**本轮未执行**；`scripts/run-integration.mjs` 当前是否自动包含全部新迁移/新表断言未验证。

## 4. 回滚与备份

- 迁移前备份：`scripts/backup.sh`（pg_dump custom + 可选加密 + sha256）。
- 恢复：`scripts/restore.sh` 仅允许隔离库名（含 test/restore/drill）或显式 `RESTORE_ALLOW_NON_TEST=1`；生产回滚建议“镜像 tag 回退 + 备份恢复”，因 0028 未执行，本轮尚无破坏性 Contract 变更。
- 恢复演练：`scripts/restore-drill.sh` 未在本轮运行（本地无 pg 工具/隔离库）。
## 5. 0029 复核修复迁移（本轮新增，未在真实库验证）

- `apps/server/migrations/0029_review_fixes.sql`（Expand/数据修复）：`observations`、`memory_records` 增 `owner_user_id` 并回填；补 `messages_source_plugin_instance_id_fkey`；历史重复 `external_message_id` 加 `:dup:<id>` 后建 `messages_channel_external_uq`；`external_sources.consent_ref` 转 uuid 并清理非法值；补 world_entries/message_feedback/attention_evaluations 辅助索引。
- `0028_contract_draft.sql` 仍为全注释草稿、被迁移器排除、未获批准、严禁执行。
- `scripts/run-integration.mjs` 已补 0024–0029 表/列/索引/外键/迁移台账断言与迁移幂等两次重跑断言；尚未在真实 PG16+pgvector 执行。
