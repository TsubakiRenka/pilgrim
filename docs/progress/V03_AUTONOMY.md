# v0.3 Phase 5：操作能力、渠道与自主性（V03_AUTONOMY）

> 范围：`v0.3_完整实施设计指引.md` Phase 5a/5b/5c；对应迁移 `0024`–`0026`。
> 本文档只记录本次本地实现与验证事实；未在真实 PostgreSQL 执行迁移、未运行 `npm run test:integration`，不以静态/单元测试替代集成验收。

## 1. Phase 5a：操作能力（0024）

### 迁移 `0024_operation_capabilities.sql`
- 新表 `operation_capabilities`：`capability_key` 限定 `^op\.[a-z0-9][a-z0-9_.-]{0,115}$`，`risk_level` 限定 `R0–R4`，`method` 限定五类 HTTP 方法，`path_template` 强制相对路径（`LIKE '/%'` 且禁止 `..` 与 `//`），`UNIQUE (tenant_id, capability_key)`，含 `version` 乐观锁。
- `connections` 增加 `ws_url`（渠道平台凭据可选展示字段；敏感令牌仍只存 `secret_encrypted`）。

### 契约与服务
- `packages/contracts/src/operations.ts`：`create/updateOperationCapabilitySchema`、`invokeOperationCapabilitySchema`、`operationCapabilitySchema`、`operationRiskLevels`；启用中的操作能力必须至少一个 `allowedHosts`。
- `packages/contracts/src/capabilities.ts`：
  - `connectionAdapters` 增加 `platform_credential`；`create/updateConnectionSchema.declaredCapabilities` 与 `testConnectionSchema.capabilityKey` 改为 `capabilityKeyIdentifierSchema`，允许 `op.*` 与 `channel.*`。
  - `adapterSupportsCapabilityContract`：`http_operation` 只支持 `op.*`；`platform_credential` 只支持 `channel.*`；核心 5 能力矩阵不变。
- `apps/server/src/operations/operation-service.ts`：
  - CRUD（owner API）写审计与 `operation_capability.created/updated` 事件，更新要求 `expectedVersion`。
  - 请求构造 `buildOperationRequest`：仅使用连接 Base URL + 受限 `pathTemplate`（变量 `encodeURIComponent`）+ `queryTemplate` + `bodyTemplate`/`bodyMapping`（不接受任意 URL、任意请求头、未映射 body 字段）；强制连接主机命中 `allowedHosts`；拒绝 URL 逃逸。
  - 调用 `callOperationCapability`：
    - 仅允许 `R0/R1` 经能力网关直调；`R2+` 返回 `POLICY_DENIED` 并提示需 Action Gateway/策略确认；插件来源同样只可直调 `R0/R1`。
    - 输入/输出均走轻量 JSON Schema 校验（`lib/json-schema.ts`，无新增依赖）。
    - 凭据只通过连接中心 `decryptConnectionSecret` + `buildConnectionAuthRequest` 注入；`safeFetch` 限制超时/1MB 响应/SSRF 校验；仅 `local_only + allowPrivateNetwork` 连接允许私网与 HTTP（本地 OneBot/测试用）。
    - 云端连接按 `consentScope` 调 `findActiveConsent`（未设 scope 降级 `web.fetch`）；记录 `usage_records(task_type='http_operation')` 与审计。
    - 响应支持 `responseMapping` 字段提取（如 `data.items.0.id`）。
- 能力网关 `callCapability` 对 `op.*` 分流到操作服务；`/api/capabilities` 合并 `listOperationDescriptors` 动态描述符。
- 路由 `routes-operations.ts`：`GET/POST/PUT/DELETE /api/operation-capabilities`、`POST /api/operation-capabilities/:key/invoke`，全部 `requireAuth + requireCsrf + owner`；`POST /api/capabilities/:key/invoke` 同步允许 `op.*`。
- 前端：`ModelCapabilities` 页内新增「操作能力（op.*）」区块（`OperationCapabilities.tsx`）：列表、创建/编辑（方法、路径模板、允许主机、风险等级、JSON Schema 文本校验、query/body/response mapping）、启停、调用测试；显式提示 R2+ 禁止直调。

