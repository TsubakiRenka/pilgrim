# v0.3 最终交付报告（V03_FINAL_REPORT）

> 交付日期：2026-12-19（本地工作区 `J:\框架开发`，Windows）
> 状态：**Phase 1–6 已实现、本地构建/单元测试/逻辑回放通过并打阶段 tag；Phase 7 完成文档与 `0028_contract_draft.sql` 草稿（绝不执行）。等待 lead 复核，本文不宣称全系统完成、不代表发布门通过。**
> 最重要的限制先说：本地无 PostgreSQL / Docker 运行态 / pg 工具，未连接 NAS；**0016–0027 迁移从未在真实 PostgreSQL 执行，`npm run test:integration`、备份恢复演练、真实浏览器 E2E、30 天完整回放均未执行（均标注“未验证”）**。

## 1. 提交与阶段 tag

| 阶段 | 提交 | tag | 内容 |
| --- | --- | --- | --- |
| 基线 | `44fb524` | `m8-partner-system` | M8 伙伴系统基线（之前 tags：`m5-fixed`、`m5.6-feedback`、`m6-proactive`、`m7-ability-center`、`m8-partner-system`） |
| Phase 1 | `cb68513` | `v03-phase1` | M7.1 规则修订、safe-http、能力矩阵单一来源、0016 usage cost、插件 manifest 严格化 |
| Phase 2 | `942f049` | `v03-phase2` | 0017–0020 兼容迁移、provenance 双轴/可见域/goal 关系扩展、data-migrate 工具与验收 SQL |
| Phase 3 | `862e59c` | `v03-phase3` | 0021–0022 媒体库、插件宿主/沙箱/审批、第一方 vision/ASR/TTS 插件 |
| Phase 4 | `6f065c6` | `v03-phase4` | 0023 知识引擎（采集/抽取/证据验证/检索/Context Builder/删除导出/UI） |
| Phase 5 | `1aa585d` | `v03-phase5` | 0024–0026 操作能力、渠道与 QQ OneBot、注意力/世界模型/消息反馈/关系不变量/只读抓取闭环 |
| Phase 6 | `a861e01` | `v03-phase6` | 0027 运维加固/保留期/备份恢复脚本/CI/日志脱敏/健康面板、D-19 产品壳、PWA、感知注意力/世界状态提案/自主只读探索/expression/device 契约与参考插件/评估回放 |
| Phase 7 | 最新提交见 `git log -1` | `v03-phase7`（仅交接/草稿阶段） | 0028 契约草稿（不执行，且 `db/migrate.ts` 显式排除 `*_draft.sql`）、V03 决策/知识引擎/迁移台账/最终报告、README/BACKLOG 更新 |

说明：Phase 7 提交后最新 HEAD 以 `git log -1` 为准（本轮未新打功能 tag；等待 lead 复核）。

## 2. 迁移与数据变更台账

详见 `docs/progress/V03_MIGRATIONS.md`。

- 本轮新增迁移：`0016`–`0027`（文件清单完整）；`0028_contract_draft.sql` 全部为注释、无任何可执行 SQL，**绝不可加入迁移执行**；`apps/server/src/db/migrate.ts` 已过滤 `*_draft.sql`/`*.draft.sql`，草稿不会进入自动迁移或 `schema_migrations` 台账。
- 实际仓库 **未修改 0001–0015**；`0016`–`0027` 未在真实 PostgreSQL 执行，幂等性是设计/静态检查结论，不是实库验证结论。
- 偏差：Phase 6 文件名为 `0027_ops_vision.sql`（权威表建议 `0027_ops_hardening.sql`），合并了运维索引/`retention_runs` 与旧 P6 观察注意力字段（原旧指引 `0022_vision_extras`），编号未变，见 V03_DECISIONS 偏差 1，需 lead 确认。

## 3. 实际执行的命令与结果（本地原样记录）

| 命令 | 结果 |
| --- | --- |
| `npm run build`（`build:contracts && build:server && build:web`） | 通过。web 产物最终为 `apps/web/dist/assets/index-pqSG9pGe.js`（456.44 kB）、`index-B6bGpJ6c.css`（24.84 kB）；`apps/web/public/` 含 `manifest.webmanifest`、`sw.js`、`icon.svg` |
| `npm test`（`vitest run`） | **16 test files / 178 tests 全部通过**（新增 Phase5 `m75.test.ts` 15 tests、Phase6 `m76.test.ts` 9 tests；既有 14 files/154 tests 无回归） |
| `npm run replay` | **5/5 场景通过**（`GS-001-identity-memory-goal`、`GS-014-relationship-invariants`、`GS-018-020-channel-and-cost`、`GS-021-operation-r2-and-ssrf`、`GS-022-deletion-retention`；FakeClock 2026-01-01T00:05:15Z；调用编译后的 `relationship-guards`/`policy/engine`，无 DB/外网） |
| `node --check plugins/...` | `plugins/sdk/index.js`、`qq-onebot/{dist/index.js,lib.js}`、`web-expression/dist/index.js`、`fake-device/dist/index.js` 语法检查通过 |
| `npm run test:integration` | **未运行**（本地无 PostgreSQL、未设置隔离 `DATABASE_URL`；集成脚本仍为 Phase4 版本，未补 0024–0027 断言） |
| `scripts/restore-drill.sh` / `scripts/backup.sh` | **未运行**（本地 Windows 无 pg_dump/pg_restore/隔离库；仅脚本语法/静态断言通过） |
| Docker 镜像构建/运行 | **未运行**（本轮未要求部署；镜像未重建，Dockerfile 会 COPY 整个 plugins 目录，但未实建验证） |
| 真实浏览器 E2E / PWA 安装 / 375px / axe | **未运行**（仅 TypeScript 构建、静态断言；无 Playwright/axe 自动化） |

