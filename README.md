# pilgrim

**本分支已完成项目更名、A1–A7 主干修复，并按 M8.2 任务单实现统一认知上下文（CognitiveContextService）和 `CONTEXT_ENGINE` 回退开关；尚未开始 M9/M10、尚未标记主干完成或打正式标签。** 项目和软件名称统一为小写 `pilgrim`。伙伴名称、历史状态和协议标识不会跟随产品更名。A1–A7 记录见 [PILGRIM-REPAIR.md](PILGRIM-REPAIR.md)，M8.2 交付说明与验证结果见 [docs/progress/M8.2.md](docs/progress/M8.2.md)。

**旧实例升级提示**　以下快速部署步骤只适用于隔离的新实例。已有 NAS 应在原部署目录保留 `deploy/.env`、数据库、主密钥和数据目录。新安装的 Compose 默认项目名已改为 `pilgrim`。升级时用 `-p` 指定原实例的真实项目名，或在部署配置中固定原项目名。不可让两个数据库进程挂载同一个数据目录。不要在已有实例重跑初始化脚本。

本次交付以指引中的验证记录为准。下方为改名前仓库中的阶段记录。

可私有化部署的陪伴型 AI 后端 + 中文管理界面。所有业务数据保存在自己的 PostgreSQL（pgvector）中，模型调用、联网抓取、记忆加工与数据导出均需明确授权；模型产生的记忆/身份/世界状态变更只能以「提案/候选」形式存在，经批准后才会写入。

> **当前交付状态（2026-12-20）**：M0–M8 基线、v0.3 Phase 1–6 已完成；A1–A7 主干修复已通过 CI 与 NAS staging 门禁；**M8.2 统一认知上下文**已实现（`conversation / proactive / planning / interest_review / reflection` 共用只读、带版本、带触发来源、带预算裁剪与 `context_packages` 审计的装配路径，私聊/群聊/internal 可见域隔离，`CONTEXT_ENGINE=unified` 默认、`legacy` 可回退）。M9/M10 尚未开始，`0028_contract_draft.sql` 仍为绝不执行的草稿，本分支不代表全系统完成/发布门通过。M8.2 验证记录见 `docs/progress/M8.2.md`。

## M8.2 统一认知上下文（行为变化摘要）

- 五类任务统一经 `apps/server/src/context/cognitive-context.ts` 构建上下文并写入 `context_packages`（仅 task_type、受众、触发引用、身份/关系版本、选中 ID、来源、token 与裁剪原因等审计元数据，不保存消息/记忆/知识正文）。
- 主动消息 `proactive` 必须有有效触发（`observation / event / goal / interest`，或运行时确定性选择 active goal/非 dormant、archived 兴趣）；无有效触发返回 `skipped` 并写 `proactive.message.skipped` 审计，**不调用模型**，不再无条件 check-in。
- 群聊对话使用群可见域读记忆与消息，知识 `allowedScopes` 收窄为 `agent | tenant | public`（排除 `user` 私有知识），查不到群记忆时绝不回退私聊记忆。
- `planning / interest_review / reflection` 为 `internal` 受众，只读本人 private 消息/记忆并排除 `clarity = 'forgotten'`；证据白名单只由本次 snapshot 实际选中的记录 ID 推导。
- 回退：设置 `CONTEXT_ENGINE=legacy` 回到 M8.2 之前的查询与 prompt 结构；默认 `CONTEXT_ENGINE=unified`。

## 当前功能覆盖

