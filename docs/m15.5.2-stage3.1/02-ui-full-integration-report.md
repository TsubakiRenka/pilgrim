# 正式前后端与 UI 全面集成报告（M15.5.2 Stage 3.1）

## 1. 任务定义与基线

- 专项：M15.5.2 Stage 3.1 UI 全面集成收尾。
- 开发基线：`dcdf5b9`（保留 Stage 3 后端修复与权限/审批/任务调度/记忆系统，不回退），本地分支 `feat/m15.5.2-stage3.1`，回滚点 tag `rollback/m15.5.2-stage3.1-baseline-dcdf5b9`。
- 依据：交付的最终 UI 集成包（`pilgrim_M15.5.2_UI_9bbee5f_integration.zip` / `pilgrim_UI_9bbee5f_HANDOFF.md`）与长期 UI 规范（`docs/design/UI_*.md`）。
- 目标：将正式工程全部用户可见页面、全局导航、弹窗、通知、空/加载/错误/禁用/权限不足状态迁移到 Pilgrim UI v2 公共组件、页面模板与设计令牌；不是仅新增页面套新样式。

## 2. 执行结果总览

| 项目 | 完成情况 |
|---|---|
| 正式页面/路由 | 27 条鉴权路由 + `/login` + `/setup` 全部迁移，见 `01-page-route-migration-matrix.md` |
| 双样式体系清理 | 删除 `apps/web/tailwind.config.js`、`apps/web/postcss.config.js`，从 `package.json`/lock 移除 `tailwindcss`/`postcss`/`autoprefixer`；全站 `.tsx` 无旧 Tailwind 视觉 utility 残留 |
| 设计系统边界 | `apps/web/src/design/tokens.css`、`design/design.css` 与交付包保持逐字节一致；`design/layout.css` 承载纯布局工具与通用布局原语；`host.css` 仅宿主语义类与少量 token/对比度补充（收尾已清除与 layout.css 重复的 utility 覆盖）；`styles.css` 只保留全局文档默认与触控地板 |
| 业务保留 | 现有 API、控制器、状态机、权限、可见域、审批版本、任务调度与真实后端功能全部保留；未重构信息架构，未删除/隐藏既有功能 |
| 宿主业务挂载 | 所有页面共用 `components/ui.tsx` facade 与 `host.css` 语义类；插件权限/配置、逐好友/逐群、日记版本、待确认版本绑定、模型路由等真实业务面板均已挂载 |
| 新增功能边界 | 未接入 `onebot-qzone`，未新增 QQ 空间/B站私信/动态发布/投币实现，未启动 M15.5.3/M15.6；未实现能力保持 disabled + unsupported 标注 |
| 授权边界 | 仅本地开发、本地提交与隔离环境测试；未推送 GitHub、未合并 main、未部署 NAS |

## 3. 关键实现说明

1. **唯一设计系统**：根 `Layout.tsx` 维持 `.pui` 与 `data-theme`；`main.tsx` 加载顺序为 `styles.css` → `design/tokens.css` → `design/design.css` → `design/layout.css` → `host.css`。将宿主增量从 `design.css` 分离到 `host.css` 后，交付离线预览的 252 视图/76 像素基线/24 交互保持完全一致（`contracts.mjs`、`verify.cjs` 通过）。
2. **布局工具自有化**：`design/layout.css` 仅提供间距/弹性/网格/换行/可见性/文本对齐与共享布局原语（split/grid2/grid3/cols-main/cols-2/cols-3/card-grid/cluster/between/inline-actions/panel-head/stack-*/span-all），不包含颜色、圆角、阴影、表面；收尾将原先散落在 `host.css` 的通用布局原语迁入 `layout.css` 并删除重复 utility，旧 Tailwind 视觉外观均由 `host.css` 语义类与设计令牌表达。
3. **公共组件兼容**：`components/ui.tsx` 继续作为宿主 facade，复用 `design/kit.tsx` 与 `design/components.tsx`；对既有测试选择器造成影响的节点补充语义 testid（`goal-card`、`plugin-instance-card`、`model-route-row`），同步更新验证脚本，不恢复旧 Tailwind 类。
4. **E2E 发现的真实 UI 缺陷修复**：
   - `Modal` 增加全屏 `button.modal-backdrop-hit`（置于卡片下、`tabIndex=-1`），修复移动端 Chrome touch adjustment 导致外部点击误命中卡片、账户菜单无法点外关闭；保留 Esc 与点击遮罩关闭。
   - `.expression-pill` 触控目标补到 44px；`.tag`/`.tag-inline` 改用 muted/text `color-mix` 通过 axe 对比度；亮色 `--warn` 提升为 `#7a5200`（仅宿主 token 补充，保持交付预览基线）。
   - `.compose .send` 圆角/触控命中修复；`.chat-layout > .dock` 解除 overflow/max-height 裁剪，修复“+”附件菜单不可点击；移动端仅给可见伙伴切换按钮挂 `partner-switcher` testid，避免 hidden 按钮抢占。
   - `Partners` 详情 tabs 改用 `aria-pressed` 按钮语义，兼容既有 E2E 与可访问性。
   - `ErrorText` 将浏览器网络错误统一为中文“网络异常：读取失败，请检查连接后重试。”，超时为“请求超时，请稍后重试。”，不再暴露 `Failed to fetch`。
   - `Proposals` 草稿执行结果兼容解包服务端 `outputSummary.summary.outputSummary`；仅在 `delivered===true` 且有外部回执时展示已派发；模拟/不支持回执明确提示未实际发送、草稿不置 sent。