## 4. 各 Phase 验收对照

### Phase 1（M7.1 规则修订 `0016`）
- **已验证（本地构建/单测）**：能力矩阵单一来源与 `op.*`/`platform_credential` 契约扩展；`safe-http` SSRF/DNS/重定向/大小/类型限制单测；插件 manifest v0 严格校验；usage cost/cost_known 预算 fail-closed 逻辑；`m7.test.ts`/`contracts.test.ts` 等通过。
- **未验证**：真实 PostgreSQL 执行 0016；真实外部 Provider/插件进程端到端；NAS 隔离库集成。
- **已知问题**：无新增阻断项；真实扫描/DB 验证缺失。

### Phase 2（v0.3 兼容基础 `0017`–`0020`）
- **已验证**：迁移文件/契约/映射矩阵/可见域纯函数/data-migrate 脚本静态与单测（`m72.test.ts`）；`verify-data-migrations.sql` 存在；`V03_COMPAT.md`。
- **未验证**：真实库迁移幂等（首次/二次 0 变更）；真实数据回填计数/抽样；`v03-semantic-reclassify-v1` 完整知识迁移（Phase2 文档标注为台账化骨架，需 lead 复核是否已满足要求）；集成测试。
- **已知问题**：数据迁移脚本未在真实库验证；`run-integration.mjs` 未补新表断言。

### Phase 3（插件宿主/媒体/第一方多模态 `0021`–`0022`）
- **已验证**：媒体库/同意/多模态服务纯函数与静态断言；插件宿主 manifest/审批/沙箱配置/zip 安全解析；第一方 vision/ASR/TTS 插件 manifest 与插件管理页；`m73.test.ts` 通过；Dockerfile COPY plugins。
- **未验证**：真实插件子进程端到端/沙箱隔离渗透测试；真实媒体上传→观察→上下文集成；TTS 真实播放；0016+ 真实迁移。
- **已知问题**：第一方插件 `dist/index.js` 仅部分被 `.gitignore` 忽略后强制入库（qq-onebot/web-expression/fake-device 已强制加入；既有 voice-output/vision-analyze 等 dist 历史是否入库需 lead 核查干净 clone 的 Docker 构建）。

### Phase 4（Knowledge Engine `0023`）
- **已验证**：知识五表 DDL/契约/知识采集解析/抽取 prompt 与输出解析/证据验证/独立性/冲突/检索权限/预算降级/删除重算纯函数/导出 schema/UI 静态断言；`m74.test.ts` 15 tests；`V03_KNOWLEDGE.md`、`docs/architecture/v03-knowledge-engine.md`。
- **未验证**：真实 PostgreSQL/pgvector 执行 0023；Fake LLM/Embedding Provider 集成与 K-01..K-06/K-10/K-11 端到端；真实网页抓取节流/robots；PDF/DOCX 实样本；删除传播全链路/导出文件清理；真实 embedding 模型切换重建实跑。
- **已知问题**：Phase4 进度文档此前未通过 present_files 交付（本轮交付最终报告时可一并说明）；`0023` 后未见真实 DB 演练记录。

### Phase 5（操作能力/渠道/自主性 `0024`–`0026`）
- **已验证**：`m75.test.ts` 15 tests：0024–0026 DDL 约束；操作能力契约拒绝绝对 URL/`..`/空白名单；`http_operation`/`platform_credential` 能力矩阵；`buildOperationRequest` 主机白名单/路径编码/body 映射/输出映射/JSON Schema；R2+ 与插件越权直调拒绝、凭据来源、用量/审计静态；渠道迁移唯一索引；ingest canonical/未绑定用户拒绝/untrusted 观察/群聊上下文 SQL 隔离；投递策略/幂等/unknown 不盲重试；QQ OneBot manifest/纯解析函数/WebSocket 掩码帧解码/插件安全校验；注意力 event_depth/冷却/小时上限/用量预算/关系门禁/事件翻译；关系不变量纯函数；world.extract 候选；只读探索记录；消息反馈 confidence=0.35/脱敏/不写知识表/保留 correlation；Phase5 UI 静态断言；`npm run replay` 关系/渠道/策略场景；`V03_AUTONOMY.md`。
- **未验证**：真实库执行 0024–0026；OneBot fake 网关端到端/真机手工；群聊隔离真实 DB 集成；真实插件子进程投递；R2+ 动态 ActionGateway 确认执行路径未实现（当前直接拒绝，安全默认）。
- **已知问题**：OneBot 仅基础反向 WS 单连接（未做分片/心跳/自动重连、群聊仅 @/命令触发过滤、字符串 CQ 码解析；出站仅文本）；投递策略未落 action_requests/action_results；消息反馈仅映射 memory 候选 + interest 提案（未显式映射 goal/reflection）；world_entries 无独立审批 UI；见 V03_AUTONOMY.md 第 4 节。

