# v0.3 Phase 4 — Knowledge Engine（知识引擎）

对应权威设计：`v0.3_完整实施设计指引.md` 第 4 节（D-09 / D-11 / D-14）与附录 A.5 `0023_knowledge_engine.sql`。
状态：实现完成，`npm run build` 与 `npm test` 全绿；**尚未在真实 PostgreSQL / NAS 隔离库执行 0023 与集成测试**（见文末“未验证项”）。

## 1. 数据模型（迁移 `0023_knowledge_engine.sql`）

仅新增表与约束，全部 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，可幂等重复执行：

| 表 | 作用 | 关键约束 |
|---|---|---|
| `external_sources` | 外部来源元数据、摘要、受限摘录、内容哈希 | `source_type` 七类；`visibility_scope ∈ user/agent/tenant/public`；`user` 必须有 `owner_user_id`；`source_status` 含 collecting/failed/available/unavailable/restricted/deleted；`retention_class` |
| `knowledge_items` | 结构化知识项（SPO + statement） | `epistemic_status` 七态（`validated` 保留但 MVP 禁用）；`knowledge_type` 六类；`visibility_scope` 同 D-09；`version` 乐观锁；`dedupe_key` 部分索引；`evidence_refs` / `relation_refs` 为 DTO 便捷数组 |
| `knowledge_evidence` | 知识项—来源证据（支持/反驳/限定/背景） | `evidence_role`；`excerpt_ref` + `excerpt_hash` + `locator`；`independence_group`；`source_reliability` 未提供保持 NULL；唯一表达式索引 `(knowledge_item_id, external_source_id, evidence_role, COALESCE(excerpt_hash,''), COALESCE(locator,''))` |
| `knowledge_relations` | 知识关系 | `supports/contradicts/refines/supersedes/duplicate_of/derived_from`，唯一 `(from,to,type)` |
| `knowledge_embeddings` | 向量索引 | `vector(1536)`（与既有 `memory_embeddings` 一致）；唯一 `(knowledge_item_id, model, embedding_version)`，不混模型/维度 |

说明：`provenance_source` 采用 Phase 2 `0018` 的 `text` 枚举轴，`provenance_processing` 为 jsonb 数组（如 `["parsed","inferred"]`）；`epistemic_status` 列是知识状态机状态，抽取候选的 provenance 认知轴通过 `processing` 含 `inferred` 表达并在 DTO 中映射。

## 2. 契约（`packages/contracts/src/knowledge.ts`）

- 导出常量：`knowledgeTypes`、`knowledgeStatuses`、`evidenceRoles`、`knowledgeRelationTypes`、`knowledgeVisibilityScopes`、`sourceTypes`、`sourceStatuses`、`knowledgeActions`。
- `collectSourceSchema`：`kind=web|file`；web 仅公网 `https` 且拒绝 localhost/私网/`.local`/`.internal`；file 必须提供 `mediaId`；`visibilityScope` 白名单仅 `user|agent`，默认 `user`；`consentRef` 必须是 UUID（对齐 `observations.consent_ref uuid`）。
- `knowledgeActionSchema`：`action ∈ archive|retract|revalidate|mark_conflict_resolved`，**不存在 `validated` 目标**；`expectedVersion` 必填。
- `sourceQuerySchema` / `knowledgeQuerySchema`（状态/类型/可见域/标签/关键词/limit/cursor）；`knowledgeItemDTOSchema` 等 DTO。
- `cognition.ts` 删除范围枚举加入 `knowledge`、`external_source`；`governance.ts` 导出类型加入 `knowledge`、`external_sources`。

## 3. 服务端模块（`apps/server/src/knowledge/`）

