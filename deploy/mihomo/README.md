# Pilgrim 可选独立 Mihomo 容器部署

本目录是 **可选组件**，用于处理 Clash/Mihomo 原生订阅中的非 HTTP/SOCKS5 节点（vmess / vless / trojan / ss / hysteria2 等）。Pilgrim 本体不实现这些代理协议、不拉起容器、不挂载 Docker socket；未配置 Mihomo 时既有代理行为完全不变。

## 能力边界

- **直接导入**：订阅中的 HTTP / SOCKS5 节点继续由 Pilgrim 直接导入并受 `network_proxies`、凭据加密与按模型路由分配管理。
- **Mihomo 托管**：其他受支持协议节点在订阅摘要中标记为 `handling: "mihomo_node"`、`mihomoManaged: true`，**不会**直接导入为本地代理，也不会暴露节点凭据给 Pilgrim。请在 Mihomo 自己的 `proxy-providers` 中配置同一份兼容订阅。
- **不支持**：未知协议、私网/元数据地址、非法端点标记为 `handling: "unsupported"`，仅保留摘要供排查。
- **订阅刷新**：Pilgrim 的 `POST /api/network/subscriptions/:id/refresh` 及后台调度会按 `refreshIntervalMinutes` 刷新订阅/摘要；失败保留旧 revision 并按指数退避（上限 24 小时），不会清空旧节点。
- **节点切换与故障**：Pilgrim 只能访问 `allowedGroups` 白名单内分组；延迟检测 `POST /api/network/mihomo/latency` 调用控制器 `/proxies/:name/delay` 并写 `mihomo_node_health`；自动故障转移 `POST /api/network/mihomo/failover` 或调度任务 `mihomo.failover` 仅在当前节点不健康时切换到同分组健康候选节点；无健康节点时控制器标记 `degraded` 并记录 `MIHOMO_NO_HEALTHY_NODE`，模型调用保持 fail-closed，绝不静默直连。

## 部署步骤（宿主机需已安装 Docker / Docker Compose）

1. 复制配置并生成随机 secret：
   ```bash
   cd deploy/mihomo
   cp config.example.yaml config.yaml
   # 编辑 config.yaml：替换 secret，填入你自己的兼容订阅地址（proxy-providers）
   chmod 600 config.yaml
   ```
2. 启动（仅发布 `127.0.0.1:9090`，根文件系统只读、drop ALL caps、no-new-privileges）：
   ```bash
   docker compose -f docker-compose.yml up -d
   curl -s -H "Authorization: Bearer <你的 secret>" http://127.0.0.1:9090/version
   ```
3. 在 Pilgrim 中配置（仅 owner 可操作）：
   ```http
   PUT /api/network/mihomo
   {
     "enabled": true,
     "controllerUrl": "http://127.0.0.1:9090",
     "secret": "<你的 secret>",
     "allowedGroups": ["Proxy"],
     "autoFailover": true,
     "failoverIntervalSec": 60
   }
   ```
   若 Pilgrim 运行在其他容器/主机，请使用内网可达地址，并保持控制器只在内网或本机监听；不要将 9090 暴露公网。
4. 验证控制器：`POST /api/network/mihomo/test` → `GET /api/network/mihomo/proxies` → `POST /api/network/mihomo/latency {"group":"Proxy"}` → 可按需 `POST /api/network/mihomo/select` 或 `POST /api/network/mihomo/failover`。

## 验证脚本与 BLOCKED 说明

```bash
node scripts/mihomo-deployment-verify.mjs
```

脚本执行静态安全审计（compose 无 `privileged`、无 Docker socket、只读根文件系统、capabilities 全部丢弃、端口仅绑定回环、示例 secret 为占位符）并尝试检查本机 Docker 可用性。当前隔离测试环境无 Docker 与真实订阅授权，因此真实容器启动、真实订阅拉取与真实节点切换会明确记录为 `BLOCKED`，不会伪造成通过；输出 JSON 位于 `docs/progress/m15.5.2-mihomo-deployment-verify.json`。