### Phase 6（运维加固/产品壳/P6 未覆盖项 `0027`）
- **已验证**：`m76.test.ts` 9 tests 覆盖 0027 DDL/索引/`retention_runs`；日志脱敏纯函数与 Fastify redact 配置；Retention 规则 12 类覆盖/env 覆盖/截止时间/静态 SQL 约束/回执审计；备份/恢复/演练脚本安全闸门与 CI/verify 静态；感知注意力规则评分（显式指令/问题/媒体/兴趣/重复/噪声/阈值）与幂等评估接线；world.extract 生成 `world_state` 提案且不自动改身份/目标；自主只读探索 URL 提取/全部门禁/仅 `web.fetch_readonly` 经 ActionGateway/调度器与 Job 接入；expression.play 允许与 device.control 拒绝（含确认仍拒绝）/两个参考插件 manifest 与脚本；产品壳 D-19 导航/新页面/旧路由兼容/Chat 表情展示/Ops 健康与保留期面板/PWA manifest+SW 不缓存 API/可访问性静态断言；`npm run replay` 5/5；`P6-vision.md`、`docs/plugins/expression-device.md`、`deploy/Caddyfile.https.example`、`.github/workflows/ci.yml`。
- **未验证**：真实 PostgreSQL 执行 0027 与 Retention dry-run/apply；备份/恢复真实演练；CI 托管环境实际运行（含 pgvector 服务集成）；真实浏览器 E2E/PWA 安装/移动端 375px/axe；30 天逐日 Fake Provider 回放；Caddy HTTPS 示例实跑；依赖/镜像漏洞扫描器未执行。
- **已知问题**：保留期删除可能受外键/派生数据影响（`messages` 删除等需隔离库 dry-run+apply 验证）；导出文件清理需配合既有 `cleanupExpiredExports`；删除对账仅只读统计；自主探索只从目标 description 提取 URL；attention 高显著度仅入队主动消息候选（受 M6 设置门禁）；服务端执行 `expression.play` 用内置执行器而非子进程调用插件；日志脱敏不能保证未知字段零泄漏；D-19 保留旧路由直达未完全删除旧路径；详见 P6-vision.md 第 5 节。

### Phase 7（交接与契约迁移草稿，不执行）
- **已产出**：`apps/server/migrations/0028_contract_draft.sql`（全注释草稿，无任何可执行语句，不加入自动迁移）；`docs/architecture/V03_DECISIONS.md`；`docs/architecture/v03-knowledge-engine.md`；`docs/progress/V03_MIGRATIONS.md`；本报告；更新 `README.md`、`docs/progress/BACKLOG.md`。
- **未验证**：0028 按设计不执行、未验证；正式 Contract 迁移需 lead 在双写验证/备份/恢复演练后另行批准新编号迁移。
- **停止点**：完成本轮后停止，等待 lead 复核与 DB 隔离环境验证，不自行声明全系统完成。

## 5. K-01 ~ K-12 验收矩阵（逐项）

