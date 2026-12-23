# B站插件专项开发与验收报告（M15.4）

- 分支：`feat/plugin-special-qq-bilibili`（基线 `348922d`，初轮实现 `a6fe7f3`，本轮增量实现 `df7c114`）
- 日期：2026-12-23
- 版本策略：按负责人指令作为 M15.4 更新交付；不创建 tag/Release，最终合并与部署记录见 `docs/progress/M15.4_FINAL_REPORT.md`。
- 范围：B站插件 `bilibili`、宿主受信适配服务、迁移与 UI；复用核心人格、记忆、兴趣、活动与模型路由，不新建独立生活调度器。

## 1. 基线与审计结论（R0）

审计前 B站插件主要为离线纯函数/模拟能力，无真实账号会话、网络受控适配、证据落库、观看进度恢复、自主活动调度或写入回执闭环。本轮在 0051 基础上新增宿主侧受信 `apps/server/src/domain/bilibili-service.ts` 能力、调度入口与迁移 `0052_m15_4_qq_batch_activity.sql`，插件 manifest 增加活动模式/权限开关（全部默认关闭），并保留第一方插件 `permissions.network=false`（网络仅由宿主白名单适配器发起）。

参考锁定：SurfCore v0.8.9 `0ce8580048d3dddb21860114edb8b115d5d79d1e`（MIT）；WhaleLife B站 `aa8b2a5a95ebb45689b1ad2d18dfef0693a60b8f`（AGPL-3.0，仅借鉴设计，未复制代码）。

## 2. 本轮实现

### 2.1 账号、受控出网、证据与观看（0051 基线）

- 账号：扫码生成/轮询/取消、手工 Cookie 导入校验后加密存宿主 connections、退出登录、代际失效；状态区分 anonymous/valid/expired/verification_required/revoked。
- 出网：宿主 `biliFetch` 域名白名单（`api.bilibili.com`、`passport.bilibili.com`），Cookie 仅第一方适配器显式允许且跨域重定向剥离；`safe-http.ts` 新增 `allowPlatformCookie`，默认仍禁止。
- 发现与详情：BV/av/可信 HTTPS 解析（短链显式 `unsupported`）、recommend/popular/search/following、规则去重/兴趣/同主题上限/探索名额；视频详情与分P；字幕读取与证据落库。
- 媒体与观看：媒体上限 64 MiB、域名白名单、字节/完整性校验、写入 `media_objects`；观看进度区间合并、字幕/抽帧/恢复点、暂停/跨天、sourceVersion 变化阻断、媒体过期要求重选、仅完整播放区间 `watched=true`。
- 社交：评论读取、受控评论/回复写入（开关+已批准草稿版本/摘要+登录 csrf，返回 accepted/publicly_visible/not_confirmed/rejected/unknown，只读回查，未知不重发）；通知游标+空轮询 0 模型调用；DM/历史同步/动态发布显式 `unsupported`；QQ 分享只创建审批草稿。
- 路由 `routes-m153.ts` 新增账号/发现/视频/字幕/媒体/证据/观看/评论/通知/同步状态/不支持能力/分享 QQ 等受控接口。

### 2.2 自主活动调度与互动适配（0052，本轮 P0/P1）

- `bilibili-service.ts`：
  - 新增 `runBilibiliAutonomousActivity()`：校验启用、非 paused、必须 `activityMode=autonomous`、核心伙伴绑定与 owner；读取核心 `interest_profiles`（归属 agent/user 且非 archived/dormant）并合并插件 `interestTerms`；调用 `discoverBilibiliVideos`（新增可选 `interestTerms` 参数，仅本次粗排，不写回配置）；调用主体 `completeChat` 选择候选，严格 JSON `{choice,index|null,reason}`；无候选/null/非法选择记 skipped；模型失败记 blocked `MODEL_UNAVAILABLE`；成功写入 `growth_activities`（state=active, step=selected，progress 记录 selectionReason/sourceVersion/空 playedRanges 等，不伪造观看证据）并写 `bilibili_autonomy_runs` 与 audit。
  - 新增 `handleBilibiliActivityJob()`；`jobs/handlers.ts` 注册 `bilibili.activity`。
  - `scheduler-service.ts` 新增 3.8 扫描已启用且 `activityMode=autonomous` 的 bilibili 实例，30 分钟桶幂等入队 `bilibili.activity`；`SchedulerScanResult` 增加 `bilibiliActivities`。
  - 新增 `executeBilibiliSocialAction()`：like/favorite/follow 独立开关（`allowLike/allowFavorite/allowFollow`）、登录有效、paused 阻断、幂等 `bilibili_write_operations` 账本、平台接口适配（like `/x/web-interface/archive/like`、follow `/x/relation/modify`、favorite `/x/v3/fav/resource/deal` 且要求 folderId），返回 accepted/rejected/unknown 并标注 `realPlatformVerified:false`；未验收不伪造成功。
