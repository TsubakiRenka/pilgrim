# 创建你的第一个角色形象包

1. 准备同一画布尺寸的透明/纯色 PNG 或 WebP 立绘：基础图 + 可选 8 表情 `calm/happy/smile/thinking/surprised/sad/apologetic/excited` + 可选说话图。差分图片尺寸必须完全一致。
2. 新建目录，放 `character.json`：

```json
{
  "schemaVersion": 1,
  "id": "my-dusk",
  "version": "1.0.0",
  "name": "暮色",
  "renderer": "sprite",
  "base": "illustrations/calm.png",
  "canvas": { "width": 1200, "height": 1800, "anchorX": 0.5, "anchorY": 1 },
  "expressions": { "calm": "illustrations/calm.png", "happy": "expressions/happy.png" },
  "speaking": { "active": "expressions/speaking.png" },
  "fallback": "calm",
  "license": "LICENSE.txt"
}
```

3. 加 `LICENSE.txt`（自制或有授权声明），确认不含私人照片、对话、身份快照、记忆、密钥或设备标识。
4. 用任意标准 ZIP 工具打包根目录为 `character.json`（不要多套一层目录）；或用仓库合成示例生成器：
   `node scripts/generate-character-fixtures.mjs`（仅供生成测试夹具）。
5. 验证：`node scripts/validate-character-pack.mjs my-dusk.zip --json`。有错误按 `field/file/reason/fix` 修正。
6. 在网页「伙伴与人设卡 → 选中伙伴 → 形象与声音」：所有者先点「预览」（不改绑定），确认后「导入（不自动绑定）」，再选择包点「应用到当前伙伴」。普通成员不能管理包。
7. 切换/隐藏/缩放仅影响本地显示偏好；恢复默认头像后可卸载包；被引用（含前一包）时先改绑再删除。
8. 示例：`characters/examples/static-demo/`（静态）、`characters/examples/sprites-demo/`（八表情完整包）；缺可选项 `characters/tests/missing-option/`；错误资源 `characters/tests/bad-path/`（验证器应拒绝并定位字段/文件）。