- **M0–M8 基线**：可部署骨架、认证/会话/CSRF、事件/Outbox/Jobs/Worker、单伙伴单对话与 SSE、身份/记忆/目标/兴趣/关系状态机与提案审批、Policy Engine + Action Gateway、同意/导出/删除传播、受控自主性（M6）、连接中心/能力路由、M7.1 规则修订、插件宿主/媒体/第一方多模态、M8 伙伴系统与人格卡/记忆卡版本。
- **v0.3 Phase 1**：能力矩阵单一来源、`policy/safe-http`（SSRF/DNS/重定向/大小/超时）、`0016_usage_cost` 成本与预算 fail-closed、插件 manifest v0 严格化。
- **v0.3 Phase 2**：`0017`–`0020` 兼容迁移与触发器双写（两轴 provenance、消息/观察/记忆可见域、goal 扩展 `ended_by_system`）、`scripts/data-migrate.mjs` 台账工具与 `scripts/verify-data-migrations.sql`。
- **v0.3 Phase 3**：`0021` 媒体对象库、`0022` 插件安装/实例/绑定与宿主沙箱/zip 安全解析、vision/ASR/TTS/语音输出第一方插件与插件管理页。
- **v0.3 Phase 4（Knowledge Engine）**：`0023` 知识引擎五表、网页只读/文件采集（TXT/MD/PDF/DOCX）、证据验证/独立性/冲突规则（`validated` 保留但 MVP 禁用）、混合检索与降级、Context Builder 知识区预算与标注、删除/导出扩展、知识页面。见 `docs/architecture/v03-knowledge-engine.md`。
- **v0.3 Phase 5**：`0024` 动态操作能力 `op.*` + `http_operation` + `platform_credential`（R0/R1 可经网关直调，R2+ 默认策略拒绝，尚未接动态 ActionGateway 确认执行）；`0025` 渠道与 QQ OneBot v11 第一方插件（反向 WS、canonical 单对话、可见域隔离、幂等投递回执、unknown 不盲重试）；`0026` 事件驱动注意力（event_depth≤4/冷却/小时上限/预算/关系门禁，仅生成待审批提案）、世界模型候选、消息级反馈（confidence 0.35、脱敏、不写知识）、关系不变量、`web.fetch_readonly` 只读来源闭环；运营能力/渠道/反馈 UI。见 `docs/progress/V03_AUTONOMY.md`。
- **v0.3 Phase 6**：`0027_ops_vision.sql`（观察注意力字段/运维索引/`retention_runs` 回执/导出过期列）；Retention Worker 12 类规则（dry-run/apply/回执/审计）与删除对账只读接口；备份/恢复/恢复演练脚本（`scripts/backup.sh`、`restore.sh`、`restore-drill.sh`）；结构化日志脱敏；健康面板与保留期面板；`.github/workflows/ci.yml` + `scripts/verify.sh`；D-19 导航与 `/growth`、`/system`、`/capabilities` 页面；PWA manifest + shell-only service worker；感知注意力规则评估、`world_state` 提案、自主只读探索（目标 URL → 经 ActionGateway 的 R0 `web.fetch_readonly`，受开关/关系/consent/每日预算门禁）、`expression.play` 与 `device.control` 默认拒绝及参考插件 `web-expression`/`fake-device`（见 `docs/plugins/expression-device.md`）；`scripts/replay.mjs` 评估回放（FakeClock）。见 `docs/progress/P6-vision.md`。
- **v0.3 Phase 7（仅交接草稿）**：`apps/server/migrations/0028_contract_draft.sql` 为**全注释草稿、不加入自动迁移、绝不执行**；`docs/architecture/V03_DECISIONS.md`（D-01~D-20）、`docs/architecture/v03-knowledge-engine.md`、`docs/progress/V03_MIGRATIONS.md`、`docs/progress/V03_FINAL_REPORT.md`（含 K-01~K-12 验收矩阵与需 lead 决策项）。

## 验证命令与当前结果

```bash
npm run build       # contracts → server → web；通过
npm test            # vitest run；22 test files / 246 tests 通过（含 m82.test.ts 20 条）
npm run replay      # FakeClock 评估回放（无 DB/外网）；5/5 场景通过
bash scripts/verify.sh   # build+test+replay+插件语法；设置 DATABASE_URL 时追加隔离集成/恢复演练
```

**M8.2 验证说明**：真实 PostgreSQL 证据见 `docs/progress/M8.2.md`（隔离库含 0001→0029 迁移、5.12 M8.2 集成断言与 `scripts/pilgrim-regression.mjs`）。本轮尚未推送远端触发新的 GitHub Actions，也未开始 M9/M10 或正式标签；浏览器/CI 仍以隔离环境门禁结果为准。

