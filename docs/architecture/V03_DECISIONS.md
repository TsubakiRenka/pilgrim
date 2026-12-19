# v0.3 不可变决策记录（D-01 ~ D-20）

> 权威来源：`v0.3_完整实施设计指引.md` 第 2 节。本文件记录决策内容、实现落点与当前验证边界；如与权威设计冲突，以设计原文为准并需 lead 裁决。
> 状态：Phase 1–6 已提交；Phase 7 仅文档与 0028 契约草案（不执行），**等待 lead 复核，不宣称全系统完成**。

| 编号 | 决策摘要 | 实现落点 | 验证边界 / 备注 |
| --- | --- | --- | --- |
| D-01 | 单用户、NAS 单机、模块化单体 + Worker + PostgreSQL/pgvector；不拆微服务、不引入 Redis/Kafka/独立向量库 | `apps/server` 单进程 API + Worker；`deploy/compose.yaml` 仅 Postgres(pgvector)+API+Caddy；队列使用 `jobs/outbox` 表 | 未新增基础设施；本地无 Docker 运行态，未做镜像构建/部署验证 |
| D-02 | 模型不是身份本体；LLM 只产出提案/候选，状态写入经事务/版本/校验/审计；外部副作用经 Policy/Action Gateway | `proposal-service`、`feedback-service`、`knowledge-service`、`actions/gateway`、`policy/engine`；`world.extract`/`attention` 仅创建提案/候选 | 单元/静态/回放覆盖；真实 DB 集成未运行 |
| D-03 | 每伙伴对每用户单 canonical conversation；渠道仅来源与投递；消息可见域 private/group/public/shared/internal 带 owner/group/audience/thread；群聊不进入私聊上下文 | `conversations` + `ensureCanonicalConversationInTx`；`0025_channels.sql` 的 `external_conversation_refs` 仅投递映射；`messages.visibility_scope` 等字段；`chat-service.getRecentMessages` 群聊过滤 `public OR (group AND group_id=$6)`；context builder 传 visibility | 群聊过滤 SQL 与渠道服务静态/单测断言；未在真实 DB 跑群聊隔离集成（K-09 未完整集成验证） |
| D-04 | 伙伴=agent 数据空间；人格卡版本化于 `identity_snapshots`；记忆卡是 `memory_records` 派生视图 | M8 既有 `persona-service`/`memory-card-service`/`Routes-partners`；Phase 6 产品壳 `/partners` 引导保留 | 旧 M8 17 测试通过；本轮无新 DB 集成 |
| D-05 | 连接中心统一模型 API 与外部 API；核心能力键 + `op.*` 动态操作能力；第三方插件仅经宿主调用能力 | `connections`/`capability_routes`；Phase1 能力矩阵单一来源；Phase5 `operation_capabilities` + `http_operation` + `platform_credential`；能力网关委派 `op.*` | `m75.test.ts` 覆盖矩阵/拒绝直调；R2+ 动态 ActionGateway 执行路径尚未实现（已知缺口） |
| D-06 | 保留 consent/privacy_scope/Policy/SSRF/R0–R4；新可见域是额外约束，冲突取更严格；不得跳过 consent/Policy | `privacy/consent-service`、`policy/engine`、`policy/ssrf`、API `requiredConsentScope`；`visibility` 仅额外过滤；`ops` 路由 owner+CSRF | 单测覆盖 SSRF/consent；未见真实越权集成测试 |
| D-07 | 四类数据边界：Conversation / External Source / Episodic Memory / Semantic Knowledge；聊天产生记忆不自动产生知识；外部来源只读产生候选；知识不直接改身份 | `knowledge/` 独立五表；`source-service` 写 episodic memory + observation + 事件；`message-feedback` 只写 memory candidate/interest 提案，不写 `knowledge_items`；`world.extract` 只候选/提案 | `m74`/`m75`/`m76` 静态/单元测试覆盖；真实数据流程未集成跑通 |
| D-08 | Provenance 两轴 + 认知状态；保留旧 `provenance_type` 双写；迁移 Expand→Backfill→Dual→Verify→Contract，本轮不删旧列 | `0018_provenance_expand.sql` + 触发器双写兼容层；`lib/provenance.ts`；`v0.3 data-migrate` 脚本；`0028_contract_draft.sql` 仅草案注释 | 迁移脚本/单元测试有；**0017–0027 均未在真实 PostgreSQL 执行** |
| D-09 | 知识/来源可见域 user/agent/tenant/public；owner_user_id；派生知识不得更宽；用户上传默认 user，自主抓取默认 agent；群聊消息不自动派生知识 | `0019`/`0023` DDL 约束；`lib/visibility.ts`；`knowledge/retrieval-service.ts` SQL+纯函数复核；`recordReadonlyFetch` 写 user 来源 | 单测 `m74`/`m72` 覆盖；无真实多用户 DB 集成 |
| D-10 | 保留 `goals.origin` 五枚举；新增 motivation/initiated_by/interest_refs；兴趣需自主探索证据累积，用户请求阅读不自动成兴趣；改兴趣走提案/规则留证据 | `0020_goal_relationship_ext.sql` + 触发器回填；`autonomy/autonomy-service` 兴趣提案（证据事件触发的 `attention.evaluate` 冷却/预算/深度门禁）；`exploration-service` 只读探索经 ActionGateway | `m72`/`m75`/`m76` 单元/静态测试；30 天持续探索成长场景未真实回放（仅逻辑回放 GS 场景） |
| D-11 | 知识状态 candidate→supported/conflicted/archived；supported/conflicted→superseded/retracted/archived；validated 保留但 MVP 禁用；supported 最小规则（≥1 可追溯 supports 且无未解决 refutes）；同源转载共享 independence_group | `knowledge/validation.ts`（documented 纯函数）：`evaluateValidation` 永不产出 validated、`independenceGroupFor` 同 URL/DOI/内容哈希同组、`assertNeverValidatedTarget`；`knowledge-service` 手动动作拒绝 validated；`m74.test.ts` 覆盖 | 纯函数单测/静态断言；真实知识抽取流程需 Fake Provider 集成（未跑） |
| D-12 | 来源连接器只做公开网页只读（safe-http/robots/限速/无登录）+ 上传文件 TXT/MD/PDF/DOCX；不实现小红书非官方抓取；Source Connector 宿主核心实现 | `knowledge/source-service.ts`：`safeFetch` 抓取、host 节流、htmlToPlainText、docx 安全 zip、pdf 拒绝加密；`collectSourceSchema` 只允许 web/file，`xiaohongshu` 不出现在采集白名单；`m74` 测试解析函数 | 单测覆盖解析/白名单；真实网络/文件端到端未集成执行 |
| D-13 | rerank 可选非必需；Embedding 缺失降级关键词检索；Embedding 带 model/version，换模型必须重建不得混用 | `retrieval-service` 向量查询限定 `model+embedding_version+dimension=1536`；无路由时降级关键词并 warning；`knowledge.embed` 缺省跳过写审计；`0016_usage_cost` 成本字段 | 单测含降级/维度校验；未真实跑 pgvector 集成 |
| D-14 | 知识注入规则：conversation 只注入 supported/validated（相关 conflicted 成对展示），不注入 candidate；research/planning/reflection 可注入 candidate 并标 `[候选·未验证]`；知识区预算 conversation 12% / research 25%；不挤占安全/身份/当前输入 | `context/builder.ts` knowledge 分区 + `knowledgeBudgetRatioForTask`；`retrieval-service` 按 taskType 过滤状态；`m74` 测试预算/标签 | 单测静态；真实 token 预算集成未运行 |
| D-15 | 删除/导出扩展 knowledge、external_source；tombstone 先撤检索；清理来源正文/证据/Embedding/关系/缓存/context_packages/导出/对象；重算受影响知识；待审提案重验；审计最小化；备份窗口回执；导出含知识/来源 | `privacy/deletion-service.ts`（Phase4 扩展）、`knowledge` 删除服务、`privacy/export-service.ts`；Phase6 `reconcileDeletionResiduals` 只读对账 | 单测/静态；未在真实 DB 验证删除传播与导出文件对账；备份恢复演练未执行 |
| D-16 | 自主性时间+事件双触发；事件需 causation_id/event_depth≤4/dedupe_key/冷却与预算；事件只产生候选/提案不得循环自激；定时器做兴趣复审/目标超期/记忆整理/预算重置/保留期清理 | `jobs/handlers.ts` 消费者 `autonomy-attention`/`world-extract-on-message`；`autonomy-service.evaluateAttention`（depth/冷却/小时上限/每日用量预算/关系门禁）；`scheduler-service`（到期兴趣/目标/主动/衰减 + Phase6 自主只读探索）；`attention.observation` 规则评估 | `m75`/`m76` 单测与 `npm run replay`（FakeClock）；30 天逐日完整回放未实现（已知未验证） |
| D-17 | 迁移编号权威表 0016–0028；旧指引编号映射 | 实际仓库迁移：0016_usage_cost、0017_data_migrations、0018_provenance_expand、0019_visibility_scope、0020_goal_relationship_ext、0021_media、0022_plugins、0023_knowledge_engine、0024_operation_capabilities、0025_channels、0026_attention_feedback、0027_ops_vision、0028_contract_draft（仅草稿） | 编号一致；0027 文件名为 `0027_ops_vision.sql`（设计表建议名 `0027_ops_hardening.sql`，内容覆盖运维+vision 字段，已在最终报告说明偏差） |
| D-18 | 第三方插件 manifest v0 只有 capabilities 权限，不声明 networkHosts；运行在隔离执行环境；宿主仅信任第一方/Core；安装需 owner 确认 | `contracts/capabilities.ts` manifest 校验；`plugins/manager` first-party 信任校验；`plugin_installations` 审批流程；第三方无网络权限；`m7`/`m73`/`m75`/`m76` 测试 | 单测/静态；未做真实插件进程沙箱逃逸/端到端测试 |
| D-19 | 最终导航 IA：对话/伙伴/模型与能力/知识与来源/插件与渠道/记忆与成长/数据与隐私/系统；owner 管理页非 owner 隐藏；错误态不无限 Spinner；保存 dirty/离开提示 | Phase6 `Layout.tsx` 导航重排（分组+兼容旧路由 `/settings` 与新增 `/capabilities`、`/growth`、`/system`）；owner 路由强校验；Growth/SystemHub 页面；既有 M8 伙伴切换与空态 | 构建+静态断言；未做浏览器自动化 E2E/可访问性扫描；部分旧页面保留直达但分组与旧 IA 不完全一一对应（见最终报告偏差） |
| D-20 | 每 Phase 独立提交/tag；命令与结果原样留档；不伪造验证；0028 只写不执行；所有新 API CSRF+会话/owner 校验；审计不写原始正文/密钥 | Git 提交/tag `v03-phase1`…`v03-phase6`；各 `docs/progress/*`；`v03-phase6` 后 Phase7 仅文档+草案；`routes-*` 均 `requireAuth/requireCsrf/requireOwner`；`lib/log-redaction.ts` 与审计最小化 | 已提交；最终报告列明所有未验证项与需 lead 决策项 |

