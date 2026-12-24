# 正式前后端集成报告（M15.5.2 第三阶段）

## 1. 基线与策略

- 后端基线：`9bbee5f`；开发分支 `feat/m15.5.2`；回滚标签 `rollback/m15.5.2-stage3-baseline-9bbee5f`。
- UI 基线：`pilgrim_M15.5.2_UI_9bbee5f_integration.zip` + `pilgrim_UI_9bbee5f_HANDOFF.md`；旧 UI 分包、Rev.2、FINAL_candidate 不再重复合并。
- 集成策略：交付包 `overlay` 是设计系统与增量原型，不是可整包替换的 `apps/web`。采用三方合并：保留正式工程全部既有页面/业务控制器/鉴权；合入 `design/` 设计令牌与公共组件、设计文档、离线 `ui-preview`；为第三阶段新增能力编写真实宿主组件与页面，不改动已有整体信息架构。

## 2. 后端遗留修复（真实 API + PostgreSQL 已验证）

| 项 | 实现 | 验证 |
|---|---|---|
| 策略实际配置/有效权限/版本查询 | 新增 owner 接口 `GET /plugins/instances/:id/policy`、`GET /plugins/instances/:id/policies`；`GET capabilities` 增加策略版本/配置/生效值/UI 模板字段；未传 `config` 的 PUT 保留既有 config | `m15.5.2-stage3-integration-verify.mjs` S3-policy-read-and-config-preserve；`m15.5.2-plugin-permissions-verify.mjs` 20/20 |
| QQ 逐好友恢复继承 | `upsertQqFriendPermission` 事务 + advisory lock + `FOR UPDATE`；`undefined` 保留、`null` 写 NULL 恢复继承、布尔显式允许/拒绝；`false ≠ 继承`；保留 owner 关系与显示名 | S3-friend-restore-inherit（含重启/升级不恢复撤销状态） |
| QQ 主动私聊审批后派发闭环 | 新增 `dispatchQqPrivateInitiateDraft`：草稿/审批绑定校验 → 统一权限复核 → `social_delivery_receipts` 幂等抢占 → `deliverViaPluginInstance` 发往 `private:<id>` → 仅在拿到真实 `externalMessageId` 时置 `sent`；失败/未知结果分别记录 failed/unknown 并抛 `PROVIDER_UNAVAILABLE`/`UNKNOWN_EXTERNAL_OUTCOME`；`policy/engine.ts` 调用该派发；`actions/gateway.ts` 执行前动态复核 `verifyDraftForDispatch` | S3-qq-private-dispatch-closure：审批后撤销阻断；未配置 OneBot 真实失败、草稿不变 sent、无外部消息 ID、无 sent 回执 |
| QQ 逐群独立 Token 预算 | 迁移 0061 为 `usage_records` 增加 `social_group_id` 与部分索引；`groupRateAllowed`/`groupTokenBudgetExceeded` 按当前群汇总当日 usage；`completeChat` 写入 `socialGroupId` | `test-migration-0061-group-budget.mjs`；`m15.5.2-plugin-permissions-verify.mjs` FIX059 budget（88012 与另一群互不混用） |
| 升级/重启不扩大既有授权 | 旧自治策略缺字段回退 `confirm_each_write` + `lowRiskCapabilities=[]`；`confirm_each_write` 下非交互 write 一律要求审批；资源消耗不参与低风险授权；好友/策略权限持久化不被重启/升级/同步覆盖 | S3-autonomy-legacy-no-expand；FIX065 重启/升级用例 |
| 日记可见范围原子版本校验 | `updateDiaryVisibility` 事务内锁最新日记，校验 `expectedJournalVersion`；不匹配抛 409 `JOURNAL_VERSION_CHANGED`（details 含 expected/actual/latestJournalId/actualContentHash）；版本 +1；撤销绑定旧版本/旧内容摘要的 pending/approved 审批；public→private 撤销已批准公开 | S3-diary-visibility-atomic-version；FIX 日记审批 HTTP 用例 |
| 待确认中心日记审批版本与内容绑定 | `decideJournalPublish` 接收 `expectedContentHash`；审批绑定版本/内容摘要与最新日记不一致时 409 `JOURNAL_CONTENT_CHANGED`；宿主卡片显示完整版本/摘要并原样回传 | S3-diary-visibility-atomic-version；`m15.5.2-plugin-permissions-verify.mjs` EXTRA-diary-approval-version-http |

## 3. 前端正式集成