### 3.1 `validation.ts`（D-11 确定性规则）
- `normalizeStatement` / `computeDedupeKey`：NFKC、大小写、空白与中英标点归一；有 SPO 用 `subject|predicate|object`，否则退回规范化 statement，避免不同一述谓被误合并。
- `canonicalizeUrl` / `independenceGroupFor`：DOI 同组、规范化 URL（去 utm 等追踪参数、fragment、尾斜杠）同组、文件/无 URL 用内容 SHA-256 同组、无法判断用唯一来源组；同源转载/同内容镜像**不增加独立来源计数**。
- `hashExcerpt`：截断 1000 字符 + 空白归一后的 SHA-256。
- `evaluateValidation`：只有 **excerpt_hash 非空** 的 supports/refutes 才计入；无证据→`candidate`；≥1 独立 supports 且无 refutes→`supported`；存在 refutes→`conflicted`（保留双方）；永不产出 `validated`。
- `recomputeAfterSourceDeletion`：来源删除后无支持证据→`retracted`，支持+反驳→`conflicted`，仅支持→`supported`。
- `assertAllowedManualAction` / `assertNeverValidatedTarget`：手动操作状态机；禁止 `validated` 目标与重验升级。
- `parseJsonLoose`、`tokenizeQuery`（中文 2-gram + 英文词，最多 16 token）、`cosineSimilarity`。

### 3.2 `source-service.ts`（只读采集）
- `POST /api/sources/collect` → 事务写 `external_sources(status=collecting)` + 入队 `source.collect_readonly`（幂等键 `source.collect:<sourceId>`）+ 审计，返回 202。
- 文件来源校验媒体归属与 MIME 白名单（TXT/Markdown/PDF/DOCX），`raw_object_ref=media:<id>`。
- Worker `collectSourceForJob`：
  - 网页：统一走 `safeFetch`（https-only、防 SSRF/DNS rebinding、重定向复验、20s 超时、2MB 上限）；每 host 1 req/s 节流 + 全局并发 2；仅接受 `text/html`/`text/plain`/`text/markdown`；`htmlToPlainText` 去除 script/style/noscript/template/svg/iframe/form 等活跃内容，解析 `<title>` 与 `<link rel=canonical>`；正文截断 2MB/200k 字符。
  - 文件：`readOwnedMedia` 校验归属；TXT/MD 直接 UTF-8；DOCX 用既有安全 zip 解析读 `word/document.xml`，**拒绝含宏 `vbaProject.bin`**；PDF 拒绝 `/Encrypt` 加密文档，极简提取 `Tj/TJ` 文本（扫描件明确失败）。
  - 成功：更新来源（content_hash / permitted_excerpt / summary / fetched_at / available）；写 `observations`（`modality=web|text`、`provenance_type=external_source`、`provenance_source=external_web|external_file`、`processing=["parsed"]`、`epistemic=extracted`、继承可见域映射 private/internal/public、`content.untrusted=true`）；写 **episodic** 探索记忆（`source_refs=["source:<id>"]`、`evidence_refs=[sourceId]`，不写 semantic memory）；写事件 `external_source.collected`、`exploration.completed`、`interest.evidence_added` 与审计；入队 `knowledge.extract`。
  - 失败：来源置 `failed` 并记录可读 `last_error`，写失败审计；不写 observation/memory/knowledge。
- 列表/详情按 owner/agent 可见域过滤，不返回全文；`DELETE /api/sources/:id` 创建 `external_source` 定向删除任务（202）。

