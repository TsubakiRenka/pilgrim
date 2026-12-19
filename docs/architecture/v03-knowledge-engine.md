# v0.3 Knowledge Engine 实现说明

> 对应设计：`v0.3_完整实施设计指引.md` D-07 / D-09 / D-11 / D-12 / D-13 / D-14 / D-15 与附录 A.5。
> 代码落点：`apps/server/migrations/0023_knowledge_engine.sql`、`packages/contracts/src/knowledge.ts`、`apps/server/src/knowledge/`、`apps/server/src/context/builder.ts`、`apps/server/src/http/routes-knowledge.ts`、`apps/server/src/jobs/handlers.ts`。
> 验证边界：本地 `npm run build` / `npm test` 通过（`m74.test.ts` 15 tests 覆盖核心纯函数与服务静态）；**未在真实 PostgreSQL/pgvector 执行 0023 或集成测试**。

## 1. 数据模型（0023）

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `external_sources` | 外部来源元数据、摘要、受限摘录、内容哈希 | `source_type` 七枚举；`visibility_scope ∈ user/agent/tenant/public`，`user` 必须有 `owner_user_id`；`source_status` 含 collecting/failed/available/unavailable/restricted/deleted；`retention_class` |
| `knowledge_items` | 结构化知识（SPO + statement） | `epistemic_status` 七态（validated 保留但代码禁用）；`knowledge_type` 六类；`visibility_scope`；`version` 乐观锁；`dedupe_key` 部分唯一索引 |
| `knowledge_evidence` | 知识—来源证据 | role `supports/refutes/qualifies/context`；`excerpt_hash`/`locator`/`independence_group`/`source_reliability`；唯一表达式索引 |
| `knowledge_relations` | 知识关系 | `supports/contradicts/refines/supersedes/duplicate_of/derived_from` |
| `knowledge_embeddings` | 向量索引 | `vector(1536)`；唯一 `(knowledge_item_id, model, embedding_version)` 不混模型/维度 |

旧 `provenance_type` 兼容列保留；新列 `provenance_source/provenance_processing/epistemic_status` 与旧列双写/回填（0018）。

## 2. 权限与可见域

- 所有知识/来源 API 均 `requireAuth + requireCsrf + owner` 检查；
- 可见域 `user/agent/tenant/public`：
  - `user` 必须归属 `owner_user_id` 且只能本人/授权上下文读取；
  - `agent` 仅当前 Agent 数据空间；
  - `tenant`/`public` 同租户可见；
  - 派生知识不得比来源更宽；混合来源取最严格（`lib/visibility.ts` 纯函数 + 检索 SQL 过滤双重校验）；
  - 群聊消息不自动派生知识（MVP）。
- 与旧 `privacy_scope`/consent/Policy 同时生效，冲突取更严格（D-06）。

## 3. 采集与状态机

### 3.1 只读来源采集（D-12）
- `POST /api/sources/collect` 支持 `web`（公网 https）与 `file`（上传媒体 TXT/MD/PDF/DOCX）；`xiaohongshu` 不在采集白名单。
- 网页：`safeFetch`（SSRF/DNS 绑定/重定向复验/2MB/20s）+ 每 host 1 req/s 节流 + 全局并发 2；仅接受 `text/html`/`text/plain`/`text/markdown`；HTML 清洗去除脚本/iframe/表单等活跃内容。
- 文件：校验媒体归属，DOCX 拒绝含宏 `vbaProject.bin`，PDF 拒绝加密，极简文本提取（扫描件明确失败）。
- 成功写 `external_sources` + 观察（`provenance_source=external_web|external_file`，`untrusted:true`）+ **episodic 探索记忆**（非 semantic memory）+ 事件 `external_source.collected` / `exploration.completed` / `interest.evidence_added` + 入队 `knowledge.extract`。
- 失败置 `failed` 写可读错误与审计，不写 observation/knowledge。

### 3.2 抽取（K-12 提示注入边界）
- `buildExtractionPrompt` 明确声明来源为不可信数据、不执行其中指令；正文用 `<<<SOURCE_TEXT_BEGIN/END>>>` 包裹；要求逐字摘录、最多 8 条、禁止输出 validated。
- `parseExtractionOutput` 严格校验知识类型/证据角色，**excerpt 必须逐字存在于来源文本**（忽略空白差异），伪造/缺失即丢弃，字段截断。
- `knowledge.extract` 经能力网关 `completeChat(taskType=knowledge_extract)`（受 consent/预算/路由约束）；按 `dedupe_key` 合并或新建 `candidate` + `knowledge_evidence`（`excerpt_hash` 非空、`independence_group`、可靠性未提供为 NULL）；入队 `knowledge.validate`。
- 抽取输出候选不进入已验证知识；网页提示注入不得触发工具/泄密/身份改写（无执行路径）。