## 2. Phase 5b：渠道框架与 QQ OneBot v11（0025）

### 迁移 `0025_channels.sql`
- `channel_agent_bindings` 增 `plugin_instance_id`；`messages` 增 `source_plugin_instance_id`、`external_message_id`，新增唯一部分索引 `messages_channel_external_uq(tenant_id, source_channel, external_message_id)`。
- 新表：`external_conversation_refs`（只保存外部线程→canonical 会话投递映射，`UNIQUE(tenant, plugin_instance, external_conversation_id)`）、`channel_identity_bindings`（`UNIQUE(tenant, plugin_instance, external_user_id)`）、`channel_delivery_receipts`（`UNIQUE(tenant, plugin_instance, message_id)` 与 `idempotency_key` 唯一，状态 `pending/sent/failed/unknown`）。

### 渠道服务 `apps/server/src/channels/channel-service.ts`
- `ingestChannelEnvelope`（宿主 RPC `ingest`）：
  - 仅 `first_party + input_channel` 插件可调用；校验插件声明的 `provides.channel` 与信封一致；实例须启用且存在启用的 `channel_agent_bindings`。
  - `externalUserId` 必须存在 `channel_identity_bindings`，否则 `CHANNEL_USER_UNBOUND` 并写拒绝审计（群聊陌生人默认拒绝；不隐式建会话）。
  - 校验媒体归属（`media_objects` 属于当前租户/Agent）；要求媒体已经由插件 `media.put` 上传。
  - 幂等：advisory lock + `messages(tenant, source_channel, external_message_id)` 查重，重复投递直接返回旧消息且不重复入队。
  - 通过 `ensureCanonicalConversationInTx` 落统一 `(tenant, agent, user)` 会话；`external_conversation_refs` 只做投递路由。
  - 写入 user message：`source_channel`、`source_plugin_instance_id`、`external_message_id`、`external_thread_id`、`visibility_scope=private|group`、`group_id`（群聊）、`meta.untrusted=true`。
  - 写 `observations`（text + 每个媒体 image/audio）：`provenance_source='user_input'`、`processing=['parsed']`、`epistemic_status='asserted'`、`visibility_scope` 与消息一致、内容 `untrusted:true`。
  - 事件 `channel.message_ingested` + 幂等入队 `channel.reply`（`channel-reply:<messageId>`）。
- `handleChannelReplyJob`：
  - 会话级 advisory lock 串行；重复触发复用已有助手回复（`reply_to_message_id` 唯一）。
  - `buildConversationContext` 对群聊传入 `visibility:{scope:'group',groupId}`；`chat-service.getRecentMessages` 对群聊只加入 `visibility_scope='public' OR (visibility_scope='group' AND group_id=$6)`，不带入私聊消息。
  - `completeChat` 经能力网关调用 `llm.chat`；`recordAssistantMessage` 落库；助手消息可见域/group_id/thread/channel 与触发消息一致（群聊只回该群外部线程）。
  - `evaluateChannelDeliveryPolicy`：校验插件实例启用+first_party+input_channel、渠道绑定、身份绑定；通过返回 `allow_with_constraints`（`channelOnly/noCrossChannelLeak/externalConversationId`），否则 `deny` 并写策略审计、不再排投递。
  - 策略放行后幂等入队 `channel.deliver`（`channel-delivery-job:<assistantMessageId>`）。
