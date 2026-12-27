# ui-preview 验证记录（M15.5.2 第三阶段）

2026-12-25 在正式工程仓库内实际运行：

- `npx tsc -p ui-preview/tsconfig.json`：PASS
- `node ui-preview/build.mjs`：已重建 `ui-preview/index.html`
- `node ui-preview/contracts.mjs`：PASS — `Design isolation and adapter checks passed. Intercepted requests: 15`
- `CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs --write`：生成新 baseline 77 张
- `CHROME_BIN=/usr/local/bin/chromium node ui-preview/verify.cjs`：PASS — `views 252 screens 76 actions 24 errors [] different []`

说明：
- 离线预览仅用于设计/交互演示与视觉回归，不连接真实平台；正式宿主页验证见 [正式工程验证日志](../docs/m15.5.2-stage3.1/test-logs/README.md) 与 `docs/screenshots/m15.5.2-stage3/`。
- 新增页面/状态：`#/growth/diary`、`#/growth/moments`、`#/settings/network`、`#/plugins`、`#/memories`、`#/guide`；`verify.cjs` 已补“管理QQ插件→群聊 tab→mention”操作，`fixtures.ts` 已开启 `diaryVersionGuard`/`diaryVisibilityGuard`（后端已实际支持）。
- `ui-preview/actual/` 仅验证时临时输出，未纳入版本库；确需视觉变更须评审后以 `--write` 更新 baseline。