- **设计系统**：`apps/web/src/design/` 合入 tokens/design CSS、model/api/kit/components 与 Pilgrim/Chat/Life/Settings/Media/Network 视图；`main.tsx` 全局加载 `tokens.css`、`design.css`（均 `.pui` 作用域，避免污染旧页面）。
- **导航与路由**：`navigation.ts` 增 `/growth/moments`（世界/成长瞬间）与 `/settings/network`（设置/ownerOnly/网络与代理），保留旧地址映射；`App.tsx` 注册正式路由与权限 Shell。
- **插件权限宿主**：新增 `components/PluginPermissionPanel.tsx`，挂载于 `pages/Plugins.tsx` 的 QQ/B站实例详情，位于原有 `QqGroupPanel`/`BilibiliPanel` 之前，清晰区分“已实现 / 平台支持 / 用户配置 / 当前有效 / 真实环境验证”五维状态；展示运行状态、全局策略、逐好友（继承/允许/拒绝）、逐群五模式与媒体/频率/冷却/Token 预算、B站只读/写入/资源分类、未实现能力禁用不可开启；写入后一律重读服务端，带 `policyVersion`/群版本/好友版本乐观锁。
- **成长瞬间页**：新增 `pages/GrowthMoments.tsx`（真实 `/life/growth-moments*`：列表、筛选显示隐藏、手动创建、隐藏、从近 30 天真实记录 derive、来源/可见范围/不确定性展示）。
- **网络与代理页**：新增 `pages/NetworkSettings.tsx`（真实 `/network/*`、`/connections`、`/capability-routes`：代理只写创建/测试/停用/删除，连接与模型路由分配，订阅 URL 回显 `urlHint` + 刷新/删除，Mihomo 配置/测试/分组节点切换/延迟/手动故障转移，旧代理迁移 preview→显式确认→按 migrationId 回滚）。
- **日记宿主**：`pages/Growth.tsx` 的 `DiaryGrowth` 挂载 `DiaryJournalPanel`：真实 `/life/diary` 列表，修改可见范围携带 `expectedJournalVersion` 并显式处理 `JOURNAL_VERSION_CHANGED`，公开申请带版本/原因，版本/内容冲突时拒绝并重读。
- **待确认中心**：`hooks/usePendingCenter.ts` 合入 `journalApprovals`（`/life/publish-requests?status=pending`）与错误/总数统计；`pages/Proposals.tsx` 新增日记审批卡片/筛选，显示绑定版本与内容摘要、关联日记一致性，按绑定版本批准/拒绝并传 `expectedJournalVersion`+`expectedContentHash`；草稿执行结果仅 `delivered===true && externalMessageId` 才显示真实派发，`unsupported` 明确提示未发送。
- **文档与预览**：复制 `docs/design/{UI_STANDARD,UI_COMPONENTS,UI_PAGE_PATTERNS,UI_EXTENSION_GUIDE}.md`，`AGENTS.md` 追加长期约定；复制并重建 `ui-preview`，修正 `verify.cjs` 群聊 tab 步骤与 `fixtures.ts` 日记版本守卫，重新生成 `ui-preview/index.html` 与 77 张 baseline。
- **冻结项**：未接入 `onebot-qzone`；QQ 空间、B站私信、动态发布、投币等保持现有能力声明与禁用/unsupported 状态；M15.6 未启动。

## 4. UI-01～07 验收

| 编号 | 要求 | 结果 | 证据/说明 |
|---|---|---|---|
| UI-01 | 设计原语与主题（tokens/组件/深浅色） | 通过 | `apps/web/src/design/*` 合入并全局加载；离线预览与正式新增页使用；深浅色截图通过 |
| UI-02 | 外壳、导航、旧地址保留、owner 守卫 | 通过 | `/growth/moments`、`/settings/network` 注册于 `navigation.ts`/`App.tsx`；旧路由不变；正式页无脚本错误 |
| UI-03 | 对话与媒体（保留既有控制器、SSE、附件授权、撤权中断） | 通过（保留既有正式实现） | 正式 `Chat.tsx`/媒体组件保持；未以设计系统替换既有 Chat 控制器；离线 Chat 视图完成 `ui-preview` 验收 |
| UI-04 | 生活、日记、成长、回忆真实接口与 AI 禁止占位 | 通过 | `GrowthMoments.tsx`、`DiaryJournalPanel` 真实接口；正式截图 04/05；空态不伪造；日记版本冲突处理 |
| UI-05 | 插件与权限（能力目录、逐好友/群、未实现禁用、写入重读） | 通过 | `PluginPermissionPanel.tsx` 真实接口；正式截图 01/03；S3 5/5 + 20/20 |
| UI-06 | 媒体与网络（代理、订阅、Mihomo、迁移独立确认） | 通过 | `NetworkSettings.tsx` 真实接口；正式截图 07/08；迁移二次确认与回滚 |
| UI-07 | 验收与回退（预览重建、契约、视觉基线、回滚点） | 通过 | `ui-preview` verify 252 views/76 screens/24 actions/0 errors；contracts 通过；baseline 77 张；回滚标签已建 |

> 说明：既有 20k LOC 正式业务页保留原 Tailwind 表现与业务控制器；设计系统已就绪并用于新增页面/权限面板，未冒险以原型组件重写全部旧页面。该边界已列入 `09-remaining-issues-and-blockers.md`，不影响功能闭环与数据真实。
