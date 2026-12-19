# 表情输出与设备插件接口（Phase 6 / 旧指引 §10.4）

## 1. expression.play（输出执行器，本地可逆）

- **工具契约**（`apps/server/src/policy/engine.ts` 服务端静态白名单）：
  - 名称：`expression.play`；影响级别：`local_reversible`；参数：
    - `expression`: `happy | smile | sad | thinking | surprised | apologetic | calm | excited`
    - `intensity?: 0..1`
    - `durationMs?: 500..30000`
  - 经 ActionGateway 提案 → Policy（`allow_with_constraints`）→ 执行 → `action_results.output_summary` 写入 `{expression,intensity,durationMs,renderer}`。
- **参考插件**：`plugins/first-party/web-expression`
  - `kind=output_executor`，`provides.actions=["expression.play"]`，`permissions.network=false`，无敏感配置字段；
  - `dist/index.js` 是无依赖子进程插件，通过 `plugins/sdk` 定义；不访问网络、不存储用户数据。
- **Web UI**：Chat 头部每 8 秒轮询 `GET /api/actions/effects/latest?limit=1`（仅当前用户成功结果），展示对应表情符号/状态 6 秒；不缓存用户数据，不依赖新原生客户端。
- **扩展**：后续桌面宠物/独立渲染器可订阅同一 `action_results` 投影；本轮不交付独立桌宠客户端（列为后续项）。

## 2. 设备状态输入与 device.control

- **device.control**：工具契约保留在服务端白名单，`impactLevel='physical'`：
  - `evaluatePolicy` 对 physical **始终返回 deny**（`R4_PHYSICAL_DENY`），即使 `hasUserConfirmation=true` 也不放行；
  - ActionGateway 执行器双保险直接拒绝，不接入任何真实门锁/电源/车辆。
- **fake-device 参考模拟器**：`plugins/first-party/fake-device`
  - `kind=tool`，`provides.actions=["device.status","device.control"]`，`network=false`；
  - 仅返回模拟设备列表（配置项 `simulatedDevices`）；`device.control` 返回 `POLICY_DENIED` 不执行写控制；
  - 不采集麦克风/摄像头，不读取真实设备。
- **设备状态输入接口**：沿用 `observations`（`modality` + `provenance_source='device_telemetry'`，隐私 scope 由设备授权决定）；本轮不新增真实设备采集插件，模拟器契约可供后续 `input_channel/input_processor` 参考实现复用。
- **文档与边界**：高风险设备控制默认拒绝；若未来要接入真实设备，需要单独的安全评审与 owner 每次确认设计，不属于本轮交付。

## 3. 验收对照

| 项 | 状态 | 说明 |
| --- | --- | --- |
| expression 动作经 Policy | 已验证（单测/回放） | `m76.test.ts` + `npm run replay` |
| device.control 默认 deny | 已验证（单测/回放） | R4 即使确认也拒绝 |
| fake-device 模拟器 | 已验证（静态/语法） | 未加载真实进程做端到端运行 |
| Chat 表情展示 | 已验证（构建 + 静态断言） | 未做浏览器自动化 E2E |
| 真实设备控制 | 非目标 | 明确不接入 |