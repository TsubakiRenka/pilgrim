import type { ConnectionPricing } from '@pilgrim/contracts';

export interface UsageCostBasis {
  capabilityKey: string;
  inputTokens?: number;
  outputTokens?: number;
  imageCount?: number;
  audioSeconds?: number;
  characters?: number;
  /** 总输入 Token 中命中缓存的部分（已包含在 inputTokens 内）。 */
  cacheInputTokens?: number;
}

export interface UsageCostResult {
  cost: number | null;
  costKnown: boolean;
  costCurrency: string | null;
  priceVersion: string | null;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * R-05：按连接价格表计算成本。缺价格/缺计费单价 => cost_known=false（成本未知），
 * 不得把未知成本伪装成 0；显式 0 单价（如 Fake 适配器）为已知零成本。
 */
export function computeUsageCost(
  pricing: ConnectionPricing | null | undefined,
  basis: UsageCostBasis,
): UsageCostResult {
  const unknown: UsageCostResult = { cost: null, costKnown: false, costCurrency: pricing?.currency ?? null, priceVersion: pricing?.version ?? null };
  if (!pricing || !pricing.version || !pricing.currency) return unknown;
  let total = 0;
  const need = (v: number | undefined): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  switch (basis.capabilityKey) {
    case 'llm.chat': {
      if (!need(pricing.inputPer1k) || !need(pricing.outputPer1k)) return unknown;
      const inTok = Math.max(0, basis.inputTokens ?? 0);
      const outTok = Math.max(0, basis.outputTokens ?? 0);
      const cachedTok = Math.min(inTok, Math.max(0, basis.cacheInputTokens ?? 0));
      if (cachedTok > 0 && !need(pricing.cachedInputPer1k)) return unknown;
      const uncachedTok = inTok - cachedTok;
      const cachedCost = cachedTok > 0 ? (cachedTok / 1000) * pricing.cachedInputPer1k! : 0;
      total = (uncachedTok / 1000) * pricing.inputPer1k! + cachedCost + (outTok / 1000) * pricing.outputPer1k!;
      break;
    }
    case 'embedding': {
      if (!need(pricing.inputPer1k)) return unknown;
      total = (Math.max(0, basis.inputTokens ?? 0) / 1000) * pricing.inputPer1k!;
      break;
    }
    case 'vision.analyze': {
      if (!need(pricing.perImage)) return unknown;
      total = Math.max(0, basis.imageCount ?? 1) * pricing.perImage!;
      break;
    }
    case 'audio.transcribe': {
      if (!need(pricing.perAudioSecond)) return unknown;
      if (typeof basis.audioSeconds !== 'number' || !Number.isFinite(basis.audioSeconds) || basis.audioSeconds <= 0) return unknown;
      total = basis.audioSeconds * pricing.perAudioSecond!;
      break;
    }
    case 'audio.synthesize': {
      if (!need(pricing.perCharacter)) return unknown;
      if (typeof basis.characters !== 'number' || basis.characters < 0) return unknown;
      total = basis.characters * pricing.perCharacter!;
      break;
    }
    default:
      return unknown;
  }
  return {
    cost: round6(total),
    costKnown: true,
    costCurrency: pricing.currency,
    priceVersion: pricing.version,
  };
}