# Pilgrim 插件宿主与新版界面

独立的单笔支出直记已可选接入，请参阅 [连接账本](QUICK-EXPENSE.md)。下文说明模拟插件与表单。

本分支从 M15.5.3-R1 的 `71466b7` 开始，保留原有 SDK、安装审批、权限策略、插件进程和四区导航。Q 和 W 来自独立交付包。没有可合并的 W 或 Q Git 分支历史。Q 运行源码随仓库交付，W 按仓库约定独立打包。两者都用于合成数据验证。

## 本地试用

从干净目录检出 H 分支。使用隔离测试环境，按主仓说明配置 Node、独立 PostgreSQL 16 + pgvector、独立 DATA_DIR 及随机 APP_MASTER_KEY。先备份数据库、配置、密钥和实例数据。已有生产环境不要改指测试库，也不要将本包直接覆盖到工作树。

```shell
npm ci
npm run build
npm run db:migrate
npm test -- --maxWorkers=3 --minWorkers=1
npm run replay
```

新增迁移 `0063_private_plugin_operations.sql`，旧迁移没有修改。首次启动服务器也会应用迁移。插件容器需由有权限的隔离测试机运行，单个 Pilgrim 应用容器不会自动提供 Docker。下列命令在仓库根目录执行。

```shell
docker build -f plugins/optional/Dockerfile -t companion-plugin-sandbox:latest .
docker image inspect companion-plugin-sandbox:latest
```

也可使用 Podman 并保持同名本地镜像。设置服务进程环境变量 `PLUGIN_SANDBOX=container` 和 `PLUGIN_CONTAINER_RUNTIME=docker` 或 `podman`，确保运行账户可以执行该程序。宿主与运行时必须能用相同的绝对路径访问安装目录和数据目录。运行时应在本地可用，不把高权限 Docker socket 挂进主容器。程序会在启用预检和启动时检查镜像。未配置时只能审阅安装包。若提示不可用，检查运行时服务、执行权限、本地镜像和挂载路径，不能通过改成第一方绕过隔离。

启动参数保留 `--network none`、只读根、去除系统能力、进程和资源限制，固定工作目录 `/plugin`，代码目录只读，实例数据目录 `/data` 可写。宿主密钥不进入插件。不要给插件填写 Cookie、服务地址或账号令牌。

1. 在「设置 → 插件中心 → 导入本地 ZIP」分别选择交付目录 plugins 中的两个安装包，校验名称、版本和 SHA-256。不要上传外层交付包或源码包。
2. 审阅并批准安装，进入常规与连接，配置实例。每个插件先只启用一个实例。同名动作出现多个提供者时全部隐藏。
3. QQ 空间在「权限与隐私」开启模拟桥接。逐项调整策略，查询选「仅模拟」或「逐次确认」，写入选「逐次确认」。默认拒绝。确认保存后再回到聊天。若默认操作入口受阻，请检查连接、启用状态、沙箱预检和具体授权。
4. 打开「陪伴 → ＋ → 私聊工具」，选择工具并填写内容。写入在铃铛的「待确认中心」里核对、批准或取消。Q 图片使用本次附件。删除图片或更换授权后，旧申请无法再写入。账单金额为整数最小货币单位，人民币 2850 分即 28.50 元。

### 可复制的模拟样例

以下命令仅用于主人 Web 私聊，分别发送。不要使用真实的个人内容。

```text
/tool workspace.bills.create {"amountMinor":2850,"direction":"expense","date":"2026-12-27","category":"午餐","currency":"CNY"}
/tool workspace.bills.list {"startDate":"2026-12-01","endDate":"2026-12-31"}
/tool workspace.calendar.create {"title":"整理照片","start":"2026-12-27T23:30:00+08:00","end":"2026-12-28T00:30:00+08:00","timezone":"Asia/Shanghai"}
/tool qzone.feed.list {"limit":5}
/tool qzone.post.create {"text":"合成测试","audience":"private"}
```

模拟 Q 查询默认返回空列表。模拟写入返回合成回执，不会更新好友动态。W 使用实例本地 JSON，重启须保留数据目录。同一实例的数据是共享的，不能用一个实例承载不同伙伴的独立账本。只有主人能访问这些工具。测试数据与真实数据分开。

## 调用和审批

