# 后续功能如何复用这套 UI

## 加一个独立插件

1. 先确定服务需要哪些权限和在哪里使用。只需要一个按钮的插件使用 PluginCard。需要账号、可恢复状态或分项能力时由 Plugins 展示，使用 kind 为 other 的数据，不增加顶层导航。
2. 把服务端结果投影为 model.ts 中的视图类型。未知、停用、等待恢复、运行中必须分开。scope、provider、group 等 ID 只用于请求，不给普通用户展示。设置页表单复用 Field、Button、Modal，密钥只写。
3. 对账号连接注入 extras('connect', id)，配置用 extras('plugin', id)，低频技术项用 extras('pluginAdvanced', id)。变更扩展 Change 联合类型，处理成功后重新读取真实状态。失败让 Promise 拒绝，界面保留草稿。不能用定时器模拟成功。
4. 仅在有全新独立任务时增加二级路由。同时修改 navigation.ts、路由守卫和对应菜单，保留旧地址。注册真实路由后移除 Pilgrim.tabs 对相同新增项的过渡补充，避免重复。
5. 用天气插件检验是否能独立扩展。样例位于 ui-preview/main.tsx 的 Guide。生产接入时从服务端读城市与能力状态，未连接时显示配置入口，不请求设备定位。

```tsx
import { PluginCard } from './kit'
export function WeatherEntry({ connected, open }: { connected: boolean, open: () => void }) {
  return <PluginCard name="天气插件" description="按指定城市查看天气"
    status={connected ? '可使用' : '等待配置'}
    tone={connected ? 'ok' : 'neutral'} onManage={open} />
}
```

## 每次提交

- 按 INTEGRATION.md 的构建顺序运行单独的样板构建、接口断言与截图比较。新增路由补进 verify.cjs 的 routes 和交互测试。核对手机键盘、焦点、滚动、长中文、无权限、禁用、无数据、重试及深浅配色。
- 对真实应用另跑鉴权、路由、平台与数据回归。离线页面通过不抵扣这部分。禁止自动覆盖截图。确需视觉变更，附两版截图、原因、状态及范围，评审后再用 --write 冻结。
- 不允许为第三方插件新增内核专属入口。个人工作台桥接保留为可选插件。

## 插件扩展
能力目录驱动通用权限页，配置授权、有效权限、实现及实测状态分开。对象管理和策略使用宿主组件。缺失接口禁用，不允许前端绕过服务端权限。

## M15.5.2 Stage 3.1 正式工程约定

- 正式工程全部用户可见页面已完成 Pilgrim UI v2 全量迁移：公共基础控件位于 `apps/web/src/design/`，宿主统一经 `apps/web/src/components/ui.tsx` 导入；语义类与 token 增量位于 `apps/web/src/host.css`；纯布局工具类位于 `apps/web/src/design/layout.css`。`design/tokens.css`、`design/design.css` 与交付 UI 包逐字节一致，不再写“新旧页面并存/待迁移”。
- 禁止重新引入 Tailwind/PostCSS 或旧 utility 类；新功能直接复用 `design/kit.tsx`、`components/ui.tsx`、`design/layout.css` 布局原语与 `host.css` 语义类；`host.css` 不再承载通用 layout utility。如公共组件不足，在 `design/` 或 facade 内扩展并记录，不可另起平行组件库。
- 插件卡片普通用户描述先讲用户目标与授权范围；协议/适配器/网关/验证边界等技术细节放入可展开“高级说明”或开发者信息，并保留 manifest 原始说明与未验证/unsupported 标注。输入框文字草稿若需跨页面保留，使用 `apps/web/src/lib/chat-drafts.ts` 约定：按 `userId + agentId` 隔离、退出登录/401 清理、附件不持久化。
- 新增入口必须在 `navigation.ts` 登记并在 `App.tsx` 注册受守卫路由（owner 页使用 `OwnerShell` 或 ownerOnly 守卫）；保留旧地址。`ui-preview` 的 fixtures/演示行为仅用于离线验证，禁止接入正式路由或作为生产数据回退。
- 能力/权限界面严格区分实现、平台支持、用户配置、当前有效、真实环境验证五维状态；未实现能力禁用不可开启且标 unsupported/未验证；写入必须带服务端版本（策略/好友/群/日记/审批）并在成功后重新读取真实状态，409 冲突显式提示并重读。
- 验证：改正式页后运行 `npx tsc -p apps/web --noEmit`、`npm run build`、`npm test`、`npm run replay`、`npm run test:e2e` 及 `scripts/m15.5.2-stage3.1-ui-full-verify.mjs`（五视口/深色/状态审计）；离线预览另跑 `node ui-preview/contracts.mjs`、`node ui-preview/build.mjs`、`CHROME_BIN=... node ui-preview/verify.cjs`，其 252 视图/76 截图/24 交互与正式工程结果分开统计，未经评审不得 `--write` 覆盖基线。
- 具体页面/路由迁移矩阵、截图与验收证据见 `docs/m15.5.2-stage3.1/`；Stage 3 报告仅作历史参考。