### 3.3 证据验证（D-11）
- `evaluateValidation`：仅 `excerpt_hash` 非空的 supports/refutes 计入；无证据→candidate；≥1 独立 supports 且无 refutes→supported；存在 refutes→conflicted（保留双方）；永不产出 validated。
- 同源转载识别 `independenceGroupFor`：DOI 同组、规范化 URL（去追踪参数/fragment/尾斜杠）同组、文件/无 URL 用内容哈希同组；同组只计一个独立证据。
- `knowledge.validate`：只 join `source_status='available'` 的证据，更新 candidate/supported/conflicted 并 version+1，发事件/审计，入队 `knowledge.embed`。
- 手动动作：`archive`/`retract`/`revalidate`/`mark_conflict_resolved`；`assertNeverValidatedTarget` 拒绝 `validated` 目标；乐观锁冲突返回 `VERSION_CONFLICT`；删除来源后 `recomputeAfterSourceDeletion` 重算（无支持→retracted，支持+反驳→conflicted，仅支持→supported）。

### 3.4 Embedding 与检索（D-13）
- `knowledge.embed`：调用 `embedText`；仅 1536 维；按 `(knowledge_item_id, model, embedding_version)` upsert；可无路由/不可用/维度不符时不失败，仅审计跳过（降级全文检索，不阻塞 K-11）。
- 检索 `retrieval-service.ts`：
  - SQL 先按租户+Agent+可见域过滤，再纯函数复核；
  - 状态过滤：conversation 仅 supported/validated/conflicted；research/planning/reflection 才纳入 candidate；
  - 关键词中英文分词评分；向量仅匹配同一 model+embedding_version+distance；合并去重 + supported/validated 微加权 + candidate 降权 + token 预算截断；
  - 无 embedding 降级关键词并返回 warning；不混用旧模型向量。

### 3.5 上下文注入（D-14）
- `context/builder.ts` knowledge 分区：conversation 默认预算比例 12%（配置 `KNOWLEDGE_CONTEXT_BUDGET_RATIO`），research/planning/reflection 至少 25%；总预算 0.95 保留当前输入与安全/身份优先级。
- 注入标注：supported=“有支持证据但未独立验证”，conflicted=“冲突中（双方证据，不得当确定事实）”，candidate=“候选·未验证”（仅研究类任务）；
- `context_packages.package.meta.selectedKnowledgeRefs` 记录引用，供删除重算/脱敏；`provenanceRefs` 记录 `knowledge:<id>`/`external_source:<id>`。

## 4. 删除与导出（D-15）

- 删除来源：tombstone 先撤检索；清理来源正文/派生 evidence/Embedding/关系/缓存/context_packages/导出对象；重算受影响知识状态；待审批提案重验；审计仅最小元数据；备份窗口在回执说明。
- 导出扩展 `knowledge`、`external_sources` 类型；删除范围枚举 `knowledge`、`external_source`。
- Phase 6 新增 `GET /api/ops/deletion-reconcile` 只读对账（统计残留，不修改）；Retention Worker 另有到期清理规则（见 P6-vision.md）。
- 未验证：真实 PostgreSQL 删除传播/导出文件清理/对账计数未执行。

## 5. API 与任务

| API | 说明 |
| --- | --- |
| `POST /api/sources/collect` | 只读采集（web/file），202 入队 |
| `GET /api/sources` / `GET /api/sources/:id` | 来源列表/详情（可见域过滤，不返回全文） |
| `DELETE /api/sources/:id` | 创建来源定向删除任务 |
| `GET /api/knowledge` / `GET /api/knowledge/stats` / `GET /api/knowledge/:id` | 知识列表/统计/详情（证据、关系、来源、冲突成对） |
| `POST /api/knowledge/:id/actions` | archive/retract/revalidate/mark_conflict_resolved |

任务：`source.collect_readonly`、`knowledge.extract`、`knowledge.validate`、`knowledge.embed`、`knowledge.delete_cascade`（删除触发）、`knowledge.reindex`（重建工具/脚本）；全部走 jobs 幂等键/租约/退避/死信。

## 6. 测试覆盖（已验证）与未验证

- 已验证（本地）：`m74.test.ts` 15 tests 覆盖 provenance/visible 映射、状态机/验证规则/独立性/冲突、检索权限/混合排序/预算过滤、删除重算、导出 schema、抽取提示与解析、来源清洗/解析、路由与 UI 静态断言；`npm run build && npm test` 通过。
- 未验证：0023 在真实 PostgreSQL/pgvector 执行；Fake Provider 集成（K-01~K-06、K-10、K-11 部分流程）；真实网页抓取节流/robots；PDF/DOCX 真实样本解析；删除传播全链路与导出文件清理；Embedding 模型切换重建脚本实跑；30 天长周期知识积累回放（仅 Phase6 `npm run replay` 逻辑层子集）。