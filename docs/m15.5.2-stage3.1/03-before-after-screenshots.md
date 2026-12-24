# 修改前后截图对照（M15.5.2 Stage 3.1）

## 1. 采集方式

- **修改前（基线）**：`git worktree add --detach /tmp/pilgrim-before dcdf5b9`，独立构建基线前端静态资源；通过本地受控 API/Worker + 静态代理打开真实登录流程，在隔离库中以 owner 登录后逐路由采集。
- **修改后（Stage 3.1）**：同一 API/Worker、同一隔离库与同一账号，静态代理指向当前 `apps/web/dist`，按相同脚本、相同路由顺序、相同视口截图。
- 采集脚本为临时脚本（提交前已删除）；截图本体与联系表归档在 `docs/screenshots/m15.5.2-stage3.1-compare/`，不纳入 UI 承诺的离线预览基线；离线预览仍以 `ui-preview/baseline/` 为准。

## 2. 对照截图清单

目录结构：

- `before/1440/<slug>.png`、`before/390/<slug>.png`：基线旧 UI，共 54 张（27 路由 × 桌面 1440 + 移动 390）。
- `after/1440/<slug>.png`、`after/390/<slug>.png`：Stage 3.1 新 UI，共 54 张（同路由/视口）。
- `contact-1440.png`、`contact-390.png`：12 个关键页面（Chat/成长/日记/知识/记忆/相册/伙伴/设置/网络/插件/待确认/授权）左右并排对照联系表。

覆盖的 27 路由 slug：`chat`、`partners`、`proposals`、`growth`、`growth-moments`、`growth-diary`、`knowledge`、`channels`、`consents`、`actions`、`todos`、`settings-network`、`settings-media`、`settings`、`capabilities`、`plugins`、`privacy`、`audit`、`ops`、`system`、`companion`、`memories`、`goals`、`interests`、`relationship`、`memories-experiences`、`memories-album`。

## 3. 对照观察结论

| 维度 | 修改前（dcdf5b9） | 修改后（Stage 3.1） |
|---|---|---|
| 页面体系 | 新增页面/面板使用 v2，主页面仍为 Tailwind 旧样式，两套视觉并存 | 全部 27 路由 + 认证页统一 `.pui` 设计令牌、语义类与公共组件 |
| 布局与间距 | 旧页面卡片/间距/边框由 Tailwind utility 决定，与 v2 页面不一致 | 统一 PageHeader/Panel/Stack/Grid/Button/Field 模板；`layout.css` 仅保留布局工具 |
| 数据展示 | 旧表格式列表、卡片密度/状态标签不统一 | 统一语义卡片、状态 Badge、空/加载/错误态与 44px 触控目标 |
| 弹窗与遮罩 | 移动端点外关闭会误命中卡片；compose 附件菜单被裁剪 | Modal 增加背景热区按钮；dock 解除裁剪；移动端账户菜单可正常关闭 |
| 可访问性 | 部分 Muted tag 对比度不足、表情按钮 34px | `.tag`/`.tag-inline` 对比度修复；`.expression-pill` 44px；axe 扫描 0 违规 |
| 错误态 | 直接暴露 `Failed to fetch` | 中文网络错误提示 + 重试语义；加载/禁用/无权限态完整 |

具体 54 组前后对照与 2 张联系表见上方目录；正式全页面截图（收尾复跑后 295 张）另见 `04-ui-screenshot-catalog.md`。
