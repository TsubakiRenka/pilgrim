/**
 * M15.2 D1/D3 角色渲染器统一接口与降级策略。
 * 本版实现 static/sprite（HTMLImage）；Live2D/VRM 仅提供模拟适配器，明确报告能力不足并回退到立绘/头像。
 */
export type CharacterExpression = 'calm' | 'happy' | 'smile' | 'thinking' | 'surprised' | 'sad' | 'apologetic' | 'excited';

export interface CharacterRendererCapabilities {
  static: boolean;
  sprite: boolean;
  live2d: boolean;
  vrm: boolean;
  motionTracks: boolean;
  mouthTrack: boolean;
}

export interface CharacterRenderer {
  readonly capabilities: CharacterRendererCapabilities;
  load(resources: Record<string, string>): Promise<void>;
  setExpression(expression: CharacterExpression): void;
  setSpeaking(speaking: boolean): void;
  clearAction(): void;
  destroy(): void;
}

export const FALLBACK_ORDER: CharacterExpression[] = ['calm', 'happy', 'smile', 'thinking', 'surprised', 'sad', 'apologetic', 'excited'];

export function resolveExpressionAsset(input: {
  expression: CharacterExpression;
  speaking: boolean;
  assets: Record<string, { url: string }>;
  manifest: { base: string; fallback?: CharacterExpression; expressions?: Record<string, string>; speaking?: { active?: string }; avatar?: string };
}): { url: string | null; via: 'expression' | 'speaking' | 'fallback' | 'base' | 'avatar' | 'missing'; warning?: string } {
  if (input.speaking && input.manifest.speaking?.active) {
    const url = input.assets[input.manifest.speaking.active]?.url;
    if (url) return { url, via: 'speaking' };
  }
  const mapped = input.manifest.expressions?.[input.expression] ?? (input.manifest.fallback ? input.manifest.expressions?.[input.manifest.fallback] : undefined);
  if (mapped) {
    const url = input.assets[mapped]?.url;
    if (url) return { url, via: 'expression' };
    return { url: null, via: 'missing', warning: '表情差分资源加载失败，已回退默认立绘' };
  }
  const base = input.assets[input.manifest.base]?.url;
  if (base) return { url: base, via: 'base', warning: '缺少该表情差分，已回退基础立绘' };
  const avatar = input.manifest.avatar ? input.assets[input.manifest.avatar]?.url : undefined;
  if (avatar) return { url: avatar, via: 'avatar', warning: '基础立绘不可用，已回退旧头像' };
  return { url: null, via: 'missing', warning: '形象资源加载失败，已回退文字与旧头像' };
}

export function createSimulatedAdvancedRenderer(kind: 'live2d' | 'vrm'): CharacterRenderer {
  // 仅能力探测模拟：本版不加载运行库/模型，调用时明确报告能力不足，由 UI 回退到立绘或头像。
  const caps: CharacterRendererCapabilities = {
    static: true,
    sprite: true,
    live2d: false,
    vrm: false,
    motionTracks: false,
    mouthTrack: false,
  };
  return {
    capabilities: caps,
    async load() {
      throw new Error(`${kind.toUpperCase()}_RUNTIME_UNAVAILABLE：本版未内置 ${kind} 运行库，已降级到立绘/头像`);
    },
    setExpression() {},
    setSpeaking() {},
    clearAction() {},
    destroy() {},
  };
}

export const SIMULATED_ADVANCED_CAPABILITIES = {
  live2d: createSimulatedAdvancedRenderer('live2d').capabilities,
  vrm: createSimulatedAdvancedRenderer('vrm').capabilities,
} as const;

/** 无音素轨道时只能报告说话状态，不得宣称精确口型。 */
export function supportsMouthSync(renderer: CharacterRenderer): boolean {
  return renderer.capabilities.mouthTrack === true;
}