# 交付记录（M15.5.2 第三阶段）

- 正式集成实现提交：`b19ddc3e9d699523f93c8134332114fcf3313a24286f8850ec224eaa78e3f8b5`
- 开发分支：`feat/m15.5.2`；本地 `main` 已快进合并到同一提交（本地 main 与 feat 分支均包含本交付文档提交）。
- 回滚点：`rollback/m15.5.2-stage3-baseline-9bbee5f`（基线 `9bbee5f`）。
- 源码包：`/home/user/pilgrim-artifacts/pilgrim_M15.5.2_stage3_source_b19ddc3.zip`（含完整目录结构、设计系统、ui-preview、报告、正式截图；不含 node_modules/dist/密钥；SHA-256 见同目录 `.sha256`）。
- 离线预览：`ui-preview/index.html`；视觉基线 `ui-preview/baseline/`；正式运行截图 `docs/screenshots/m15.5.2-stage3/`（8 张）。
- 报告目录：`docs/m15.5.2-stage3/`（README 索引 + 10 份报告 + 本记录）。

## 外部发布状态（如实记录）

- **本地 main 合并**：完成（fast-forward，`b19ddc3` → 本次交付文档提交）。
- **GitHub 推送**：当前 VM 内 `origin` 指向只读本地 bundle `/home/user/m1532.bundle`，无 GitHub 远程/凭据；GitHub 连接器可读远端但无二进制文件推送能力，本阶段 84 个 PNG 无法经该通道完整上传。因此未执行 GitHub 推送；已生成推送就绪 bundle：`/home/user/pilgrim-artifacts/pilgrim_M15.5.2_main_incremental.bundle`（含 `main`、`feat/m15.5.2`、回滚标签，基于远端现有 `main` 6f38849）。在具备凭据的环境执行：
  ```bash
  git fetch /path/to/pilgrim_M15.5.2_main_incremental.bundle main:main feat/m15.5.2:feat/m15.5.2
  git push origin main feat/m15.5.2
  ```
- **NAS 更新**：当前 VM 无可用 Docker/NAS 访问权限（docker socket 无权限、无 NAS 挂载/SSH 配置），未执行部署；部署步骤见 `08-data-migration-and-rollback.md` 与仓库 `deploy/compose*.yaml`（备份 → 构建/加载镜像 → `docker compose ... up -d` → 验证健康检查与迁移 0061）。真实平台写操作未执行。