## 偏差与待 lead 决策（摘要，详见 V03_FINAL_REPORT.md）

1. **0027 文件名**：权威表建议 `0027_ops_hardening.sql`；实际文件为 `0027_ops_vision.sql`（合并了运维索引/回执表与旧 P6 观察注意力字段，编号正确，未改动 0001–0026）。需 lead 确认可接受或未来以新编号拆分改名（不建议改已提交迁移名）。
2. **R2+ 操作能力执行**：当前网关对 R2+ 动态操作返回 `POLICY_DENIED` 提示需 Action Gateway/策略确认，但尚未实现动态操作进入 ActionGateway 确认执行的具体路径（安全默认拒绝，不越权执行）。
3. **导航 D-19**：保留旧页面直达（`/companion`、`/audit`、`/ops` 等）与 `/settings` 兼容，导航分组做整合；未删除旧路由，避免破坏既有测试/书签。
4. **真实 DB 迁移/集成/恢复演练/30 天回放**：均未执行（本地无 PostgreSQL/Docker/pg 工具、未部署 NAS）；需 lead 在隔离环境完成。
5. **保留期/审计删除**：默认规则可能受实际外键/合规要求调整；当前默认天数需 lead 确认。
6. **0028 草案**：仅注释草稿，不执行；正式 Contract 迁移需 lead 在双写验证/备份/恢复演练后另行批准。
## v0.3 复核后 lead 决策记录（已执行/待执行）

