# pilgrim M15.5.2 · UI-01 至 UI-07 接入说明

2026-12-25 · S2 设计与组件交付 · 源码快照 ea69f82

## 先看什么

解压后用桌面浏览器打开 overlay/ui-preview/index.html。左下“离线预览”可切换状态、进入组件样板或重置。移动端按钮在顶栏。示例用本地内存，刷新即还原，不要输入真实秘密。可在地址末尾增加 #/growth/diary、#/plugins、#/settings/network、#/memories 或 #/guide。

UI01 的原语与主题已经包含，本包取代旧的 UI01 样板。正式设计在 overlay/apps/web/src/design。ui-preview/main.tsx 才包含演示行为。禁止把演示入口注册在正式路由或把示例数据用作错误回退。交付包不改变既有 App、Layout、生产路由、后端、迁移、锁文件或部署。仅应用补丁后，原站界面仍会保持原样，需要执行下列 S3 接入。

## 给本地编程 Agent

在独立工作分支记录 HEAD、工作树、当前测试结果与 ea69f82 的差异。先读根 AGENTS.md、PILGRIM-REPAIR.md 和 docs/m15.5.2-phase1。以交付 TSX/CSS 和截图为候选视觉基准，逐页复用，保留既有业务控制器与鉴权。只在隔离环境联调，禁止推送、部署、真实平台写入、使用私有订阅和生产数据修复。先回报冲突、再分批提交到本地，每批说明改动、截图、证据、风险和可回退点。

### 应用方式

建议从仓库根目录执行，先将 PKG 指向解压目录。补丁包括组件、文档、AGENTS 增补和预览源码。截图与离线 HTML 独立放在 overlay 中。

```sh
git status --short
git rev-parse HEAD
git apply --check "$PKG/pilgrim-ui.patch"
# 检查通过且当前工作树允许合入时再执行
git apply "$PKG/pilgrim-ui.patch"
cp -R "$PKG/overlay/ui-preview/baseline" ui-preview/
npm ci
npm run build -w @pilgrim/contracts
npm run build -w @pilgrim/web
npx --no-install tsc -p ui-preview
node ui-preview/build.mjs
node ui-preview/contracts.mjs
node ui-preview/verify.cjs
```

如已合入旧 UI01 或仓库有分歧，停止自动应用补丁，按 overlay 目录手工三方比较。保留本地新增业务。AGENTS 只追加包内 AGENTS.append.md 的新增段落，不覆盖根文件。不要同时应用补丁和重复拷贝源码。preview 脚本依赖已有 esbuild 与 Playwright，浏览器可使用 CHROME_BIN 指向现有 Chromium 可执行文件。跨系统字体、Chromium 版本会影响像素比较，差异保存在 ui-preview/actual。禁止为消除差异直接改写基准。

### 接入顺序

