# 数据迁移与回滚说明（迁移 0060）

- 开发基线：`afe8a19`；实现提交：`01a1e55`
- 迁移文件：`apps/server/migrations/0060_m15_5_2_plugin_permissions.sql`
- 回滚文件：`apps/server/migrations/rollback/0060_m15_5_2_plugin_permissions.rollback.sql`
- 约束：不改 0057/0058/0059 既有迁移；不删除历史记忆、关系状态、消息或既有审批记录；回滚仅移除 0060 新增对象。

## 1. 迁移内容

### 1.1 新表 `qq_friend_permissions`（FIX-058）
- 主键 `id uuid`；`tenant_id` 外键 `tenants(id) ON DELETE CASCADE`；`plugin_instance_id` 外键 `plugin_instances(id) ON DELETE CASCADE`。
- 唯一键 `(tenant_id, plugin_instance_id, external_user_id)`；索引 `qq_friend_permissions_scope_idx (tenant_id, plugin_instance_id, relationship, updated_at DESC)`。
- 字段：
  - `external_user_id text NOT NULL`、`display_name text`
  - `relationship text NOT NULL DEFAULT 'third_party' CHECK IN ('owner','third_party')`
  - `is_friend boolean NOT NULL DEFAULT true`
  - 三态可空布尔（NULL=继承全局/系统默认，true=局部允许，false=局部拒绝）：`receive_private`、`reply_private`、`initiate_private`、`read_qzone`、`comment_qzone`、`reply_qzone_comment`
  - `version integer NOT NULL DEFAULT 1`（乐观锁；每次配置更新 +1）
  - `synced_at timestamptz`、`updated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL`、`created_at/updated_at timestamptz NOT NULL DEFAULT now()`
- 不保存任何 OneBot 令牌/凭据；仅存好友目录元数据与权限配置。
- 级联：删除插件实例/租户时随外键级联清理该权限表（属权限配置清理，不涉及历史记忆/关系数据）。

### 1.2 扩展 `social_group_settings`（FIX-059）
新增列及默认值（对已有群设置行自动回填）：

| 列 | 类型 | 默认 | 约束/说明 |
|---|---|---|---|
| `allow_text` | boolean NOT NULL | true | 保持既有文字感知行为 |
| `allow_image` | boolean NOT NULL | false | 逐群图片感知权限（能力实现为 partial，仅句柄） |
| `allow_audio` | boolean NOT NULL | false | 逐群语音感知权限（partial，仅句柄） |
| `proactive_max_per_hour` | integer NOT NULL | 2 | 0..120 |
| `proactive_max_per_day` | integer NOT NULL | 10 | 0..1000 |
| `proactive_cooldown_seconds` | integer NOT NULL | 0 | 0..86400 |
| `daily_token_budget` | integer NULL | NULL | NULL=不限额；0..100000000 |

新增 CHECK 约束 `social_group_settings_proactive_rate_check` 同时约束上述四个上限/冷却/预算范围；迁移先 `DROP CONSTRAINT IF EXISTS` 再创建，可重复执行。

### 1.3 扩展 `growth_day_journal_publish_approvals`（日记审批修复）
- 新增 `content_hash text`（可空，兼容历史审批记录）。
- 新审批写入当前日记快照的 SHA-256 内容摘要；历史审批保持 NULL，审批时若审批绑定非最新版本或内容变化会返回 409，不会误用历史审批。
- 不修改既有 `journal_version`、`journal_id` 等列与历史审批数据。