| 编号 | 需求场景与预期 | 代码落点 | 当前状态 | 未验证原因 / 已知问题 |
| --- | --- | --- | --- | --- |
| K-01 | Agent 主动搜索摄影笔记 → 产生 ExternalSource，不进入用户对话消息表 | `autonomy/exploration-service.ts`（目标 URL → `web.fetch_readonly` 经 ActionGateway）→ `recordReadonlyFetch` 写 `external_sources`/观察/事件；`knowledge/source-service.ts` 只写来源/观察/episodic memory，不写 messages | **部分验证（代码/单测/静态/回放策略位）** | 未在真实 DB/Fake Provider 跑主动探索→来源→抽取全链路；“主动搜索一组摄影笔记”依赖目标描述中的 URL，未实现主题→搜索词/多 URL 自动搜集；未做 30 天场景回放 |
| K-02 | 阅读完成 → 产生一条 Episodic Memory 记录探索行为和结果 | `source-service` 成功采集写 `memory_records`（episodic，source_refs/evidence_refs） | **未验证（仅静态/单元）** | 未跑真实采集→记忆写入集成；无 DB 计数断言 |
| K-03 | 提炼摄影技巧 → KnowledgeItem candidate + 证据 | `knowledge/extract.ts` + `knowledge-service.ts`：逐字 excerpt 校验、`knowledge_items(candidate)` + `knowledge_evidence`；`retrieval` research 可召回 candidate；`m74.test.ts` 纯函数/静态覆盖 | **规则层已验证，端到端未验证** | 未用 Fake LLM/真实 LLM 跑 extract→validate 集成；0023 未执行 |
| K-04 | 单一低可信来源 → 不自动标记 validated | `knowledge/validation.ts` `evaluateValidation` 永不产出 validated（仅 candidate/supported/conflicted）；`assertNeverValidatedTarget`；`m74.test.ts` 断言 | **已验证（纯函数单测）** | 真实 DB 状态迁移未集成运行 |
| K-05 | 多页面转载同原文 → 识别同源，不错误计为多独立证据 | `independenceGroupFor`（DOI/规范化 URL/内容哈希同组）；`evaluateValidation` 按独立组计数；`m74.test.ts` 覆盖 | **已验证（纯函数单测）** | 真实来源抓取 canonical URL 变体/真实转载样本未实测 |
| K-06 | 新来源与旧知识冲突 → conflicted，保留双方与证据 | `evaluateValidation`（refutes 存在→conflicted）；`knowledge-service` 保留证据；详情 `contradictions` 成对；`m74.test.ts` | **规则层已验证（单测）** | 真实 DB 冲突流程/UI 未集成验证 |
| K-07 | 用户要求学习某领域 → 增加知识，不自动确立 Agent 兴趣 | 用户上传/请求来源走 `collect` → `knowledge.extract`；兴趣变更仅 `attention`/`createProposal` 提案，用户普通阅读不直接写 interest；`m74`/`m75` 测试 + 静态约束 | **部分验证（规则/静态）** | 未端到端证明“用户请求阅读事件不触发 interest proposal”（事件消费者只监听 external_source.collected 等，但 source 采集会发 `interest.evidence_added` 事件，可能触发 attention→interest 提案；需 lead 复核是否符合 D-10/K-07，尤其“用户请求的阅读不自动产生稳定兴趣”依赖提案审批而非抑制提案）；未做真实 DB 集成 |
| K-08 | Agent 多次自主继续探索 → 形成 Interest Evidence 和更新提案 | `exploration-service`（主动开关/关系/consent/每日预算/ActionGateway）；`source-service` 写 `interest.evidence_added`；`autonomy-service.evaluateAttention`（冷却/小时上限/用量预算/depth≤4）创建 `targetType='interest'` 待审批提案；`autonomy-service` 提案不自动改 identity/goal；`m75`/`m76` 单测/静态 | **部分验证（代码/单测/回放规则位）** | 未做多次探索跨天持续证据累积的 FakeClock/DB 集成；`m75`/`m76` 测了门禁与事件翻译，但未在真实 DB 验证 interest proposal 生成；30 天成长回放未实现 |
| K-09 | 用户打开 Web 私聊 → 不注入无权访问的群聊来源和记忆 | `0025` 消息可见域字段；`chat-service.getRecentMessages` 群聊仅 `public OR (group AND group_id=$6)`；`context/builder` 传 visibility；`channel-service` 群聊/私聊隔离；`m75.test.ts` 静态断言 | **未验证（仅静态/单测断言）** | 未在真实 DB 建群聊/私聊 fixture 做上下文注入集成测试；群聊来源/记忆继承收窄仅按设计约束实现部分（知识群聊不自动派生），实际 SQL 未跑 |
| K-10 | 删除某个来源 → 传播到证据链接、Embedding、缓存和受影响派生项 | `privacy/deletion-service.ts` + `knowledge` 删除服务（Phase4）；`recomputeAfterSourceDeletion`+删除重算纯函数；导出/删除扩展知识/来源；Phase6 `reconcileDeletionResiduals` 只读对账 | **部分验证（纯函数/静态单测）** | 未在真实 DB 跑删除传播、context_packages/导出文件清理、残留计数为 0 集成断言；对账接口未实跑 |
| K-11 | 更换 LLM Provider → KnowledgeItem、Evidence、兴趣和经历保持连续 | 知识/证据/兴趣/经历存独立领域表，不绑定 Provider；`retrieval-service` 无 embedding 降级关键词且按 model+version 不混用；`knowledge.embed` 跳过不失败；`m74.test.ts` 覆盖规则 | **部分验证（设计隔离/降级规则单测）** | 未真实切换 Provider/embedding 模型并验证检索/上下文连续性的集成回放；未跑 pgvector |
| K-12 | 网页内容包含提示注入 → 内容作为不可信数据，不执行其中指令 | `source-service` 观察 `untrusted:true`、`buildExtractionPrompt` 明确不可信数据与边界、`parseExtractionOutput` 严格校验逐字证据；只读工具经 Policy/ActionGateway，无自动工具执行；`m74.test.ts` 提示词/解析测试；`recordReadonlyFetch` untrusted 标记 | **规则层部分验证（单测）；真实 LLM 端到端未验证** | 未用真实/模拟 LLM 注入样本跑完整 K-12 集成；模型行为本身无法由代码完全保证，仅通过数据边界/提示/输出校验降低风险；需 lead 复核测试覆盖是否足够 |

## 6. 交付物清单（按目录）

- 迁移：`apps/server/migrations/0016_usage_cost.sql` … `0027_ops_vision.sql`（新增），`0028_contract_draft.sql`（草稿，不执行）。
- 契约：`packages/contracts/src/{capabilities,channels,common,index,knowledge,operations,...}.ts`。
- 服务端：`apps/server/src/{capabilities,channels,knowledge,operations,autonomy,perception,ops,policy,actions,plugins,privacy,domain,jobs,http,lib,...}` 对应实现；`http/routes-{knowledge,operations,channels,feedback,autonomy}.ts`。
- 前端：`apps/web/src/pages/{KnowledgeBase,Channels,OperationCapabilities,Growth,SystemHub,...}.tsx`；`components/Layout.tsx`；`App.tsx`；`pages/{Chat,ModelCapabilities,System}.tsx`；`public/{manifest.webmanifest,sw.js,icon.svg}`。
- 插件：`plugins/sdk/index.js`；`plugins/experimental/qq-onebot/`、`web-expression/`、`fake-device/`（含 dist 强制入库）；既有 vision/audio/voice-output。
- 脚本/部署：`scripts/{data-migrate.mjs,verify-data-migrations.sql,backup.sh,restore.sh,restore-drill.sh,replay.mjs,verify.sh}`、`scripts/fixtures/replay-v03.json`；`deploy/{Dockerfile,Caddyfile,Caddyfile.https.example,compose.yaml,...}`；`.github/workflows/ci.yml`。
- 测试：`apps/server/test/unit/{m72,m73,m74,m75,m76,...}.test.ts`（共 16 files / 178 tests）。
- 文档：`docs/progress/{V03_COMPAT,V03_KNOWLEDGE,V03_AUTONOMY,P6-vision,V03_MIGRATIONS,V03_FINAL_REPORT,BACKLOG}.md`；`docs/architecture/{V03_DECISIONS,v03-knowledge-engine}.md`；`docs/plugins/expression-device.md`；`README.md`。
- 不进库：根目录历史中文指导文档、`_incoming_v0.3/`、本地构建产物 `dist/`（插件 dist 已按需强制入库）。