## 一、在 NAS / Linux 上用 Docker 部署（推荐）

目标架构 `linux/amd64`，依赖 Docker Engine + Compose v2。镜像在目标机构建，**不需要**在本机预装 Node 或 PostgreSQL。

```bash
# 1) 把整个项目目录放到 NAS，进入仓库根目录（能看到 deploy/ 和 scripts/）
cd /path/to/pilgrim

# 2) 生成数据库密码与 APP_MASTER_KEY（写入 deploy/.env，权限 600）
bash scripts/gen-secrets.sh

# 3) 部署前检查：架构、docker compose、端口、数据目录
bash scripts/preflight.sh

# 4) 构建并后台启动（首次需要数分钟）
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build

# 5) 查看状态与日志
docker compose -f deploy/compose.yaml ps
docker compose -f deploy/compose.yaml logs -f api
```

启动后浏览器打开 `http://<NAS 的局域网 IP>:8080`（HTTPS/PWA 见下文）。首次访问跳转 `/setup`，创建所有者后进入伙伴空态引导创建第一位伙伴（不强制预建伙伴名）。

### 数据与端口

- PostgreSQL 数据：`deploy/data/pg`
- 应用数据/导出：`deploy/data/app`（容器内 `/data`）
- 备份目录：`deploy/data/backups`（建议）
- 仅暴露 Caddy 的 `8080` 端口；数据库与 API 不对外发布。
- 如端口冲突，修改 `deploy/.env` 的 `HTTP_PORT` 后重新 `up -d`。
- API 启动时用 `pg_advisory_lock` 串行执行 `apps/server/migrations/` 迁移；迁移器已显式排除 `*_draft.sql`/`*.draft.sql`，`0028_contract_draft.sql` 不会进入自动迁移或 `schema_migrations` 台账（文件本身全为注释，绝不执行）。

### 升级与回滚

```bash
# 升级前必须备份：
DATABASE_URL="postgresql://..." BACKUP_DIR=deploy/data/backups bash scripts/backup.sh
# 重新构建启动：
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
```

- 升级/回滚详见 `docs/progress/V03_FINAL_REPORT.md` 第 7 节；本轮 0016–0027 均为 Expand（只加列/表/索引/兼容触发器），0028 未执行；回滚建议镜像 tag 回退 + 备份恢复（迁移前备份并在隔离库演练）。

### 备份 / 恢复 / 保留期

```bash
# 备份（可设置 BACKUP_ENCRYPTION_KEY 使用 openssl aes-256-cbc 加密）
DATABASE_URL="$DATABASE_URL" BACKUP_DIR=/data/backups bash scripts/backup.sh
# 恢复只允许隔离库名（含 test/restore/drill）或显式 RESTORE_ALLOW_NON_TEST=1
TARGET_DATABASE_URL="postgresql://.../companion_test" RESTORE_CONFIRM=companion_test bash scripts/restore.sh /data/backups/xxx.dump
# 隔离库恢复演练（需 pg_dump/pg_restore/psql；未在本地执行）
SOURCE_DATABASE_URL="$TEST_DB_URL" ADMIN_DATABASE_URL="$ADMIN_URL" bash scripts/restore-drill.sh
```

- 保留期 API（owner+CSRF）：`GET /api/ops/retention`（规则/回执）、`POST /api/ops/retention/run`（默认 `dryRun=true`，显式 `dryRun:false` 才删除）、`GET /api/ops/deletion-reconcile`（只读残留对账）、`GET /api/ops/health`（健康摘要）；运维页提供 dry-run/执行按钮（执行前 confirm）。
- 保留天数可用环境变量 `RETENTION_DAYS_<RULE_ID>` 覆盖（默认见 `P6-vision.md`）；生产执行前务必隔离库演练。

### HTTPS / PWA