- `routes-m153.ts`：`/bilibili/actions/:action` 对 like/favorite/follow 调 `executeBilibiliSocialAction`，其余仍返回 `unsupported`；新增 `POST /plugins/instances/:id/bilibili/activity/run` 手动触发自主活动。
- UI（v1.3）：`BilibiliPanel` 在 `activityMode=autonomous` 时显示“试运行一次自主选择”，调用 activity/run 并以自然中文提示 planned/skipped/error；读取结果 JSON `<pre>` 收进折叠 `<details>查看本次读取诊断结果（技术信息）`；权限与写开关默认关闭。

## 3. 测试与证据

| 层级 | 命令/文件 | 结果 |
|---|---|---|
| 单元测试 | `npx vitest run apps/server/test/unit/m15-4-plugin-special.test.ts` | 10/10 通过（B站 ref/粗排/分段规划/契约 + QQ 决策解析断言；证据 `docs/progress/m15.4-plugin-special-unit.txt`） |
| 迁移/回退 0051 | `node scripts/test-migration-0051-upgrade.mjs` | 通过（证据 `docs/progress/m15.4-migration-0051.json`） |
| 迁移/回退 0052 | `node scripts/test-migration-0052-upgrade.mjs` | 通过：`bilibili_autonomy_runs` 建表、旧数据保留、自身回滚、再升级（证据 `docs/progress/m15.4-migration-0052.txt`） |
| 服务集成（真实 PostgreSQL） | `node scripts/m15.4-plugin-special-verify.mjs` | 通过：匿名状态、默认写关闭、following 无登录 blocked、字幕关闭 blocked、评论写无登录阻断、unsupported 显式、观看暂停/跨天/版本变化、`manual` 模式自主活动 blocked `MANUAL_MODE`（证据 `docs/progress/m15.4-plugin-special-verify.json`；非真实 B站平台 E2E） |
| 浏览器真实点击 | `node scripts/m15.4-plugin-special-ui-verify.mjs` | 9/9 通过：B站面板未登录/写关闭显示、活动模式与兴趣词保存落库、390px 无横向溢出（证据 `docs/progress/m15.4-plugin-special-ui-verify.json`） |
| 全量回归 | `RUN_BROWSER_E2E=1 bash scripts/verify.sh`（隔离 PG 16；提交 `df7c114`） | 见 `docs/progress/M15.4_FINAL_REPORT.md` 的最终验证记录 |

## 4. B01–B18 验收矩阵

状态：未实现 / 已实现未验 / 模拟或离线通过 / 服务集成通过 / 真实通过 / 失败 / 阻断。本轮无“真实通过”。

