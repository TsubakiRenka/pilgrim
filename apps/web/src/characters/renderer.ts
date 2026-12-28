import { CHARACTER_EXPRESSIONS } from '@pilgrim/contracts';
export type CharacterExpression = typeof CHARACTER_EXPRESSIONS[number];
export const FALLBACK_ORDER: CharacterExpression[] = [...CHARACTER_EXPRESSIONS];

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
  shy: '害羞', cute: '卖萌', annoyed: '无语', angry: '黑脸', sleepy: '困倦', curious: '好奇', smug: '得意',
  happy: '开心', smile: '微笑', sad: '难过', thinking: '思考', surprised: '惊讶', apologetic: '抱歉', calm: '平静', excited: '兴奋',
};

// Display only. No extra inference request, no tool call and no change to stored text.
export function replyExpression(reply: string): CharacterExpression {
  const text = reply.replace(/```[\s\S]*?(?:```|$)|`[^`]*`/g, '').replace(/^\s*>.*$/gm, '').trim().slice(0, 240);
  if (/对不起|抱歉|我的错|我错了|🙇/.test(text)) return 'apologetic';
  if (/不开心|难过|心疼|遗憾|想哭|难受|😢|😭/.test(text)) return 'sad';
  if (/害羞|脸红了|别这样夸|别一直盯着我|才没有想你|😳/.test(text)) return 'shy';
  if (/卖个萌|喵[～~！!]|眨眨眼|🥺/.test(text)) return 'cute';
  if (/我生气了|真是气死|看虫子|黑脸|😠|😡/.test(text)) return 'angry';
  if (/无语|真拿你没办法|懒得理你|🙄|😑/.test(text)) return 'annoyed';
  if (/好困|困死了|打哈欠|睁不开眼|🥱|😴/.test(text)) return 'sleepy';
  if (/有点好奇|很好奇|说来听听|怎么做到的/.test(text)) return 'curious';
  if (/我就知道|夸我吧|厉害吧|得意|😏/.test(text)) return 'smug';
  if (/太棒了|太好了[！!]|好耶|终于成功|🎉|🤩/.test(text)) return 'excited';
  if (/没想到|真的假的|居然|诶[？?！!]|😮|😲/.test(text)) return 'surprised';
  if (/好开心|很开心|哈哈|好高兴|😊|😄|😂/.test(text)) return 'happy';
  if (/想一想|我想想|让我想|🤔/.test(text)) return 'thinking';
  if (/谢谢|晚安|嘿嘿|喜欢你|想你了|🙂|☺/.test(text)) return 'smile';
  return 'calm';
}
