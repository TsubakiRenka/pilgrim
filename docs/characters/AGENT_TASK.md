# 给编程 Agent 的制作任务（形象包）

> 只凭 `docs/characters/` 手册与验证器，为已有伙伴制作一套自制或获授权的八表情形象包，并交付可导入 ZIP、素材授权说明与卸载步骤。

1. 选择 `renderer:"sprite"`，所有立绘/差分统一尺寸（建议 1200×1800 或 64×64 测试画布，`canvas` 如实填写）。
2. 编写 `character.json` 与 `LICENSE.txt`；八种表情键为 `calm/happy/smile/thinking/surprised/sad/apologetic/excited`，可加 `speaking.active`、`fallback`。
3. 禁止脚本、SVG、HTML、可执行文件、符号链接、越界路径、外部 URL、密钥与私人数据。
4. 运行 `node scripts/validate-character-pack.mjs <zip> --json`，确保 `ok:true`；没有真实图片时可用合成纯色 PNG。
5. 在网页导入并先预览，确认不自动改绑定；再应用、切换八表情、模拟说话/停止、隐藏/缩放、减少动态、恢复默认头像。
6. 验收报告区分：合成素材验证通过 / 真实个人立绘与真实 TTS 播放未验证。