# 陪伴型 AI 系统（companion-ai）

可私有化部署的陪伴型 AI 后端 + 中文管理界面。所有业务数据保存在你自己的 PostgreSQL 中，模型调用、联网抓取、记忆加工与数据导出均需明确授权；模型产生的记忆/身份变更只能以「提案」形式存在，经你批准后才会写入。

本仓库当前实现到开发文档定义的 **M0–M6**：

- **M0** 可部署骨架、所有者初始化/登录、会话与 CSRF、首个中文 UI。
- **M1** 事件与 Outbox、幂等 Job 队列、Worker、租约/退避/死信、调度锁。
- **M2** 对话切片、上下文构建、SSE 流式回复、用量记录、记忆抽取入队。
- **M3** 身份/记忆/目标/兴趣/关系的状态机与版本乐观锁、反思提案审批。
- **M4** 策略引擎、行动网关（提案→确认→执行→审计）、SSRF 防护的只读网页工具。
- **M5** 同意管理、数据导出、删除传播、运维看板、任务/死信/审计/用量查询、完整管理 UI。
- **M5.6** 动作结果反馈记忆与反思提案闭环。
- **M6** 受控自主性：可注入时钟与租户调度扫描（`GET /api/ops/scheduler`）、主动行为/默认预算设置、Goal 资源预算与超限阻断、到期兴趣复审（生成 `proposed` 目标提案）、目标规划（生成 Action 提案，不自动确认/执行）、主动消息（门控/幂等/审计事件/前端红点与「主动关心」徽标）。

> 未包含 M7–M8（备份恢复演练、RLS/加固等），也未包含可选的 M7 多端能力。

---

## 一、在 NAS / Linux 上用 Docker 部署（推荐）

目标架构 `linux/amd64`，依赖 Docker Engine + Compose v2。镜像在目标机构建，**不需要**在本机预装 Node 或 PostgreSQL。

```bash
# 1) 把整个项目目录放到 NAS，进入仓库根目录（能看到 deploy/ 和 scripts/）
cd /path/to/框架开发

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

启动后浏览器打开：

```
http://<NAS 的局域网 IP>:8080
```

首次访问会跳转到 `/setup`，填写所有者用户名、伙伴名称与密码（至少 10 位）即可进入。

> 2026-12-19 已按 `修复清单.md` 完成 FIX-01～FIX-33 代码修复，逐项状态与验证边界见 `docs/progress/FIX-2026-12-19.md`。

### 数据与端口

- PostgreSQL 数据：`deploy/data/pg`
- 导出文件等应用数据：`deploy/data/app`（容器内 `/data`）
- 备份目录：`deploy/data/backups`
- 仅暴露 Caddy 的 `8080` 端口；数据库与 API 不对外发布。
- 如端口冲突，修改 `deploy/.env` 的 `HTTP_PORT` 后重新 `up -d`。

### 升级

```bash
# 升级前建议先备份 deploy/data/pg（M8 会提供自动备份脚本）
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build
```

API 启动时会用 `pg_advisory_lock` 串行执行 `apps/server/migrations/` 下的迁移。

### HTTPS

默认以 HTTP + `COOKIE_SECURE=false` 运行在局域网。若在前面加了 HTTPS 反代或启用 TLS，请把 `deploy/.env` 的 `COOKIE_SECURE` 改为 `true`，并使用 TLS 版 Caddyfile。

### 离线镜像（如需 docker save）

本仓库未附带预构建镜像 tar（构建需要 Linux + Docker 环境）。在一台同架构（x86_64）且能联网构建的机器上：

```bash
docker build -f deploy/Dockerfile -t companion-api:latest .
docker build -f deploy/Dockerfile.caddy -t companion-caddy:latest .
docker save companion-api:latest companion-caddy:latest | gzip > companion-images.tar.gz
# 拷到 NAS 后：docker load -i companion-images.tar.gz
```

---

## 二、本地开发

要求 Node.js 22+、npm 10+，以及一个带 **pgvector** 扩展的 PostgreSQL 16。

```bash
npm install

# 配置环境变量（PowerShell 用 $env:，bash 用 export）
export DATABASE_URL="postgres://user:pass@localhost:5432/companion"
export APP_MASTER_KEY="$(openssl rand -base64 32)"   # 必须为 32 字节随机数的 base64（生产启动强校验）

# 迁移（也会在 API 启动时自动执行）
npm run db:migrate

# 构建 contracts / server / web
npm run build

