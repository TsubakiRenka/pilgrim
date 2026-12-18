# v0.3 Phase 3 — 插件宿主、媒体与第一方多模态（M7C）

## 交付内容
### 迁移
- `0021_media.sql`：`media_objects`（kind/mime/size/sha256/storage_path/retention_class/consent_ref/source_channel/duration_ms/metadata）与保留期索引；为 `messages` 提前增加 `source_channel`（默认 web，Phase 5 `0025` 以 IF NOT EXISTS 兼容扩展）。
- `0022_plugins.sql`：`plugin_installations`、`plugin_instances`、`plugin_route_bindings`（route_id NOT NULL，删除路由有 `ROUTE_IN_USE` 保护）。

### 插件宿主
- `apps/server/src/plugins/sandbox.ts`：第三方默认不可运行；仅 `PLUGIN_SANDBOX=container` + `PLUGIN_CONTAINER_RUNTIME` 放行；容器参数 `--network none --read-only --cap-drop ALL --pids-limit 128 --memory 256m --cpus 0.5`，只读挂载插件目录、独立数据目录、环境变量仅实例 token。
- `apps/server/src/plugins/host.ts`：stdio 换行 JSON-RPC 2.0 子进程；初始化/调用超时、并发上限、pending 管理、shutdown→SIGTERM→SIGKILL、失败清理；环境变量白名单（不继承 DATABASE_URL/APP_MASTER_KEY/模型密钥）。
- `apps/server/src/plugins/zip.ts`：内置 zip 解析（stored/deflate），拒绝路径穿越、符号链接、加密包、zip bomb/超大包（20MB 包、60MB 解压、500 文件）。
- `apps/server/src/plugins/manager.ts`：内置第一方 seed、zip 安装、owner 权限审批、实例 CRUD（乐观锁 expectedVersion）、启停/健康巡检/自动重启、路由绑定维护；宿主 RPC 处理器仅允许 manifest 声明能力且已绑定路由（`plugin_route_bindings`），第三方 `media.get` 仅限本次调用传入媒体；media.put 生成媒体落库；进程内 provenance 重写为 `system_generated + inferred`。
- `apps/server/src/http/routes-plugins.ts`：`GET /api/plugins`、`POST /api/plugins/install`（builtin 或 multipart zip）、`approve`、实例 CRUD、`bindings`、`health`、`restart`（全部 owner+CSRF+审计）。
- `plugins/sdk/`：轻量零依赖插件 SDK（`definePlugin`、宿主 RPC 客户端）。
- 第一方插件：`plugins/first-party/vision-analyze`、`audio-transcribe`、`voice-output`（manifest v0、无网络权限、dist/index.js 经 SDK 调用宿主）。

### 媒体与多模态
- `apps/server/src/media/media-service.ts`：magic-byte 嗅探（jpeg/png/webp/gif、wav/m4a/mp3/ogg、pdf/txt/md/docx）、大小与 60s WAV 时长限制、对象存储 `DATA_DIR/media/{tenantId}/{id}.{ext}`、归属查询、墓碑+清理任务、过期清理（ephemeral 1h / session 7d）。
- `apps/server/src/http/routes-media.ts` + `multipart.ts`：`GET/POST /api/media`、`GET/DELETE /api/media/:id`（私有 no-store、nosniff、归属校验）。
- `apps/server/src/media/multimodal-service.ts`：第一方插件优先（启用实例）→ 能力网关默认路由兜底 → Observation（`provenance_source=system_generated`, `epistemic_status=inferred`, `visibility_scope=private`），单附件失败不阻断但写审计与失败列表。
- Chat 集成：`sendMessageSchema` 支持 `mediaIds`（≤4，可纯附件消息）；消息与观察幂等；`media_observation` 新 SSE 事件；Context Builder 新增 `current_observations` 分区并标注 `[图片理解|模型推断|基于 media:<id>]` / `[语音转写|模型推断]`，失败提示如实说明。
- 语音输出：`voiceSpeak` 优先启用 voice-output 插件，否则直接 `audio.synthesize`（fake 适配器输出合法短 WAV）；注册工具 `communication.voice` / `voice.speak`（local_reversible）。
- 前端：Chat 支持图片/音频/文件上传（≤4）、附件气泡展示、图片预览/音频播放、“🔊 朗读”按钮（经 Action Gateway 提案→执行→`/api/media/:id` 播放）、含观察标记；新增「插件管理」页（安装/批准/启停/健康/路由绑定，显示第三方沙箱状态）；导航新增入口。
- Dockerfile 复制 `plugins/` 目录进镜像。

## 已验证
- `npm test`：13 files / 139 tests 全部通过；新增 `m73.test.ts` 9 用例（manifest/敏感字段、沙箱参数、媒体 magic/大小/时长、multipart、zip 安全、PluginProcess 白名单/双向 RPC、真实第一方 vision 子进程、多模态消息 schema、voice 策略、静态边界）。
- `npm run build`：contracts/server/web 全量通过。

## 未验证 / 已知限制
- 未在 NAS `companion_test` 实际执行 0016–0022 迁移与多模态集成（本轮纯本地开发）；生产未触碰。
- 第一方插件默认 seed 为禁用实例，需 owner 在「插件管理」安装/启用并绑定能力路由后才会被聊天链路优先调用；未启用时聊天走能力网关默认路由兜底。
- 插件宿主调用能力时按租户首个 owner/agent 解析用户与 Agent 上下文（单用户部署口径）；多渠道/多用户场景待 Phase 5 渠道上下文接入。
- `media.get` 对第三方限制为本次调用传入媒体；第一方为租户内未删除媒体。上传配额限流仅做大小/时长限制。
- 插件容器镜像 `companion-plugin-sandbox:latest` 为部署方可选构建项，本仓库未附构建脚本。