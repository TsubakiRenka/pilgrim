# 角色形象包格式 v1（character.json）

Live2D 可直接上传带日常立绘的运行目录 ZIP，见 [动态模型交付与试播](LIVE2D.md)。以下为手写清单格式。

形象包是**纯资源 ZIP**，与插件安装/聊天媒体上传分离；根目录 `character.json`。禁止任何脚本/可执行文件/符号链接/远程资源/密钥/私人数据。真实验证器：`node scripts/validate-character-pack.mjs <pack.zip> [--json]`。

## 字段表

| 字段 | 必填 | 说明 |
|-|-|-|
| `schemaVersion` | 是 | 固定 `1` |
| `id` | 是 | `[a-z0-9][a-z0-9-]{1,63}`，同租户内与 version 唯一 |
| `version` | 是 | semver，如 `1.0.0` |
| `name` | 是 | 显示名 1–120 字符 |
| `renderer` | 是 | `static` / `sprite`。M15.6 新增可选 `live2d`，暂不接受 `vrm` |
| `base` | 是 | 基础立绘，包内 PNG/WebP 路径，须与 `canvas` 尺寸一致 |
| `canvas` | 是 | `{width,height,anchorX,anchorY}`；锚点以左上为原点 0–1；width/height 1–4096 |
| `preview` / `avatar` | 否 | 预览图/缩略图，不强制与 canvas 同尺寸 |
| `expressions` | 否 | 原有 8 个及 [新增 7 个](LIVE2D.md) 语义键。原有键为 `calm/happy/smile/thinking/surprised/sad/apologetic/excited` → 图片路径；缺项回退 |
| `speaking.active` | 否 | 说话差分；缺省用状态标识，不强制变开心 |
| `fallback` | 否 | 默认表情键，缺图时显式回退顺序：映射→fallback→base→旧头像 |
| `license` | 否 | 授权说明文本路径；建议必填 |
| `mappingFile` | 否 | 映射 JSON：键/值为合法表情或动作别名，不接受任意代码 |
| `voiceFile` | 否 | 语音 JSON：只允许 `voiceAlias/rate/pitch/volume/language`，不能上传声音或密钥 |
| `voiceAlias` | 否 | 音色别名；用户显式选择本地已授权音色后生效 |
| `model` | 动态包必填 | 指向包内的 `.model3.json`，模型引用相对于该清单所在目录 |
| `live2d.expressions` / `live2d.motions` | 否 | 语义键映射到模型表情名或动作组名，动作组默认取第一项 |
| `motions` | 否 | 保留旧清单字段，动态包请使用上面的动作映射 |

## 限制

- 形象包取消固定 ZIP、总解压和素材文件字节限制，最多 2048 项。接受 PNG、WebP、JSON、TXT、MD 和动态模型清单引用的 MOC3。单图最大边 4096。
- 图片按真实内容解码签名字节与尺寸，扩展名不符/损坏直接拒绝。
- 差分画布必须保持一致，避免切换表情人物跳动。
- 缺可选差分只给警告并降级；缺必填素材/越界路径/脚本/凭据拒绝导入且保留旧绑定。

## Live2D 示例

以下是清单片段。另需填写上表必填字段及基础立绘。完整接入步骤见 [M15.6](../M15.6.md)。

```json
{
  "renderer": "live2d",
  "base": "portrait.png",
  "model": "model/partner.model3.json",
  "live2d": {
    "expressions": { "happy": "Smile" },
    "motions": { "thinking": "Think" }
  }
}
```

对应的版本 3 模型清单须声明 Moc 和 PNG 纹理，并在 Expressions 与 Motions 中定义 Smile 和 Think。模型清单上限 512 KiB。文件引用只允许模型目录内的相对路径，不允许上级目录、协议、查询串、片段、编码绕行、声音或脚本。支持可选的物理、姿势、用户数据和显示信息文件。导入时检查文件头、依赖和映射，最终可播放性由运行库和浏览器决定。

## 分离原则

- 包版本（`character_packs` + assets）、伙伴绑定（`agent_appearance_bindings`，含版本/前一包/修改者）、用户本地显示偏好（`user_character_display_prefs`）分离。
- 外观变化不触发人格变更提案、记忆提取、关系或目标更新；绑定不得跨租户。
- 形象资源 URL 需鉴权与对象归属校验；默认不随私人对话导出，单独导出只含可分享素材。
- 被引用（当前或前一包回退引用）的形象包不能删除，先恢复默认/改绑。预览不修改绑定。