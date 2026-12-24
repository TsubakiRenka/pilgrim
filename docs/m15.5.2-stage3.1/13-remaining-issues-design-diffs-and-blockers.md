# 剩余事项、设计差异及阻塞说明（M15.5.2 Stage 3.1）

## 1. 真实环境阻塞（BLOCKED / UNSUPPORTED，不计作通过）

| 项目 | 状态 | 原因与说明 |
|---|---|---|
| 真实 QQ OneBot 连接、好友同步、私聊/群聊收发与回执 | **BLOCKED** | 无真实 OneBot 地址/授权账号。已验证未配置返回 `ONEBOT_CONNECTION_NOT_CONFIGURED`、主动私聊未配置真实失败不伪造 sent；统一权限门/草稿/审批/隔离/派发前复核已本地验证 20/20 + 5/5。 |
| QQ 空间（读动态/评论/发布/回复评论） | **UNSUPPORTED / BLOCKED** | OneBot 适配器无对应接口；能力目录 5 项 unsupported，UI 禁用且 PUT allow 403 `CAPABILITY_UNSUPPORTED`。`onebot-qzone` 本版本不接入，待 M15.5.3 独立验证。 |
| QQ 图片/语音真实下载与 ASR/视觉理解 | **BLOCKED** | 仅权限过滤/受限句柄本地验证；未接真实下载/识别。 |
| 真实 B 站账号登录、浏览、评论/回复/点赞/收藏/关注 | **BLOCKED** | 无真实账号 Cookie/网络授权；权限门、能力分类、审批与受控上游已验；不宣称已真实观看/互动。 |
| B 站私信读取/回复/主动发送、发布动态、投币 | **UNSUPPORTED / BLOCKED** | 平台接口未实现，调用返回 `unsupported`/`delivered:false`，不伪造成功；独立策略项与陌生人限制保留但禁用；本阶段冻结不扩展。 |
| B 站真实字幕/音频 ASR、真实视觉/云模型 | **BLOCKED** | 音频 unsupported；视觉仅受控关键帧 v0；真实模型服务未接入/未授权。 |
| 真实 OpenAI/外部模型供应商、真实 Mihomo 控制器/容器/外网订阅/目标站连通 | **BLOCKED** | 非本阶段范围；受控本地端点与 fail-closed 契约验证通过；真实网络/容器不可用或未授权。 |
| 真实第三方插件容器自动恢复/商店沙箱 | **BLOCKED / 受控** | 受控插件恢复/安装验证通过；真实第三方容器运行/商店/外部服务未验证；本环境无 Docker。 |
| 真实平台写操作、生产 NAS 部署、生产库迁移/备份恢复 | 未执行 | Stage 3.1 授权仅限本地开发、本地提交、隔离环境运行与测试；NAS SSH 认证问题暂不处理，不作为 UI 集成未完成理由。Commit/合并/推送/NAS 部署需后续授权确认。 |

## 2. 设计差异及原因记录（在规范内扩展，不另建体系）