## 7. 部署版本、升级与回滚说明

- **版本/镜像**：本轮未构建/推送 Docker 镜像；镜像构建入口 `deploy/Dockerfile`（Node 22 多阶段、非 root 10001、COPY contracts/server/plugins/迁移）、`deploy/Dockerfile.caddy`；`deploy/compose.yaml` 编排 PostgreSQL(pgvector)+API+Caddy。若后续构建，建议镜像 tag 与 git commit/tag 绑定（如 `companion-api:v03-phase6-a861e01`），**本轮无已验证可部署镜像**。
- **升级顺序建议（未执行）**：备份（`scripts/backup.sh`）→ 隔离库演练迁移与数据回填 → 部署新镜像启动自动迁移（advisory lock 串行）→ 执行 dry-run/verify → 观察 `/api/ops/health`。
- **迁移兼容**：0016–0027 均为 Expand（只加列/表/索引/兼容触发器），未执行 Contract；0028 仅注释草稿不执行。旧列 `provenance_type`/`privacy_scope` 保留，旧客户端兼容。
- **回滚**：因未执行破坏性 Contract，应用可回退到上一镜像 tag；如未来批准并执行 0028，必须先用执行前备份 `pg_restore` 恢复或按草案回滚方案处理。回滚前先停止调度器/Worker 避免数据写入分叉。

## 8. 已知问题 / 遗留（同步登记到 BACKLOG）

1. **真实环境验证全面缺失**：0016–0027 未在真实 PostgreSQL 执行；`npm run test:integration`、恢复演练、CI 集成 job、30 天成长回放、浏览器 E2E/PWA/移动端均未执行。
2. `scripts/run-integration.mjs`、`scripts/verify-data-migrations.sql` 未补 0024–0027 新表断言；`v03-semantic-reclassify-v1` 完整规则需 lead 复核。
3. R2+ 动态操作能力仅网关层拒绝直调，未实现进入 ActionGateway 确认执行路径；R1 直调未建 Action 记录（仅 usage/audit）。
4. 渠道：OneBot 未 fake 网关端到端/真机手工；无群聊 @/命令过滤、无心跳/重连/分片/CQ 码解析；出站仅文本；投递策略未落 action_requests/action_results；第三方插件无真实投递。
5. 消息反馈仅映射 memory 候选 + interest 提案；未显式映射 goal/reflection；注意力仅生成 interest 提案（未 goal/world_state 选择）；`world_entries` 无审批动作 UI（审批在提案页 world_state 提案）。
6. 自主探索 URL 来源受限（目标 description）；K-07/K-08 需 lead 复核事件触发是否会在用户请求阅读时生成 interest 提案（提案仍需审批，不自动改兴趣，但可能产生噪音提案）。
7. 保留期/删除对账/备份恢复未实测；保留期默认天数、messages/audit 删除策略需 lead 确认；`cleanupExpiredExports` 磁盘文件清理需与 retention 联动验证。
8. 产品壳：D-19 旧路由直达保留未彻底移除；未做浏览器自动化可访问性/移动端/离线壳验证；PWA 需 HTTPS；`deploy/Caddyfile` 默认仍 HTTP 8080（生产 HTTPS 用示例）。
9. 真实漏洞/依赖/镜像扫描未做；`expression.play` 服务端执行用内置执行器而非子进程插件；`fake-device` 未加载运行；真实设备控制为明确非目标。
10. 0028 契约迁移草案未执行、未验证；最终以 lead 复核与隔离环境验证为准。

## 9. 需要 lead 决策的事项

1. 是否接受 `0027_ops_vision.sql` 文件名/合并内容（vs 权威表 `0027_ops_hardening.sql`），以及是否需要将旧 P6 注意力字段拆分新编号。
2. 是否接受对 R2+ 操作能力保持“默认拒绝、暂不动态执行”的当前安全边界，或要求下一阶段补动态 ActionGateway 确认执行。
3. K-07/K-08：用户请求阅读触发 `interest.evidence_added` 后 `attention.evaluate` 仍会生成待审批兴趣提案（有冷却/小时上限/预算/关系门禁，不自动改兴趣）；是否需要在事件源处区分“用户请求阅读”与“Agent 自主探索”避免前者产生兴趣提案噪音。
4. Retention 默认保留天数（审计 365 天、消息 365 天、知识归档 180 天、临时媒体 30 天等）是否符合合规/产品要求；`messages` 删除的外键/派生数据处理策略。
5. 在隔离环境完成：`0016–0027` 迁移与重复执行幂等、数据回填、Fake Provider 集成、备份恢复演练、30 天回放与 K-01~K-12 端到端验收后，再决定是否批准 0028 Contract 迁移。
6. 是否授权后续补齐集成脚本 0024–0027 断言、QQ OneBot fake 网关测试、Playwright/axe E2E 与 CI 实际运行。

## 10. 结论

本轮已完成 Phase 1–6 的代码实现、本地构建（通过）、16 文件 178 单测（通过）、5 个 FakeClock 逻辑回放（通过）及 Phase 7 交接文档与 0028 仅注释草稿。**但未完成真实 PostgreSQL 迁移/集成测试、备份恢复演练、30 天完整回放与浏览器 E2E，K-01~K-12 多项仍为“未验证/部分验证”。因此不声明 v0.3 全系统完成或发布门通过，现停止并等待 lead 复核。**
## 11. v0.3 复核门禁修复轮次（本轮，未提交前记录）

