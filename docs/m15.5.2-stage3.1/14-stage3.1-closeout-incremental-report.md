# Stage 3.1 最终收尾增量修复报告（2026-12-25）

> 文中提到的交付清单、截图目录和阶段报告可在[清理前的历史版本](https://github.com/TsubakiRenka/pilgrim/tree/ce10fbf0b0e3e186d7700a90f60c45e0468040bca9c11d54bb0e1e93d047402b/docs/m15.5.2-stage3.1)中查阅。

- 专项：M15.5.2 Stage 3.1 UI 全面集成收尾后的最终小型收尾。
- 基线：`93b174b`（Stage 3.1 交付提交，实现提交 `acf0556`；不再大规模 UI 返工）。
- 本次实现提交：`42ff520a935f7c6576e56121d179b003bec146f8ffc39f35a6791aaca3e9a41b`（本地分支 `feat/m15.5.2-stage3.1`；最终交付提交见 `DELIVERY.md`）。
- 授权边界：仅本地开发、本地提交与隔离环境测试；未推送 GitHub、未合并 main、未部署 NAS、未新增功能、未启动 M15.5.3/M15.6、未接入 `onebot-qzone`。

## 1. 用户要求逐项完成情况

| # | 收尾要求 | 状态 | 实际改动与验收 |
|---|---|---|---|
| 1 | 修复 Chat 输入框草稿在页面切换、组件卸载后丢失；按伙伴及用户隔离；退出登录清理；补实际页面切换回归测试 | **完成** | 新增 `apps/web/src/lib/chat-drafts.ts`；`Chat.tsx` 文字草稿按 `pilgrim:chat-draft:v1:<userId>:<agentId>`（encodeURIComponent）存 localStorage，挂载/切换伙伴用 layout effect 恢复；发送成功/清空删键，发送中止/失败恢复只回填空槽位、不覆盖新输入；附件/待上传仍仅页面内存不持久化；`auth.tsx` 在 logout 与 401 清理调用 `clearAllChatDrafts()`（保留主题/侧栏偏好），localStorage 不可用/配额异常时静默降级内存。新增 `chat-drafts.test.ts` 3 项单测与真实浏览器 R09 场景（页内真实点击导航 `/chat→/growth→/chat`、整页 reload、伙伴 A/B 双向切换、退出清理、重新登录不恢复、成员账号自身 userId 槽位与退出清理）；E2E 94/94。 |
| 2 | 重新核对 R09，不得以主动私聊草稿派发测试代替对话输入框草稿测试 | **完成** | 重写 `06-r01-r23-review-closure-matrix.md` 的 R09：明确为“对话输入框草稿宿主契约”，以 Chat 输入框草稿真实页面切换/重载/隔离/退出清理实测关闭；Proposals 主动私聊草稿派发测试不再作为 R09 证据（Proposals 回归仍在 E2E 全量中）。 |
| 3 | 补齐 1024、768、320px 深色模式正式页面测试 | **完成** | `scripts/m15.5.2-stage3.1-ui-full-verify.mjs` 五档视口全部开启 dark；主路由 27×10=270 次审计，新增 `UI31-DARK-SMALL` 校验 1024/768/320 深色 81 次截图无溢出/错误/pageerror；认证页 `/login`、`/setup` 同步扩展至五视口双主题；总截图 202→295，`UI31-*` 9→11 项全通过。 |
| 4 | 简化 QQ、B 站插件卡片的普通用户描述，技术实现细节放入高级说明 | **完成** | `Plugins.tsx` 增加 `PLUGIN_PRESENTATIONS` 展示层映射：QQ 卡片为“连接 QQ 账号，让她在你授权的范围内接收并回复私聊、参与群聊。”；B 站卡片为“连接 B 站账号，让她在你授权的范围内发现和观看感兴趣的内容，并按需互动。”；目录卡片/详情概览/行为页统一使用简明摘要。详情概览新增可展开 `<details>`“高级说明 · 技术实现与验证边界”，收纳 OneBot v11 反向 WebSocket/宿主适配器/扫码/字幕证据/游标等实现细节与验证边界，并附 manifest 原始 `description`；未改 manifest/API/权限判定，未实现能力仍 disabled/unsupported，未验证项仍如实标注。新增 `UI31-PLUGIN-COPY` 自动化断言。 |
| 5 | 补交 Stage 3.1 原始测试日志 | **完成** | 原日志在 `docs/m15.5.2-stage3.1/logs/`，因 `.gitignore` 忽略 `logs/` 与 `*.log` 未进入旧源码 ZIP。现已原样复制为已跟踪 `.txt`：`docs/m15.5.2-stage3.1/test-logs/stage3.1-original/`（14 份原始日志）；收尾复跑日志保存至 `test-logs/closeout/`（7 份）；索引 `test-logs/README.md` 说明来源、结果与外部环境边界。 |
| 6 | 检查 `host.css` 可复用样式，避免第二套独立设计体系；不做大规模重构 | **完成（小范围整理）** | 审计确认 `design/tokens.css`、`design/design.css` 仍与交付 UI 包逐字节一致。将 `host.css` 中跨页复用的纯布局原语（`split/grid2/grid3/cols-main/cols-2/cols-3/card-grid/cluster/between/inline-actions/panel-head/stack-xs/sm/lg/span-all`）迁入 `design/layout.css`（仅布局属性，无颜色/圆角/阴影/表面）；删除 `host.css` 与 `layout.css` 重复的 layout utility（mt/mb/ml/py/pb/block/truncate/justify-end/items-end/max-w-*/min-h-[44px]/grow）并合并少量重复声明（logo、modal-backdrop、chat-profile-btn、modal-foot、btn.small、consent-card btn）；`design.css`/`tokens.css` 未改；离线预览 252/76/24/0 与 77 张 baseline 零漂移。 |
| 7 | 更新验收矩阵，重新执行构建及相关回归测试 | **完成** | 更新 `04`~`07`、`08`~`13`、`01`/`02`/`03`、`AGENTS.md`、`docs/design/UI_{STANDARD,COMPONENTS,EXTENSION_GUIDE}.md`；复跑构建、Vitest、replay、浏览器 E2E、`run-integration`、全路由 UI 审计与离线预览验证，日志在 `test-logs/closeout/`，汇总见 `07-build-and-test-report.md`。 |
| 8 | 提交最新源码、commit ID、增量修复报告及测试结果 | **完成** | 本报告 + `DELIVERY.md` + 最新源码 ZIP（由最终交付提交 HEAD 生成）；最终交付 commit ID 以 `git log -1` 与交付回复为准。 |

## 2. Chat 输入框草稿：根因与实现细节

**根因**：`Chat.tsx` 原先只用 `useState<Record<string,string>>` 保存草稿，键仅为 `agentId`；离开 `/chat` 触发组件卸载或刷新即丢失；且未包含 `userId`，同一浏览器切换账户时无法在存储层天然隔离。

**实现**：
- `apps/web/src/lib/chat-drafts.ts`：`chatDraftStorageKey(userId, agentId)` = `pilgrim:chat-draft:v1:${encodeURIComponent(userId)}:${encodeURIComponent(agentId)}`；`readChatDraft` / `writeChatDraft`（空串删除键）/ `clearAllChatDrafts`（只删此前缀键，保留主题/侧栏）。所有 localStorage 访问均 try/catch，SSR/隐私模式/配额异常返回空或忽略写入。
- `Chat.tsx`：`draftKey = userId && agentId ? `${userId}:${agentId}` : ''` 作为内存槽位键；`writeDraftFor` 同时写存储与状态；`restoreDraftFor` 只在目标槽位空白时恢复（保持原发送失败/中断不覆盖新输入语义）；`useLayoutEffect` 在首次挂载/切换伙伴时从存储补读，避免首帧闪空；发送成功 `setDraft('')` 与手动清空会删键；附件/待上传状态仍仅内存（本地 File/objectURL 跨页面恢复会产生无效预览，不在本轮范围）。
- `auth.tsx`：`logout()` 在清 csrf/activeAgent/query cache 后调用 `clearAllChatDrafts()` 再跳转 `/login`；`companion:unauthorized` 401 处理也清理草稿，避免会话失效后残留。
- `apps/server/test/unit/chat-drafts.test.ts`（Vitest 经相对路径导入 web 纯函数）：3 项覆盖跨用户+伙伴隔离、退出清理保留偏好、Storage 不可用/写入抛错降级。

## 3. R09 浏览器回归（`scripts/e2e-browser.mjs`）

场景名：`R09 浏览器：Chat 输入框草稿跨页面切换/重载保留、按用户+伙伴隔离、退出登录清理`。不使用主动私聊草稿派发/Proposals 测试替代，全程真实浏览器 + 真实 API/Postgres：

1. 读取 `/api/auth/me` 得当前 owner userId 与原伙伴 A；创建临时第二伙伴 B。
2. 打开 `/chat`，在 `aria-label="输入消息"` 输入 `R09 对话输入框跨页草稿 <ts>`。
3. 真实点击侧栏 `aside a[data-zone="world"]` 到 `/growth`（Chat 卸载），再点 `a[data-zone="companion"]` 返回 `/chat`；等待输入框值恢复为草稿。
4. 整页 `page.reload()`；等待 composer 就绪并恢复同一草稿。
5. 点击伙伴菜单切到 B：输入框为空；填写 B 草稿；切回 A 恢复 A 草稿；切回 B 恢复 B 草稿；再切回 A 恢复 A 草稿。
6. 检查 localStorage：键精确为含 owner userId + A/B agentId 的两个 `pilgrim:chat-draft:v1:*` 键且值匹配。
7. 归档临时伙伴 B，记录退出前草稿键数=2；点击账户菜单 `account-logout` 退出到 `/login`；检查 localStorage 草稿键数=0。
8. 同一 owner 重新登录并打开 `/chat`：输入框为空（旧草稿未恢复）。
9. 退出后登录 `e2e_member`：确认 `/api/auth/me` 有可用伙伴，打开 `/chat` 输入为空；填写成员草稿后检查 localStorage 仅 1 个草稿键，键使用成员 userId + 成员 agentId 且不等于 owner 键；成员退出后草稿键数=0；再登录 owner 供后续 6.13 账户退出用例执行。
10. 结果：E2E 全量 **94/94**；报告 `docs/progress/m15.5.2-stage3.1-closeout-e2e.json`，原始输出 `test-logs/closeout/browser-e2e.txt`。

> 说明：跨用户同时并存隔离由单测 `chat-drafts.test.ts` 直接验证不同 userId+agentId 键互不读写；浏览器端用真实双账号分别检查存储键归属与退出清理，未把不同 BrowserContext 的天然隔离当作跨用户键隔离证据。附件不持久化，既有 6.11 同页内伙伴切换附件隔离仍保留，测试结束清空输入框避免污染后续场景。

## 4. 深色小视口正式页面测试

- `VIEWPORTS`：1440×900、1024×768、768×1024、390×844、320×720 全部 `light:true, dark:true` → `THEME_COMBINATIONS=10`。
- 主路由：27 路由 × 10 = 270 次正式运行截图（原 189）；新增 `UI31-DARK-SMALL`：1024/768/320 深色共 81 次截图，逐路由检查 doc/body 溢出、hasError、空内容、pageerror。
- 认证页：`/login`、`/setup` 从仅 1440/390 扩至五视口 × 双主题（20 张，原 8 张）。
- 状态页：空态/加载/错误/权限不足/B 站插件禁用态 5 张（1440×900）；总截图 **295 张**（原 202），目录清单见 `04-ui-screenshot-catalog.md`。
- `UI31-ROUTES` 同时校验 10 个组合键全部出现；`UI31-*` 共 11 项全 PASS（`test-logs/closeout/ui-full-verify.txt`、`docs/progress/m15.5.2-stage3.1-ui-full.json`）。

## 5. QQ / B 站插件卡片文案

- 普通用户摘要（`Plugins.tsx` `PLUGIN_PRESENTATIONS`）：
  - QQ：`连接 QQ 账号，让她在你授权的范围内接收并回复私聊、参与群聊。`
  - B 站：`连接 B 站账号，让她在你授权的范围内发现和观看感兴趣的内容，并按需互动。`
- 目录卡片（`main .item-card`）、详情概览与行为页使用摘要；搜索结果仍可用原 manifest 技术词检索。
- 详情概览提供默认折叠的“高级说明 · 技术实现与验证边界”，内容包含 OneBot v11 反向 WebSocket/宿主群授权去重隔离/QQ 空间未接入边界；B 站宿主受控适配器/扫码凭据隔离/内容发现与规则粗排/字幕媒体证据/观看恢复/评论/游标/逐稿审批/未实现私信动态投币禁用/真实平台未验收边界；并附“manifest 技术说明：<原始 description>”。开发者模式 manifest 记录/原始能力声明保留。
- 未新增虚假开关：B 站私信/动态发布/投币、QQ 空间等仍由真实能力目录返回 unsupported/disabled；真实平台验证仍 BLOCKED。
- 自动断言：`UI31-PLUGIN-COPY`（卡片摘要无 OneBot/WebSocket/适配器/字幕/证据/游标等词，且高级说明含技术实现与 manifest 说明）+ `UI31-STATE-DISABLED`（既有禁用/unsupported 检查）。

## 6. host.css 复用审查结论

| 发现 | 处理 |
|---|---|
| `host.css` 末尾重复定义了 `layout.css` 已有的 `mt-*`/`mb-*`/`ml-*`/`py-2`/`pb-3`/`block`/`truncate`/`justify-end`/`items-end`/`max-w-*`/`min-h-[44px]`/`grow` 等 utility，形成两份布局工具来源 | 从 `host.css` 删除重复定义；`layout.css` 的 `.grow`/`.max-w-2xl` 采用原先最终生效值（`flex:1`、`width:100%`），保持级联结果一致 |
| 页面级共享布局原语（split/grid2/grid3/cols-*/card-grid/cluster/between/inline-actions/panel-head/stack-*/span-all）散落 `host.css`，新页面复用不便 | 整体迁入 `design/layout.css`（仅布局属性；响应式折叠规则一并迁入），`host.css` 只保留语义外观/宿主 token 增量 |
| `host.css` 少量选择器重复声明（logo、modal-backdrop、chat-profile-btn、modal-foot、btn.small、consent-card btn） | 合并为单一有效声明块，保持最终计算样式一致 |
| 交付冻结文件可能被误改风险 | `git diff 93b174b -- apps/web/src/design/tokens.css apps/web/src/design/design.css` 为空；离线预览 `verify.cjs` 252/76/24/0 与 baseline 77 张零差异 |

未做大规模样式重构：宿主 1500+ 行语义类保持原样，仅在 `host.css` 头部补充职责注释，避免后续再新增第二套 utility/视觉层；长期约定同步到 `AGENTS.md`、`UI_STANDARD.md`、`UI_COMPONENTS.md`、`UI_EXTENSION_GUIDE.md`。

## 7. 本轮改动文件

- 前端实现：`apps/web/src/lib/chat-drafts.ts`（新增）、`apps/web/src/pages/Chat.tsx`、`apps/web/src/auth/auth.tsx`、`apps/web/src/pages/Plugins.tsx`、`apps/web/src/design/layout.css`、`apps/web/src/host.css`。
- 测试/脚本：`apps/server/test/unit/chat-drafts.test.ts`（新增）、`scripts/e2e-browser.mjs`（新增 R09 场景 + 6.11 草稿清理）、`scripts/m15.5.2-stage3.1-ui-full-verify.mjs`（五档双主题、认证页全视口、`UI31-DARK-SMALL`、`UI31-PLUGIN-COPY`）。
- 日志/报告：`docs/m15.5.2-stage3.1/test-logs/`（原 14 份 + 收尾 7 份 + README）、`docs/progress/m15.5.2-stage3.1-ui-full.json`、`docs/progress/m15.5.2-stage3.1-closeout-e2e.json`、`docs/screenshots/m15.5.2-stage3.1/`（295 张）。
- 文档：`docs/m15.5.2-stage3.1/{01..14}*.md`、`README.md`、`DELIVERY.md`、`AGENTS.md`、`docs/design/UI_{STANDARD,COMPONENTS,EXTENSION_GUIDE}.md`。

## 8. 未完成事项 / 设计差异 / 阻塞

- 本轮用户要求的小型收尾项全部完成；无新增功能。
- 设计差异：插件摘要为前端展示层映射（API manifest 原说明保留）；Chat 草稿持久化仅文字、不含附件（避免失效 File 预览）；localStorage 不可用时仅同页内存保留草稿（不阻塞聊天）；均已在 `13-remaining-issues-design-diffs-and-blockers.md` 记录理由。
- 真实 QQ OneBot/QQ 空间/B 站账号与真实写操作/OpenAI/Mihomo/第三方容器仍 **BLOCKED / UNSUPPORTED**，本环境不能执行真实平台验收，不以模拟测试代替。
- 未推送 GitHub、未合并 main、未部署 NAS，等待最终部署授权。
