# 插件开发指南（M15.2 SDK v1）

本指南面向从零创建、调试、打包、导入和排错插件的开发者。基线：`manifestVersion: 1`、`apiVersion: "1"`。

## 1. 选择类型与真实可用范围

| 类型 | 本版可用能力 | 限制 |
|-|-|-|
| `input_processor` | 读取宿主授权的媒体、调用已绑定能力、返回模型推断观察 | 没有直连网络/数据库/凭据；观察永远标记 inferred |
| `output_executor` | 校验动作名、意图与 ActionResult，本地模拟执行 | 实际动作仍经宿主策略与执行网关；不能注入可执行 UI |
| `tool` | 无副作用本地工具请求/结果/异常 | 声明工具不等于可从聊天自动调用，分发由宿主权限决定 |
| `input_channel` | 文档与模拟输入夹具，外部身份绑定/回执/去重说明 | 真实 ingest/投递仅受信任第一方；第三方仅模拟宿主运行 |

## 2. 从模板开始（空目录可用）

仓库提供四套自包含模板（各自带 `sdk/`，不引用仓库外部路径）：

```bash
cp -R plugins/templates/input-processor my-plugin
cd my-plugin
npm test            # 或 node test/handler.test.mjs（若模板带测试）
node sdk/bin/pack.mjs . ../my-plugin-1.0.0.zip
# 在 pilgrim 仓库根执行真实验证器（不执行包内脚本）：
node /path/to/pilgrim/scripts/pack-plugin.mjs . /tmp/my-plugin.zip --validate
node /path/to/pilgrim/scripts/validate-plugin-zip.mjs /tmp/my-plugin.zip
node /path/to/pilgrim/scripts/plugin-mock-host.mjs .
```

仓库内已有完整示例：`plugins/examples/photo-note-demo`（摄影画面观察器）。它演示获准媒体读取、视觉能力调用、推断来源及缺授权/媒体失效/超时/额度不足错误。

## 3. 实现协议处理器

入口使用 `definePlugin(handlers)`（`import { definePlugin, PluginError } from './sdk/index.js'`）：

- 必须实现 `initialize`、`health`；`configure` 返回 `{ok:true}`；按类型实现 `process` / `execute` / `deliver`；`shutdown` 返回 `{ok:true}`。
- 标准输出只写 JSON-RPC 帧；**禁止** `console.log` 调试文本。日志用 `plugin.log(level, message, meta)`。
- 所有外部访问只走 `plugin.mediaGet/mediaPut/capabilitiesCall/configGet/healthReport/ingest/log`。`plugin.capabilitiesStream` 在本版固定报 `UNSUPPORTED`。
- 超时、异常用 `PluginError(code, message, data)` 或返回明确错误对象；不要伪造用户/授权/执行回执。
- `process` 返回 `{content, observationType, model, provenance:'inference'}` 或 `{error:{code,message}}`；宿主会再次把来源重写为推断。
- `execute` 返回 `{status:'succeeded'|'failed'|'unknown_external_outcome', outputSummary, errorCode?}`。

## 4. 调试与排错

| 现象 | 原因 | 处理 |
|-|-|-|
| 验证器报 `plugin.json` 字段错误 | 清单不符合真实 schema | 按 `PLUGIN_MANIFEST.md` 修正 |
| `入口文件不存在` | arg 引用未打入 ZIP | 打包前确认 `index.js/dist/...` 在包内 |
| 模拟宿主 `stdoutProtocolErrors>0` | 插件向 stdout 输出调试文本 | 移除 `console.log`，改用 `plugin.log` |
| `CAPABILITY_NOT_BOUND` | 宿主未绑定该能力 | 在管理页完成 A4 绑定或选择目标实例 |
| `CONSENT_REQUIRED` | 缺少用户授权 | 先在授权页同意；不得绕过宿主直连 |
| 真实启用失败提示沙箱不可用 | 宿主容器沙箱缺失 | 不降级为主机进程；补齐 Podman/Docker 后重试 |

## 5. 导入与卸载

所有者可在网页管理页导入 ZIP、查看审批差异、批准、创建实例、配置、绑定 A4 三态路由与启停；普通成员无管理权限。卸载时先停用实例并解除绑定，再删除版本/安装，系统保留最小审计。详见 `PLUGIN_LIFECYCLE.md`。