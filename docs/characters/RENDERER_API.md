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

- 正式组件使用 CharacterStage 和 Live2DStage，支持静态、差分和 Live2D。上方为接口设计示意。详见 [运行库和口型说明](LIVE2D.md)。
- 事件绑定必须携带伙伴、轮次、播放 ID 与资源版本；过期回调丢弃，销毁时释放资源与定时器。
- 不得因形象加载/动画失败阻断文字聊天、停止生成、语音停止或撤销授权。
- 全部眨眼/呼吸/图片切换/说话动画为本地处理，不新增 LLM 调用。