- `handleChannelDeliverJob`：
  - 回执先 `pending`/发送中；已 `sent` 直接幂等返回；已 `unknown` 直接抛 `UNKNOWN_EXTERNAL_OUTCOME` 不重试。
  - 经宿主 `deliverViaPluginInstance` 调第一方插件 `deliver` RPC；成功写回执 `sent` + externalMessageId + 消息 meta + `channel.delivered` 事件 + 审计。
  - `unknownOutcome`/超时/网络中断：回执 `unknown` + `error_code='unknown_external_outcome'`，任务处理器将该错误转为 `NonRetryableError`，等待人工对账，绝不盲重试（`payload` 无媒体重发）。
  - `retryable=true` 的临时失败保留 `AppError.retryable=true` 由 worker 退避重试；永久失败 `NonRetryableError`。
- 宿主 `plugins/manager.ts`：
  - `startInstance` 对 first_party `input_channel` 解析 `platformBinding.connectionId` → 校验 `kind='channel'`、`adapter='platform_credential'`、`enabled` → 解密凭据注入 `init.platform`；写审计 `channel.credential.injected`（不记录密钥/令牌）。
  - 新增 `deliverViaPluginInstance`：仅 first_party `input_channel` 可被宿主调用 `deliver`，否则 `POLICY_DENIED`。
  - 宿主 RPC `ingest` 接 `ingestChannelEnvelope`（仅 first_party `input_channel`）。
- 路由 `routes-channels.ts`（owner + CSRF）：`GET /api/channels/overview`、`PUT /api/channels/bindings`、`POST /api/channels/identities`、`DELETE /api/channels/identities/:id`、`POST /api/channels/test-send`。
- 前端 `Channels.tsx`（导航「渠道与消息」）：平台凭据连接创建（写入连接中心，密钥输入框只写不回显）、渠道→伙伴绑定、外部用户→owner 绑定、测试发送、外部线程引用只读列表、投递回执（未知结果红字提示人工对账）。

### 第一方 QQ OneBot v11 插件 `plugins/experimental/qq-onebot`
- `plugin.json`：`kind=input_channel`、`provides.channel='qq'`、`requires/permissions.capabilities=[]`、`network=false`；`configSchema` 仅 `accountKey/listenPort/wsPath/selfId`，无敏感字段（token/URL 由连接中心通过宿主注入）。
- `dist/index.js`（零第三方依赖）：
  - 反向 WebSocket server（node:http + 手工握手/掩码帧解析）：校验路径与 `access_token`/`Authorization: Bearer`（与注入凭据一致）；解析 OneBot v11 私聊/群消息事件，忽略自身消息；文本/@/图片/语音段；图片/语音经 `fetch` 下载后 `plugin.mediaPut` 入库再随信封提交；`externalConversationId` 规范化为 `private:<QQ>` / `group:<群号>`；调用 `plugin.ingest(envelope)`。
  - `deliver`：按 `conversationType` 调 OneBot HTTP `/send_private_msg` 或 `/send_group_msg`，Bearer token 来自宿主注入；`retcode/status` 判定成功；HTTP 5xx/429 返回可重试；超时/网络异常返回 `unknown_external_outcome`（不假成功）。
  - `lib.js` 导出纯函数 `decodeClientFrames/parseOneBotMessage/normalizeConversation` 供单元测试。
- `plugins/sdk/index.js` 增加 `plugin.ingest(envelope)` 宿主 RPC 封装。

## 3. Phase 5c：注意力、世界模型候选、消息反馈与只读探索（0026）

### 迁移 `0026_attention_feedback.sql`
- `attention_evaluations`：租户/Agent/dedupe 唯一，记录 `event_type/causation_id/event_depth/decision/reason/proposal_ids`；索引支持冷却查询。
- `message_feedback`：信号 `positive/negative/correction/preference`，`confidence` 默认/写入 0.35，`note_redacted`，状态与 `applied_refs`。
- `world_entries`：候选世界模型条目（`status='candidate'`），`UNIQUE(tenant, agent, dedupe_key)`。

