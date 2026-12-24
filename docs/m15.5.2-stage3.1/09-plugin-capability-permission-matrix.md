# 插件能力与权限矩阵（M15.5.2 Stage 3.1 重核）

状态维度严格区分：**实现**（平台/适配器是否实现）、**平台支持**（协议/接口是否存在）、**用户配置**（显式策略/原生配置值）、**当前有效**（服务端统一判定）、**真实环境验证**（真实平台/账号验证）。默认拒绝；局部允许不得突破全局禁止；资源消耗类必须独立授权+审批；未实现能力禁止开启。

> 收尾 UI 说明：QQ/B 站插件卡片只显示简明普通用户目标说明；协议、适配器、预算/权限细节与未验证边界放在可展开“高级说明 · 技术实现与验证边界”。该展示层调整不改变下表任何能力状态、权限判定或未实现能力的禁用/unsupported 结论。

## 1. 通用状态图例

- 实现：`implemented` / `partial` / `unsupported`
- 验证：`verified_local`（本地真实 PG/API/受控协议）、`unverified`（未真实平台验收）、`blocked`（环境不可用）
- 有效：由 `GET /plugins/instances/:id/capabilities?subjectType=&subjectRef=` 实时计算；`reasonCode` 给出拒绝原因（`GLOBAL_DENY`、`FRIEND_OVERRIDE_DENIED`、`APPROVAL_REQUIRED`、`RUNTIME_DISABLED`、`ACCOUNT_NOT_READY`、`CAPABILITY_UNSUPPORTED` 等）。

## 2. QQ 能力（`qq-onebot`）

| 能力 key | 类型 | 实现 | 用户配置/默认 | 当前有效判定 | 真实平台 |
|---|---|---|---|---|---|
| `qq.private.receive` | read | implemented | 全局+逐好友三态（继承/允许/拒绝）；默认 deny | 全局 deny 优先；好友 false 覆盖；群/第三方隔离边界 | BLOCKED（无真实 OneBot） |
| `qq.private.reply` | write | implemented | 全局+逐好友；默认 deny/需审批策略 | `confirm_each_write` 需审批；`low_risk_auto` 仅显式授权回复可豁免 | BLOCKED |
| `qq.private.initiate` | write | implemented | 全局+逐好友；默认 deny | 需逐次审批；审批后派发前重新校验；无真实 OneBot 失败不置 sent | BLOCKED（真实派发失败路径已验证） |
| `qq.group.receive`/`qq.group.observe` | read | implemented | 逐群五模式 close/mention/listen/natural/active；close 不入库不送模型 | 群模式 + 媒体权限（text/image/audio）过滤后再入模 | BLOCKED |
| `qq.group.reply` | write | implemented | 逐群模式 + 每小时/每日/冷却/群 Token 预算 | mention 不插话、listen 不发言；natural/active 由主体判断；非交互需策略允许/审批 | BLOCKED |
| `qq.qzone.read`/`qq.qzone.comment`/`qq.qzone.publish`/回复评论 | read/write | unsupported（OneBot 无空间接口） | 不可开启；PUT allow 返回 403 `CAPABILITY_UNSUPPORTED` | 永远拒绝 | UNSUPPORTED（onebot-qzone 未接入，冻结） |

## 3. B站能力（`bilibili`）

| 能力 | 类型 | 实现/平台 | 默认 | 真实平台 |
|---|---|---|---|---|
| 视频浏览/搜索/推荐/热门/关注/相关视频 | read | implemented（本地受控） | 旧实例只读兼容默认开启，新策略默认 deny；可在有效权限查看 | BLOCKED |
| 动态/评论区阅读 | read | implemented（本地受控） | 同上 | BLOCKED |
| 字幕/图片/视频关键帧感知 | read/资源 | partial（关键帧受控，音频标识 unsupported） | 受能力与媒体授权限制；不宣称完整观看 | BLOCKED |
| 评论/回复/点赞/收藏/关注 | write | implemented 权限门/本地受控 | 默认 deny；需策略/审批；关注需登录 | BLOCKED（真实写入未授权） |
| 发布动态/投币 | write/资源消耗 | unsupported | 强制独立授权但平台未实现，始终拒绝，不伪造成功 | UNSUPPORTED |
| 私信阅读/回复/主动发送 | read/write | unsupported | 独立策略项展示但禁用；调用返回 `status:'unsupported'`、`delivered:false`；陌生人默认阻止 | UNSUPPORTED（冻结） |

## 4. 审批与资源规则

- 只读模式：阻断全部外部写入与资源消耗；主人实时交互仍可用已有权限。
- `confirm_each_write`：所有非交互 write 一律要求审批（含 QQ 私聊/群回复）；草稿审批绑定内容、账号、对象、版本与内容摘要，内容/对象变化后旧审批失效。
- 低风险自主：仅显式列入 `lowRiskCapabilities` 的能力可豁免；资源消耗永不纳入低风险；主人隐私/敏感内容/资源消耗不得绕过审批。
- 频率：按插件、能力、对象配置最大频次/冷却；达上限拒绝且不生成审批/不外发；次数上限不是必须完成指标。
- 预算：QQ 群独立每日 Token 预算（`usage_records.social_group_id` 统计，迁移 0061）；跨群不混用；超限 `GROUP_TOKEN_BUDGET_EXCEEDED`。
- 撤销：排队/重试/等待审批任务在权限撤销后重新校验；插件重启、服务恢复、版本升级不恢复已撤销权限。

## 5. Stage 3.1 重核

- 正式插件页 `/plugins?plugin=qq-onebot&tab=overview`、`/plugins?plugin=bilibili&tab=overview` 已全部迁移到 Pilgrim UI v2 语义模板；能力目录/权限面板展示“实现/平台支持/用户配置/当前有效/真实验证”五维，未实现能力保持禁用并显示 unsupported 说明（UI 全路由审计 `UI31-STATE-DISABLED` 通过）。
- 本轮重跑 `scripts/m15.5.2-plugin-permissions-verify.mjs` 20/20 PASS、`scripts/m15.5.2-stage3-integration-verify.mjs` 5/5 PASS；权限校验/撤销/重启/版本冲突后端语义未改动。