- **0027 文件名/内容**：接受现状 `0027_ops_vision.sql`，仅更新权威迁移表，不重命名已打 tag 的迁移。
- **R2+ 操作能力**：继续默认拒绝；在 Action Gateway 接入操作能力前不放开。
- **K-07/K-08**：用户主动请求阅读不得写 `interest.evidence_added`；仅自主探索或用户明确表达兴趣进入兴趣证据链。提案创建失败不得静默丢失（反馈提案已与反馈应用同事务；注意力提案失败删除占位并抛出重试）。
- **保留期默认值**：作为候选基线；messages 改为 3650 天；修复 SQL 并在隔离库 dry-run 通过前不在生产启用自动清理。每日调度只运行 `ops.retention.dry_run`，不自动 apply。
- **保留期对账口径（V0.3 主干收尾补充）**：`external_sources` 过期软删清空正文后，`knowledge_evidence` 仅保留 `excerpt_ref`/`excerpt_hash`/`locator` 等血缘元数据属于设计接受的保留，单独计入 info 项 `deleted_sources_lineage_evidence`，不计入 `residualCount`；正文/URL/摘要等未清空仍计入 `deleted_source_content_residuals`。媒体软删墓碑只有在 `metadata.purgeStatus <> 'purged'` 且文件仍存在（或 stat 失败无法确认）时才计入 `soft_deleted_media_pending_cleanup`；已标记 `purgeStatus='purged'` 的墓碑不重复计数；清理失败写入 `metadata.purgeStatus='failed'`/`purgeError` 并记录 `media_purge_failures_recorded`（info），同时由 `media.cleanup` Job 失败可观测/重试兜底。`purgeMediaObject` 返回结构化结果并在日志输出失败，Retention 报告包含 `mediaCleanup` 统计。在上述对账口径验证与生产 apply 明确批准前，仍只运行每日 dry-run。
- **语义重分类**：只先 dry-run 输出报告，经用户确认再 apply，不得自动删除旧数据。
- **0028 Contract 迁移**：不批准；等阻断项修复并通过真实隔离库验证后再讨论。
- **v0.3 状态**：当前不标记完成；须完成隔离库迁移幂等/集成、K-01~K-12、Docker 构建、备份恢复演练、CI 与浏览器 E2E 后再复核。
