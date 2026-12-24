# 数据迁移与回滚说明（M15.5.2 Stage 3.1）

> Stage 3.1 收尾（2026-12-25）未新增/修改任何数据库迁移、表结构或后端数据写入；仅浏览器端新增本地草稿存储键（可由退出登录/清站点数据清除，不参与服务端迁移/备份）。下文 0061 迁移与回滚演练保持 Stage 3.1 既有结论。

## 1. 新增迁移 0061

- 文件：`apps/server/migrations/0061_m15_5_2_stage3_group_budget.sql`
- 内容：
  - `ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS social_group_id text`
  - 部分索引 `usage_records_social_group_day_idx (tenant_id, plugin_instance_id, social_group_id, created_at DESC) WHERE social_group_id IS NOT NULL`
- 目的：QQ 群每日 Token 预算按 `social_group_id` 独立统计，避免一个群消耗挤占其他群预算。
- 兼容性：仅新增可空列与索引，不修改/删除既有列与数据；旧行 `social_group_id IS NULL` 不计入任何群预算；旧代码忽略该列可运行。
- 回滚：`apps/server/migrations/rollback/0061_m15_5_2_stage3_group_budget.rollback.sql` 仅 `DROP INDEX IF EXISTS ...`、`ALTER TABLE usage_records DROP COLUMN IF EXISTS social_group_id`，保留历史用量行与 Token 统计。

## 2. 备份与执行

```bash
# 迁移前逻辑备份（生产/隔离库均应先备份；本地仅演练）
pg_dump "$DATABASE_URL" -Fc -f pilgrim_before_0061.dump

# 应用迁移（服务启动时执行迁移；或使用项目迁移入口）
npm run build:server
node apps/server/dist/main.js   # 启动时自动迁移到 0061

# 验证
node scripts/test-migration-0061-group-budget.mjs
```

回滚步骤（停服后）：
```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/server/migrations/rollback/0061_m15_5_2_stage3_group_budget.rollback.sql
# 如需完全恢复备份：
pg_restore --clean --if-exists -d "$DATABASE_URL" pilgrim_before_0061.dump
```

## 3. 数据语义与升级保护

- **不扩大旧授权**：旧自治策略存储缺 `actionPolicyMode`/`lowRiskCapabilities` 时，读取回退 `confirm_each_write` + 空清单；不会把旧数据解释为低风险自动执行。
- **好友权限**：`null` 为恢复继承，`false` 为显式拒绝；升级/重启/实例禁用再启用不清空既有行，不将撤销改为允许。
- **策略/群设置**：迁移不改写 `plugin_permission_policies`、`social_group_settings`、`qq_friend_permissions` 等既有数据；版本字段继续使用乐观锁。
- **日记**：0061 不改日记表；版本由既有版本列原子递增，审批绑定版本/摘要的撤销在业务事务内完成。
- **用量记录**：新增列只影响新写入（调用上下文带 `socialGroupId`）；历史用量行保留且不归属任何群；回滚不删除历史行。

## 4. 已验证的迁移测试

- `scripts/test-migration-0061-group-budget.mjs`：
  - 旧库迁移到 0061；既有 5 行 / 3634 tokens 历史用量保留；
  - 索引 `usage_records_social_group_day_idx` 存在；
  - 重复迁移幂等；回滚仅删除索引/列且保留历史用量；回滚后重升级成功。
- `test-migration-0057-upgrade.mjs`、`0058-memory-quality.mjs`、`0059-closeout.mjs`、`0060-plugin-permissions.mjs` 全部 PASS。
- 更早 0040～0056 迁移脚本按 `verify.sh` 入口保留（本轮未逐一重跑全部，已由阶段一/收尾报告记录；CI 空库会执行）。

> 注：备份恢复演练 `scripts/restore-drill.sh` 需 `pg_dump`/`pg_restore` 与隔离库；本阶段以 `test-migration-0061` 的实际升级/回滚/历史数据保留验证为主，未对生产库执行任何备份恢复或数据清理。


## 5. Stage 3.1 专项说明（无新增迁移）

- Stage 3.1 只修改前端工程/样式/测试脚本/文档，**没有新增或修改数据库迁移**；当前最新迁移仍为 `0061_m15_5_2_stage3_group_budget.sql`（Stage 3 既有，已在隔离库完成升级→回滚→重升级与历史用量保留验证）。
- 本地开发回滚点：tag `rollback/m15.5.2-stage3.1-baseline-dcdf5b9` 指向 `dcdf5b9`；Stage 3.1 改动全部在本地分支提交，回退只需回退对应提交（或重置到该 tag），不回退 Stage 3 后端修复。Stage 3.1 未执行生产库迁移、备份恢复或数据清理。
- 前端升级不改变数据库授权/策略/日记/用量行；刷新浏览器缓存即可加载新前端静态资源（CSP 与 API 不变）。