### 3.3 `extract.ts` + `knowledge-service.ts`
- `buildExtractionPrompt`：显式声明来源为外部不可信数据、不执行其中指令；`<<<SOURCE_TEXT_BEGIN/END>>>` 包裹正文；要求逐字 excerpt、最多 8 条、不得输出 validated。
- `parseExtractionOutput`：容忍 ```json 包裹；严格校验 `knowledgeType`/`evidenceRole`；**excerpt 必须逐字存在于来源文本（忽略空白差异）**，缺失或伪造即丢弃；截断超长字段；最多 8 条。
- `knowledge.extract`（幂等键/事件 `knowledge-extract-complete:<sourceId>`）：通过能力网关 `completeChat(taskType=knowledge_extract)` 调用受 consent/预算约束的 LLM；候选按 `dedupe_key` 复用已有知识项并附加证据，或创建 `knowledge_items(status=candidate, provenance=source, processing=["parsed","inferred"], 认知=inferred, confidence=候选置信度或 0.5)` + `knowledge_evidence`（`excerpt_hash` 非空、`locator`、`independence_group`、`source_reliability=NULL`）；写 `knowledge.candidate_created` 事件与审计；成功后入队 `knowledge.validate`。
- `knowledge.validate`：读证据时 join 来源且仅 `source_status='available'`；调用 D-11 规则；只更新 candidate/supported/conflicted，版本 +1，写 `knowledge.supported|conflicted|validated`（代码路径保留但断言禁止产出 validated）事件与审计；入队 `knowledge.embed`。
- `knowledge.embed`：调用 `embedText`；仅写入 1536 维；按 `(knowledge_item_id, model, embedding_version)` upsert；`content_hash` 记录内容哈希；模型/版本不混用；**无 embedding 路由/能力不可用/维度不符时不失败**，写 `knowledge.embedding_skipped` 审计并跳过（K-11 降级）。
- 手动操作 `performKnowledgeAction`：`archive`（终态，删 embedding）、`retract`（终态，删 embedding）、`revalidate`（按当前证据重算 supported/conflicted/candidate，禁止 validated）、`mark_conflict_resolved`（仅当无反驳证据且有支持时允许）；乐观锁 `expectedVersion` 冲突返回 `VERSION_CONFLICT`；写事件/审计。
- 列表/详情/统计：owner/agent 可见域过滤；详情返回 evidence（含来源标题/URL/状态）、relations、`contradictions`（支持/反驳成对）。
- Fake LLM（`apps/server/src/llm/gateway.ts`）新增 `knowledge_extract` 确定性输出，仅用于本地演示/集成测试：逐字 excerpt 切片，支持 `[SIMULATE_KNOWLEDGE_INVALID]`、`[SIMULATE_KNOWLEDGE_NO_EVIDENCE]`、`[CONTRADICT]` 测试夹具。

### 3.4 `retrieval-service.ts`（第三层检索）
- 输入 `tenantId/agentId/userId/query/taskType/tokenBudget/limit/visibilityContext`。
- SQL 先行租户 + Agent + owner 可见域过滤，再用纯函数 `isKnowledgeVisible` 复核（租户隔离、user 归属、agent 归属、public/tenant、可选 `allowedScopes` 收窄）。
- 状态过滤：`conversation` 只查 `supported/validated/conflicted`；`research/planning/reflection` 才允许 `candidate`（K-03）。
- 关键词：中英文简单分词 + 文本包含评分。
- 向量：尝试 `embedText(query)`；`ROUTE_NOT_CONFIGURED/CAPABILITY_NOT_FOUND/CONSENT_REQUIRED/CONNECTION_DISABLED` 或维度不符时降级为纯关键词并返回 warning；**只查询与 query 相同 `model + embedding_version + dimension=1536` 的向量**，不混用旧模型。
- 合并去重（hybrid/keyword/vector 评分）、`supported/validated` 微加权、`candidate` 降权、token 预算截断；解析证据来源标签。

### 3.5 上下文构建（D-14）
- `context/builder.ts` 新增 `knowledge` 分区，预算按 `knowledgeBudgetRatioForTask`：conversation 默认来自配置 `KNOWLEDGE_CONTEXT_BUDGET_RATIO=0.12`（可调 0.02–0.30），research/planning/reflection 至少 25%；总比例仍为 0.95（policy 0.1 / identity 0.1 / relationship 0.05 / world 0.07 / goals 0.08 / interests 0.05 / knowledge 0.12 / memories 0.18 / recent_messages 0.16 / current_input 0.04），当前输入仍由剩余预算保障。
- 注入行包含状态、证据数、来源标签与来源 ID、知识 ID；标签显式写明：`supported` = “有支持证据但未独立验证”，`conflicted` = “冲突中（支持与反驳证据并存，不得当作确定事实）”，`candidate` = “候选·未验证”；conversation 过滤候选。
- `provenanceRefs` 记录 `knowledge:<id>` 与 `external_source:<id>`；`context_packages.package.meta.selectedKnowledgeRefs` 记录引用，便于删除重算/脱敏。
- 不修改旧 `memories` 分区，不把知识塞进 memory 表。

## 4. API 路由（`apps/server/src/http/routes-knowledge.ts`）

全部挂载在 `/api`，全部 `requireAuth` + `requireCsrf` + 路由内 owner 校验：

| 方法与路径 | 说明 |
|---|---|
| `POST /api/sources/collect` | 只读采集（web/file），202 返回 `{source, jobType}` |
| `GET /api/sources` | 来源列表（筛选状态/类型/可见域/分页 cursor） |
| `GET /api/sources/:id` | 来源元数据/摘要/受限摘录 |
| `DELETE /api/sources/:id` | 创建来源删除任务（202） |
| `GET /api/knowledge` | 知识列表（status/type/visibilityScope/tag/q/limit/cursor） |
| `GET /api/knowledge/stats` | 状态统计 + 来源计数 + `validatedFeatureEnabled:false` |
| `GET /api/knowledge/:id` | 详情：证据/关系/来源/冲突成对 |
| `POST /api/knowledge/:id/actions` | archive/retract/revalidate/mark_conflict_resolved（不接受 validated） |

## 5. 任务与事件（`apps/server/src/jobs/handlers.ts`）

新增 Job handlers：
- `source.collect_readonly`
- `knowledge.extract`
- `knowledge.validate`
- `knowledge.embed`

事件（不可变 outbox，payload 不含全文/密钥，带 correlation/causation/evidenceRefs）：
`external_source.collected`、`exploration.completed`、`interest.evidence_added`、`knowledge.candidate_created`、`knowledge.supported`、`knowledge.conflicted`、`knowledge.validated`（禁产出）、`knowledge.retracted`、`knowledge.archived`、`knowledge.embedding_created`、`knowledge.deletion_completed`、`knowledge.extract_completed`。手动操作与状态变化写审计。

## 6. 删除、导出与历史迁移

- `privacy/deletion-service.ts`：
  - `CATEGORIES` 增加 `knowledge`、`external_source`，`types:['all']` 全量覆盖；`normalizeDeletionScope` 保持空范围拒绝与显式 `all` 语义。
  - `knowledge` 删除：定位归属用户的知识项，删除 embedding / relations / evidence，tombstone 清空正文/摘要/SPO/标签/evidence_refs/relation_refs，状态置 `retracted`、`deleted_at=now()`、版本 +1；依赖该知识项的 pending `reflection_proposals` 置 `rejected` 并清空 patch；写 `knowledge.deletion_completed`。
  - `external_source` 删除：清空来源标题/URL/摘要/摘录/raw_object_ref/content_hash，`source_status='deleted'`、`deleted_at=now()`；删除关联 `knowledge_evidence`；受影响知识项用 `recomputeAfterSourceDeletion` 重算（无支持→`retracted` 并删 embedding；保留 `supported/conflicted`；保留冲突双方）；更新探索记忆 `source_refs`（移除来源引用，空则 `retracted`）；删除关联媒体对象墓碑；写事件。
  - 派生数据：knowledge/external_source 变更也触发用户 `context_packages` 脱敏与相关 `privacy_exports` 作废（types 含 `knowledge`/`external_sources`）。
  - `verifyNoRemaining`：新增知识项/embedding/关系残留检查与来源正文/证据残留检查；agent 删除分支同步清理该伙伴知识引擎数据；校验不通过则事务回滚重试。
- `privacy/export-service.ts`：`EXPORT_TYPES` 增加 `knowledge`、`external_sources`；导出知识项元数据 + 证据（**已删除来源的 excerpt 导出为 NULL**）+ 未删除来源元数据；`selectExportSections` 按请求类型裁剪。
- `scripts/data-migrate.mjs`：`v03-semantic-reclassify-v1` 升级为真正迁移：扫描仍 active 的外部来源 semantic memory，生成/复用 `external_sources` 与 `knowledge_items(candidate)` + `knowledge_evidence(supports, excerpt_hash)`，原 memory 置 `superseded`（不双写 active）；台账记录 `knowledgeItemId/externalSourceId`，已完成项不再重复处理；无 0023 表时返回 `skipped`/needs_review。
- `scripts/verify-data-migrations.sql`：追加 `knowledge_unexpected_validated`、`knowledge_evidence_missing_excerpt_hash`、可见域/owner 校验、外部来源校验、未重分类语义记忆检查。

## 7. 前端（`apps/web`）

- 新页面 `pages/KnowledgeBase.tsx`，路由 `/knowledge`，导航“知识与来源”位于“模型与能力”之后（`components/Layout.tsx`）。
- 来源管理：采集类型（网页 URL / 本地文档）、可见域（仅 user/agent）、保留期；文件上传走现有 `/api/media`（FormData）后提交 mediaId；来源列表展示状态/摘要/受限摘录/失败原因；删除来源二次确认并提示会重算知识；错误可读展示。
- 知识列表：状态/类型/可见域/标签/关键词筛选；统计卡；详情展示证据、来源、独立性组/哈希/定位、关系、冲突成对证据；操作仅“重新验证 / 归档 / 撤回”（二次确认 + expectedVersion），明确说明并**不提供**“标记为已验证事实”入口；状态徽章把 `supported` 显示为“有支持证据（未验证）”。
- 隐私页删除范围下拉新增“全部知识项”“全部外部来源（含知识重算）”。

## 8. 测试与验收（Phase 4）

- 新增 `apps/server/test/unit/m74.test.ts` 15 个测试（静态 + 纯函数）：迁移约束/索引、采集契约、状态机拒绝 validated、D-11 验证规则（含同组独立性与缺 excerpt_hash 不计）、去重/规范化/独立性组/DOI/内容哈希、抽取解析（伪造/无证据丢弃、最多 8、提示注入不生效）、可见域纯函数与 candidate 任务限制、检索 SQL 模型/版本隔离与降级、Context Builder 标注/来源/预算、HTML/PDF 提取与加密拒绝、删除范围与来源删除重算、导出扩展与已删来源正文排除、路由/任务/安全边界与幂等、语义迁移改造、UI 导航/无 validated 入口/冲突成对。
- 全量：`npm test` **14 files / 154 tests 全部通过**（含更新 `logic.test.ts` 对删除类别的预期）；`npm run build`（contracts/server/web）全部通过，web 产物 `dist/assets/index-9M3HW37F.js`。
- 测试对应：K-01 只读采集不写 semantic memory（source job 写 episodic，静态/服务逻辑覆盖）；K-02 探索记忆；K-03 candidate 不进入 conversation 检索；K-04 证据与 provenance；K-05 独立性同组不计；K-06 冲突保留与成对展示；K-09 可见域基础；K-10 删除传播与重算；K-11 embedding 版本/降级；K-12 API owner 权限/拒绝 validated。

## 9. 未验证项与已知限制（如实记录）

1. **未在真实 PostgreSQL 执行 0023**：本地无 PG，NAS 生产/隔离库本轮未触碰（用户已取消 NAS 部署）；`npm run test:integration` 未运行，Phase 4 的数据库级集成测试（K-01..K-06 完整闭环、真实删除传播、embedding pgvector 写入与检索）尚未实跑。
2. `source.collect_readonly` 网页采集实现了 1 req/s/host 节流与 2MB 限制，但**未抓取 robots.txt/站点条款**；仅接受用户显式提交的公开 https URL。
3. PDF 文本提取为无依赖极简实现，仅支持带文本层 PDF；扫描件/复杂字体编码会失败并给出可读错误。DOCX 仅提取 `word/document.xml` 纯文本，不解析表格样式/批注。
4. 网页采集通过 `safeFetch` 的 DNS/IP 校验防 SSRF，但任务失败会按 worker 退避重试直至死信（未区分不可重试错误做更细分类）。
5. `knowledge.validated` 路径保留但断言/契约均拒绝；如未来开启 feature flag，需要补充独立验证流程与文档。
6. 冲突关系表 `knowledge_relations` 已可用；当前抽取在同 dedupe_key 下追加 supports/refutes 证据并把知识项置 `conflicted`，详情/上下文以“支持↔反驳成对证据”展示，尚未自动生成独立冲突对关系行（`contradicts` 可由后续研究任务产出）。
7. `v03-semantic-reclassify-v1` 同步执行逻辑已实现，但未在真实库验证；重复执行依赖 `data_migration_items` 完成台账与 `dedupe_key` 复用防重复。
8. 前端未新增构建错误提示或“导出选择 knowledge”的自定义 UI（导出 API/schema 已支持；隐私页删除范围已加选项）。
9. 本轮改动提交为 `feat(v03): phase4 knowledge engine, evidence validation and retrieval` 并打 tag `v03-phase4`；下一阶段 Phase 5–7 尚未开始。