5. **测试隔离稳健性**：`scripts/run-integration.mjs` 对并发后台反思提案的断言收窄到 `targetType==='memory' && operation==='add' && rationale 包含 Fake Provider` 的集合，避免无关全局 proposal 干扰；不改后端行为。
6. **验收脚本**：`scripts/m15.5.2-stage3.1-ui-full-verify.mjs` 对 27 条正式路由执行 1440/1024/768/390/320 五视口 × 深浅双主题（10 组合 = 270 次路由审计）+ `/login`、`/setup` 五视口双主题，并检查横向溢出、异常/白屏、旧视觉类、owner 无权限态、禁用控件、插件卡片文案、错误态、加载态、pageerror；状态截图 5 张，共 295 张。离线与正式统计严格分开。

## 4. 验收结论

- 正式工程全量页面/路由均使用统一 Pilgrim UI v2；未发现仅表面换色/圆角或新旧页面并存的例外。
- 编译、类型检查、单测、集成、E2E、权限/Stage3 接口/全路由 UI 审计结果见 `07-build-and-test-report.md` 与 `docs/progress/*.json`。
- 真实 QQ OneBot、QQ 空间、B 站真实账号/写入、OpenAI、Mihomo 等外部环境未运行，按 `BLOCKED`/`UNSUPPORTED` 标注；不冒充真实平台验收。
- 本报告不等同最终复审通过，交由 ChatGPT 做最终源码、功能及视觉复审后再决定是否部署。

## 5. Stage 3.1 收尾增补（2026-12-25）

在不改变已确认的信息架构、设计令牌与交付组件的前提下完成以下小型收尾，详细记录见 `14-stage3.1-closeout-incremental-report.md`：

1. **Chat 输入框草稿**：新增 `apps/web/src/lib/chat-drafts.ts`；`Chat.tsx` 将文字草稿按 `userId:agentId` 槽位写入 localStorage，页面切换/组件卸载/重载后恢复，伙伴/用户互不串草稿；发送成功与手动清空删除对应键，中止/失败恢复保留既有“不覆盖新输入”语义；输入框附件/待上传列表仍仅保存在页面内存，不恢复失效的本地文件预览。`auth.tsx` 在 logout 与 401 清理时删除所有 `pilgrim:chat-draft:v1:` 键（保留主题/侧栏等偏好）。新增真实页面切换 R09 E2E 与 Vitest 单测。
2. **R09 重核**：`06-r01-r23-review-closure-matrix.md` 的 R09 改为以 Chat 对话输入框草稿实测关闭，明确不以 Proposals 主动私聊草稿派发测试替代。
3. **1024/768/320px 深色正式页面**：`VIEWPORTS` 五档全部开启 dark，正式路由审计 270 次、`UI31-DARK-SMALL` 81 次全部通过；认证页也扩展到五视口双主题。
4. **插件卡片普通用户描述**：`Plugins.tsx` 为 QQ/B 站第一方插件提供简明普通用户摘要（目标 + 授权范围），卡片/详情/行为页统一使用；OneBot/WebSocket、宿主适配器、字幕/媒体证据、验证边界等实现细节放入可展开“高级说明 · 技术实现与验证边界”，并保留 manifest 原始说明，不删除能力声明或未验证/unsupported 标注。
5. **host.css 复用审查**：确认 `design/tokens.css`、`design/design.css` 与交付包逐字节一致；将通用布局原语迁入 `design/layout.css`，删除 `host.css` 重复的 layout utility、重复声明与无差异覆盖，保留宿主语义类和少量对比度 token；离线预览 252/76/24/0 与 `ui-preview/baseline/` 77 张保持零漂移。
