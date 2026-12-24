# pilgrim · 项目负责人交接指令

开发 Agent 请先阅读 [PILGRIM-REPAIR.md](PILGRIM-REPAIR.md)。

1. **将项目名称和软件名称统一修改为小写 `pilgrim`。** 将本包的改名差异合并到实际开发分支，在根包、工作区、网页标题、登录和初始化、主界面、关于页、PWA、导出下载名、文档与新部署配置逐项核实。已有同等改动时直接验证。远端仓库名称和 NAS 实例属于单独的运维项，按指引报告实际状态。
2. 保留用户定义的伙伴名称、身份快照、单一长期主对话及场合隔离。旧数据库、部署 ID、密钥、数据目录、Cookie、插件协议与数据库锁键不得批量替换。不要用本包直接覆盖更新过的工作树。
3. 按 A2、A1、A4、A7、A3、A5、A6 修复。将改名与业务修复分开提交。保留 M0–M8 进度与原验收覆盖。每批先复现，再提交修改和复测证据。不得改写已执行的迁移，不得启用 0028 草稿。
4. 将 scripts/pilgrim-regression.mjs 接入独立空库测试。保留原集成脚本，补齐实际审批结果、回滚、反馈、轮次、失败重放和下一轮上下文断言。回报每批修改、数据影响、回退方式和剩余问题。没有全部通过前，保持开发状态。

## M15.5.2 以后的 Web 改动

先读 docs/design/UI_STANDARD.md 及同目录组件、模板和扩展手册。优先复用 apps/web/src/design。所有变更保留鉴权、主对话、可见域、撤权、旧地址与审批。ui-preview 只用于演示和测试，禁止作为生产数据来源。按 ui-preview/contracts.mjs 和 verify.cjs 验证样板，再验证真实集成页。报告列出交互路径、截图差异、接口证据、未测项与回退点。未经评审不要用新图覆盖旧基准。

## M15.5.2 第三阶段集成约定

- 正式宿主挂载：`components/PluginPermissionPanel.tsx`（Plugins QQ/B站实例概览）、`pages/GrowthMoments.tsx`（`/growth/moments`）、`pages/NetworkSettings.tsx`（`/settings/network`，ownerOnly）、`pages/Growth.tsx` 的 `DiaryJournalPanel`（`/growth/diary`）、`pages/Proposals.tsx` 的日记公开审批（`/proposals`）。
- 所有权限/策略/日记/审批写入必须携带服务端版本并处理 409 冲突（`VERSION_CONFLICT`、`JOURNAL_VERSION_CHANGED`、`JOURNAL_CONTENT_CHANGED`），成功后重读服务端，不做乐观扩权。
- 真实 QQ 空间、B站私信、投币、动态发布保持 unsupported/禁用，不接 `onebot-qzone`，不启动 M15.6；真实平台未验收项在文档中标注 BLOCKED。
- 阶段三交付索引：`docs/m15.5.2-stage3/README.md`；迁移/回滚见 `docs/m15.5.2-stage3/08-data-migration-and-rollback.md`。
