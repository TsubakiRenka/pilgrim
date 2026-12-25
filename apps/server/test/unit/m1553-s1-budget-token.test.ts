import { describe, it, expect } from 'vitest';
import { estimateBudgetReserve } from '../../src/capabilities/budget-ledger.js';
import { estimateTokensFromText } from '../../src/capabilities/registry.js';
import { resetConfigCacheForTests } from '../../src/config.js';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
process.env.APP_MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
resetConfigCacheForTests();

/**
 * S1 / F056 预算语义 + F058 Token 预估。
 * F058 提供真实中文/英文/代码/工具上下文样本的估算数值；为启发式预留估算（estimated=true），
 * 真实结算以供应商 usage 为准，真实 tokenizer 精确值需运行环境（标注）。
 */

describe('S1 · F056 免费/未知价格/自定义计费预算语义', () => {
  const paid = {
    id: 'c-paid', adapter: 'openai_compatible',
    config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2 } },
    data_policy: { processingLocation: 'approved_cloud' },
  };
  const free = {
    id: 'c-free', adapter: 'openai_compatible',
    config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } },
    data_policy: { processingLocation: 'local_only' },
  };

  it('免费（全 0 单价）：按已知 0 成本预留，不占付费预算', () => {
    const est = estimateBudgetReserve(free, 'llm.chat', { messages: [{ role: 'user', content: '你好' }] });
    expect(est.pricingKnown).toBe(true);
    expect(est.reserveUsd).toBe(0);
  });

  it('未知价格（无 pricing）：保守 unknown 预留，绝不按 0', () => {
    const unknown = estimateBudgetReserve({ id: 'c-x', adapter: 'openai_compatible', config: {}, data_policy: null }, 'llm.chat', {});
    expect(unknown.pricingKnown).toBe(false);
    expect(unknown.reserveUsd).toBeGreaterThan(0);
  });

  it('付费路由缺输出计费量（maxOutputTokens 缺失）：仍保守 unknown 预留', () => {
    const est = estimateBudgetReserve(paid, 'llm.chat', { messages: [{ role: 'user', content: 'x' }] });
    expect(est.pricingKnown).toBe(false);
    expect(est.reserveUsd).toBeGreaterThan(0);
  });

  it('自定义计费（按 input/output 单价）：按量预估且含输出上界', () => {
    const est = estimateBudgetReserve(paid, 'llm.chat', { messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 });
    expect(est.pricingKnown).toBe(true);
    expect(est.reserveUsd).toBeGreaterThanOrEqual(2); // 输出 1000*2/1000=2，加输入
  });

  it('自定义按字符计费（audio.synthesize）', () => {
    const tts = {
      id: 'c-tts', adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', perCharacter: 0.001 } },
      data_policy: { processingLocation: 'approved_cloud' },
    };
    const est = estimateBudgetReserve(tts, 'audio.synthesize', { text: '你好世界' });
    expect(est.pricingKnown).toBe(true);
    expect(est.reserveUsd).toBeCloseTo(0.004, 6);
  });
});

describe('S1 · F058 中文/英文/代码/工具上下文 Token 预估', () => {
  const oldEstimate = (t: string) => Math.max(1, Math.ceil(t.length / 4));

  it('中文样本：不再被 length/4 低估（按 1 字≈1 token 保守）', () => {
    const zh = '今天我们一起讨论了陪伴型人工智能的自主性问题，伙伴回顾了这段真实经历。';
    const est = estimateTokensFromText(zh);
    const cjkCount = [...zh].filter((ch) => {
      const c = ch.codePointAt(0)!;
      return (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef);
    }).length;
    // 全中文（含中文标点）：估算 == CJK 字符数；且显著高于旧 length/4。
    expect(est).toBe(cjkCount);
    expect(est).toBeGreaterThan(oldEstimate(zh));
    console.log(`[F058][中文] 字符=${zh.length} CJK=${cjkCount} 旧=${oldEstimate(zh)} 新=${est}`);
  });

  it('英文样本：约 4 字符≈1 token，与旧一致', () => {
    const en = 'The quick brown fox jumps over the lazy dog.';
    const est = estimateTokensFromText(en);
    expect(est).toBe(Math.ceil(en.length / 4));
    console.log(`[F058][英文] 字符=${en.length} 旧=${oldEstimate(en)} 新=${est}`);
  });

  it('代码样本：结构化 ASCII 代码符号保守加权（不低于 4 字符≈1 token）', () => {
    const code = 'export function add(a: number, b: number): number { return a + b; }';
    const est = estimateTokensFromText(code);
    expect(est).toBeGreaterThan(0);
    expect(est).toBeGreaterThanOrEqual(Math.ceil(code.length / 4));
    console.log(`[F058][代码] 字符=${code.length} 新=${est}`);
  });

  it('工具上下文（中英混合 JSON）：按字符类型加权，高于纯 ASCII 估算', () => {
    const tool = JSON.stringify({ tool: 'memory.write', args: { content: '记录一段中文记忆', scope: 'private' } });
    const est = estimateTokensFromText(tool);
    const pureAscii = Math.ceil(tool.length / 4);
    expect(est).toBeGreaterThan(pureAscii); // 含中文，加权后更高
    console.log(`[F058][工具上下文] 字符=${tool.length} 纯ASCII=${pureAscii} 新=${est}`);
  });

  it('空串返回 0；非空至少 1', () => {
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText('a')).toBe(1);
  });
});
