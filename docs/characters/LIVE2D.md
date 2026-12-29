# Live2D 全身模型上传与验收

## 最短路径

1. 把 Cubism 导出的运行目录和一张透明底日常立绘 `poster.png` 或 `poster.webp` 放在一起。选中全部内容压成一个 ZIP，允许最外面多一层文件夹。保留模型导出的相对路径和大小写。
2. 所有者打开「设置 → 伙伴与人格」，选中目标伙伴，进入「形象与声音 · Live2D」。没有模型时也能看到预览入口，点「导入或选择形象包」后选择 ZIP。点「导入（不自动绑定）」只需上传一次，完成后自动试播。若只想校验，可先点「预览」，此操作不入库，之后导入会重新上传。
3. 检查试播中显示的模型名，点「害羞」「得意」「平静」，展开「试播模型动作」单独测试动作组和眨眼、视线。点「模拟朗读」检查口型，不播放音频。重新点同一表情可重播。
4. 点「应用到当前伙伴」，进入聊天页打开「形象模式」。切换外观不新建对话，不改人格、记忆或关系。随时可以重新应用旧包或恢复默认头像。

## 交付给建模师

普通包不用写 character.json。只放一个版本 3 的模型清单，程序从文件名、ZIP 摘要、日常立绘尺寸生成形象清单。下表是例子，模型可自定文件名。依赖由模型清单 FileReferences 引用，表情和动作名称取自清单，文件名本身不会触发动作。

| ZIP 内路径举例 | 用途 |
| --- | --- |
| poster.png | 一张日常立绘，加载失败或减少动态时显示 |
| model/Kanata.model3.json | 唯一入口，内部引用均相对 model/ |
| model/Kanata.moc3 | 已绑定的运行模型 |
| model/textures/texture_00.png | 所有纹理，最多 16 张，每边最多 4096 像素 |
| model/Kanata.physics3.json | 头发、衣摆、耳机等物理参数 |
| model/expressions/Shy.exp3.json | 表情预设，需登记到 Expressions |
| model/motions/Embarrassed.motion3.json | 表演时序，需登记到 Motions 对应组的首项 |

保留清单实际引用的 Pose、UserData、DisplayInfo 等文件。不要混入 PSD、编辑工程、录屏、脚本、Core、音频、外链、密钥或嵌套压缩包。避免同时存在多张名为 poster、portrait、base、calm 的 PNG/WebP。如有多个模型或回退图，单独打包，或用 [character.json](CHARACTER_PACK.md) 指定入口、显示名、版本及映射。自动生成的包 ID 根据 ZIP 内容区分，换包后仍需手动应用。

### 久远彼方的 11 个预设与 9 组动作

| 语义 | 表情预设 | 对应动作组 |
| --- | --- | --- |
| 日常 calm | Neutral | Idle 自动待机 |
| 开心 happy | Happy | Nod |
| 害羞 shy | Shy | Embarrassed，缺少时用 LookAway |
| 卖萌 cute | Cute | Wink，缺少时用 HeadTilt |
| 无语 annoyed | Annoyed | Sigh |
| 黑脸 angry | Angry | LookDown，缺少时用 ShakeHead |
| 惊讶 surprised | Surprised | 可选 Startle |
| 难过 sad | Sad | 保持表情 |
| 困倦 sleepy | Sleepy | Sleepy |
| 好奇 curious | Curious | HeadTilt |
| 得意 smug | Smug | LookAway |

九组基础动作包括 Idle、LookAway、HeadTilt、Nod、ShakeHead、Sigh、Embarrassed、Thinking、Sleepy。Thinking 在等待回复时触发。旧语义 smile、excited 可复用 Happy，thinking 可复用 Curious，apologetic 可复用 Sad。模型有同名语义预设时优先使用。专属演出可另交 Wink、LookDown 等组。保留 Idle 名称，短动作不要循环。旧包的显式映射优先，例如 `"live2d":{"expressions":{"shy":"Blush"},"motions":{"shy":"BlushReturn"}}`。支持聊天中发送「展示表情 害羞」等指令，仍受原有工具权限约束。回复语气识别在本地执行，可能误判反讽。

眼睛使用 ParamEyeLOpen、ParamEyeROpen 与 EyeBlink 组，视线使用 ParamEyeBallX/Y，口型使用 ParamMouthOpenY，呼吸使用 ParamBreath。待机时检查自动眨眼，如动作轨道占用眼部，请在 Idle 里编排自然眨眼。实时语音会话朗读时，兼容浏览器从已播放的回复音频估算开口幅度，不另开麦克风。无法读取音量时按播放状态模拟。这里不做音素匹配。

## 运行环境与排查

- 需要 WebGL 2 和兼容 Cubism 5.3 接口的 Core。默认优先读取本站 `/live2d/live2dcubismcore.min.js`。离线部署可将获准使用的 Core 文件只读挂载到单容器的 `/app/apps/web/dist/live2d/live2dcubismcore.min.js`，或独立 Caddy 的 `/srv/live2d/live2dcubismcore.min.js`。
- 未部署本地库时，可在试播区勾选允许当前用户的浏览器从 cubism.live2d.com 请求指定版本。浏览器会向官网发出网络请求，使用匿名跨域、无来源页及固定 SHA-384 校验。模型资源仍从本站鉴权接口取得。官方文件发生变更、网络不通或浏览器策略阻止时请用本地库。取消勾选后刷新页面。仓库和 ZIP 不包含 Core。参阅 [Live2D 官方说明](https://docs.live2d.com/en/cubism-sdk-manual/cubism-sdk-for-web/)。
- 只显示立绘时，先检查系统或面板的「减少动态」、运行库、WebGL 2，再检查依赖与导出版本。校验通过表示包结构合规，绑定质量和动态效果需要在目标浏览器实测。
- 形象 ZIP、解压总量和纹理或模型文件不设固定字节上限。最多 2048 条目，模型及形象清单各最多 512 KiB，清单合计最多 1 MiB。保留路径、CRC、解压比例、图片尺寸及文件类型检查。插件、聊天附件不受影响。实际容量受临时目录空间、数据库、代理和浏览器显存影响。遇到 413 请检查外部反向代理，仅调整形象上传路由。临时目录保留至少 64 MiB 空余。
- 服务端按流接收，使用私有临时目录，结束后清理。升级前备份数据库。迁移 0067 新增 character_asset_chunks 并扩大 size_bytes 字段，原数据仍可读取。回退旧程序前先切换至旧版可读的外观，保留新增表和备份，旧程序无法读取分块资源。
- 可选离线检查在仓库根目录执行 `npm ci`、`npm run build:contracts`、`node scripts/validate-character-pack.mjs model.zip --json`。正常 WebUI 上传无需运行命令。
