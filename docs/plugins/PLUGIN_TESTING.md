# 插件测试指南：模拟宿主与真实容器

## 命令与退出码

| 命令 | 作用 | 退出码 |
|-|-|-|
| `node scripts/plugin-mock-host.mjs <pluginDir>` | 以 stdio JSON-RPC 模拟宿主跑 `initialize/configure/health/process|execute|deliver/shutdown`，模拟 `media.get` 与 `vision.analyze` 回调 | 0 全通过；1 协议错误/stderr 污染/超时/插件异常 |
| `node scripts/pack-plugin.mjs <dir> <out.zip> [--validate]` | 独立 store ZIP 打包并可选调用验证器 | 0/1；参数错误 2 |
| `node scripts/validate-plugin-zip.mjs <zip> [--json]` | 真实清单 schema + 路径/符号链接/膨胀/凭据检查；绝不执行包内脚本 | 0 通过；1 验证失败；2 参数错误 |
| `node plugins/examples/photo-note-demo/test/handler.test.mjs` | 示例处理核心单元测试 | node:test 退出码 |

## 模拟宿主测试（可以证明什么）

- 证明 JSON-RPC 帧格式、stdout 无调试文本、方法协商、模拟能力/媒体回调计数与返回结构、错误映射。
- 示例 `photo-note-demo`：模拟宿主输出 `modelCallCount=1`、`provenance=inference`；测试覆盖缺授权/媒体失效/额度不足/超时错误。
- **不能**证明真实容器隔离、真实网络封锁、真实模型自然度、真实第三方安装运行或真实计费。

## 真实容器测试（启用前必须具备）

1. 宿主安装并检测到 Podman/Docker 沙箱；无沙箱时必须拒绝启用，不降级为本机子进程。
2. 容器工作目录为只读包目录；独立可写数据目录；无外网；CPU/内存/进程数/超时受限。
3. 验证停止/清理回收进程与许可，后续请求不得复用旧许可。
4. `plugins/dist/*.zip` 导入后由页面试运行并指定第三方实例；确认内置实现未抢先命中、模型调用 1 次、来源推断、单笔用量归属该实例。
5. 撤权/拒绝路由后重试：模型调用增量为 0。

当前环境若没有 Docker/Podman，验收报告必须写“**模拟协议通过；第三方真实容器运行未验证**”。