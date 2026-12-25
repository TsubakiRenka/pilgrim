import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { LoginRateLimiter } from '../../src/auth/rate-limit.js';
import { readZipEntries } from '../../src/plugins/zip.js';
import { estimateTokensFromText, estimateLlmInputTokens } from '../../src/capabilities/registry.js';
import { estimateUsageTokens } from '../../src/llm/gateway.js';
import { estimateBudgetReserve, budgetExempt } from '../../src/capabilities/budget-ledger.js';
import { resetConfigCacheForTests } from '../../src/config.js';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
process.env.APP_MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
resetConfigCacheForTests();

function buildSpoofedZip(name: string, actualPayload: Buffer, spoofedUncompSize: number): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const comp = deflateRawSync(actualPayload);
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(spoofedUncompSize, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + comp.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(spoofedUncompSize, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, comp, cd, eocd]);
}

describe('S1.1 · NEW-03 登录限流 Map 满载不清空活跃锁定', () => {
  it('maxEntries 满载时绝不清空活跃锁定条目，也不破坏 lastSweep', () => {
    const limiter = new LoginRateLimiter(3, 600_000, 10);
    const t0 = 1_700_000_000_000;
    // 先把目标账号打进锁定状态
    limiter.recordFailure('victim', '1.1.1.1', t0);
    limiter.recordFailure('victim', '1.1.1.1', t0 + 1);
    limiter.recordFailure('victim', '1.1.1.1', t0 + 2);
    expect(limiter.blocked('victim', '1.1.1.1', t0 + 3).blocked).toBe(true);
    // 注入 20 个随机账号/IP 试图撑爆 maxEntries=10
    for (let i = 0; i < 20; i++) {
      limiter.recordFailure(`flood-${i}`, `10.0.0.${i}`, t0 + 10 + i);
    }
    // victim 仍处于锁定，不能被 sweep(now+86400000) 全员清空！
    expect(limiter.blocked('victim', '1.1.1.1', t0 + 100).blocked).toBe(true);
    expect(limiter.size).toBeLessThanOrEqual(10);
  });
});

describe('S1.1 · NEW-04 ZIP 伪造 uncompSize=0 炸弹防护', () => {
  it('拒绝声明 uncompSize=0 但实际解压非空的恶意 ZIP', () => {
    const zip = buildSpoofedZip('bomb.txt', Buffer.alloc(4096, 0x41), 0);
    expect(() => readZipEntries(zip)).toThrow();
  });

  it('拒绝 uncompSize 与实际解压大小不一致的 ZIP', () => {
    const zip = buildSpoofedZip('mismatch.txt', Buffer.from('hello world'), 5);
    expect(() => readZipEntries(zip)).toThrow();
  });

  it('合法空文件（actual=0, uncompSize=0）正常通过', () => {
    const zip = buildSpoofedZip('empty.txt', Buffer.alloc(0), 0);
    const entries = readZipEntries(zip);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.data.length).toBe(0);
  });
});

describe('S1.1 · F058 + NEW-06 多脚本与 tools/schema Token 估算一致性', () => {
  it('llm/gateway.estimateUsageTokens 与 capabilities/registry.estimateTokensFromText 一致，不再对中文按 length/4 严重低估', () => {
    const zh = '今天天气真不错，我想和你聊聊摄影、编程与系统可靠性。';
    expect(estimateUsageTokens(zh)).toBe(estimateTokensFromText(zh));
    expect(estimateTokensFromText(zh)).toBeGreaterThanOrEqual(zh.length);
  });

  it('覆盖 Emoji、韩文、CJK 扩展 B 与密集 JSON 符号', () => {
    const emoji = '🚀🎉🔥✨🤖';
    const hangul = '안녕하세요반갑습니다';
    const extB = '𠀀𠀁𠀂𠀃';
    const jsonCode = '{"a":[{"b":1,"c":2},{"d":[3,4,5]}]}';
    expect(estimateTokensFromText(emoji)).toBeGreaterThanOrEqual(8);
    expect(estimateTokensFromText(hangul)).toBeGreaterThanOrEqual(12);
    expect(estimateTokensFromText(extB)).toBeGreaterThanOrEqual(6);
    expect(estimateTokensFromText(jsonCode)).toBeGreaterThan(Math.ceil(jsonCode.length / 4));
  });

  it('预算预留计入 tools 与 responseSchema，不因存在 messages 而忽略', () => {
    const paid = {
      id: 'c-paid',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 10, outputPer1k: 10 } },
      data_policy: { processingLocation: 'approved_cloud' },
    };
    const baseInput = { messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 100 };
    const withToolsInput = {
      ...baseInput,
      tools: Array.from({ length: 10 }, (_, i) => ({
        type: 'function',
        function: {
          name: `tool_${i}`,
          description: '一个用于测试工具定义长度是否被预算预留准确计入的复杂函数描述',
          parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } } },
        },
      })),
      responseSchema: { type: 'object', properties: { answer: { type: 'string' }, confidence: { type: 'number' } } },
    };
    const estBase = estimateBudgetReserve(paid, 'llm.chat', baseInput);
    const estTools = estimateBudgetReserve(paid, 'llm.chat', withToolsInput);
    expect(estBase.pricingKnown).toBe(true);
    expect(estTools.pricingKnown).toBe(true);
    expect(estTools.reserveUsd).toBeGreaterThan(estBase.reserveUsd * 2);
    expect(estimateLlmInputTokens(withToolsInput)).toBeGreaterThan(estimateLlmInputTokens(baseInput) + 200);
  });
});

describe('S1.1 · F056 local_only 显式定价不豁免付费预算', () => {
  it('显式配置非零单价的 local_only 连接返回 budgetExempt=false', () => {
    const conn = {
      id: 'local-priced',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0.5, outputPer1k: 1.5 } },
      data_policy: { processingLocation: 'local_only' },
    };
    expect(budgetExempt(conn, 'llm.chat')).toBe(false);
  });
});