| ID | 状态 | 本轮证据与剩余缺口 |
|---|---|---|
| B01 | 部分实现未验 | 默认关闭、配置/迁移/回退通过；启用自动建实例、最终 UI 简化未完成 |
| B02 | 部分服务集成 | 扫码/手工导入/注销/代际状态逻辑与加密保存已实现；真实扫码、过期/换号/并发续期**阻断** |
| B03 | 部分服务集成 | ref 解析、规则粗排、`interestTerms` 本次粗排、模式开关服务测试通过；真实推荐/搜索/关注读取**阻断** |
| B04 | 部分服务集成 | 字幕/媒体/证据接口与校验已实现；真实视频字幕时间对应、多P、坏时间戳**未验证** |
| B05 | 服务集成通过（模拟/逻辑） | 暂停/跨天/取消/媒体过期/版本变化逻辑通过；真实视频观看**未验证** |
| B06 | 部分服务集成 | 评论读取、写前开关/草稿校验、无登录阻断、可见性回查逻辑；真实评论/楼中楼写入**阻断** |
| B07 | 未实现 | 私信显式 `unsupported`；主人通道/陌生人规则未接真实平台 |
| B08 | 部分服务集成 | 游标持久化/空轮询 0 模型调用逻辑已实现；真实通知轮询**未验证** |
| B09 | 已实现未验 | 点赞/收藏/关注独立开关、幂等账本与平台接口适配已实现（`realPlatformVerified:false`）；真实账号写入**未验证/未开启** |
| B10 | 未实现 | 动态/媒体发布仅草稿/`unsupported`，无真实审批发布 |
| B11 | 未实现/阻断 | QQ 分享仅创建审批草稿，无真实 QQ 回执 |
| B12 | 未实现 | 官方历史同步显式 `unsupported`，未伪造心跳/观看时长 |
| B13 | 离线/部分服务 | 域名白名单、Cookie 重定向剥离、输入校验与既有安全回归；真实提示注入/跨账号/SSRF 攻防**未验证** |
| B14 | 部分服务集成 | 写入开关、全局暂停、幂等账本与唯一约束已实现；真实平台并发领取/崩溃恢复/限流熔断**未验证** |
| B15 | 模拟/部分 | M15.3 成本质量脚本通过（确定性模拟供应商）；`bilibili_autonomy_runs.model_calls` 记录调用数；B站专项真实模型分流/token/费用/媒体字节**未运行** |
| B16 | 部分实现未验 | 自主活动读取核心兴趣、经主体模型选择候选并写 `growth_activities` + 运行台账，暂停/非 autonomous 阻断；尚未验证真实模型、完整观看证据、核心记忆/日记/反思/兴趣演化闭环（**未完成**） |
| B17 | 部分通过（未收口） | B站面板/权限开关默认关闭/390px 移动端真实点击通过；唯一入口与开发者模式隔离未完全收口 |
| B18 | 未运行/阻断 | 无真实账号 24h 运行及 7 天观察环境 |

## 5. 已知问题与未完成事项

1. **真实 B站平台全部阻断**：无获准测试账号/登录态；推荐、搜索、关注、字幕/媒体、评论写入、通知、私信、动态均未真实 E2E；不得将服务测试写作真实通过。
2. **写能力默认关闭且未授权**：评论/点赞/收藏/关注/动态/私信/历史同步/QQ分享默认关闭；本轮未开启任何真实外发。
3. **功能缺口**：私信、历史同步、动态发布仍未实现；B站分享到 QQ 仅草稿；B16 核心经历/日记/反思/兴趣闭环尚未闭环；点赞/收藏/关注仅代码适配无真实平台验收。
4. **UI 简化未完全收口**：与 QQ 共用面板，“普通模式唯一卡片、启用自动创建实例、实例/Manifest/沙箱仅开发者模式可见”的最终形态未完成；旧实例维护区保留兼容历史测试。
5. **长时运行**：24h/7d 观察未执行；真实模型/TTS/账单/第三方容器沙箱未验证。

## 6. 回滚与操作说明

- 迁移回退（先备份）：`psql "$DATABASE_URL" -f scripts/rollback-0052.sql` 移除自主运行记录表与 QQ 批量字段；`psql "$DATABASE_URL" -f scripts/rollback-0051.sql` 移除 0051 新增表/台账；均不回滚旧表数据。恢复备份后执行 `node apps/server/dist/db/migrate.js` 验证再升级。
- 操作：插件中心 → B站插件 → 配置：账号连接（扫码/手工导入/退出）、活动模式（手动/自主/暂停）、内容理解开关、社交权限开关（默认全关）、只读功能测试、自主模式“试运行一次自主选择”。
- 所有写操作必须在对应开关开启、登录有效且预算/暂停检查通过后执行；未知回执只回查，不自动重发；`realPlatformVerified:false` 表示未做真实平台验收。