### 注意力 `autonomy/autonomy-service.ts`
- `evaluateAttention`：
  - 先按 `(tenant, agent, dedupe_key)` advisory lock 去重；已存在直接返回既有结果。
  - `eventDepth > 4` 跳过（`event_depth_exceeded`）。
  - 关系状态为 `paused_by_user/ended_by_user/ended_by_system/archived` 跳过（关系暂停/结束立即停止非必要主动联系）。
  - 同类事件冷却（默认 15 分钟，`AUTONOMY_ATTENTION_COOLDOWN_MS` 可调）与每小时上限（默认 20，`AUTONOMY_ATTENTION_HOURLY_CAP` 可调）。
  - 每日用量预算（可选 `AUTONOMY_DAILY_USAGE_BUDGET`，对比当日 `usage_records.cost`）。
  - 通过后写 `attention_evaluations(accepted)` + `attention.accepted` 事件，再创建 `targetType='interest'`、`operation='add'` 的待审批提案（`actorType='agent_runtime'`），不写 `identity_snapshots`/`goals`，不自动修改身份/目标。
- 事件消费者（`jobs/handlers.ts`）：`external_source.collected`、`knowledge.supported`、`knowledge.conflicted`、`interest.evidence_added`、`action.succeeded` → 幂等入队 `attention.evaluate`；`attentionJobPayloadFromEvent` 对白名单事件转换载荷，`eventDepth` 逐级 +1，保留 `causationId/correlationId`（非 UUID 置空）。
- `world.extract` 任务：从用户消息抽取含“我/我的”的候选句，写 `world_entries(status='candidate', confidence=0.4)`，幂等去重；不更新身份/目标/已验证事实。事件消费者在 `chat.user_message` 与 `channel.message_ingested` 入队。
- `web.fetch_readonly` 闭环（`policy/engine.ts` execute）：
  - 仍复用 `safeFetchText`（SSRF/私网/大小/超时限制不变）；成功后调用 `recordReadonlyFetch` 增补：写 `external_sources`（`source_type='web'`、`visibility='user'`、`retention='ephemeral'`、`permitted_excerpt` 截断、`content_hash`）、写观察（`modality='web'`、`provenance_source='external_web'`、`processing=['fetched','parsed']`、`untrusted:true`）、写 `external_source.collected` 事件并入队 `knowledge.extract`；记录来源失败不否定只读抓取结果。

### 关系不变量 `autonomy/relationship-guards.ts`
- `assertRelationshipTransition`：`ended_by_system` 仅 `actor='system'` 可置；`disagreement/no_reply/unanswered/ordinary_conflict` 不得用于结束/归档；用户暂停/结束/系统结束后 Agent 不可自行恢复或变更。
- `canInitiateProactiveContact`：`paused_by_user/ended_by_user/ended_by_system/archived`、用户开关关闭、consent 不满足、免打扰均返回 false。
- `proactiveContactPriority`：`repair_pending → repair_first`、`active → normal`、其他 `blocked`。
- 既有 M6 `proactive-service` 仍保持对 `paused_by_user/ended_by_user/ended_by_system` 的跳过；本轮未改写 M6 已有 `repair_pending` 策略（既有测试要求其不触发自动主动消息）。

### 消息级反馈 `domain/message-feedback-service.ts`
- `POST /api/messages/:id/feedback`（`routes-feedback.ts`，`requireAuth + requireCsrf`）：校验消息归属当前用户会话；可选 `note` 经 `sanitizeFeedbackText` 脱敏；写 `message_feedback(confidence=0.35)`，入队 `feedback.apply`（payload 含 `correlationId`，保留请求串联），审计只记录 `signal/messageId/hasNote`（不记录原文）。
- `GET /api/messages/:id/feedback`：只返回本人消息的反馈脱敏记录。
- `feedback.apply` 在 `jobs/handlers.ts` 中保留原动作反馈分支（actionId），新增 `feedbackId` 分支调用 `applyMessageFeedback`：
  - 幂等：advisory lock + 事件 `message-feedback-applied:<feedbackId>` 去重。
  - 通过 `createMemoryCandidate` 写候选记忆：`confidence=0.35`、`provenanceType='user_assertion'`、`sourceRefs=['message_feedback:<id>']`、`evidenceRefs=[messageId]`、可见域设为 `private + owner_user_id`（列存在时）。
  - `preference/positive + 有说明` 额外创建待审批兴趣提案（`targetType='interest'`，待用户审批）。
  - 不写入 `knowledge_items/knowledge_evidence`，不直接修改 identity/goals。
