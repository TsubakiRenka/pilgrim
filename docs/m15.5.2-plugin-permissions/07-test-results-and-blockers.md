# 全量测试结果与剩余阻塞项（M15.5.2 追加开发 FIX-057～065）

- 开发基线：`afe8a19`；本阶段实现提交：`01a1e55`
- 测试环境：Linux VM，Node v22.24.0，真实 PostgreSQL 16（`/home/user/pgdata-m153`）+ 真实 API 进程 / 服务层受控调用；`DATABASE_URL=postgres://companion:pass@127.0.0.1:5432/postgres`，`ADMIN_DATABASE_URL` 同值，`APP_MASTER_KEY` 为本地测试密钥。
- 说明：所有脚本均在本阶段 `01a1e55` 代码上实际运行并 exit 0；真实 QQ OneBot、真实 B站账号、真实模型/云平台、真实容器不可用，相关验收按 BLOCKED/UNSUPPORTED 记录，**未**写成通过。

## 1. 本轮新增专项测试

### 1.1 `scripts/m15.5.2-plugin-permissions-verify.mjs` — 20/20 PASS
报告：`docs/progress/m15.5.2-plugin-permissions-verify.json`（`ok:true`，20 checks 全 ok）。在隔离临时库迁移到 0060 后，启动真实 API 进程并以真实 PG 表/HTTP + 受控服务调用验证：

| # | Check ID | 验证要点 | 结果 |
|---|---|---|---|
| 1 | FIX064-contract-schema | manifest 能力声明合法通过；重复 key、写能力 `approvalRequirement=none`、资源能力默认 allow 被拒 | PASS |
| 2 | FIX064-catalog-api | 能力目录/有效权限/运行时接口可用，区分目录、配置、实现状态与验证状态 | PASS |
| 3 | FIX057-third-party-default-deny | 第三方声明 default allow 不自动授权；显式全局/对象策略可授权；默认拒绝 | PASS |
| 4 | FIX057-main-tool-unified-gate | 主对话工具走统一门；全局拒绝在配额预留/执行前拦截并写 `plugin_call_logs` | PASS |
| 5 | FIX058-friend-defaults-and-api | 好友主人/第三方区分、默认拒绝、逐项授权、409 版本冲突、qzone 拒绝、initiate 仍需审批 | PASS |
| 6 | FIX058-private-initiate-draft-api | 主动私聊只建待审批草稿 `delivered=false`，不外发 | PASS |
| 7 | FIX065-third-party-isolation | 第三方私聊需 receive 允许才落隔离事件；不写 canonical messages/observations/memory/关系 | PASS |
| 8 | FIX065-queued-and-retry-recheck | 排队/重试任务在权限撤销后重校验并静默丢弃；恢复/升级不覆盖撤销状态 | PASS |
| 9 | FIX058-owner-private-path | 主人 QQ 私聊仍走 canonical 并入队回复；未绑定第三方不走 canonical | PASS |
| 10 | FIX057-global-deny-priority | 全局 deny 优先于局部允许/主人/对象策略；局部 false 可覆盖 global allow | PASS |
| 11 | FIX059-group-five-modes | 逐群五模式：close 不入库；listen 不发言；mention 不插话；natural/active 由主体判断 | PASS |
| 12 | FIX059-group-media-filter | 未授权媒体在落库/模型前剥离；无允许内容仅观察（`content_not_allowed`） | PASS |
| 13 | FIX059-group-rate-and-budget | 逐群每小时/每日主动上限、冷却、每日 Token 预算在入队/模型调用前生效；点名不被误伤 | PASS |
| 14 | FIX065-group-queued-revoke | 群排队任务权限撤销后丢弃，不写发送回执/不调用外部平台 | PASS |
| 15 | FIX063-autonomy-modes | 只读/逐次确认/低风险清单/敏感内容/安静时段/休眠不越权，主人实时交互不受影响 | PASS |
| 16 | FIX063-resource-and-approval-binding | 资源消耗独立授权（unsupported 不伪装成功）与社交草稿内容/对象变化后审批失效 | PASS |
| 17 | FIX063-action-frequency | 按插件/能力与对象配置行动频率/冷却，非交互任务达上限拒绝，不生成审批/不外发 | PASS |
| 18 | FIX061-062-bilibili-capabilities | B站旧实例读默认开启、关注需登录、私信/投币 unsupported 不伪造、能力状态真实区分 | PASS |
| 19 | EXTRA-diary-approval-version-http | 日记发布 HTTP：预期版本/最新版本变化/内容变化均 409；合法版本审批通过且可撤回 | PASS |
| 20 | FIX065-group-isolation-and-freeze | 群第三方数据不进 canonical/主人记忆与关系，相关表无新增 | PASS |