1. **外壳和导航。** 使用原 auth、Router、QueryClient、usePendingCenter、主题和退出逻辑。旧的 /setup、/login、/proposals、/operations 等仍走原路由。仅在已匹配的新页面挂载 Pilgrim，保留 /chat/:id、/channels、/privacy、/actions、/ops、/capabilities 深链。新增 /growth/moments 与 owner 专属 /settings/network，统一在 navigation.ts 登记后去掉 tabs 中的过渡插入。开发样板的 # 路由不能替代 BrowserRouter。非 owner 不得获取 owner 数据。使用授权后的租户、用户、伙伴、会话标识作缓存键与组件 key。切换伙伴时清理旧数据、上传和媒体。不要重复渲染 Layout 和 Pilgrim 两套导航。
2. **对话。** 提取 pages/Chat.tsx 的会话选择、草稿、附件授权、clientMessageId、版本、SSE、上传取消与重试逻辑。将 Chat 作为视图使用。port.send 只在点击发送或有效 Enter 后调用，成功接收后 resolve，失败 reject 保留草稿。复用已上传的 mediaId 避免重复上传。旧版“撤权、离开、切换伙伴”中断逻辑必须保留。跨页文字草稿与正在上传的附件由原控制器托管，样板当前在离开聊天页时卸载本地草稿。chatTools 放原有拍照、录音、屏幕和形象面板，feedback、Message.extra 放消息操作与错误。消息按可见域过滤，保留来源、时间和反馈。任何音视频采集都需逐次同意。
3. **生活与回忆。** 今天用 growth/day。日记、成长、经历、探索分开读取。禁止自动 derive、自动公开与用技术日志填充空态。记忆卡 includePending=true 与 historical 查询分开，跨页按 id 去重。先依据 isCandidate、uncertainty、status 区分候选与冲突，再映射 Memory.status。scopeKey 至少包含租户、伙伴、所有者、范围和群标识，缺失时禁止合并。若有冲突在 extras('memory', id) 补足两侧证据与原裁决入口。历史只读。关系转移复用 Cognition 的状态机和 expectedVersion，不能把任意关系简化为可恢复。日记申请通过后对接撤回与版本校验。源数据版本变化必须重新审批。
4. **插件与权限。** 一个插件对应一张主卡，多账号在详情选。Plugins 以选定记录的实例 ID 提交，QQ 使用群设置版本，不能把插件版本填进去。登录用原 LoginQr 与 PluginSpecialPanels，只有用户点击后才请求二维码。不要打开下载地址。owner 操作时校验预检和授权。不允许把读取热门内容当作完整观看。权限项没有明确提供商或期限时通过 Scope.blocked 禁用确认，先接回原授权配置。历史多范围授权撤回会影响整条 grant，列出所有范围后再确认，不要把它显示为单范围撤销。撤权必须保留前端中断事件和服务端清缓存机制。
5. **媒体与网络。** 保留授权缩略图和原图请求。按服务端的 agent 校验方式加载，必要时用已有客户端读取 blob，切换、撤权、删除后立即失效并释放对象 URL。相册按媒体 ID 引用，分页统计注明是当前列表。网络按模型、连接、旧路线、直连的优先级展示后端有效结果，不从现有卡片自行猜测。批量切换和旧代理迁移独立确认。节点连通、控制器可达、目标模型测试分别处理。回包 ok 为 false 时显式报错。订阅地址、控制密钥禁止写入日志、前端缓存、URL 和截图。
6. **系统管理。** accountActions、partnerSwitch 分别接原账户和伙伴面板。Port.extras 按键提供原功能。install 安装，connect 连接，plugin 和 pluginAdvanced 配置，model 原角色路由，/partners 人设卡版本，/system 密码，audit 系统管理，simulator 仅开发者，networkAdvanced 迁移回滚，privacy 隐私数据，diaryVersions 历史版本。待确认必须合并原中心所有类型，按类型调用原处理器，日记审批需显示完整版本。登录过期、禁用、无权限及失败分别映射 ScreenState。
7. **验收与回退。** 新入口用本地开关或独立提交逐页切换。补测真实接口和现有测试，关闭开关应恢复旧路由。保留现有数据，不回滚数据库。已在测试环境写入的业务数据需按对应服务处理，切换界面不会回滚业务写入。

### 适配器示意

以下代码嵌入已鉴权父组件。host 为本地需要从现有控制器提取的对象，无默认实现。不要创建第二个登录态或绕开后端。

```tsx
import { Pilgrim } from './design/Pilgrim'
import { persist, inspectMedia } from './design/api'
import type { Port } from './design/model'

const port: Port = {
  go: navigate, retry: host.refetch, impact: inspectMedia,
  send: host.sendWithConsent, stop: host.abortTurn,
  extras: host.renderPanel,
  async save(change) {
    const result = await persist(change, host.handleConsentApprovalOrRelationship)
    host.assertBusinessSuccess(result)
    await host.invalidateAffectedQueries(change)
  }
}
return <Pilgrim key={host.sessionKey} data={host.viewModel} port={port}
  theme={host.theme} toggle={host.toggleTheme} pathname={location.pathname}
  state={host.screenState} />
```

