# 表情映射与渲染/声音规范

## 八种语义表情

`calm`、`happy`、`smile`、`thinking`、`surprised`、`sad`、`apologetic`、`excited`。
参数：`intensity` 0–1；`durationMs` 500–30000。仅有单张差分时只报告状态，不伪造连续强度变化。

## 回退顺序

1. 当前表情显式映射图片；
2. 清单 `fallback` 指定表情；
3. 基础立绘 `base`；
4. 旧头像 `avatarUrl` / 文字。
加载失败时继续显示旧头像与文字，用户仍可聊天、停止、打断与撤权。
缺图示例：`characters/tests/missing-option` 验证通过但产生 8 条可选差分缺失警告。

## 说话状态

- 只在播放器实际进入播放时设置说话状态；优先 `speaking.active` 差分，否则显示状态标识，**不强制变开心**。
- 暂停、结束、取消、出错、撤权必须清除说话状态并恢复仍有效的原表情，否则恢复默认。
- 无音素轨道时只报告“正在说话”，不宣称精确口型；试听明确标注本地样音/经确认计费合成。
- 切换伙伴、资源或会话代次时释放音频与旧渲染器，丢弃过期回调；普通文字朗读也有独立播放标识。
- 减少动态效果/低性能/加载失败：静态展示并提供文字状态，无新增 LLM 调用。

## 渲染器接口

见 `apps/web/src/characters/renderer.ts`：
`capabilities`（static/sprite/live2d/vrm/motionTracks/mouthTrack）、`load`、`setExpression`、`setSpeaking`、`clearAction`、`destroy`。
`createSimulatedAdvancedRenderer('live2d'|'vrm')` 明确报告运行库不可用并降级；`supportsMouthSync` 在无轨道时返回 false。

## 声音边界

形象包只能声明音色别名/语速等非敏感参数；用户必须在本地语音设置中显式选择已配置且获准的音色后生效。形象包不能修改模型连接、上传声音或触发后台合成。