- PWA Service Worker、麦克风录音要求 HTTPS 或 localhost；`apps/web/public/sw.js` 仅缓存应用壳与静态资源，明确不缓存 `/api/*`、`/healthz` 和任何对话/媒体/用户数据。
- 参考 `deploy/Caddyfile.https.example`（真实证书域名或 `tls internal` 测试；屏蔽 `/internal/*`；HSTS 等安全头）。使用 HTTPS 时请把 `deploy/.env` 的 `COOKIE_SECURE=true`。
- 默认 `deploy/Caddyfile` 仍为局域网 HTTP 8080（CSP 已含 `worker-src`/`manifest-src`）。

### 安全与运维注意

- 非 owner 前端隐藏管理写入口，后端仍强制 owner 校验 + CSRF + 会话；所有新 API 走统一错误体。
- 日志脱敏：`apps/server/src/lib/log-redaction.ts` 提供键/字符串/错误摘要脱敏；`lib/logger.ts` 的 emit 输出前统一调用 `redactForLog`/`redactLogString`（Authorization/Cookie/密码/令牌/反馈原文等不落日志，单测覆盖）；仍应避免主动记录正文/密钥。
- 插件：仅第一方/Core 插件可被宿主信任；第三方插件 manifest v0 仅能力权限、无网络权限；详细接口见 `docs/plugins/expression-device.md`、`docs/architecture/V03_DECISIONS.md`（D-18）。
- 当前环境未执行依赖/镜像漏洞扫描（人工/CI 待补）；未接入真实高风险设备控制（`device.control` 始终 R4 拒绝，仅 fake-device 模拟器契约）。

### 离线镜像（如需 docker save）

本仓库未附带预构建镜像 tar（构建需要 Linux + Docker 环境）。在一台同架构（x86_64）且能联网构建的机器上：

```bash
docker build -f deploy/Dockerfile -t pilgrim-api:latest .
docker build -f deploy/Dockerfile.caddy -t pilgrim-caddy:latest .
docker save pilgrim-api:latest pilgrim-caddy:latest | gzip > pilgrim-images.tar.gz
```

## 文档索引

- `docs/progress/V03_FINAL_REPORT.md` — 最终交付报告（命令/结果/Phase 验收/K-01~K-12/未验证/需 lead 决策）
- `docs/progress/V03_MIGRATIONS.md` — 迁移台账（0016–0028 状态/执行建议）
- `docs/architecture/V03_DECISIONS.md` — D-01~D-20 决策落点与偏差
- `docs/architecture/v03-knowledge-engine.md` — 知识引擎实现说明/权限/检索/删除
- `docs/progress/V03_KNOWLEDGE.md` / `V03_COMPAT.md` / `V03_AUTONOMY.md` / `P6-vision.md` — 各阶段细节
- `docs/plugins/expression-device.md` — expression/设备插件接口与安全边界
- `docs/progress/BACKLOG.md` — 遗留清单（含本轮未验证/后续项）
- `docs/progress/FIX-2026-12-19.md`、`M0.md`–`M8.md` — 历史阶段记录/修复清单

---

> 历史说明：早期 README 标注“实现到 M0–M6”已过时；本仓库实际已含 M0–M8 与 v0.3 Phase 1–6 代码及 Phase 7 交接草稿，但未验证项以上文与最终报告为准。

## 主干收尾范围（2026-12-19）

- 当前验收范围为主干能力；**QQ OneBot v11 与 IM 渠道适配为实验性后续内容**，插件位于 `plugins/experimental/qq-onebot/`，不再自动 seed，导航不显示 `/channels`（仅兼容直达并标注未启用）。
- R2+ 操作能力仍默认拒绝，动态 ActionGateway 执行本轮未实现；第三方插件默认关闭，沙箱 token 为延后项。
- 来源采集在抓取前检查 robots.txt（401/403 全禁、404/410 无规则），保留 host 限速。
- 主干真实 PostgreSQL/Docker/浏览器 E2E 证据仍需在隔离环境执行（见 `docs/progress/V03_FINAL_REPORT.md` 第 12 节）；不宣称全系统完成。
