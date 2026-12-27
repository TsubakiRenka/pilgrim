# W 分支接口缺口表（pilgrim-workspace 1.0.0）

> 结论：开发机与可访问的基线源码、云主机旧快照中**均未发现可对接的真实账单/日历/工作台服务**，宿主也未向第三方插件开放可用于写操作的受控桥接。因此 5 个动作全部由插件内置模拟适配器实现并通过受控测试；下表“真实对接所需信息”在拿到前不得宣称已联调或可上线。

## 1. 业务接口缺口

| 动作 | 当前实现（模拟） | 真实对接仍缺的契约 | 缺失影响 | 建议提供方 |
| --- | --- | --- | --- | --- |
| `workspace.bills.list` | 本地 JSON 账单；日期/分类/币种过滤、不透明游标分页、按币种汇总 | 真实账单查询 API 的 base URL、鉴权、日期口径（账期/交易时间）、分类枚举、分页/游标格式、多币种汇总规则、错误码与限流响应 | 无法替换 `lib/workspace-service.js` 的查询实现；无法验证大数据量与真实币种 | 账单/记账服务方 + H 宿主桥接 |
| `workspace.bills.create` | 最小单位整数金额、收支方向、日期、分类；`operationId` 幂等落盘 | 写接口 URL/方法、幂等键请求头或字段、服务端金额与币种规则、重复请求响应语义、退款/冲正（首版不做删除/转账） | 无法保证真实侧“未知结果不重复入账”；当前幂等记录只在本插件数据目录 | 账单服务方 + H |
| `workspace.calendar.list` | 区间重叠查询；全天事件 inclusive 结束日期转排他终点；跨日事件命中 | 日历源（主日历/多日历）、时区与全天事件表示（RRULE/重复事件/时区 ID）、分页与增量同步 token、忙闲/隐私字段范围 | 重复日程、参会人、多日历与真实时区边界未验证 | 日历服务方 + H |
| `workspace.calendar.create` | 冲突预检返回 `CALENDAR_CONFLICT`+`conflicts`，`confirmConflict` 后写入；幂等 | 冲突检测口径（工作时间/参会人/会议室）、确认参数、写入幂等键、服务端事件 ID 与版本字段 | 真实冲突与确认链路、会议室等资源冲突无法验证 | 日历服务方 + H |
| `workspace.calendar.update` | `eventId` 或 `lookupTitle` 精确选择；重名 `SELECTION_REQUIRED`；`expectedVersion` 乐观锁；改期冲突确认；`VERSION_CONFLICT` 返回当前版本 | 更新接口的版本机制（ETag/version/revision）、部分更新语义、重复事件特例（仅本次/全部）、删除/取消语义（首版不做删除） | 并发更新、重复日程改期、参会人通知等真实行为未验证 | 日历服务方 + H |

## 2. 宿主/平台缺口（W-H 联调项）

| 项 | 现状（基于只读基线） | W 侧需要 H/宿主确认或发布的内容 |
| --- | --- | --- |
| 受控桥接能力 | 第三方插件无通用 HTTP/DB 桥；`operation-service` 对 plugin 来源的 R2+ 风险操作拒绝直调；`requires.capabilities` 只能声明已存在能力键 | 发布账单/日历对应的受控 capability/bridge（含鉴权注入、超时、限流、审计），或明确由宿主代理调用的内部 API 契约 |
| 稳定 operationId | 插件按 `params.operationId` → `params.context.operationId` → `params.invocationId` 解析；禁止从模型参数取 | 宿主在重试/审批后回调时保持同一 `operationId`，并在超时未知结果后允许“查询/对账”而非盲重试 |
| 动作发现与私聊可见 | `subject-tool-service.ts` 仍硬编码 4 个内置工具；W 插件不会自动进入主人私聊工具列表 | H 完成插件工具注册、主人私聊发现、群聊禁用与主体权限（仅 owner 私聊）策略 |
| 审批与默认拒绝 | 清单已声明读 `approvalRequirement:"policy"`、写 `confirm_each_time`、`defaultPermission:"deny"`、`supportsAutonomous:false`；宿主对第三方写能力强制审批且不允许 `approvalRequirement:"none"` | 宿主实现安装授权、逐次写确认、拒绝/撤权、审批超时与“冲突需二次确认（confirmConflict）”的交互透传 |
| 沙箱与网络 | 清单 `permissions.network=false`、`storage:"plugin"`、单并发、15s 超时；真实第三方沙箱需容器运行时且 `--network none`（或仅放行受控桥接） | 提供可运行的容器/沙箱运行时、`PLUGIN_DATA_DIR` 挂载与配额、日志采集；当前未做真实容器安装验证 |
| 配置表单 | 仅 `timezone/defaultCurrency/listDefaultLimit`，无密钥字段；按 UI 规范由宿主自动渲染表单 | 宿主配置页、连接状态（未配置/沙箱不可用/未授权/离线/已连接-模拟）与授权入口；不安装插件自带前端脚本 |
| 真实 UI 截图 | 无运行中的宿主+数据库+沙箱环境，桌面/手机端“安装→授权→写确认→冲突/版本冲突/候选选择→撤权”截图均未取得 | H 环境就绪后按 `UI_STANDARD_v1.3` 补桌面与手机截图；当前不得用静态稿冒充宿主截图 |

## 3. 安全与数据边界

- 不内置任何 base URL、API Key、Cookie、数据库连接串；`configSchema.additionalProperties=false` 且无敏感字段。
- 模拟数据与幂等日志仅写 `PLUGIN_DATA_DIR`：`mock-workspace-db.json`、`workspace-idempotency.json`；卸载/清理由使用者手动删除该目录，插件不删除目录之外的任何数据。
- 运行 ZIP 不含 `test/`、`docs/`、`tools/`、日志、`.env`、数据库或真实账单样本。

## 4. 对接完成的验收门槛（建议）

1. 桥接契约（URL、鉴权、幂等、分页、版本、冲突、限流、错误码）书面确认，并用录制的真实响应替换/新增适配器测试。
2. 宿主主人私聊可见、授权、逐次写确认、撤权、超时未知结果对账的端到端用例通过。
3. 真实桌面端与手机端截图归档；`verificationStatus` 才能从 `verified_controlled` 升级为 `verified_real`。
4. 升级时保持 `operationId` 幂等记录兼容；如服务端提供幂等键，改为服务端幂等为主、本地日志为辅。