| 差异/扩展 | 原因 | 处理与约束 |
|---|---|---|
| 宿主增量样式放 `apps/web/src/host.css`，而非直接改 `design/design.css` | 交付 UI 包的 `design/tokens.css`、`design/design.css` 需保持逐字节一致以冻结 `ui-preview` 76 张像素基线；正式宿主 27 个页面需要大量语义类与少量对比度修复 | `host.css` 在 `main.tsx` 最后加载、全部规则限定 `.pui`；新增 token（`--warn: #7a5200` 及 RGB 三元组）仅宿主生效；收尾已清理其中重复 layout utility、与 `layout.css` 重叠的声明及重复规则，通用布局原语只保留在 `design/layout.css`；后续新语义类应优先组合设计令牌/原语，不形成第二套视觉/布局体系；如设计系统升版，应把通用部分回迁官方包并由评审更新预览基线。 |
| 新增 `apps/web/src/design/layout.css` | Tailwind 已彻底移除，但宿主页面仍需无视觉含义的布局工具/原语（间距/弹性/网格/换行及 split/grid/cols/stack/panel-head 等） | 只允许布局属性，不得包含颜色/圆角/阴影/表面；收尾把散落 `host.css` 的通用布局原语迁入此处并验证交付离线基线零漂移；后续新页面复用该文件而非重写独立样式。 |
| 插件卡片简明描述与高级说明分层 | 普通用户不需要在卡片上先读 OneBot/WebSocket/宿主适配器/媒体证据等实现术语；但技术实现与未验证边界又不能丢失 | `Plugins.tsx` 仅对 QQ/B 站第一方插件提供展示层简明摘要；技术边界与 manifest 原始 `description` 放入可展开“高级说明 · 技术实现与验证边界”；API/manifest/权限判定未改，未实现能力仍 disabled/unsupported。 |
| Chat 输入草稿持久化到 `localStorage` | 原先草稿仅存在页面内存，页面切换/组件卸载/重载即丢失；附件 File/objectURL 无法安全跨页恢复 | 新增 `apps/web/src/lib/chat-drafts.ts`，键为 `pilgrim:chat-draft:v1:<userId>:<agentId>`，仅保存文字草稿，退出登录/401 清理全部草稿键并保留主题/侧栏偏好；Storage 不可用/配额异常时降级为页面内存；不持久化附件/待上传列表，避免恢复失效预览。 |
| `styles.css` 保留宿主 preflight 等价 reset 与触控地板 | 移除 Tailwind preflight 后，原生 h1/p/list/button/input 需统一行为；触控目标需满足 44px | reset 限定 `.pui`，仅宿主加载；不改动设计包文件；离线预览不加载 `styles.css`/`host.css`，故基线无漂移。 |
| `Modal` 增加 `button.modal-backdrop-hit` | 移动端 Chrome touch adjustment 下，外部点击会误命中弹窗卡片导致账户菜单无法点外关闭 | 背景热区按钮位于 `.modal-card` 之下、`tabIndex=-1`、`aria-label="关闭弹窗"`；保留原 Esc 与遮罩点击逻辑；已用 e2e 复测。 |
| `.expression-pill` / `.compose .send` / `.tag` 对比度与触控修正 | axe/触控目标检查发现表情按钮 34px、发送按钮圆角命中失败、muted tag 对比度不足 | 触控目标 ≥44px；发送按钮圆角 12px；标签使用 muted/text `color-mix`；axe 桌面 21 路由 + 375px 聊天页 0 违规。 |
| `.chat-layout > .dock` 解除裁剪；附件菜单可点击 | 旧样式 `overflow`/`max-height` 裁剪“+”菜单，被 thread 拦截 | 仅对宿主聊天布局设置 `overflow: visible; max-height: none`，e2e 复测附件菜单。 |
| `Partners` tabs 用 `aria-pressed` 而非 `role=tab` | 既有 E2E 依赖 `getByRole('button', {name:'形象与声音'})`，同时需可访问状态 | 保留按钮角色与 `aria-pressed` 切换语义，业务请求不变。 |
| `ErrorText` 不直接显示浏览器英文网络错误 | 错误态检查发现 `/api/memories` 失败显示 `Failed to fetch`，非中文/无重试语义 | 统一中文“网络异常：读取失败，请检查连接后重试。”/超时文案；其余业务错误透传；纯展示层，不改 API。 |
| `Proposals` 草稿结果兼容层级解包 | 后端响应位于 `outputSummary.summary.outputSummary`，旧前端取错层级导致回执显示异常 | 兼容解包并严格按真实 `delivered/externalMessageId` 展示；`simulated/unsupported` 明示未发送；后端未改。 |
| 语义 testid 替代旧 Tailwind 选择器 | E2E/脚本依赖 `.rounded-xl`/`.rounded-lg` 等旧类，Tailwind 移除会误伤测试 | 在 `Goals`/插件实例卡/模型路由行添加 `goal-card`/`plugin-instance-card`/`model-route-row` 并在脚本使用；不恢复旧类。 |
| 测试稳定性过滤（`run-integration.mjs`） | 并发后台 `event.process`/兴趣提案进入全局 proposal 快照导致无关断言波动 | 仅当 `targetType==='memory' && operation==='add' && rationale 包含 Fake Provider` 时纳入反思提案断言集；不放宽业务断言、不修改后端。 |

## 3. 已知限制（非阻塞）

1. **公开日记审批旧调用兼容**：`PATCH /life/diary/:id/visibility` 对不传 `expectedJournalVersion` 的旧调用仍按既有服务端锁行兼容处理；正式 UI 始终携带版本并处理 409，不会用仅刷新掩盖并发。
2. **B 站只读兼容默认**：旧实例的只读兼容默认开启，新实例/策略默认拒绝；以服务端 `capabilities` 与 `policy` 返回的实际有效权限为准，不以前端开关代替判定。
3. **源码包尺寸**：Stage 3.1 全页面截图（295 张）与前后对照共约 30MB（`docs/screenshots/m15.5.2-stage3.1*`），源码 ZIP 包含文档、原始测试日志、截图与离线预览；不含 `node_modules`、`dist`、密钥或用户数据。
4. **M15.6 / onebot-qzone / B 站新能力**：按授权冻结，本阶段未接入、未启动；不得把本次提交解释为这些功能已实现。
5. **GitHub Actions**：未推送/合并，Actions 未运行，不将本地通过写成 CI 通过。
6. **最终复审**：交付物交 ChatGPT 做源码、功能及视觉复审后，再决定是否推送/合并/部署；本报告不代替复审结论。

## 4. 未完成事项

- 无未完成的 Stage 3.1 代码/UI 迁移项；真实外部环境验证、生产部署、GitHub 推送/合并/CI 按授权边界保持未执行，等待后续明确授权。
