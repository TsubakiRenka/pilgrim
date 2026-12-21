# photo-note-demo 测试报告（合成夹具）

- 测试命令：`node plugins/examples/photo-note-demo/test/handler.test.mjs`
- 结果：4 tests / 4 pass / 0 fail（获准图片成功路径、缺授权、媒体失效、额度不足与超时）。
- 独立打包与验证：`node scripts/pack-plugin.mjs plugins/examples/photo-note-demo plugins/dist/photo-note-demo.zip --validate` → exit 0，真实清单解析器通过。
- 模拟宿主：`node scripts/plugin-mock-host.mjs plugins/examples/photo-note-demo` → exit 0，`modelCallCount=1`，处理结果来源为推断（`provenance: inference`）。
- 边界：以上为模拟宿主 stdio 协议与合成数据，**不是真实容器沙箱、真实模型或第三方安装运行验证**；真实容器路径尚未验证（当前环境无 Podman/Docker）。