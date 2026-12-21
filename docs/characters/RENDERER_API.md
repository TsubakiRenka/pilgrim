# 角色渲染器接口与降级

```ts
interface CharacterRenderer {
  readonly capabilities: {
    static: boolean; sprite: boolean; live2d: boolean; vrm: boolean;
    motionTracks: boolean; mouthTrack: boolean;
  };
  load(resources: Record<string, string>): Promise<void>;
  setExpression(expression: CharacterExpression): void;
  setSpeaking(speaking: boolean): void;
  clearAction(): void;
  destroy(): void;
}
```

- 本版实际实现：`static` 与 `sprite`（HTMLImage + 映射解析）；`live2d`/`vrm` 仅模拟适配器 `createSimulatedAdvancedRenderer`，`load()` 固定抛出 `*_RUNTIME_UNAVAILABLE`，UI 自动回退到立绘或旧头像。
- 预留可选动作与带音频时间戳的嘴型轨道接口；当前 `mouthTrack=false`，仅显示说话状态文本。
- 事件绑定必须携带伙伴、轮次、播放 ID 与资源版本；过期回调丢弃，销毁时释放资源与定时器。
- 不得因形象加载/动画失败阻断文字聊天、停止生成、语音停止或撤销授权。
- 全部眨眼/呼吸/图片切换/说话动画为本地处理，不新增 LLM 调用。