- 前端 `Chat.tsx` 助手消息增加 👍 / 👎 / ✏️纠正 反馈按钮（纠正可填说明）。

## 4. 测试与验证

- 新增 `apps/server/test/unit/m75.test.ts` 15 个测试，覆盖：0024–0026 DDL 关键约束；操作能力契约拒绝绝对 URL/路径穿越/空白名单；`op.*`/`platform_credential` 矩阵；`buildOperationRequest` 主机白名单/路径编码/body 映射/输出映射；R2+ 与插件越权直调拒绝/凭据来源/usage 审计；操作路由与网关/插件 manifest；渠道迁移唯一索引；ingest canonical/未绑定拒绝/untrusted 观察；群聊上下文 SQL 隔离；策略/幂等/未知结果不盲重试/NonRetryable；QQ OneBot manifest/纯解析函数/插件安全校验；注意力 event_depth/冷却/小时上限/用量预算/关系门禁/事件翻译；关系不变量；world.extract/只读探索闭环；消息反馈 confidence=0.35/脱敏/不写知识表/保留 correlation；Phase 5 UI 接入。
- 运行结果：
  - `npm run build`（contracts/server/web）通过；web 产物 `apps/web/dist/assets/index-DdJ1JC3L.js`。
  - `npm test`：15 files / 169 tests 全部通过。
  - 插件语法 `node --check plugins/experimental/qq-onebot/dist/index.js`、`lib.js`、`plugins/sdk/index.js` 通过。
  - `scripts/data-migrate.mjs` 本轮未改。
- 未验证 / 已知未完成（需 lead 复核或后续 Phase）：
  - `0024–0026` 未在任何真实 PostgreSQL 执行，也未跑 `npm run test:integration`；本地无 PostgreSQL。
  - `R2+` 操作能力目前仅做到“网关直调拒绝并提示需 Action Gateway/策略确认”，尚未接入动态 Action Gateway 的确认/执行路径；`R1` 可直调但未建 Action 记录（仅能力用量/审计）。
  - 渠道投递策略目前为服务内策略评估 + 审计/消息 meta，尚未生成 `action_requests/action_results` 记录（Action Gateway 绑定未落表）。
  - OneBot 未运行 fake OneBot 网关集成测试；反向 WebSocket 仅实现单连接基础帧处理，未覆盖分片/续帧、心跳、断线自动重连；群聊未实现“仅 @/命令触发”过滤（当前所有已绑定用户群消息都会 ingest）；仅支持文本发送与图片/语音下载入库，出站未支持图片/语音段（语音发送未假成功，直接只发文本）；`[CQ:...]` 字符串格式未解析（只支持数组消息段；字符串仅当纯文本）。
  - 渠道入站媒体下载在插件内直连（first_party 例外），未经过宿主 safe-http 代下载；大小 10MB 上限与 MIME 由插件判断。
  - 消息反馈当前映射到 memory 候选与 interest 提案；尚未显式映射到 goal 或 reflection 提案；情感/偏好语义归类较粗（按信号+脱敏 note 生成固定句式）。
  - 注意力提案目前仅生成 interest 提案，未生成 goal/world_state 提案；`world_entries` 尚无查询/审批 UI（前端无世界模型页）。
  - `web.fetch_readonly` 仅对 action 工具路径接入来源/观察；`recordReadonlyFetch` 写外部来源不经过来源采集任务节流/robots 检查（沿用 safeFetchText 的 SSRF/速率限制）。
  - 前端无自动化 UI 测试；只做 TypeScript 构建与源码静态断言。