# 启动 API（自动迁移）
node apps/server/dist/main.js
# 另开终端启动 Worker
node apps/server/dist/worker.js
# 前端开发服务器（/api 代理到 http://localhost:3000）
npm run dev -w @companion/web
```

### 测试

```bash
npm test                 # 单元测试（8 个文件 87 个用例：SSRF/契约/状态机/去重/导出删除范围/密钥/限流/A4·A5·A6/M5.6 反馈与反思/M6 时钟·调度·预算·规划·主动消息）
npm run test:integration # 需提供 DATABASE_URL；会自动先执行 npm run build；设置 DATABASE_URL 后任何失败均以非 0 退出
# 一键验证（scripts/verify.sh）：build + test，有 DATABASE_URL 时再跑集成测试
```

---

## 三、目录结构

```
apps/
  server/           Fastify + pg 后端
    migrations/     0001–0012 SQL 迁移（0001–0006 未改；0007/0008 为修复清单与真机验证增补；0009 聊天回复关联；0010 用户隔离与唯一索引；0011 M5.6 action_requests.goal_id；0012 M6 goal_usage/scheduler_state/goals.next_plan_at）
    src/
      auth/         scrypt 密码、会话、CSRF、登录限流
      jobs/         Outbox 分发、Job Worker、调度锁、任务处理器
      llm/          Fake / OpenAI 兼容 Provider、SSE 流式解析
      context/      对话上下文与预算裁剪
      domain/       对话、身份、记忆、目标/兴趣/关系、提案、反馈（feedback-service）、反思（reflection-service）、调度（scheduler-service）、预算（budget-service）、规划（planning-service）、主动消息（proactive-service）
      settings/     模型 Provider 与 M6 主动行为/默认预算设置（proactive-service）
      policy/       SSRF 防护、R0–R4 策略引擎
      actions/      行动网关（确认/幂等/未知外部结果）
      privacy/      同意、删除传播、数据导出
      ops/          统计、任务、死信、审计、用量
      http/         路由与应用装配
  web/              React 18 + Vite + Tailwind 中文管理 UI
packages/contracts/ 共享 zod schema 与类型
deploy/             Dockerfile、Caddyfile、compose.yaml、.env.example
scripts/            密钥生成、预检、集成测试
docs/progress/      M0–M5、M5.6、M6 里程碑报告与 BACKLOG（遗留清单）
```

---

## 四、安全与数据说明

- 密码使用 Node 内置 `scrypt` 哈希（长度 10–128）；会话 token 仅以 SHA-256 形式入库，Cookie 为 HttpOnly + SameSite=Lax；写请求需 `X-CSRF-Token`；登录/setup 可配置限流。
- Provider API Key 使用 `APP_MASTER_KEY` 经 AES-256-GCM 加密存储，AAD 绑定租户/Provider/BaseURL；接口与列表只返回掩码/hint。改 BaseURL 必须重填 Key。**主密钥丢失或被更换会导致已保存的 Key 无法解密。**
- 所有业务表带 `tenant_id`，查询手动隔离并按 `user_id` 归属过滤；SQL 全部参数化。
- 网页抓取工具拒绝环回/私网/链路本地/云元数据及 IPv6 映射/NAT64/6to4/Teredo 等全部保留段，全部 A/AAAA 校验、重定向逐跳校验并绑定 IP，拒绝点写审计。
- 行动网关：`deny` 决策直接进入 `denied` 终态；确认绑定参数哈希/版本/有效期；执行支持 `Idempotency-Key` 回放与 `executing` 超时对账。
- 删除采用「立即墓碑/软删 + 异步传播」，按范围清理记忆/向量/会话消息/观察/上下文包/相关导出，残留校验为 0 才完成。
- 响应安全头：CSP、X-Frame-Options、Referrer-Policy、Permissions-Policy，HTTPS 下附加 HSTS；Caddy 与 API/Worker 容器均非 root，compose 使用只读根、能力裁剪与健康检查。

## 五、当前验证边界（如实说明）

- 已在 Windows + Node 22 环境通过：`npm install`、`npm run build`（contracts/server/web，Web 含 `tsc --noEmit`）、`npm test`（8 个文件 87 个用例）、`node --check scripts/run-integration.mjs`；M6 里程碑提交/tag 见 `docs/progress/M6.md`。
- **NAS 真机已验证（2026-12-19，Synology DS918+ / DSM 7 / Docker 24.0.2 / Compose v2.20.1）**：部署于 `/volume1/docker/companion-ai`，访问 `http://192.168.51.189:8080`；四容器运行正常（api/db/caddy healthy、worker 运行），迁移 `0001–0012` 全部应用；`/healthz`、`/api/auth/status`、`/login`、`/settings` 与安全响应头经 curl 实测正确；隔离测试库 `companion_test` 上 `scripts/run-integration.mjs`（API + Worker + PG16/pgvector）全部通过（M0–M5.6 原有断言 + M6：主动/预算设置、调度状态、主动消息门控与幂等、goal.plan 提案与预算阻断、interest.review 提案与非法输出审计）。当前线上 JS 资源 `index-CMAbpFgz.js` 包含「主动行为设置」「目标默认预算」「主动关心」。M6 部署前备份 `deploy/data/backups/pre-0012-20261219-035057.sql`；真机部署中 `docker compose build` 挂起问题沿用经典 builder `DOCKER_BUILDKIT=0 docker build -t companion-ai-worker:latest -t companion-ai-api:latest -f deploy/Dockerfile .` 与 `-f deploy/Dockerfile.caddy` 解决，详见 `docs/progress/M6.md`。
- **仍未验证**：真实浏览器点击级 UI 全流程、真实 OpenAI 兼容 Provider 调用、实际网页抓取与重定向、多用户隔离（GS-015）/并发 execute/Worker kill 恢复/提示注入端到端/Golden Scenarios 自动化、`docker save` 离线镜像与备份恢复。逐项状态见 `docs/progress/FIX-2026-12-19.md` 与 `docs/progress/M6.md`。
- 默认内置 `fake` 模型 Provider，可在无外部密钥时走通对话与记忆抽取链路；生产请在「模型设置」中配置 OpenAI 兼容服务并在「授权同意」中授予 `cloud.llm`。