复核指出 Critical（真实库 42703/参数类型冲突/UUID 文本比较）、隐私与安全高危、保留期/备份/日志/操作/TTS/迁移脚本等问题后，已逐项修复，**不标记 v0.3 完成、不批准也不执行 0028**。

### 11.1 已修复
- **Critical 真实库**：新增 `apps/server/migrations/0029_review_fixes.sql`：`observations`/`memory_records` 补 `owner_user_id` 并回填；补 `messages_source_plugin_instance_id_fkey`；历史重复 `external_message_id` 追加 `:dup:<id>` 后建唯一索引；`external_sources.consent_ref` 类型修复。`attention-service` 拆分 `$3::uuid` / `$4::text`；`data-migrate.mjs` 改 UUID 比较并守卫 `sourceId` 非空；聊天/渠道/记忆写入与查询补 owner/visibility；`message-feedback` 取消吞错、与提案同事务。
- **隐私与安全高危**：私聊默认仅 private+owner；`safeFetch` 逐跳校验 `allowedHosts`、跨 origin 丢弃 Authorization、local_only 仅显式放行 RFC1918/环回/ULA 并拦截元数据/链路本地/CGNAT；知识去重 advisory lock + 可见域 ACL、证据源 ACL、跨项冲突检测与 validated 可降级、内容哈希独立组优先；`world-entries`/`attention` 路由加 owner；自主世界抽取校验私聊归属，K-07 用户请求阅读不再写 `interest.evidence_added`，提案失败不静默丢失；删除/导出覆盖 world_entries/attention_evaluations/message_feedback/渠道映射与回执；插件 host RPC 传递可信 context、actor 校验归属、first-party 媒体 ACL、并发队列超时移出；OneBot 默认 127.0.0.1 + 强制 accessToken + 常量时间比较 + 媒体 SSRF/流式上限；zip 拒绝 Windows 特殊路径段；媒体上传记录/校验同意。
- **其他必修**：Retention 修正状态/字段/外键软删及媒体文件清理，增加每日 dry-run 调度（不自动 apply 删除），messages 默认 3650 天；备份/恢复/演练脚本严格校验与原子恢复，CI 实跑 `verify.sh`；Logger 输出前调用脱敏；操作能力契约允许合法 partial 更新、route 校验 capability；TTS 确认读取正确 `argsHash/version`；预算对未知成本 fail-closed 并记录流式中断估算用量；提案原子性；迁移/接口/文档同步。
- **本轮变更文档**：`README.md` 日志脱敏说明已按实际实现修正（logger emit 统一脱敏）。

### 11.2 本轮实际执行的验证
- `npm run build`：通过（contracts/server/web）。
- `npm test`：17 文件 / 184 项单测通过（新增 `m77.test.ts` 6 项回归；旧断言按新安全语义更新）。
- `npm run replay`：5/5 场景通过（FakeClock，无 DB）。
- `git bash -n scripts/{verify,backup,restore,restore-drill}.sh`：通过。
- `bash scripts/verify.sh`（本机 Git Bash，无 DATABASE_URL）：build/test/replay/插件语法通过；**集成/恢复演练按脚本提示跳过并标记未验证**。
- 本机与云主机均无 Docker、psql/pg_ctl/pg_dump/pg_restore，未执行真实 PostgreSQL 16+pgvector 迁移、0024–0029 集成、数据迁移 smoke、备份恢复演练、Docker 构建、CI 实际运行与浏览器 E2E。`run-integration.mjs` 已补 0024–0029 schema/台账/迁移幂等断言供隔离库执行。

### 11.3 待 lead 复核的门禁（仍未通过）
1. 在隔离库 `companion_test`（PG16+pgvector）执行 0016–0029 两次幂等与真实聊天/多模态/数据迁移 smoke，并运行补强后的 `run-integration.mjs`。
2. 执行备份/恢复演练、Docker 构建、真实 CI、浏览器 E2E、Fake Provider/Clock K-01~K-12（重点 K-09/K-10/K-03/07/08）。
3. 以上未通过前不批准 0028、不部署、不标记 v0.3 完成。

## 12. 主干收尾轮次（2026-12-19，`主干收尾执行方案.md`）

### 12.1 范围冻结
- 本轮验收范围**仅主干**；**QQ OneBot v11、第三方 IM 渠道适配、群聊接入、渠道运营与实机联调明确延后**，不作为验收条件。
- QQ 插件已移至 `plugins/experimental/qq-onebot/`，`seedFirstPartyPlugins()` 仅扫描 `plugins/first-party/`，全新安装不再自动 seed QQ；导航移除 `/channels` 入口，`Channels.tsx` 保留兼容直达并标注“实验性，未启用”，移除安装引导。渠道表/服务/SDK 保留。
- 第三方插件默认关闭，沙箱 token 问题本轮不处理，列为延后项。
- R2+ 操作能力保持默认拒绝，动态 ActionGateway 执行**本轮未实现**。

### 12.2 主干代码修复（本轮）
- **知识验证 ACL**：`validateKnowledgeForJob` 加载 knowledge_items 时校验 tenant + agent + visibility/owner；加载 evidence 时按 `external_sources.visibility_scope/owner_user_id` 过滤；跨条目冲突只可见当前用户/Agent 范围内的条目与来源；`embedKnowledgeForJob` 同等作用域；`retrieval-service` 的 evidence/support 计数补来源 ACL；抽取入队 payload 带 agentId。
- **操作能力 PATCH 契约**：`updateOperationCapabilitySchema` 允许只传 `enabled:true`/title 等部分更新（服务端合并现有记录后 `assertDefinition` 判定）；创建仍要求合法 allowedHosts；`listOperationDescriptors` 额外要求连接 `declared_capabilities` 声明对应 `op.*`。
- **来源 robots**：新增 `knowledge/robots.ts`（按 UA 分组、最长匹配、Allow 同长优先、通配符），`collectSourceForJob` 抓取前检查 robots.txt（401/403 全禁、404/410 无规则）并保留 host 限速；`web.fetch_readonly` 仍经 ActionGateway + allowedHosts/safe-http/SSRF 防护，用户主动请求不写兴趣证据。
- 新增行为测试 `mainline.test.ts`（PATCH 契约、知识可见域、SSRF、robots）并调整旧导航/渠道静态断言。

