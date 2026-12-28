export type CharacterExpression = 'calm' | 'happy' | 'smile' | 'thinking' | 'surprised' | 'sad' | 'apologetic' | 'excited';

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
  }
  const fallback = input.manifest.fallback && input.manifest.expressions?.[input.manifest.fallback];
  if (fallback && input.assets[fallback]?.url) return {url: input.assets[fallback].url, via: 'fallback'};
  const base = input.assets[input.manifest.base]?.url;
  if (base) return { url: base, via: 'base', warning: '缺少该表情差分，已回退基础立绘' };
  const avatar = input.manifest.avatar ? input.assets[input.manifest.avatar]?.url : undefined;
  if (avatar) return { url: avatar, via: 'avatar', warning: '基础立绘不可用，已回退旧头像' };
  return { url: null, via: 'missing', warning: '形象资源加载失败，已回退文字与旧头像' };
}

export const EXPRESSION_LABEL: Record<CharacterExpression, string> = {
  happy: '开心', smile: '微笑', sad: '难过', thinking: '思考', surprised: '惊讶', apologetic: '抱歉', calm: '平静', excited: '兴奋',
};

// Display only. No extra inference request, no tool call and no change to stored text.
export function replyExpression(reply: string): CharacterExpression {
  const text = reply.replace(/```[\s\S]*?(?:```|$)|`[^`]*`/g, '').replace(/^\s*>.*$/gm, '').trim().slice(0, 240);
  if (/对不起|抱歉|我的错|我错了|🙇/.test(text)) return 'apologetic';
  if (/不开心|难过|心疼|遗憾|想哭|难受|😢|😭/.test(text)) return 'sad';
  if (/太棒了|太好了[！!]|好耶|终于成功|🎉|🤩/.test(text)) return 'excited';
  if (/没想到|真的假的|居然|诶[？?！!]|😮|😲/.test(text)) return 'surprised';
  if (/好开心|很开心|哈哈|好高兴|😊|😄|😂/.test(text)) return 'happy';
  if (/想一想|我想想|让我想|🤔/.test(text)) return 'thinking';
  if (/谢谢|晚安|嘿嘿|喜欢你|想你了|🙂|☺/.test(text)) return 'smile';
  return 'calm';
}
