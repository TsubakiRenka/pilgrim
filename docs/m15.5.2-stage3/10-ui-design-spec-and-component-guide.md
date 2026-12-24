# 长期 UI 设计规范与组件开发指南（M15.5.2 第三阶段更新）

长期规范全文已合入：
- `docs/design/UI_STANDARD.md`：设计令牌、颜色/间距/圆角/排版、深浅色、响应式、无障碍与禁止项；
- `docs/design/UI_COMPONENTS.md`：Button/Field/Panel/State/Status/Badge/Modal/Textarea/Spinner 等公共组件 API；
- `docs/design/UI_PAGE_PATTERNS.md`：页面骨架、列表/详情/表单/空态/错误/加载/移动端模式；
- `docs/design/UI_EXTENSION_GUIDE.md`：插件扩展与独立开发流程；
- `AGENTS.md`：已追加“M15.5.2 以后的 Web 改动”长期约定。

## 正式工程接入规则（第三阶段补充）

1. **复用入口**：新页面统一从 `apps/web/src/design/components` 与 `design/kit` 引入组件；样式作用域为 `.pui`，全局只在 `main.tsx` 加载 `design/tokens.css` 与 `design/design.css`，不得在旧页面重复加载或覆盖旧样式变量。
2. **真实数据红线**：`ui-preview/main.tsx` 与 `fixtures.ts` 仅用于离线演示/视觉回归，禁止接入正式路由、作为错误回退或生产数据源。正式页面只能调用真实 API（`api.get/post/put/patch/delete`）并处理 `ApiError`（含 code/details）与加载/空/错误/重试状态。
3. **五维状态分开展示**：能力是否实现、平台是否支持、用户是否授权（配置）、当前是否实际有效、真实环境是否验证。禁止用一个开关混合表达；未实现能力只展示禁用状态，不提供虚假开关。
4. **写入后重读**：权限/策略/对象配置写入成功后重新拉取服务端能力或对象列表，不做乐观权限扩大；版本冲突（409）显示明确冲突并重读，不得仅靠刷新掩盖。
5. **权限与可见域**：owner 专属页使用 `OwnerShell`/`requireOwner` 守卫；不把 owner 数据缓存给非 owner；切换伙伴/租户时清理查询缓存与组件 key；第三方数据不得注入主人私聊上下文。
6. **导航与旧地址**：新入口在 `navigation.ts` 登记并保留旧地址映射；不在页面内重复渲染两套导航；移动端底部/侧栏导航由既有 Layout 处理。
7. **异步与冲突**：日记/审批/策略等并发敏感操作必须携带服务端版本；按服务端错误码分支处理（`JOURNAL_VERSION_CHANGED`、`JOURNAL_CONTENT_CHANGED`、`VERSION_CONFLICT`），保留用户输入并允许重试。
8. **敏感信息**：代理/订阅/控制器密钥只写不回显；只展示 `urlHint`/`hasCredential`/`hasSecret`；截图、日志、审计不得包含密钥或真实订阅地址。
9. **验证流程**：改动后依次运行 `npx tsc -p apps/web/tsconfig.json --noEmit`、`npm run build`、`node ui-preview/build.mjs`、`node ui-preview/contracts.mjs`、`CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs`，再跑正式页浏览器冒烟/截图；新增页面/状态需补进预览路由/交互测试与基线（经评审后 `--write`），不得为消除差异擅自覆盖基准。
10. **独立第三方插件**：不为个人工作台增加内核专用桥接；第三方能力按 Manifest 声明契约（标识、中文说明、读写/资源类型、实现/验证状态、对象级权限、自主发起、审批默认权限、配置字段校验/敏感字段、UI 模板/可选组件入口），不得自行声明免除核心权限检查。

## 正式宿主映射（第三阶段）

| 组件/页面 | 正式路由/挂载点 | 真实接口 |
|---|---|---|
| `components/PluginPermissionPanel.tsx` | `pages/Plugins.tsx` QQ/B站实例详情（原配置面板之前） | `/plugins/instances/:id/capabilities`、`/permissions`、`/policy`、`/policies`、`/permission-objects`、`/qq/friends*`、`/qq/groups/:groupId` |
| `pages/GrowthMoments.tsx` | `/growth/moments`（世界/成长瞬间） | `/life/growth-moments`、`/derive`、`/:id/dismiss` |
| `pages/NetworkSettings.tsx` | `/settings/network`（ownerOnly） | `/network/proxies*`、`/subscriptions*`、`/mihomo*`、`/network/legacy-proxy-migrations*`、`/connections`、`/capability-routes` |
| `DiaryJournalPanel`（`pages/Growth.tsx`） | `/growth/diary` | `/life/diary`、`PATCH /life/diary/:id/visibility`、`POST /life/diary/:id/publish-request` |
| 日记审批卡片（`pages/Proposals.tsx` + `hooks/usePendingCenter.ts`） | `/proposals` 待确认中心/日记公开审批 | `/life/publish-requests?status=pending`、`POST /life/publish-requests/:id/decision` |
| 设计系统/样板 | `apps/web/src/design/*`、`ui-preview/*` | 禁用于生产数据；仅组件与离线交互预览 |

## 回滚方式

- 代码：`git revert <stage3 提交>` 或回到 `rollback/m15.5.2-stage3-baseline-9bbee5f`；数据库 0061 按 `08-data-migration-and-rollback.md` 回滚（只删新增列/索引，保留历史用量）；旧 UI 页面未被删除，回退不丢业务数据。