| 入口 | 宿主处理 |
|---|---|
| GET /api/subject-tools?channel=web&visibilityScope=private | 只向主人返回可见工具。保留原内置工具。模型只能建议主人使用私聊工具。 |
| POST /api/subject-tools/invoke | 主人、当前伙伴、CSRF、稳定的 Idempotency-Key，正文含 toolName 和 args。聊天命令使用 clientMessageId。 |
| GET /api/subject-tools/pending | 读取当前主人和伙伴未过期的申请，返回完整业务参数、实例、摘要及期限。 |
| POST /api/subject-tools/operations/:id/decision | 主人提交 digest 与布尔值 approve。事务锁定申请，只有一次领取，取消不调用插件。 |
| GET /api/subject-tools/operations/:id | 查询本地状态及回执。结果不确定时不能再次发起写入，需另行核对上游。 |

审批有效期 10 分钟。宿主绑定租户、用户、伙伴、安装版本、实例、授权配置、动作以及完整参数摘要，申请和回执使用 APP_MASTER_KEY 加密。请求重用时拒绝参数冲突。进入实际进程发送队列后再次检查授权和有效期。调用进程直接返回异常时按不确定结果处理，崩溃遗留的运行中记录超过一分钟后查询显示结果不确定，宿主不重新领取。聊天工具命令与结果不写入会话正文，不进入记忆、日记或下一轮模型上下文。审批账本仍保留加密回执与幂等记录，审计记录保留动作及摘要。服务端不提供自动远程对账。

### 运行包与接口

| 插件 | 工具及路由 | 本版范围 |
|---|---|---|
| pilgrim-qzone 0.1.3 | qzone.feed.list、qzone.comments.list、qzone.post.like、qzone.comment.create、qzone.post.create 经 capabilities.call 调用 op.qzone.bridge | 从 0.1.2 的草稿版单独升级为受控模拟版，标为 partial / verified_controlled。每次写都需要批准。 |
| pilgrim-workspace 1.0.0 | workspace.bills.list、workspace.bills.create、workspace.calendar.list、workspace.calendar.create、workspace.calendar.update 走 execute 的 actionKind 及 payload.args | 保持原 ZIP 与本地适配器。没有开放通用 HTTP、直连数据库或真实工作台写入。 |

Q 的 host_call_id 必须命中进行中的私聊请求。操作编号来自宿主，confirm 仅是插件流程开关。发布先核对可见范围，点赞先查状态，桥接写入再做一次数据库原子领取。默认使用宿主内置模拟器。无需设置 PILGRIM_Q_SIMULATORS。可选的隔离 HTTPS 测试适配器仅接受管理员配置的数组，每项限 tenantId、installationId、instanceId、action、url 和 tokenEnv。url 限固定私网 IPv4 的 HTTPS 路径，禁止跳转、查询串及用户信息，tokenEnv 引用 PILGRIM_Q_TEST_TOKEN_ 前缀的宿主变量。POST 请求携带 simulationOnly，响应上限 256 KiB 且须显式声明 simulated。不要配置真实服务。该网络模式未实测。旧接口材料见同目录 h-bridge-contract.md 与 interface-mapping.md，版本差异以本说明和代码为准。

W 的旧缺口表见 workspace-gaps.md。后续核对的个人工作台 0.12.0 源码中，费用模块默认不向 Agent 授权，金额表示和币种口径需要转换，日程的日期与时间不能无损承载本版区间、跨日和版本条件，wb_save 的待确认记录不能直接算作入账成功。接真实服务之前需明确目标对象、凭据、幂等键、状态查询、冲突及审批回执映射。

## 本地复测和回退

仅在已迁移的可丢弃测试库中运行联调。测试限定数据库主机为 127.0.0.1，校验这两个 ZIP 的固定哈希，使用独立 Node 子进程代替容器。它会创建测试租户、会话及数据。测试不会赋予正式服务直接执行第三方插件的权限。

```shell
export H_PRIVATE_TEST=isolated
export W_ZIP=/absolute/path/pilgrim-workspace-1.0.0.zip
export Q_ZIP=/absolute/path/pilgrim-qzone-0.1.3.zip
npx vitest run --config vitest.private.config.ts
```

可选设置 WEB_DIST_DIR 指向 apps/web/dist、CHROMIUM_PATH 指向本地 Chromium、H_SCREEN_DIR 指向空的截图目录，即可复测浏览器操作。W 源码解压后在包根运行 npm test。Q 源码解压后将 PILGRIM_REPO 指向已构建的主仓，再运行 npm test。

回退前先取消未执行的申请并查询运行中或结果不确定的操作，停用两个实例。卸载会保留幂等台账与审计历史。删除实例时不要勾选删除私有数据，另存原安装包和数据目录。可在另一个目录使用 git worktree add --detach ../pilgrim-r1 71466b7 检查原始 R1，确认服务停止再切换代码。无需删除 0063 表。使用原数据库和密钥，如有必要按事先备份整体恢复，避免丢失幂等记录后重复提交。