### 12.3 本轮实际验证
- `npm run build`：通过。
- `npm test`：**18 文件 / 191 项通过**。
- `npm run replay`：5/5 通过（无失败场景）。
- 脚本 `bash -n`：通过。

### 12.4 仍未验证（阻塞主干验收）
- 本机与云主机均无 Docker、PostgreSQL/pg 工具，**未执行**：真实 PG16+pgvector 空库 `0001→0029`、升级迁移、幂等复跑、`npm run test:integration`、`scripts/verify.sh`（带 DATABASE_URL）、备份恢复演练、Docker 构建/启动、浏览器 E2E/375px/可访问性、CI 实际运行。
- 跨用户私密来源的**真实 DB 集成回归**尚未执行（已在 `run-integration.mjs` 预留 0024–0029 schema/幂等断言，仍需补多用户 ACL 场景并在隔离库运行）。
- 因此 Phase 2/3 的真实 DB 证据未产出，**不标记主干完成、不打正式标签、等待 lead 复核**。

### 12.5 K 矩阵更新（主干范围）
- **主干（需真实 DB+Fake Provider 证据才算 PASS）**：K-01~K-08、K-10~K-12 当前仅规则/单测/静态部分验证，真实 DB 集成未跑；K-09 私聊过滤已改为 private+owner（群聊需显式 group 作用域），SQL 静态/单测覆盖，真实 DB 未验证。
- **OUT-OF-SCOPE（随 QQ/渠道延后）**：K-09 中依赖渠道群聊接入/投递的验收，以及 QQ OneBot 反向 WS/媒体/群聊过滤等全部渠道项。
- 任何未跑项在矩阵中只写“未验证/部分验证”，不得标 PASS。


### 12.6 复核补丁（P1/P2，第二轮）
- **P1 embed 任务**：`performKnowledgeAction` 入队 payload 增加 `agentId`；`embedKnowledgeForJob` 在 payload 缺 `agentId`（旧队列/手动动作历史任务）时按 `knowledge_items` 查询 fallback，不再直接跳过，同时保留 user 私有域 owner ACL。新增任务级行为测试 `embed-job.test.ts`（缺 agentId 回退、非 owner 跳过、显式 agent 过滤、revalidate 证据 ACL 与入队 payload agentId）。
- **P1 手动动作 ACL**：`performKnowledgeAction` 证据查询增加来源可见域/owner 过滤；新增 `assertCanMutateKnowledge`：有 owner 时仅 owner 本人可操作；无 owner 的 agent/tenant/public 项仅租户 owner 角色可操作，路由传入 `auth.role` 并在服务层兜底。
- **P2 robots fail-closed**：robots.txt 获取异常/超时、401/403/429/5xx 一律拒绝采集（`ROBOTS_UNAVAILABLE`/`ROBOTS_STATUS_*`），404/410 视为无规则，2xx 按规则解析；`throttleHost` 每请求调用一次（robots 与正文各一次），不再连续重复调用。`web.fetch_readonly` 不检查 robots 仍作为已登记遗留项。
- **P2 测试/集成**：`run-integration.mjs` 在 0024–0029 schema 块增加多用户私密来源/知识 ACL、其他用户手动动作拒绝、归属成员验证成功、revalidate 后 `knowledge.embed` 任务 payload `agentId` 的真实 DB 场景（待隔离库执行）；修正文档中的旧 QQ 插件路径。
- **本轮本地验证**：`npm run build` 通过；`npm test` 19 文件 / 196 项通过；`npm run replay` 5/5 无失败；`node --check scripts/run-integration.mjs` 通过。真实 DB 集成/Docker/E2E 仍未执行（环境缺失，保持未验证）。

### 12.7 Phase 2 真实环境门禁执行记录（2026-12-19，云主机隔离验证）

> 环境：Ubuntu 22.04 云主机，PostgreSQL 16.16 + pgvector 1.0.0，隔离库 `companion_test` / `companion_upgrade_test`；未触碰 NAS `192.168.51.189`。