### 1.2 迁移测试
`scripts/test-migration-0060-plugin-permissions.mjs` PASS（`ok:true`）：
- 旧库升级到 0060；新表/列/默认值/CHECK 约束存在；
- 重复执行迁移幂等；
- 回滚移除 0060 新增对象并保留既有群设置/日记审批历史行；
- 连续两次回滚幂等；
- 回滚后重新升级成功。

其余迁移兼容测试同时回归通过：`test-migration-0057-upgrade.mjs`、`test-migration-0058-memory-quality.mjs`、`test-migration-0059-closeout.mjs`（均 `ok:true`）。

## 2. 构建、单测与既有回归（本阶段改动后实际重跑）

| 测试 | 命令/脚本 | 结果 |
|---|---|---|
| 构建 | `npm run build`（contracts/server/web） | PASS（exit 0；web vite 构建成功，仅有既有 chunk >500k 提示） |
| 单元测试 | `npm test`（vitest） | PASS：43 test files / 438 tests 全通过 |
| 回放 | `npm run replay` | PASS（exit 0） |
| 本阶段专项 | `node scripts/m15.5.2-plugin-permissions-verify.mjs`（经隔离运行） | PASS 20/20 |
| 阶段一 FIX-001～056 回归 | `scripts/m15.5.2-phase1-verify.mjs` | PASS 46/46（报告 `docs/progress/m15.5.2-phase1-verify.json`） |
| 阶段一收尾回归 | `scripts/m15.5.2-closeout-verify.mjs` | PASS 41/41（报告 `docs/progress/m15.5.2-closeout-verify.json`） |
| 记忆质量治理回归 | `scripts/m15.5.2-memory-quality-verify.mjs` | PASS 33/33（报告 `docs/progress/m15.5.2-memory-quality-verify.json`） |
| M15.4 插件专项 | `scripts/m15.4-plugin-special-verify.mjs` | PASS（`ok:true`） |
| M15.3 服务集成（含 h2Isolation/s2Growth/s6Social/h3Outbox） | `scripts/m15.3-integration.mjs` | PASS（`ok:true`，service-level 真实 PG） |
| M15.4.1 插件服务 | `scripts/m15.4.1-plugin-service-verify.mjs` | PASS 14/14 |
| M15.4.1 人设版本 | `scripts/m15.4.1-persona-version-verify.mjs` | PASS 15 项 0 失败 |
| M15.4.2 消息输出 | `scripts/m15.4.2-message-output-verify.mjs` | PASS 21/21 |
| M15.4.2 安全回归 | `scripts/m15.4.2-closeout-security-verify.mjs` | PASS 7/7 |
| M15.5 认知 | `scripts/m15.5-cognitive-verify.mjs` | PASS 21/21 |
| M15.5 运行时 | `scripts/m15.5-closeout-runtime-verify.mjs` | PASS 8/8 |
| M15.5.1 探索/AI 能力 | `scripts/m15.5.1-verify.mjs` | PASS（A01–A25 通过，含 A24/A25） |

回归中定位并修复的两个兼容问题（已含在 `01a1e55`）：
1. `m15.3-integration.mjs` 第三方群事件夹具的 `plugin_id` 不在内置目录被拒：新增 `pluginFamily` 仅对 `first_party` 且 `provides.channel` 为 qq/bilibili 的历史夹具映射内置目录，第三方无法冒充；随后 `m15.3` 重跑 `ok:true`。
2. `m15.4.2-message-output-verify.mjs` 历史 `qq-private:fixture` 会话 ID 被误当好友号拒绝：新增 `resolveQqPrivatePeer` 优先解析 `private:<id>`，否则按 `channel_identity_bindings` 绑定身份解析；随后 21/21 通过。

