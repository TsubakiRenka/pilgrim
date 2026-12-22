import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { fingerprintFrame, fingerprintFrameAsync, shouldSkipFrame } from '../../src/media/perception-rules.js';

function pattern(shift: number): Buffer {
  const w = 64, h = 64;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    raw[i] = Math.min(255, (x * 4 + shift) % 256);
    raw[i + 1] = Math.min(255, (y * 4 + shift) % 256);
    raw[i + 2] = Math.min(255, ((x + y) * 2 + shift) % 256);
  }
  return raw;
}

describe('M15.3 R09 后端 JPEG/WebP 画面近似指纹', () => {
  it('JPEG baseline 同步走 DC 指纹；WebP 经 sharp 受限解码也得到 ahash8 并可降频', async () => {
    const rawA = pattern(0);
    const rawB = pattern(90);
    const jpegA = await sharp(rawA, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toBuffer();
    const jpegB = await sharp(rawB, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toBuffer();
    const webpA = await sharp(rawA, { raw: { width: 64, height: 64, channels: 3 } }).webp().toBuffer();
    const webpB = await sharp(rawB, { raw: { width: 64, height: 64, channels: 3 } }).webp().toBuffer();
    expect(fingerprintFrame(jpegA).algorithm).toBe('ahash8');
    const jA = await fingerprintFrameAsync(jpegA);
    const jB = await fingerprintFrameAsync(jpegB);
    expect(jA.algorithm).toBe('ahash8');
    const wA = await fingerprintFrameAsync(webpA);
    const wB = await fingerprintFrameAsync(webpB);
    expect(wA.algorithm).toBe('ahash8');
    expect(wA.exact).toBe(false);
    expect(wB.algorithm).toBe('ahash8');
    const now = new Date('2026-12-22T00:00:02Z');
    expect(shouldSkipFrame({ previous: jA, next: jA, lastProcessedAt: new Date("2026-12-22T00:00:00Z"), now }).skip).toBe(true);
    expect(shouldSkipFrame({ previous: wA, next: wA, lastProcessedAt: new Date("2026-12-22T00:00:00Z"), now }).skip).toBe(true);
    expect(shouldSkipFrame({ previous: wA, next: wB, lastProcessedAt: new Date("2026-12-22T00:00:00Z"), now }).skip).toBe(false);
  });
});
