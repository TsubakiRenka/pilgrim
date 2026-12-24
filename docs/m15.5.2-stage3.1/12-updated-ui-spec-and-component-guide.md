# 更新后的长期 UI 设计规范与组件开发指南（M15.5.2 Stage 3.1）

本文件是 Stage 3.1 交付索引摘要；规范正文已更新到仓库长期文件，后续版本直接以这些文件为准：

| 文件 | Stage 3.1 更新内容 |
|---|---|
| `AGENTS.md` | 替换第三阶段过渡约定为 Stage 3.1 全站唯一 UI 体系强制规则：禁止重新引入 Tailwind/旧 utility 视觉类、禁止第二套样式；新页面复用 `design/` 公共组件与 `components/ui.tsx` facade；收尾补充草稿按用户+伙伴持久化/退出清理、插件普通描述与高级说明分层、`layout.css` 复用原语约定；验证命令与离线/正式统计分开；真实平台 BLOCKED 口径 |
| `docs/design/UI_STANDARD.md` | 版本升至 2.1；2.1 节强制规定：唯一视觉体系、`design/{tokens,design}.css` 冻结逐字节一致、宿主增量仅 `host.css`、`layout.css` 承载布局原语且禁止视觉属性、组件优先、五维状态、状态完整性、信息架构与业务完整、验证口径；收尾补充插件卡片文案分层、输入框草稿隔离与五视口双主题回归 |
| `docs/design/UI_COMPONENTS.md` | 更新公共组件来源与宿主 facade 导出表（PageTitle/Panel/Button/Field/Modal/ErrorText/Empty/Spinner/Tag/Tabs 等）；记录 Modal 背景热区、44px 触控、对比度修复、ErrorText 中文错误；删除“对接 Tailwind”旧说明 |
| `docs/design/UI_PAGE_PATTERNS.md` | 新增 Stage 3.1 正式宿主模板分组：全局框架、陪伴、她的世界、共同回忆、设置、伙伴与人格、待确认与治理，并登记 27 条鉴权路由 + 认证页 |
| `docs/design/UI_EXTENSION_GUIDE.md` | 替换第三阶段“既有业务页保留原样式”的过时约定为全量迁移后规范；新增插件/新页面接入步骤、版本冲突/五维状态、草稿持久化、插件摘要/高级说明约定、五视口深浅色与离线/正式测试命令 |
| `ui-preview/` | 保持离线预览（`index.html` 重建，仍自包含无外网请求）；`baseline/` 77 张保持未覆盖；`verify.cjs` 252 views/76 screens/24 actions/0 diff/0 error |
| `apps/web/src/design/` | `tokens.css`、`design.css` 与交付 UI 包逐字节一致；`layout.css` 承载布局 utility 与共享页面布局原语（split/grid/cols/stack/panel-head 等，无颜色/圆角/阴影/表面） |
| `apps/web/src/host.css` | 正式宿主语义样式与少量宿主 token/对比度修复（`.pui` 作用域；最后加载）；收尾删除与 `layout.css` 重复的 layout utility 与重复声明，不再承载通用布局工具 |

## 1. 正式工程样式加载顺序（不可随意调整）

`apps/web/src/main.tsx`：
1. `styles.css`（仅全局文档默认、preflight 等价 reset、触控地板、`chat-body` 等宿主必需规则）
2. `design/tokens.css`（冻结）
3. `design/design.css`（冻结）
4. `design/layout.css`（布局工具）
5. `host.css`（宿主语义类与 token 覆盖，最后加载）

## 2. 新功能/新页面开发清单

1. 先读 `docs/design/UI_STANDARD.md`、`UI_COMPONENTS.md`、`UI_PAGE_PATTERNS.md`、`UI_EXTENSION_GUIDE.md`。
2. 从 `apps/web/src/components/ui.tsx` 导入 PageHeader/Card/Button/Field/Modal/Empty/Spinner/ErrorText/Tags/Tabs 等；如需新增公共能力，在 `design/kit.tsx` 或 `components/ui.tsx` 内扩展并复用设计令牌；禁止页面局部另写一套颜色/圆角/阴影。
3. 布局用 `design/layout.css` 的布局工具/原语（stack/cols/panel-head/inline-actions/grid 等）；语义外观使用 `host.css` 语义类。不得在 `host.css` 再定义一份 layout utility，不得写旧 Tailwind utility（如 `bg-white`、`rounded-xl`、`text-sm` 等）或新增 PostCSS/Tailwind 配置。
4. 插件卡片/普通页面文案先给用户目标与授权范围；协议/适配器/网关/验证边界等技术细节放到可展开“高级说明”或开发者信息，不得删除/伪装未验证与 unsupported 状态。输入草稿若需持久化，按 `userId + agentId` 组合键存储并在退出登录/401 清理，不得保存失效的本地附件预览。
5. 数据/权限/审批复用现有系统：读取真实 API；写入带服务端版本并处理 409；失败保留草稿并显示真实错误；未实现/平台不支持能力显示 disabled + unsupported/未验证，不提供虚假开关。
6. 覆盖加载、空、错误、禁用、无权限状态；1440/1024/768/390/320 五视口与深浅主题不横向溢出、不重叠、触控目标 ≥44px、中文文案可访问。
7. 在 `navigation.ts` 登记路由（保留旧地址）、`App.tsx` 注册守卫；更新 `UI_PAGE_PATTERNS.md` 与迁移矩阵。
8. 测试：`npx tsc -p apps/web --noEmit` → `npm run build` → `npm test` → `npm run replay` → `npm run test:e2e` → 隔离库相关 verify 脚本 → `scripts/m15.5.2-stage3.1-ui-full-verify.mjs`（或按新路由更新脚本）；离线预览另跑 `contracts.mjs`/`build.mjs`/`verify.cjs`，未经评审不得 `--write` 改基线。

## 3. 验收证据索引

页面/路由矩阵见 `01-page-route-migration-matrix.md`；正式工程全页面截图与状态审计见 `04-ui-screenshot-catalog.md`；离线预览与正式测试分开统计见 `07-build-and-test-report.md`。