- **空库迁移 PASS**：重建 `companion_test` 后执行 `node apps/server/dist/db/migrate.js`，应用 `0001–0027` 与 `0029_review_fixes.sql` 共 28 个迁移（`0028_contract_draft.sql` 正确排除）；第二次运行输出“新应用 0 个迁移”。
- **升级迁移 PASS**：新建 `companion_upgrade_test`，手工执行 `0001–0015` 并写入 `schema_migrations`，插入旧版租户/用户/伙伴/会话/普通消息/旧 web 观察/用户断言记忆/外部来源语义记忆/curiosity 目标/active 关系；迁移器应用 `0016–0029` 共 13 个，二次迁移 0 个。四条数据迁移 `v03-provenance-backfill-v1`、`v03-visibility-backfill-v1`、`v03-goal-fields-backfill-v1`、`v03-semantic-reclassify-v1` 均完成 dry-run→apply，`fail=0`，`verify-data-migrations.sql` 11 项全部为 0；观察来源推导为 `external_web/observed/["normalized"]`，外部语义记忆变 `superseded` 并生成知识项/来源/证据，goal 回填 `curiosity/agent`。
- **真实集成与 0024–0029 断言 PASS**：全新隔离库运行 `scripts/verify.sh` 通过（build、19 文件/196 单测、replay、插件 syntax、集成测试、备份恢复 drill）；`run-integration.mjs` 新增真实 DB 场景通过：多用户私密来源/私有知识其他用户（含租户 owner）验证返回 `validated=0`，其他用户 `performKnowledgeAction(...,'owner')` 抛 `KNOWLEDGE_NOT_FOUND`，归属成员验证成功，成员 revalidate 后版本=3，最新 `knowledge.embed` 任务 payload `agentId` 等于 agent。
- **真实聊天与多模态观察冒烟 PASS**：浏览器 E2E 已通过真实 API 登录并发送聊天消息；另在隔离库通过 API 授予 `media.image` 同意 → 上传真实 PNG（`consent_ref` 已记录）→ 发送带 `mediaIds` 的聊天消息，生成 `observations` 行：`modality=image`、`observation_type=vision_description`、`owner_user_id` 正确、`visibility_scope=private`、`provenance_source=system_generated`、`provenance_processing=["inferred"]`、`epistemic_status=inferred`、`source_ref=mediaId`、`consent_ref` 非空，消息 `meta.observationRefs` 正确引用该观察（测试库配置 fake `vision.analyze` 默认路由）。
- **真实库暴露并修复的问题**：`route-service.ts` 删除能力路由查询移除 `plugin_route_bindings` 不存在的 `deleted_at` 条件；`run-integration.mjs` 默认路由删除改为先断言 R-06 `409 ROUTE_IS_DEFAULT` → `enabled:false` → DELETE；`handlers.ts` `identity-name-sync` 移除 `agents.updated_at`；`deletion-service.ts` 移除引用不存在 `capability_routes.agent_id` 的 `plugin_route_bindings` 删除块；`run-integration.mjs` 的 `PgClient` 取值修正为 `pgMod.Client ?? pgMod.default?.Client`。
- **Retention 实际验证 PASS**：12 条规则 dry-run 全部命中且未改数据；apply 每条清理 1 条；旧普通消息删除但 proactive 旧消息保留；普通 observation 删除但 `user_managed` 保留；过期 `external_sources` 软删并清空 URL/summary/excerpt 且 `knowledge_evidence` 外键证据仍存在；归档知识物理删除；媒体行软删且实际文件已删除；pending job/pending outbox 保留；`retention_runs` 回执与 `ops.retention_run` 审计写入。`reconcileDeletionResiduals` 仍报告 `deleted_sources_still_referenced=1`、`soft_deleted_media_pending_cleanup=1`（软删设计产生的保留残留，未判定为缺陷，生产启用前需 lead 确认保留期默认值与残留口径）。
- **备份恢复真实演练 PASS**：`backup.sh` 生成 custom dump + `.sha256`、权限 600、校验和 OK；`restore.sh` 恢复到隔离库后核心表与 `schema_migrations`（28）计数一致，目标为生产名 `companion` 被拒绝、篡改 dump 校验失败；`restore-drill.sh` 已补生成 dump 校验和，重跑通过（输出 `drill.dump: OK` 且核心表计数一致）。
- **浏览器 E2E / PWA / 375px / axe PASS**：Playwright + Chromium 访问 Caddy 反代的 `apps/web/dist` + 真实 API + PG：19 个导航路由全部加载正常；真实聊天登录发送消息成功；375×812 无横向溢出且输入框在视口内；PWA manifest/service worker 就绪并控制页面，缓存仅应用壳、无 `/api/*`/`/healthz`，离线导航返回缓存应用壳；axe（WCAG 2 A/AA + 2.1 A/AA）扫描 10 个页面/视口 0 违规。期间修复 3 处 critical 可访问性问题（ `/capabilities` 操作测试 select/textarea、插件路由绑定 select 缺 accessible name）及对比度（侧栏分组/提示文字 `text-slate-400/500` 提高为 `text-slate-600`，`text-amber-600`→`text-amber-700`）。未登录时 `/auth/me` 的 401 与离线断网资源错误属预期控制台日志，无 pageerror、无 5xx。
- **Docker 构建/运行 未通过（环境阻塞）**：云主机为受限嵌套容器（`/sys/fs/cgroup` 只读、无外层 CAP_SYS_ADMIN）。rootful dockerd 可启动但 `docker run` 因 cgroup 只读失败；降级 `docker.io 20.10.12` 后 rootless dockerd 可启动、`docker info` 正常、`hello-world` 镜像可拉取，但 `docker run` 在 runc 初始化挂载 `/proc` 时返回 `operation not permitted`（`--network=none` 同样失败），`docker build` 的 RUN 步骤无法执行。Docker 构建/运行门禁保持未验证，需在具备正常 Docker 运行时的宿主机或 CI 执行；`deploy/Caddyfile` 经 `caddy validate` 通过。
- **CI 托管实跑 未验证**：未触发 GitHub Actions；上述 `verify.sh`、集成、演练为云主机直接执行等价步骤。
- **门禁结论**：真实 PG16+pgvector 迁移/升级/幂等/集成/Retention/备份恢复/浏览器 E2E/PWA/无障碍已通过；**Docker 构建运行与 CI 托管实跑仍未通过，因此当前仍不标记主干完成、不打正式标签、不批准/不执行 0028、不部署生产。**