### 源码优先的协议核对

| 位置 | ea69f82 实际契约 |
|---|---|
| routes-media.ts | 上传能力为 kinds[kind].mimes、maxBytes 与 httpBodyLimitBytes。上传结果读取 media.mediaId。删除影响和提交都用 confirmationFingerprint。 |
| media-deletion-service.ts | 返回 memoriesRetracted、mediaClaims、messagesRedacted 等计数。缺字段要阻断并复核，不能显示为零。 |
| routes-governance.ts | 授权目录为 items、processingLocations、retentionClasses。实际提供方和期限来自授权记录。撤回调用 POST /consents/:id/revoke。 |
| routes-m1552.ts | 新代理提交 name、protocol、url。分配使用 targetType、targetId、mode、proxyId。继承用 DELETE 携带目标。控制器不会代启动容器。 |
| routes-m153.ts | QQ 群设置 PUT /plugins/instances/:id/qq/groups/:groupId，按群提交 expectedVersion、enabled、mode、自然接续、主动开题和语音。natural 表示可择机参与，mention 也包含引用。 |
| routes-cognition.ts | 晋升或撤回带 version，合并传 sourceMemoryIds 和 confirm。禁止跨可见域。 |

## S3 回报格式

逐项列出实际分支与 SHA、可复现步骤、期望、实际、证据和 PASS / FAIL / BLOCKED。附原页面与新页面同分辨率截图，说明与基准的像素差异、影响范围、是否涉及后端及回退命令。没有明确授权，不操作生产 NAS 或真实外部账号。

# 合并候选补充说明（afe8a19 / FIX-057–065 待交付）
本说明优先于旧版说明。overlay 是增量视图源码，不是完整应用。不要直接覆盖业务控制器。
- 模型：摘要、规划是任务路由，不是 L1/L3 的别名；cognitivePolicy、modelSlot、modelTasks、modelPolicy、modelAdd、modelService、modelTask 挂载真实原有表单，连接测试与模型路由测试分开。
- 插件：能力目录映射 PluginCapability，configured/effective/support/verified 独立。pluginCapability 必须由新后端契约绑定，默认适配器拒绝。pluginContacts、pluginGroupPolicy、pluginExplore、pluginObjects、pluginPolicy、pluginRuns 分别挂载真实逐好友、逐群、探索、对象、审批预算、运行记录表单。不得将缺失接口当作成功。原 connect/plugin/pluginAdvanced 保留。
- QQ：逐好友接收、回复、主动私聊、空间阅读/评论；逐群五模式、图片/语音、频率预算。B站：视频、搜索、推荐、热门、关注、相关、动态、评论阅读；评论/回复/点赞/收藏/关注/投币/发布；私信读、回复、主动发送分别配置。所有未实现能力禁用并说明。
- 网络：latency/failover 已按 afe8a19 API delta 接线；subscriptionPolicy、mihomoPolicy 由宿主绑定真实配置接口，显示刷新周期、退避、节点健康。不得回退直连。
- 日记：默认适配器拒绝 publish/visibility，直到 Agent 接入原子版本校验；仅在真实契约通过后设置 diaryVersionGuard 并覆盖对应保存处理。
- 草稿：宿主提供 chatDraft，按租户/伙伴/会话隔离，切换会话时重新挂载 Chat；不得跨域复用。maxAttachments 取服务端契约，不自行设限。
- 生活数据：mergedFrom 由真实快照映射为可读字符串，uncertainty 映射中文，不伪造证据。generationStatus/degradedReason 取真实字段。
- 导航：对照原 navigation.ts 登记所有正式路由，保留原有功能和服务器授权。
- 禁止将本包的离线 fixtures 接入正式环境。旧截图和旧 HTML 已移除，重新构建 preview 后再做视觉验收。