## 3. 真实外部边界与阻塞项（不得写成通过）

| 能力/验证项 | 状态 | 原因与现有证据 |
|---|---|---|
| 真实 QQ OneBot 好友目录同步请求 | **BLOCKED** | 无真实 OneBot 授权/地址；已验证无连接时返回 `ONEBOT_CONNECTION_NOT_CONFIGURED` 且写审计，逐好友配置/隔离路径可用 |
| 真实 QQ 私聊/群聊发送与平台回执 | **BLOCKED** | 无真实 QQ 账号与 OneBot；仅本地验证权限门、入队、撤销重校验、不伪造回执 |
| QQ 空间读取/评论/发布真实接口 | **UNSUPPORTED / BLOCKED** | OneBot 适配器未实现空间接口；目录 5 项明确 unsupported，任何开启配置被 403 `CAPABILITY_UNSUPPORTED` 拒绝 |
| QQ 群图片/语音真实下载与 ASR/视觉理解 | **BLOCKED** | 权限门/句柄过滤已验证；图片/语音能力为 `partial`，未接入下载/识别，不宣称已理解 |
| 真实 B站账号登录、真实评论/点赞/收藏/关注写入 | **BLOCKED** | 无真实账号 Cookie/网络授权；仅完成权限门、开关、审批绑定与本地受控测试 |
| 真实 B站私信读取/回复/主动发起 | **UNSUPPORTED / BLOCKED** | 接口未实现；返回真实 `status:'unsupported'` 且 `delivered:false`；陌生人主动联系先 `STRANGER_INITIATE_BLOCKED` |
| B站投币、动态发布 | **UNSUPPORTED / BLOCKED** | 未实现真实接口；投币为资源能力且强制审批，始终返回 unsupported，不伪造成功 |
| 真实 B站视频音频 ASR、真实视觉模型/平台下载 | **BLOCKED** | 音频标识 unsupported；视觉权限门与预算路径已验证，真实平台/模型未验收 |
| 真实 OpenAI API / 真实 Mihomo 订阅 / 真实容器 | **BLOCKED（非本阶段新增）** | 延续阶段一收尾的未验证外部边界，本阶段未重新授权或接入 |

## 4. 尚未解决的问题与后续项

1. **真实平台验收**：上述 QQ OneBot、QQ 空间、B站真实写入/私信/资源操作需在具备真实账号与授权后单独补测；当前 UI 与后端统一以 `BLOCKED/UNSUPPORTED` 呈现。
2. **B站私信/投币/动态发布与 QQ 空间**：需要平台适配器/扩展接口实际实现后再从 `unsupported` 升级，并补真实 E2E；在此之前不提供伪成功。
3. **QQ 主动私聊自动派发**：当前仅完成草稿+审批+统一门重校验；审批通过后真实自动发送路径未接通，保持 `delivered:false`，后续如需要应复用现有社交草稿派发，不新增调度系统。
4. **策略行全量分页列表接口**：当前权限查询按实例/对象返回有效权限，尚无独立全量策略行列表分页；前端交接说明已给出基于对象页/能力查询的过渡方式，若 UI 需要可后续以向后兼容方式增加。
5. **QQ 群图片/语音感知实现深度**：目前仅权限过滤与受限句柄保留；真实下载/视觉/ASR 属未实现/未验证范围。
6. **仓库状态**：本阶段仅本地提交 `01a1e55`（加交付文档提交），未推送 GitHub、未合并 main、未部署 NAS；`feat/m15.5.2` 保持当前分支，等待最终 UI 包进入第三阶段前后端集成。
7. **验收边界**：真实外部平台不可用时，专用脚本/回归结果仅证明权限、预算、隔离、审批与持久化逻辑在真实数据库与受控调用下成立，不构成平台侧验收通过。