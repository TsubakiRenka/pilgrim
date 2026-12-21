import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import {
  isPureGreeting,
  planContextPartition,
  decideMemoryExtraction,
} from '../../src/context/partition.js';
import {
  analyzeAudioBuffer,
  fingerprintFrame,
  shouldSkipFrame,
} from '../../src/media/perception-rules.js';
import { buildContextReuseCacheKey } from '../../src/context/reuse-cache.js';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
process.env.APP_MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

function makeWav(samples: number[], sampleRate = 16000): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function makePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const off = y * (width * 3 + 1) + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('M15.2 B3/B4 上下文分区与增量提取规则', () => {
  it('纯问候本地识别，不吞掉纠正/指代/事实', () => {
    expect(isPureGreeting('晚安')).toBe(true);
    expect(isPureGreeting('你好！')).toBe(true);
    expect(isPureGreeting('早点睡，晚安~')).toBe(true);
    expect(isPureGreeting('嗯嗯')).toBe(true);
    expect(isPureGreeting('别再这么叫我')).toBe(false);
    expect(isPureGreeting('她后来呢')).toBe(false);
    expect(isPureGreeting('晚安，今天拍到了蓝调时刻')).toBe(false);
  });

  it('问候不加载记忆/知识；回忆与纠正保留上下文与相关来源', () => {
    const greeting = planContextPartition({ text: '晚安', taskType: 'conversation' });
    expect(greeting.taskClass).toBe('greeting');
    expect(greeting.budget.allowMemory).toBe(false);
    expect(greeting.budget.allowKnowledge).toBe(false);
    expect(greeting.budget.allowGoals).toBe(false);
    expect(greeting.budget.inputTokensTarget).toEqual([500, 1000]);

    const recall = planContextPartition({ text: '我上次说的蓝调时刻是什么？' });
    expect(recall.taskClass).toBe('memory_recall');
    expect(recall.budget.allowMemory).toBe(true);
    expect(recall.budget.allowKnowledge).toBe(true);

    const correction = planContextPartition({ text: '别再这么叫我' });
    expect(correction.taskClass).toBe('memory_recall');
    expect(correction.budget.allowMemory).toBe(true);
  });

  it('提取门禁：无事实问候跳过；纠正/事实立即；普通闲聊按条数或等待合批', () => {
    const skip = decideMemoryExtraction({ userTexts: ['晚安', '好的'] });
    expect(skip.shouldExtract).toBe(false);
    expect(skip.reason).toBe('pure_greeting_no_new_fact');
    const correction = decideMemoryExtraction({ userTexts: ['别再这么叫我'] });
    expect(correction.shouldExtract).toBe(true);
    expect(correction.priority).toBe(true);
    const fact = decideMemoryExtraction({ userTexts: ['我喜欢先说画面情绪再谈器材'] });
    expect(fact.shouldExtract).toBe(true);
    const chit = decideMemoryExtraction({ userTexts: ['今天天气不错'] });
    expect(chit.shouldExtract).toBe(false);
    expect(chit.reason).toBe('batch_below_threshold_waiting');
    const batch = decideMemoryExtraction({ userTexts: ['今天天气不错', '路上人很多', '晚饭吃了面'], batchCountThreshold: 3 });
    expect(batch.shouldExtract).toBe(true);
    const wait = decideMemoryExtraction({
      userTexts: ['今天天气不错'],
      oldestPendingAt: new Date('2026-12-22T00:00:00Z'),
      now: new Date('2026-12-22T00:31:00Z'),
      batchWaitMs: 30 * 60 * 1000,
    });
    expect(wait.shouldExtract).toBe(true);
  });
});

describe('M15.2 B5 感知降频纯函数', () => {
  it('静音音频跳过；短促高能量片段保留', () => {
    const silent = analyzeAudioBuffer(makeWav(Array.from({ length: 1600 }, () => 0)));
    expect(silent.silent).toBe(true);
    expect(silent.reason).toBe('silence_skipped');
    const shortVoice = makeWav(
      Array.from({ length: 1600 }, (_, i) => (i >= 700 && i < 900 ? Math.sin((i / 16000) * 2 * Math.PI * 440) * 0.5 : 0)),
    );
    const activity = analyzeAudioBuffer(shortVoice);
    expect(activity.silent).toBe(false);
    expect(activity.peak).toBeGreaterThan(0.1);
  });

  it('近似帧在刷新间隔内跳过；突变帧与超过最长刷新间隔仍发送', () => {
    const base = makePng(16, 16, (x, y) => [x * 12, y * 12, 80]);
    const same = makePng(16, 16, (x, y) => [x * 12 + 1, y * 12, 80]);
    const changed = makePng(16, 16, (x, y) => [255 - x * 12, 255 - y * 12, 10]);
    const p1 = fingerprintFrame(base);
    const p2 = fingerprintFrame(same);
    const p3 = fingerprintFrame(changed);
    expect(p1.algorithm).toBe('ahash8');
    expect(shouldSkipFrame({ previous: p1, next: p2, lastProcessedAt: new Date('2026-12-22T00:00:00Z'), now: new Date('2026-12-22T00:00:02Z') }).skip).toBe(true);
    expect(shouldSkipFrame({ previous: p1, next: p3, lastProcessedAt: new Date('2026-12-22T00:00:00Z'), now: new Date('2026-12-22T00:00:02Z') }).skip).toBe(false);
    expect(shouldSkipFrame({ previous: p1, next: p2, lastProcessedAt: new Date('2026-12-22T00:00:00Z'), now: new Date('2026-12-22T00:00:31Z') }).skip).toBe(false);
  });
});

describe('M15.2 B4 权限隔离缓存键', () => {
  it('租户/用户/伙伴/场合/授权版本/来源/任务/模型/模板任一变化都不复用', () => {
    const base = {
      tenantId: 't1',
      userId: 'u1',
      agentId: 'a1',
      audience: 'private' as const,
      authorizationVersion: 'auth-v1',
      sourceVersion: 'src-v1',
      taskType: 'conversation',
      model: 'm1',
      templateVersion: 'v1',
    };
    const key = buildContextReuseCacheKey(base);
    expect(buildContextReuseCacheKey({ ...base })).toBe(key);
    expect(buildContextReuseCacheKey({ ...base, tenantId: 't2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, userId: 'u2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, agentId: 'a2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, audience: 'group' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, authorizationVersion: 'auth-v2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, sourceVersion: 'src-v2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, taskType: 'research' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, model: 'm2' })).not.toBe(key);
    expect(buildContextReuseCacheKey({ ...base, templateVersion: 'v2' })).not.toBe(key);
  });
});