## 2. 升级流程与顺序
1. 备份数据库（至少备份 `social_group_settings`、`growth_day_journal_publish_approvals`；本阶段新表为空）。
2. 停止旧版本服务（避免旧代码不认识新列时并发写入；旧代码本身可忽略新列，但新权限逻辑依赖新表）。
3. 部署包含 `01a1e55` 的应用代码。
4. 执行迁移 0060（使用项目迁移执行器；测试脚本 `scripts/test-migration-0060-plugin-permissions.mjs` 已验证升级/幂等/回滚/重升级）。
5. 启动服务并验证：`GET /api/plugins/capabilities/catalog`、任一 QQ 实例 `GET /api/plugins/instances/:id/capabilities`、`GET /api/plugins/instances/:id/qq/friends`（应返回空列表，或同步后填充）、`GET/PUT /api/settings/autonomy-policy` 新字段可读写。

## 3. 数据影响与治理
- 新增表初始为空；系统按“主人默认仅 receive/reply 允许、第三方默认拒绝”的内置规则运行，无需预先写入逐好友行；未同步好友前，第三方私聊默认被隔离拒绝（不写记忆/关系）。
- 既有群设置全部保留，新增列按默认值回填；既有 `mode` 不变，不会因迁移自动开启任何群或媒体/主动发言。
- 既有 B站/QQ 权限相关设置不改写；B站新增 config 开关缺省按老实例兼容默认（只读项默认开、写类默认关）由权限引擎处理，无需批量 UPDATE。
- 不修改历史记忆/关系状态；权限撤销通过逐好友/群/策略行与持久化版本生效，服务重启、插件重新启用或版本升级不会重置已有配置（权限只在 DB 显式变更）。
- 对历史数据无删除动作；若未来要审计历史第三方数据污染，应另行只读审计并制定治理方案，本阶段不执行。

## 4. 回滚步骤（0060 rollback）
1. 停止应用服务（**必须回滚到不含 FIX-057～065 依赖 0060 列的旧构建（如 `afe8a19`）**；若仅执行 SQL 回滚而运行 `01a1e55` 代码，权限引擎会因缺表/缺列报错）。
2. 备份新增配置（如需保留已配置的逐好友权限、群媒体/频率/预算设置与审批 content_hash）：执行前导出 `qq_friend_permissions`、`social_group_settings` 新列、`growth_day_journal_publish_approvals.content_hash`。
3. 执行 `apps/server/migrations/rollback/0060_m15_5_2_plugin_permissions.rollback.sql`：
   - 删除索引 `qq_friend_permissions_scope_idx` 与表 `qq_friend_permissions`；
   - 删除 CHECK `social_group_settings_proactive_rate_check` 并删除 7 个新列；
   - 删除 `growth_day_journal_publish_approvals.content_hash`。
4. 回滚是幂等的（`IF EXISTS` 保护）；已验证连续两次回滚均成功，且既有群设置行、既有日记审批行/历史数据保留。
5. 旧代码恢复运行；旧版本不读取 0060 新列，既有群模式与日记审批历史仍可用。
6. 重新升级：再次执行 0060 可成功（测试覆盖“回滚后重升级”）；被回滚删除的新配置需由备份恢复，否则回到默认权限策略。

## 5. 回滚注意与风险
- **不可仅做 SQL 回滚而继续运行新代码**：新代码查询/写入 `qq_friend_permissions` 和扩展列会失败。生产回滚应代码+迁移一起回退。
- 回滚删除 `qq_friend_permissions` 属于删除权限配置，不删除聊天记录、外部事件、记忆或关系；但回滚前应导出备份以便重升级后恢复。
- 历史 `growth_day_journal_publish_approvals` 的 `content_hash` 回滚后丢失；重升级后为 NULL，旧审批在审批时会触发版本/内容校验要求重新发起，不会错误放行。
- 迁移测试覆盖：升级后表/列/默认值/CHECK 约束、重复执行幂等、回滚保留历史数据、回滚幂等、重升级。测试报告与命令见 [历史测试记录](https://github.com/TsubakiRenka/pilgrim/blob/ce10fbf0b0e3e186d7700a90f60c45e0468040bca9c11d54bb0e1e93d047402b/docs/m15.5.2-plugin-permissions/07-test-results-and-blockers.md)。